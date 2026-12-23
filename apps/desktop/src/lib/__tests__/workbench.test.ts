import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { AgentSessionRecord, ChatToolCallView } from "@marisa/shared";
import { readPermissions } from "../../components/panels/RolePermissions";
import { teamForest } from "../../components/panels/Topology";
import { WebFetchCard, ArtifactCard } from "../../components/WorkbenchToolCard";
import { invokeCmd } from "../tauri";

it("keeps the role body, case-sensitive MCP name and inheritance when editing tool policy", () => {
  const source =
    "---\r\nname: audit\r\nmodel: inherit\r\ntools: Read, mcp__Example__Query\r\ndisallowedTools: [Write]\r\n---\r\nReview files.\r\n---\r\nFinish.";
  const role = readPermissions(source);
  expect(role.allow).toEqual(["read", "mcp__Example__Query"]);
  expect(role.deny).toEqual(["write"]);
  const edited = role.update([], ["edit", "bash", "edit"]);
  expect(edited).toContain("model: inherit");
  expect(edited).toMatch(/---\r\nReview files\.\r\n---\r\nFinish\.$/);
  expect(readPermissions(edited)).toMatchObject({ allow: [], deny: ["edit", "bash"] });
  expect(readPermissions(role.update(null, []))).toMatchObject({ allow: null, deny: [] });
  expect(() => readPermissions("name: test")).toThrow();
  expect(() => readPermissions(source.replace("Read, mcp__Example__Query", "[{}]"))).toThrow();
});

it("shows side chats as separate teams only when they have subagents", () => {
  const rows = [
    { id: "a" },
    { id: "b", parentSessionId: "a" },
    { id: "c", parentSessionId: "b" },
    { id: "side", parentSessionId: "a", sessionKind: "side_chat" },
    { id: "solo", parentSessionId: "a", sessionKind: "side_chat" },
    { id: "agent", parentSessionId: "side", scope: "subagent" },
    { id: "d", parentSessionId: "missing" },
  ] as AgentSessionRecord[];
  const teams = teamForest(rows);
  expect(teams.get("")?.map((s) => s.id)).toEqual(["a", "side", "d"]);
  expect(teams.get("side")?.map((s) => s.id)).toEqual(["agent"]);
  expect(teams.get("a")?.map((s) => s.id)).toEqual(["b"]);
  expect(teams.get("b")?.map((s) => s.id)).toEqual(["c"]);
});

it("shows text and revision links in tool cards without interpreting untrusted markup", () => {
  const toolCall: ChatToolCallView = {
    toolCallId: "call",
    toolName: "web_fetch",
    args: { url: "https://example.com" },
    status: "done",
    output: JSON.stringify({ untrustedPageText: "<b>外部数据</b>" }),
    details: { title: "Sample", truncated: true },
  };
  const markup = renderToStaticMarkup(createElement(WebFetchCard, { toolCall }));
  expect(markup).toContain("已截断");
  expect(markup).toContain("&lt;b&gt;外部数据&lt;/b&gt;");
  expect(markup).not.toContain("untrustedPageText");
  const artifact = renderToStaticMarkup(
    createElement(ArtifactCard, {
      toolCall: {
        ...toolCall,
        toolName: "artifact",
        details: { item: { id: "1", title: "<b>demo</b>", version: 3, kind: "html" } },
      },
    })
  );
  expect(artifact).toContain("html · v3");
  expect(artifact).toContain("&lt;b&gt;demo&lt;/b&gt;");
});

it("supports project search and isolated memory in standalone preview and gates native operations", async () => {
  const [project] = await invokeCmd("list_projects", {});
  const projectId = project.id;
  const session = await invokeCmd("create_session", {
    input: { projectId, scope: "project", title: "会话检索" },
  });
  const rows = await invokeCmd("search_sessions", { input: { query: session.title, projectId } });
  expect(rows.some((r) => r.sessionId === session.id)).toBe(true);
  const scope = { projectId, serverId: "test-preview", path: "topic.md" };
  await invokeCmd("scoped_memory", {
    input: { ...scope, action: "write", expected: null, content: "A\n本机样本" },
  });
  const matches = await invokeCmd("scoped_memory", {
    input: { ...scope, action: "search", query: "样本" },
  });
  expect(matches.hits).toEqual([{ path: "topic.md", line: 2, snippet: "本机样本" }]);
  expect(
    (await invokeCmd("scoped_memory", { input: { action: "search", projectId, query: "本机样本" } })).hits
  ).toEqual([]);
  await expect(
    invokeCmd("git_operation", { input: { action: "push", folderId: "preview" } })
  ).rejects.toThrow("Web Host");
});

it("switches Memory independently of OpenViking and restores saved notes", async () => {
  const [{ id: projectId }] = await invokeCmd("list_projects", {});
  const id = "builtin:memory";
  const viking = "builtin:openviking";
  const note = { projectId, path: "MEMORY.md" };
  const original = await invokeCmd("read_memory_file", note);
  expect(original).toContain("# Project Memory");
  const toggle = (id: string, enabled: boolean) => invokeCmd("set_plugin_enabled", { id, enabled });
  try {
    await toggle(viking, true);
    const { plugins } = await toggle(id, false);
    expect(plugins.find(p => p.id === viking)?.enabled).toBe(true);
    expect(plugins.find(p => p.id === id)).toMatchObject({ builtIn: true, enabled: false });
    expect(await invokeCmd("list_memory_files", { projectId })).toBeNull();
    await expect(invokeCmd("scoped_memory", { input: { ...note, action: "read" } })).rejects.toThrow("Memory");
    await expect(invokeCmd("delete_memory_file", note)).rejects.toThrow("Memory");
    await toggle(viking, false);
    await expect(invokeCmd("read_memory_file", note)).rejects.toThrow("Memory");
  } finally {
    await toggle(id, true);
    await toggle(viking, false);
  }
  expect(await invokeCmd("read_memory_file", note)).toBe(original);
});
