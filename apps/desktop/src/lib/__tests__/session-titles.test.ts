import { describe, expect, it } from "vitest";
import type { AgentSessionRecord } from "@marisa/shared";
import { buildSlashOptions, parseRecapCommand } from "../composer";
import {
  beginSessionSnapshot,
  createSessionStatusTracker,
  endSessionSnapshot,
  reconcileSessionSnapshot,
  recordSessionTitleEvent,
} from "../../state/storeReconcile";
import { invokeCmd } from "../tauri";

function makeSession(overrides: Partial<AgentSessionRecord> = {}): AgentSessionRecord {
  return {
    id: "sess-1",
    projectId: "proj-1",
    scope: "project",
    folderId: null,
    parentSessionId: null,
    linkedTaskId: null,
    title: "新会话",
    titleSource: "default",
    model: null,
    thinkingLevel: null,
    approvalMode: "smart",
    status: "idle",
    nodeHost: "local",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("session title helpers and /recap", () => {
  it("parses bare /recap and /recap with optional naming hint", () => {
    expect(parseRecapCommand("/recap")).toEqual({ isRecap: true, hint: "" });
    expect(parseRecapCommand("  /RECAP   聚焦性能优化  ")).toEqual({
      isRecap: true,
      hint: "聚焦性能优化",
    });
    expect(parseRecapCommand("/recap2")).toEqual({ isRecap: false, hint: "" });
    expect(parseRecapCommand("hello /recap")).toEqual({ isRecap: false, hint: "" });
  });

  it("includes /recap in slash autocomplete when enabled", () => {
    const all = buildSlashOptions({
      query: "",
      skills: [],
      allowBtw: true,
      allowRecap: true,
    });
    expect(all.map((opt) => opt.command)).toEqual(["/btw", "/recap"]);

    const matched = buildSlashOptions({
      query: "rec",
      skills: [],
      allowBtw: true,
      allowRecap: true,
    });
    expect(matched).toEqual([
      {
        key: "cmd:recap",
        kind: "recap",
        command: "/recap",
        label: "/recap",
      },
    ]);

    const disabled = buildSlashOptions({
      query: "recap",
      skills: [],
      allowBtw: true,
      allowRecap: false,
    });
    expect(disabled).toEqual([]);
  });

  it("preserves live title_updated changes over an older in-flight list_sessions snapshot", () => {
    const tracker = createSessionStatusTracker();
    const initial = makeSession({ title: "新会话", titleSource: "default" });
    const snap = beginSessionSnapshot(tracker);

    // A live title update arrives while the snapshot is in flight.
    recordSessionTitleEvent(tracker, initial.id);
    const live = makeSession({ title: "自动生成的会话名", titleSource: "auto" });

    const staleSnapshot = [makeSession({ title: "新会话", titleSource: "default", status: "running" })];
    const merged = reconcileSessionSnapshot(tracker, [live], staleSnapshot, "proj-1", snap.startSeq);
    endSessionSnapshot(tracker, snap.token);

    expect(merged).toHaveLength(1);
    expect(merged[0]?.title).toBe("自动生成的会话名");
    expect(merged[0]?.titleSource).toBe("auto");
    expect(merged[0]?.status).toBe("running");
  });

  it("supports default title, manual rename, and /recap in mock IPC mode", async () => {
    const projects = await invokeCmd("list_projects", {});
    const projectId = projects[0]!.id;
    const created = await invokeCmd("create_session", {
      input: { projectId, scope: "project" },
    });
    expect(created.title).toBe("新会话");
    expect(created.titleSource).toBe("default");

    await expect(
      invokeCmd("recap_session_title", { sessionId: created.id })
    ).rejects.toThrow("当前会话还没有对话内容");

    const renamed = await invokeCmd("rename_session", {
      sessionId: created.id,
      title: "  手动命名会话  ",
    });
    expect(renamed.title).toBe("手动命名会话");
    expect(renamed.titleSource).toBe("user");

    await invokeCmd("send_session_prompt", {
      sessionId: created.id,
      text: "帮我优化侧边栏渲染性能",
    });
    const recapped = await invokeCmd("recap_session_title", {
      sessionId: created.id,
    });
    expect(recapped.title).toBe("帮我优化侧边栏渲染性能");
    expect(recapped.titleSource).toBe("auto");

    await invokeCmd("delete_session", { sessionId: created.id });
  });
});
