import { describe, expect, it, vi } from "vitest";
import type { AskUserQuestionItem, AskUserQuestionResponse } from "@marisa/shared";
import type { HostClient } from "../host-client.js";
import { Questions } from "../tools/ask-user-question.js";
import { buildQuestionnaireResponse } from "../tools/question-envelope.js";
import { scheduleTaskTool } from "../tools/schedule-task.js";
import { subagentTool } from "../tools/subagent.js";
import { todoTool } from "../tools/todo.js";
import { replayFromBranch, type TaskDetails } from "../tools/todo-state.js";
import { openParams } from "./fixtures.js";

function textOf(result: { content: Array<{ type: string; text?: string }> }) {
  expect(result.content[0]?.type).toBe("text");
  return result.content[0].text;
}

const question: AskUserQuestionItem = {
  question: "Color?", header: "Color", options: [{ label: "Red", description: "A" }, { label: "Blue", description: "B" }],
};
const option = (label: string) => ({ label, description: "choice" });
const context = { sessionId: "s", rootSessionId: "root", nodeHost: "local", cwd: "/work" };
function ask(questions: AskUserQuestionItem[], call = vi.fn(), signal?: AbortSignal) {
  return new Questions().tool({ call } as unknown as HostClient, context, () => 1)
    .execute("tc", { questions }, signal, undefined, {} as never);
}
describe("ask_user_question", () => {
  it.each<[AskUserQuestionItem[], string]>([
    [[], "no_questions"], [Array(5).fill(question), "too_many_questions"],
    [[question, { ...question }], "duplicate_question"],
    [[{ ...question, options: [] }], "empty_options"], [[{ ...question, options: Array(5).fill(option("X")) }], "empty_options"],
    ...["Other", "Type something.", "Next"].map((label): [AskUserQuestionItem[], string] =>
      [[{ ...question, options: [option("X"), option("X"), option(label)] }], "reserved_label"]),
    [[{ ...question, options: [option("x\ry"), option("x\r\ny")] }], "duplicate_option_label"],
  ])("returns in-band validation errors", async (questions, error) => {
    const host = vi.fn();
    const r = await ask(questions, host);
    expect(host).not.toHaveBeenCalled();
    expect(r.details).toEqual({ cancelled: true, answers: [], error });
    expect(textOf(r)).toMatch(/^Error: /);
  });

  it("normalizes display text before dispatch and awaits the separate resolution", async () => {
    const session = new Questions();
    const call = vi.fn().mockImplementation(() => new Promise(() => {}));
    const tool = session.tool({ call } as unknown as HostClient, context, () => 1);
    const q = { question: "a\rb", header: "a\r\nb", options: [option("1"), { label: "2", description: "x\ry", preview: "a\r\nb" }] };
    const result = tool.execute("tc", { questions: [q] }, undefined, undefined, {} as never);
    const [method, { request }] = call.mock.calls[0];
    expect(method).toBe("host.question.request");
    expect(request).toMatchObject({ ...context, toolCallId: "tc", questions: [{ question: "a\nb", header: "a\nb", options: [option("1"), { label: "2", description: "x\ny", preview: "a\nb" }] }] });
    expect(session.resolve({ requestId: request.id, cancelled: true, answers: [] })).toBe(true);
    expect(textOf(await result)).toBe("User declined to answer questions");
    expect(session.resolve({ requestId: request.id, cancelled: true, answers: [] })).toBe(false);
  });

  it("declines interrupted waits", async () => {
    const controller = new AbortController();
    const call = vi.fn((_m, _p, signal: AbortSignal) => new Promise((_r, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    }));
    const pending = ask([question], call, controller.signal);
    controller.abort();
    expect((await pending).details).toEqual({ answers: [], cancelled: true });
  });

  it("formats multi, custom, preview, notes, partial, global-only and empty submissions", () => {
    const params = { questions: ["A", "B", "C", "D"].map(q => ({ ...question, question: q })) };
    const answers: AskUserQuestionResponse["answers"] = [
      { questionIndex: 0, question: "A", kind: "option", answer: "Red", preview: "markdown", notes: "note" },
      { questionIndex: 1, question: "B", kind: "multi", selected: ["Red", "Blue"], answer: "green" },
      { questionIndex: 2, question: "C", kind: "custom", answer: "later" },
    ];
    const r = buildQuestionnaireResponse({ answers, cancelled: false, globalNote: "ok" }, params);
    expect(textOf(r)).toBe('User has answered your questions: "A"="Red". selected preview: markdown. user notes: note. "B"="Red, Blue, green". "C"="later". unanswered: "D". global note: ok. You can now continue with the user\'s answers in mind.');
    expect(r.details.unanswered).toEqual([3]);
    expect(buildQuestionnaireResponse({ answers: [], cancelled: false, globalNote: "ok" }, params).content[0].text).toContain("global note: ok.");
    for (const cancelled of [true, false])
      expect(buildQuestionnaireResponse({ answers: [], cancelled }, params).content[0].text).toBe("User declined to answer questions");
  });
});

