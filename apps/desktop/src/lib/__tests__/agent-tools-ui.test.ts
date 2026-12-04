import { describe, expect, it } from "vitest";
import type {
  AgentSessionRecord,
  AskUserQuestionRequest,
  TodoItem,
} from "@marisa/shared";
import {
  buildAnswersPayload,
  type QuestionDraft,
} from "../../components/AskUserQuestionCard";
import { computeCompactTodoView } from "../../components/TodoDock";
import {
  beginPendingSnapshot,
  captureStatusSeq,
  collectCascadeSessionIds,
  collectFolderSeedSessionIds,
  collectProjectSeedSessionIds,
  createPendingReconcileTracker,
  createSessionStatusTracker,
  pruneSessionList,
  pruneSubagentsByParent,
  reconcilePendingSnapshot,
  reconcileSessionSnapshot,
  recordPendingArrived,
  recordPendingResolved,
  recordPendingSessionsEvicted,
  recordSessionsDeleted,
  recordSessionStatusEvent,
  shouldApplySessionCommandResult,
} from "../../state/storeReconcile";
import { invokeCmd } from "../tauri";

describe("AskUserQuestionCard payload builder", () => {
  const sampleRequest: AskUserQuestionRequest = {
    id: "q-1",
    sessionId: "sub-1",
    rootSessionId: "root-1",
    toolCallId: "tc-1",
    cwd: "/tmp/repo",
    nodeHost: "local",
    questions: [
      {
        header: "Mode",
        question: "Which execution mode?",
        options: [
          {
            label: "Async (Recommended)",
            description: "Run in background",
            preview: "mode: async",
          },
          { label: "Sync", description: "Wait inline" },
        ],
      },
      {
        header: "Targets",
        question: "Which UI targets?",
        multiSelect: true,
        options: [
          { label: "Dock", description: "Above composer" },
          { label: "Stream", description: "Inline pill" },
        ],
      },
      {
        header: "Notes",
        question: "Any preference?",
        options: [
          { label: "A", description: "Option A" },
          { label: "B", description: "Option B" },
        ],
      },
    ],
    createdAt: "2026-12-04T00:00:00Z",
  };

  it("serializes option preview, multi-select + custom text, notes, globalNote, and unanswered", () => {
    const drafts: QuestionDraft[] = [
      { optionIndex: 0, selectedIndexes: [], customText: "", note: "prefer fast" },
      { optionIndex: null, selectedIndexes: [0, 1], customText: "plus mini bar", note: "" },
      { optionIndex: null, selectedIndexes: [], customText: "", note: "" },
    ];
    const res = buildAnswersPayload(sampleRequest, drafts, "ship carefully");
    expect(res).toEqual({
      requestId: "q-1",
      cancelled: false,
      globalNote: "ship carefully",
      unanswered: [2],
      answers: [
        {
          questionIndex: 0,
          question: "Which execution mode?",
          kind: "option",
          answer: "Async (Recommended)",
          notes: "prefer fast",
          preview: "mode: async",
        },
        {
          questionIndex: 1,
          question: "Which UI targets?",
          kind: "multi",
          answer: "plus mini bar",
          selected: ["Dock", "Stream"],
        },
      ],
    });
  });

  it("treats custom single-select input as custom answer without preview", () => {
    const drafts: QuestionDraft[] = [
      { optionIndex: null, selectedIndexes: [], customText: "Hybrid mode", note: "" },
      { optionIndex: null, selectedIndexes: [0], customText: "", note: "" },
      { optionIndex: 1, selectedIndexes: [], customText: "", note: "" },
    ];
    const res = buildAnswersPayload(sampleRequest, drafts, "");
    expect(res.unanswered).toBeUndefined();
    expect(res.globalNote).toBeUndefined();
    expect(res.answers[0]).toEqual({
      questionIndex: 0,
      question: "Which execution mode?",
      kind: "custom",
      answer: "Hybrid mode",
    });
  });
});

