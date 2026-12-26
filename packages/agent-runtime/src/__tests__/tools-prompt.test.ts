import { it, expect, vi } from "vitest";
import { type ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import { guardedTools } from "../approval.js";
import type { HostClient } from "../host-client.js";
import { marisaTools, registerTools } from "../tools/index.js";
import { orientation } from "../prompt.js";
import { openParams } from "./fixtures.js";

const turn = () => 8;
const target = { nodeHost: "ssh-1", serverName: "Build", folderAlias: null, cwd: "/work", effectiveApprovalMode: "ask", targetFingerprint: "test" } as const;
const guard = guardedTools({
  executeGuarded: (_id, _signal, _tool, run) => run({ target, mode: "ask", approvedByUser: true, turnId: turn() }),
});

it("routes every tool through its typed host callback and supplies session-owned IDs", async () => {
  const { session, context } = openParams("project");
  context.experimentsEnabled = true;
  const call = vi.fn(async () => ({ reply: true }));
  const tools = marisaTools({ call } as unknown as HostClient, session, turn, guard, context);
  const project = { projectId: "p" }, owner = { ...project, sessionId: "s" };
  const fields = { parentTaskId: "t1", blockedBy: ["t2"], folderIds: ["f"] };
  const note = { author: "agent", sessionId: "s", content: "progress" };
  const run = { name: "Ablation", parentId: "EXP-1", status: "running", machine: "gpu-1", swanLabUrl: "https://swanlab.cn/run/1" };
  const results = { parentId: null, status: "completed", conclusion: "Faster", metrics: { accuracy: 0.92, latency: "18ms" } };
  const cases: [string, object, string, object][] = [
    ["marisa_docs", { topic: "plugins" }, "docs.read", project],
    ["server_list", {}, "server.list", project], ["server_get", { serverIdOrName: "server" }, "server.get", project],
    ["project_get", {}, "project.get", project], ["folder_list", {}, "folder.list", project],
    ["folder_get", { folderIdOrAlias: "source" }, "folder.get", project],
    ["session_list", { folderIdOrAlias: "source", scope: "folder", limit: 20 }, "session.list", { ...owner, includeArchived: false }],
    ["session_read", { sessionId: "target-s", maxMessages: 10, includeToolCalls: false }, "session.read",
      { ...project, callerSessionId: "s", sessionId: "target-s", maxMessages: 10, includeToolCalls: false }],
    ["task_list", { status: "blocked", parentTaskId: null }, "task.list", project],
    ["task_get", { taskIdOrKey: "t1" }, "task.get", project], ["task_create", { ...fields, title: "t" }, "task.create", owner],
    ["task_update", { taskIdOrKey: "t", appendNote: "progress", status: "done" }, "task.update",
      { ...owner, taskIdOrKey: "t", patch: { status: "done", appendNote: note } }],
    ["experiment_list", {}, "experiment.list", project],
    ["experiment_get", { experimentIdOrKey: "EXP-1" }, "experiment.get", project],
    ["experiment_create", run, "experiment.create", owner],
    ["experiment_update", { experimentIdOrKey: "e", ...results }, "experiment.update",
      { ...owner, experimentIdOrKey: "e", patch: results }],
    ["memory_search", {query:"测试",serverId:"ssh-1"}, "memory.search", project],
    ["memory_list", {}, "memory.list", project], ["memory_read", { path: "MEMORY.md" }, "memory.read", project],
    ["memory_write", { path: "x", content: "y" }, "memory.write", owner],
    ["memory_edit", { path: "x", oldText: "a", newText: "b" }, "memory.edit", owner],
  ];
  const registerTool = vi.fn();
  registerTools({ registerTool } as never, tools);
  expect(registerTool.mock.calls.map(([tool]) => tool.name).sort()).toEqual([...cases.map(c => c[0]), "server_bash", "subagent", "schedule_task"].sort());
  for (const [name, args, method, expected] of cases) {
    const tool = tools.find(t => t.name === name)!;
    expect(tool.parameters.additionalProperties).toBe(false);
    const input = name === "session_read"
      ? { ...args, unknown: "discard", callerSessionId: "wrong", projectId: "wrong" }
      : { ...args, unknown: "discard", sessionId: "wrong", projectId: "wrong" };
    expect((await tool.execute("tc", input, undefined, undefined, {} as never)).details).toEqual({ reply: true });
    const separateArgs = name === "task_update" || name === "experiment_update" || name === "session_read";
    expect(call).toHaveBeenLastCalledWith("host." + method, separateArgs ? expected : { ...args, ...expected }, undefined);
  }
  const sessionListTool = tools.find(t => t.name === "session_list")!;
  await sessionListTool.execute("tc", { includeArchived: true }, undefined, undefined, {} as never);
  expect(call).toHaveBeenLastCalledWith("host.session.list", expect.objectContaining({ includeArchived: true }), undefined);
  const sessionReadTool = tools.find(t => t.name === "session_read")!;
  await expect(sessionListTool.execute("tc", { folderIdOrAlias: "source", currentFolderOnly: true }, undefined, undefined, {} as never)).rejects.toThrow("cannot combine");
  await expect(sessionListTool.execute("tc", { currentFolderOnly: true }, undefined, undefined, {} as never)).rejects.toThrow("does not belong to a folder");
  await expect(sessionReadTool.execute("tc", { sessionId: "   " }, undefined, undefined, {} as never)).rejects.toThrow("blank");
  expect(tools.find(t => t.name === "subagent")?.executionMode).toBe("parallel");
  for (const scope of ["folder", "subagent"] as const) {
    const { session, context } = openParams(scope);
    context.experimentsEnabled = true;
    const names = (nodeHost: string) => marisaTools({} as HostClient, { ...session, nodeHost }, turn, guard, context).map(t => t.name);
    expect(names("local")).toEqual([...cases.map(c => c[0]), "server_bash", "subagent", "schedule_task"]);
    expect(names("ssh-1")).toEqual([...cases.map(c => c[0]), "subagent", "schedule_task"]);
    if (scope === "folder") {
      const side = { ...session, sessionKind: "side_chat" as const, parentSessionId: "main", nodeHost: "local" };
      expect(marisaTools({} as HostClient, side, turn, guard, context).map(t => t.name)).toEqual(names("local"));
    }
  }
});

it("publishes experiment tools and task reference guidance only when enabled", () => {
  const { session, context } = openParams("project");
  const names = () => marisaTools({} as HostClient, session, turn, guard, context)
    .map(t => t.name).filter(name => name.startsWith("experiment_"));
  expect(names()).toEqual([]);
  expect(orientation(session, context)).not.toContain("experiment_get");
  context.experimentsEnabled = true;
  expect(names()).toEqual(["experiment_list", "experiment_get", "experiment_create", "experiment_update"]);
  expect(orientation(session, context)).toContain("experiment_get");
  const role = { name: "restricted", description: "", instructions: "", disallowedTools: ["experiment_get"] };
  expect(orientation({ ...session, role }, context)).not.toContain("experiment_get");
  context.experimentsEnabled = false;
  expect(names()).toEqual([]);
});

it("preserves null parents and numeric or textual metrics through Pi argument validation", () => {
  const { session, context } = openParams("project");
  const tools = marisaTools({} as HostClient, session, turn, guard, { ...context, experimentsEnabled: true });
  const update = tools.find(tool => tool.name === "experiment_update")!;
  const validate = (args: ToolCall["arguments"]) =>
    validateToolArguments(update, { type: "toolCall", id: "call", name: update.name, arguments: args });
  const input = { experimentIdOrKey: "EXP-1", parentId: null, metrics: { accuracy: 0.93, loss: "0.0400", latency: "20ms" } };
  expect(validate(input)).toEqual(input);
  expect(() => validate({ ...input, metrics: { loss: { value: 1 } } })).toThrow("metrics.loss");
  expect(() => validate({ ...input, status: "unknown" })).toThrow("status");
});

it("orients every role with linked task, folder info and at most 200 memory lines", () => {
  for (const [scope, role] of [["project", "Project Coordinator"], ["folder", "Folder Agent [source]"], ["subagent", "Folder Subagent [source]"]] as const) {
    const { session, context } = openParams(scope);
    context.linkedTask = { key: "T-7", title: "Build API", status: "in_progress", description: "Use SDK" } as typeof context.linkedTask & object;
    context.memoryIndexContent = Array.from({ length: 230 }, (_, i) => "line-" + (i + 1)).join("\n");
    const prompt = orientation(session, context);
    expect(prompt).toContain(role);
    expect(prompt).toContain("T-7 [in_progress] Build API");
    expect(prompt).toContain("| source | ssh-1 | " + process.cwd());
    expect(prompt).toMatch(/line-200$/);
  }
});

it.each(["project", "folder", "subagent"] as const)("omits Memory tools and prompt in a %s session when disabled", scope => {
  const { session, context } = openParams(scope);
  const names = () => marisaTools({} as HostClient, session, turn, guard, context).map(t => t.name);
  const enabled = names();
  expect(enabled.filter(name => name.startsWith("memory_"))).toHaveLength(5);
  delete context.memoryIndexContent;
  expect(names()).toEqual(enabled.filter(name => !name.startsWith("memory_")));
  const prompt = orientation(session, context, "Pi instructions");
  expect(prompt).not.toContain("MEMORY.md");
  expect(prompt).toContain("Folders");
  expect(prompt).toContain("Pi instructions");
});

it("publishes server_bash in a local session and formats command results for the agent", async () => {
  const { session, context } = openParams("project");
  const base = { nodeHost: "ssh-1", serverName: "build", folderAlias: "source", cwd: "/work",
    truncated: false, timedOut: false, exitCode: 0, output: "", durationMs: 4 };
  const call = vi.fn().mockResolvedValue(base);
  const registerTool = vi.fn();
  registerTools({ registerTool } as never, marisaTools({ call } as unknown as HostClient, session, turn, guard, context));
  const tool = registerTool.mock.calls.find(([t]) => t.name === "server_bash")![0];
  expect(tool.executionMode).toBeUndefined();
  expect(tool.parameters).toMatchObject({
    required: ["command"],
    additionalProperties: false,
    properties: {
      intent: { type: "string" },
      command: { minLength: 1 },
      serverIdOrName: { minLength: 1 },
      folderIdOrAlias: { minLength: 1 },
      cwd: { minLength: 1 },
      timeoutSec: { type: "integer", minimum: 1, maximum: 604800 },
      background: { type: "boolean" },
      wakePattern: { type: "string" },
    },
  });
  const signal = new AbortController().signal;
  const run = (args: object) => tool.execute("tc", args, signal);
  await expect(run({ command: " ", serverIdOrName: "local" })).rejects.toThrow("blank");
  await expect(run({ command: "pwd" })).rejects.toThrow("folderIdOrAlias");
  expect(call).not.toHaveBeenCalled();
  for (const [patch, text, isError] of [
    [{}, "(no output)", false],
    [{ output: "done" }, "done", false],
    [{ output: "bad", exitCode: 2, truncated: true }, "bad\n\n[Output truncated to last 64KB]\n\nCommand exited with code 2", true],
    [{ exitCode: null, timedOut: true }, "Command timed out after 60 seconds", true],
    [{ exitCode: null }, "Command exited with code unknown", true],
  ] as const) {
    const details = { ...base, ...patch };
    call.mockResolvedValueOnce(details);
    await expect(run({ command: "pwd", folderIdOrAlias: "source", intent: "Check location" })).resolves
      .toMatchObject({ content: [{ type: "text", text }], details, isError });
    expect(call).toHaveBeenLastCalledWith("host.server.bash", { projectId: session.projectId, sessionId: session.id,
      toolCallId: "tc", turnId: 8, expectedTargetFingerprint: "test", evaluatedApprovalMode: "ask", approvedByUser: true, command: "pwd", folderIdOrAlias: "source" }, signal);
  }
});

it("places optional public servers before folders and directs simple work to server_bash", () => {
  const { session, context } = openParams("project");
  expect(orientation(session, context)).not.toContain("Servers\n");
  context.servers = [{ name: "build|box", id: "ssh-1", host: "build.test" } as NonNullable<typeof context.servers>[number]];
  const prompt = orientation(session, context);
  const remotePrompt = orientation({ scope: "subagent", nodeHost: "ssh-1" }, context);
  const sidePrompt = orientation({ ...session, sessionKind: "side_chat" }, context, "Pi instructions");
  expect(sidePrompt.startsWith(orientation(session, context, "Pi instructions") + "\n\n")).toBe(true);
  expect(remotePrompt).not.toContain("server_bash");
  expect(remotePrompt).not.toContain("Servers\n");
  expect(sidePrompt).toContain("server_bash");
  expect(sidePrompt).toContain("Servers\n");
  expect(sidePrompt).toContain("schedule_task");
  expect(prompt).toContain("server_bash directly for simple");
  expect(prompt).toContain("subagent for multi-step");
  expect(prompt).toContain("schedule_task");
  expect(remotePrompt).toContain("schedule_task");
  expect(prompt).toContain("| Name | ID | Host |\n| --- | --- | --- |\n| build\\|box | ssh-1 | build.test |\nFolders\n");
});

it("omits unavailable capabilities and child profiles for restricted agents", () => {
  const { session, context } = openParams("folder");
  const prompt = orientation(
    {
      ...session,
      role: { name: "review", instructions: "Check changes", description: "Review", tools: ["read"] },
    },
    { ...context, roles: [{ name: "full", description: "admin profile" }] }
  );
  expect(prompt).toContain("Check changes");
  for (const hidden of [
    "Use subagent",
    "server_bash",
    "schedule_task",
    "admin profile",
    "background execution",
    "marisa_docs",
  ])
    expect(prompt).not.toContain(hidden);
});