describe("todo", () => {
  function setup() {
    const writes: TaskDetails[] = [];
    const tool = todoTool({ tasks: [], nextId: 1 }, details => writes.push(details as TaskDetails));
    return { writes, run: (args: Parameters<typeof tool.execute>[1]) => tool.execute("tc", args, undefined, undefined, {} as never) };
  }
  it("atomically validates batches and preserves IDs on error", async () => {
    const { run, writes } = setup();
    for (const args of [
      { tasks: [], subject: "also" }, { tasks: [] }, { tasks: [{ subject: "X" }], owner: "top" },
      { tasks: [{ subject: "first" }, { subject: "second", blockedBy: [1] }] },
      { tasks: [{ subject: "first" }, { subject: " " }] },
    ]) {
      const r = await run({ action: "create", ...args });
      expect(textOf(r)).toBe("Error: " + r.details.error);
      expect(r.details).toMatchObject({ nextId: 1, tasks: [] });
    }
    expect(writes).toHaveLength(0);
    const r = await run({ action: "create", tasks: [{ subject: "A" }, { subject: "B" }] });
    expect(textOf(r)).toBe("Created #1: A (pending)\nCreated #2: B (pending)");
    expect(writes).toEqual([r.details]);
  });
  it("merges dependencies and metadata, checks cycles and tombstones, and derives reverse edges", async () => {
    const { run } = setup();
    await run({ action: "create", tasks: [{ subject: "A", metadata: { old: true, keep: 3 } }, { subject: "B" }, { subject: "C" }] });
    await run({ action: "update", id: 1, addBlockedBy: [2] });
    const r = await run({ action: "update", id: 1, removeBlockedBy: [2], addBlockedBy: [3], metadata: { old: null, new: 4 } });
    expect(r.details.tasks[0]).toMatchObject({ blockedBy: [3], metadata: { keep: 3, new: 4 } });
    expect(textOf(await run({ action: "get", id: 3 }))).toContain("blocks: #1");
    expect((await run({ action: "update", id: 3, addBlockedBy: [1] })).details.error).toContain("cycle");
    expect((await run({ action: "update", id: 1, addBlockedBy: [1] })).details.error).toContain("itself");
    expect((await run({ action: "update", id: 1, addBlockedBy: [7] })).details.error).toContain("not found");
    await run({ action: "delete", id: 2 });
    expect((await run({ action: "update", id: 1, addBlockedBy: [2] })).details.error).toContain("deleted");
    expect((await run({ action: "create", subject: "D", blockedBy: [2] })).details.error).toContain("deleted");
    expect(textOf(await run({ action: "list", status: "deleted" }))).toBe("No tasks");
    expect(textOf(await run({ action: "list", status: "deleted", includeDeleted: true }))).toBe("[deleted] #2 B");
    expect((await run({ action: "clear" })).details).toMatchObject({ nextId: 1, tasks: [] });
  });
  const statuses = ["pending", "in_progress", "completed", "deleted"] as const;
  it.each(statuses)("enforces transitions out of %s and only persists changes", async from => {
    for (const to of statuses) {
      const { run, writes } = setup();
      await run({ action: "create", subject: "Test" });
      await run({ action: "update", id: 1, status: from });
      const before = writes.length;
      const r = await run({ action: "update", id: 1, status: to });
      const valid = from === to || from === "pending" || from === "in_progress" || (from === "completed" && to === "deleted");
      expect(!r.details.error).toBe(valid);
      expect(writes.length - before).toBe(Number(valid && from !== to));
      expect((await run({ action: "update", id: 1 })).details.error).toContain("mutable field");
    }
  });

  it("replays the last valid custom snapshot before legacy toolResult snapshots", () => {
    const snapshot = (nextId: number) => ({ nextId, tasks: [{ id: 1, subject: "A", status: "completed" }] });
    const msg = (n: number) => ({ type: "message", message: { role: "toolResult", toolName: "todo", details: snapshot(n) } });
    const custom = (data: object) => ({ type: "custom", customType: "rpiv-todo-state", data });
    expect(replayFromBranch([msg(2), msg(3)])).toEqual(snapshot(3));
    expect(replayFromBranch([custom(snapshot(4)), custom(snapshot(5)), custom({ tasks: [null], nextId: 7 }), msg(9)])).toEqual(snapshot(5));
  });
});