describe("TodoDock overflow budgeting", () => {
  const makeTask = (id: number, status: TodoItem["status"]): TodoItem => ({
    id,
    subject: `Task #${id}`,
    status,
  });

  it("drops newest completed tasks first before hiding unfinished tasks", () => {
    const tasks: TodoItem[] = [
      makeTask(1, "completed"),
      makeTask(2, "completed"),
      makeTask(3, "completed"),
      makeTask(4, "in_progress"),
      makeTask(5, "pending"),
      makeTask(6, "pending"),
    ];
    const compact = computeCompactTodoView(tasks, false, 5);
    // budget 5 -> 4 visible rows + 1 summary row; 3 unfinished kept + 1 oldest completed (#1)
    expect(compact.displayTasks.map((t) => t.id)).toEqual([1, 4, 5, 6]);
    expect(compact.overflowHiddenCompleted).toBe(2);
    expect(compact.overflowHiddenPending).toBe(0);
  });

  it("truncates pending tail when unfinished tasks exceed budget", () => {
    const tasks: TodoItem[] = [
      makeTask(1, "completed"),
      makeTask(2, "in_progress"),
      makeTask(3, "pending"),
      makeTask(4, "pending"),
      makeTask(5, "pending"),
      makeTask(6, "pending"),
    ];
    const compact = computeCompactTodoView(tasks, false, 4);
    expect(compact.displayTasks.map((t) => t.id)).toEqual([2, 3, 4]);
    expect(compact.overflowHiddenCompleted).toBe(1);
    expect(compact.overflowHiddenPending).toBe(2);
  });
});

describe("Tauri preview fallback commands for new tools", () => {
  it("supports question, todo, and subagent pause/resume/steer commands", async () => {
    expect(await invokeCmd("list_pending_questions", {})).toEqual([]);
    expect(
      await invokeCmd("respond_question", {
        response: { requestId: "missing", answers: [], cancelled: true },
      })
    ).toBe(true);
    expect(await invokeCmd("get_session_todos", { sessionId: "none" })).toEqual({
      tasks: [],
      nextId: 1,
    });

    const session = await invokeCmd("create_session", {
      input: { projectId: "proj-demo", scope: "project", title: "Sub test" },
    });
    const paused = await invokeCmd("pause_subagent", { sessionId: session.id });
    expect(paused.status).toBe("paused");
    const resumed = await invokeCmd("resume_subagent", {
      sessionId: session.id,
      model: "openai/gpt-5",
      prompt: "continue",
    });
    expect(resumed.status).toBe("running");
    expect(resumed.model).toBe("openai/gpt-5");
    expect(
      await invokeCmd("steer_subagent", { sessionId: session.id, text: "adjust" })
    ).toBe(true);
    await invokeCmd("delete_session", { sessionId: session.id });
  });
});

function makeSession(
  id: string,
  overrides: Partial<AgentSessionRecord> = {}
): AgentSessionRecord {
  return {
    id,
    projectId: "proj-1",
    folderId: "fld-a",
    scope: "subagent",
    parentSessionId: null,
    linkedTaskId: null,
    title: id,
    nodeHost: "local",
    model: null,
    thinkingLevel: null,
    approvalMode: "ask",
    status: "idle",
    createdAt: "2026-12-04T00:00:00Z",
    updatedAt: "2026-12-04T00:00:00Z",
    ...overrides,
  };
}

describe("Store cascade eviction across cross-folder subagent trees", () => {
  it("evicts cross-folder descendants when a folder is removed", () => {
    const root = makeSession("root-1", { scope: "folder", folderId: "fld-a" });
    const childB = makeSession("sub-b", {
      folderId: "fld-b",
      parentSessionId: "root-1",
    });
    const grandchildC = makeSession("sub-c", {
      folderId: "fld-c",
      parentSessionId: "sub-b",
    });
    const greatGrandchildA = makeSession("sub-a2", {
      folderId: "fld-a",
      parentSessionId: "sub-c",
    });
    const siblingC = makeSession("sib-c", {
      folderId: "fld-c",
      parentSessionId: "root-1",
    });

    const subagentsByParent = {
      "root-1": [{ subSession: childB }, { subSession: siblingC }],
      "sub-b": [{ subSession: grandchildC }],
      "sub-c": [{ subSession: greatGrandchildA }],
    };

    const sources = {
      sessions: [root, childB, siblingC],
      sessionsByProject: { "proj-1": [root, childB, grandchildC, siblingC] },
      subagentsByParent,
    };

    const seeds = collectFolderSeedSessionIds("fld-b", sources);
    expect([...seeds]).toEqual(["sub-b"]);

    const deleted = collectCascadeSessionIds(seeds, sources);
    expect([...deleted].sort()).toEqual(["sub-a2", "sub-b", "sub-c"]);

    const prunedSubagents = pruneSubagentsByParent(subagentsByParent, deleted);
    expect(Object.keys(prunedSubagents)).toEqual(["root-1"]);
    expect(prunedSubagents["root-1"].map((x) => x.subSession.id)).toEqual(["sib-c"]);

    const prunedSessions = pruneSessionList(
      [root, childB, grandchildC, greatGrandchildA, siblingC],
      deleted
    );
    expect(prunedSessions.map((s) => s.id)).toEqual(["root-1", "sib-c"]);
  });

  it("collects all project sessions including nested subagents for project deletion", () => {
    const root = makeSession("root-p2", {
      projectId: "proj-2",
      scope: "project",
      folderId: null,
    });
    const nestedOnlyInMap = makeSession("sub-p2", {
      projectId: "proj-2",
      parentSessionId: "root-p2",
    });
    const otherProj = makeSession("root-p1", {
      projectId: "proj-1",
      scope: "project",
      folderId: null,
    });

    const sources = {
      sessions: [otherProj],
      sessionsByProject: { "proj-1": [otherProj], "proj-2": [root] },
      subagentsByParent: { "root-p2": [{ subSession: nestedOnlyInMap }] },
    };

    const seeds = collectProjectSeedSessionIds("proj-2", sources);
    const deleted = collectCascadeSessionIds(seeds, sources);
    expect([...deleted].sort()).toEqual(["root-p2", "sub-p2"]);
  });
});

