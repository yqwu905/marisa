import { it, expect, vi } from "vitest";
import type { HostClient } from "../host-client.js";
import { marisaTools, registerTools } from "../tools/index.js";
import { orientation } from "../prompt.js";
import { openParams } from "./fixtures.js";

it("routes every tool through its typed host callback and supplies session-owned IDs", async () => {
  const session = openParams("project").session;
  const call = vi.fn(async () => ({ reply: true }));
  const tools = marisaTools({ call } as unknown as HostClient, session);
  const project = { projectId: "p" }, owner = { ...project, sessionId: "s" }, parent = { ...project, parentSessionId: "s" };
  const fields = { parentTaskId: "t1", blockedBy: ["t2"], folderIds: ["f"] };
  const note = { author: "agent", sessionId: "s", content: "progress" };
  const cases: [string, object, string, object][] = [
    ["server_list", {}, "server.list", project], ["server_get", { serverIdOrName: "server" }, "server.get", project],
    ["project_get", {}, "project.get", project], ["folder_list", {}, "folder.list", project],
    ["folder_get", { folderIdOrAlias: "source" }, "folder.get", project],
    ["task_list", { status: "blocked", parentTaskId: null }, "task.list", project],
    ["task_get", { taskIdOrKey: "t1" }, "task.get", project], ["task_create", { ...fields, title: "t" }, "task.create", owner],
    ["task_update", { taskIdOrKey: "t", appendNote: "progress", status: "done" }, "task.update",
      { ...owner, taskIdOrKey: "t", patch: { status: "done", appendNote: note } }],
    ["memory_list", {}, "memory.list", project], ["memory_read", { path: "MEMORY.md" }, "memory.read", project],
    ["memory_write", { path: "x", content: "y" }, "memory.write", project],
    ["memory_edit", { path: "x", oldText: "a", newText: "b" }, "memory.edit", project],
    ["folder_delegate", { folderIdOrAlias: "f", prompt: "build", subSessionId: "s2" }, "subagent.delegate", parent],
    ["folder_subsession_read", { subSessionId: "s2", maxMessages: 2 }, "subagent.read", parent],
  ];
  const registerTool = vi.fn();
  registerTools({ registerTool } as never, tools);
  expect(registerTool.mock.calls.map(([tool]) => tool.name).sort()).toEqual(cases.map(c => c[0]).sort());
  for (const [name, args, method, expected] of cases) {
    const tool = tools.find(t => t.name === name)!;
    expect(tool.parameters.additionalProperties).toBe(false);
    expect((await tool.execute("tc", { ...args, unknown: "discard", sessionId: "wrong", projectId: "wrong" }, undefined, undefined, {} as never)).details).toEqual({ reply: true });
    expect(call).toHaveBeenLastCalledWith("host." + method, name === "task_update" ? expected : { ...args, ...expected }, undefined);
  }
  expect(tools.find(t => t.name === "folder_delegate")?.executionMode).toBe("parallel");
  for (const scope of ["folder", "subagent"] as const) {
    expect(marisaTools({} as HostClient, openParams(scope).session).map(t => t.name)).toEqual(cases.slice(0, 13).map(c => c[0]));
  }
});

it("orients every role with linked task, folder info and at most 200 memory lines", () => {
  for (const [scope, role] of [["project", "Project Coordinator"], ["folder", "Folder Agent [source]"], ["subagent", "Folder Subagent [source]"]] as const) {
    const { context } = openParams(scope);
    context.linkedTask = { key: "T-7", title: "Build API", status: "in_progress", description: "Use SDK" } as typeof context.linkedTask & object;
    context.memoryIndexContent = Array.from({ length: 230 }, (_, i) => "line-" + (i + 1)).join("\n");
    const prompt = orientation(scope, context);
    expect(prompt).toContain(role);
    expect(prompt).toContain("T-7 [in_progress] Build API");
    expect(prompt).toContain("| source | ssh-1 | " + process.cwd());
    expect(prompt).toMatch(/line-200$/);
  }
});