it.each(["project", "folder", "subagent"] as const)("routes subagent actions in %s scope", async scope => {
  const call = vi.fn(async () => ({}));
  const t = subagentTool({ call } as unknown as HostClient, openParams(scope).session);
  const run = (args: object) => t.execute("tc", args, undefined, undefined, {} as never);
  expect(t.executionMode).toBe("parallel");
  for (const action of ["create","resume","pause","read","steer","list","members"]) {
    await run({ action, folderIdOrAlias: "f", subSessionId: "child", model: "chosen", prompt: "test", wait: true });
    expect(call).toHaveBeenLastCalledWith("host.subagent." + action, expect.objectContaining({ parentSessionId: "s", projectId: "p" }), undefined);
  }
  await run({ action: "message", to: "parent", prompt: "done" });
  expect(call).toHaveBeenLastCalledWith("host.subagent.message", { parentSessionId: "s", projectId: "p", to: "parent", prompt: "done" }, undefined);
  const parent = { parentSessionId: "s", projectId: "p" };
  await run({ action: "subscribe", source: "other", events: ["completed", "failed"] });
  expect(call).toHaveBeenLastCalledWith("host.subagent.subscribe", { ...parent, source: "other", events: ["completed", "failed"], once: true }, undefined);
  await run({ action: "subscriptions" });
  expect(call).toHaveBeenLastCalledWith("host.subagent.subscriptions", parent, undefined);
  await run({ action: "unsubscribe", subscriptionId: "hook" });
  expect(call).toHaveBeenLastCalledWith("host.subagent.unsubscribe", { ...parent, subscriptionId: "hook" }, undefined);
  await run({ action: "emit", event: "custom.ready", prompt: "ready" });
  expect(call).toHaveBeenLastCalledWith("host.subagent.emit", { ...parent, event: "custom.ready", prompt: "ready" }, undefined);
  await expect(run({ action: "emit", event: "completed", prompt: "fake" })).rejects.toThrow("custom");
  await expect(run({ action: "subscribe", source: "other" })).rejects.toThrow("events");
  if (scope === "project") await expect(run({ action: "create", prompt: "go" })).rejects.toThrow("folder");
  else await run({ action: "create", prompt: "go" });
  await expect(run({ action: "pause" })).rejects.toThrow("subSessionId");
});

it.each(["project", "folder", "subagent"] as const)("routes and validates schedule_task actions in %s scope", async scope => {
  const call = vi.fn(async () => ({ ok: true }));
  const t = scheduleTaskTool({ call } as unknown as HostClient, openParams(scope).session);
  const run = (args: object) => t.execute("tc", args, undefined, undefined, {} as never);
  expect(t.parameters.additionalProperties).toBe(false);

  await run({ action: "create", message: "  check deployment  ", delaySeconds: 120 });
  expect(call).toHaveBeenLastCalledWith("host.schedule.create", {
    projectId: "p", sessionId: "s", message: "check deployment", delaySeconds: 120,
  }, undefined);

  await run({ action: "create", message: "daily", cron: "0 9 * * *" });
  expect(call).toHaveBeenLastCalledWith(
    "host.schedule.create",
    { projectId: "p", sessionId: "s", message: "daily", cron: "0 9 * * *" },
    undefined
  );
  await expect(
    run({ action: "create", message: "x", cron: "0 9 * * *", delaySeconds: 2 })
  ).rejects.toThrow("alone");
  await run({ action: "create", message: "evening check", runAt: " 2026-12-08T21:00:00+08:00 " });
  expect(call).toHaveBeenLastCalledWith("host.schedule.create", {
    projectId: "p", sessionId: "s", message: "evening check", runAt: "2026-12-08T21:00:00+08:00",
  }, undefined);

  await run({ action: "list" });
  expect(call).toHaveBeenLastCalledWith("host.schedule.list", {
    projectId: "p", sessionId: "s", includeCompleted: false,
  }, undefined);

  await run({ action: "list", includeCompleted: true });
  expect(call).toHaveBeenLastCalledWith("host.schedule.list", {
    projectId: "p", sessionId: "s", includeCompleted: true,
  }, undefined);

  for (const action of ["pause", "resume"] as const) {
    await run({ action, taskId: "task-1" });
    expect(call).toHaveBeenLastCalledWith(
      "host.schedule." + action,
      { projectId: "p", sessionId: "s", taskId: "task-1" },
      undefined
    );
  }
  await run({ action: "cancel", taskId: "  task-1  " });
  expect(call).toHaveBeenLastCalledWith("host.schedule.cancel", {
    projectId: "p", sessionId: "s", taskId: "task-1",
  }, undefined);

  await expect(run({ action: "create", message: "   ", delaySeconds: 10 })).rejects.toThrow("non-empty message");
  await expect(run({ action: "create", message: "x" })).rejects.toThrow("exactly one");
  await expect(run({ action: "create", message: "x", delaySeconds: 10, runAt: "2026-12-08T21:00:00Z" })).rejects.toThrow("exactly one");
  await expect(run({ action: "create", message: "x", runAt: "   " })).rejects.toThrow("blank");
  await expect(run({ action: "create", message: "x", delaySeconds: 0 })).rejects.toThrow("delaySeconds");
  await expect(run({ action: "create", message: "x", delaySeconds: 1.5 })).rejects.toThrow("delaySeconds");
  await expect(run({ action: "cancel", taskId: "  " })).rejects.toThrow("taskId");
});