describe("Pending request snapshot vs live stream reconciliation", () => {
  const makePending = (id: string, sessionId = "s1", rootSessionId = "r1") => ({
    id,
    sessionId,
    rootSessionId,
  });

  it("preserves live arrivals during refreshAll and drops live resolutions/evictions", () => {
    const tracker = createPendingReconcileTracker();

    // Q0 arrived earlier before refreshAll, no longer pending on backend
    const q0 = makePending("q-old");
    expect(recordPendingArrived(tracker, q0)).toBe(true);

    // Start refreshAll snapshot
    const startSeq = beginPendingSnapshot(tracker);

    // While refreshAll is in flight:
    // - Q1 (present in backend snapshot) gets resolved live
    const q1 = makePending("q-resolved-in-flight");
    recordPendingResolved(tracker, q1.id);
    // - Duplicate arrival of already-resolved Q1 on another channel is ignored
    expect(recordPendingArrived(tracker, q1)).toBe(false);
    // - Q2 arrives live while refreshAll is in flight (not in snapshot)
    const q2 = makePending("q-live-new");
    expect(recordPendingArrived(tracker, q2)).toBe(true);
    // - Session s-dead is deleted while refreshAll is in flight
    recordPendingSessionsEvicted(tracker, ["s-dead"]);

    const q3Keep = makePending("q-snap-keep", "s-live", "r-live");
    const q4Evicted = makePending("q-snap-dead", "s-dead", "r-live");

    const prev = [q0, q2];
    const snapshot = [q1, q3Keep, q4Evicted];

    const reconciled = reconcilePendingSnapshot(tracker, prev, snapshot, startSeq);
    expect(reconciled.map((q) => q.id)).toEqual(["q-snap-keep", "q-live-new"]);
  });
});

describe("Session command result vs live stream ordering", () => {
  it("skips stale command response when a newer stream event arrived in flight", () => {
    const tracker = createSessionStatusTracker();
    const startSeq = captureStatusSeq(tracker);
    expect(shouldApplySessionCommandResult(tracker, "sub-1", startSeq)).toBe(true);

    // Stream delivers completion while resume/pause IPC is still resolving
    recordSessionStatusEvent(tracker, "sub-1");
    expect(shouldApplySessionCommandResult(tracker, "sub-1", startSeq)).toBe(false);

    // Unrelated session is unaffected
    expect(shouldApplySessionCommandResult(tracker, "sub-2", startSeq)).toBe(true);

    // Deleted session is never resurrected by a late command response
    const beforeDelete = captureStatusSeq(tracker);
    recordSessionsDeleted(tracker, ["sub-2"]);
    expect(shouldApplySessionCommandResult(tracker, "sub-2", beforeDelete)).toBe(false);
  });

  it("preserves newer live status and newly spawned sessions during project refresh", () => {
    const tracker = createSessionStatusTracker();
    const startSeq = captureStatusSeq(tracker);

    // While list_sessions is in flight:
    // - sub-1 finishes -> status becomes idle
    recordSessionStatusEvent(tracker, "sub-1");
    // - sub-new spawns
    recordSessionStatusEvent(tracker, "sub-new");
    // - sub-del is deleted
    recordSessionsDeleted(tracker, ["sub-del"]);

    const prev = [
      makeSession("sub-1", { status: "idle" }),
      makeSession("sub-new", { status: "starting" }),
    ];
    const snapshot = [
      makeSession("sub-1", { status: "running" }),
      makeSession("sub-del", { status: "idle" }),
      makeSession("sub-unchanged", { status: "paused" }),
    ];

    const merged = reconcileSessionSnapshot(tracker, prev, snapshot, "proj-1", startSeq);
    expect(merged.map((s) => [s.id, s.status])).toEqual([
      ["sub-new", "starting"],
      ["sub-1", "idle"],
      ["sub-unchanged", "paused"],
    ]);
  });
});
