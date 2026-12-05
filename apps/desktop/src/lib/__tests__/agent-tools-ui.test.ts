import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  AgentSessionRecord,
  ApprovalRequest,
  AskUserQuestionRequest,
  TodoItem,
} from "@marisa/shared";
import {
  AskUserQuestionCard,
  AskUserQuestionResultCard,
  buildAnswersPayload,
  type QuestionDraft,
} from "../../components/AskUserQuestionCard";
import { ApprovalCard } from "../../components/ApprovalCard";
import { ServerBashToolCard } from "../../components/ServerBashToolCard";
import { SubagentToolCallPill } from "../../components/SubagentCard";
import { computeCompactTodoView, TodoToolCallPill } from "../../components/TodoDock";
import {
  beginPendingSnapshot,
  beginSessionSnapshot,
  captureStatusSeq,
  collectCascadeSessionIds,
  collectFolderSeedSessionIds,
  collectProjectSeedSessionIds,
  createCommitBoundReleaseQueue,
  createInFlightEpochGuard,
  createKeyedSerialQueue,
  createPendingReconcileTracker,
  createSessionStatusTracker,
  endPendingSnapshot,
  endSessionSnapshot,
  pruneSessionList,
  pruneSubagentsByParent,
  reconcileFolderSnapshot,
  reconcilePendingSnapshot,
  reconcileProjectSnapshot,
  reconcileSessionSnapshot,
  reconcileSubagentsByParentSnapshot,
  recordPendingArrived,
  recordPendingResolved,
  recordPendingSessionsEvicted,
  recordSessionConfigEvent,
  recordSessionsDeleted,
  recordSessionStatusEvent,
  shouldApplySessionCommandResult,
  shouldApplySessionConfigResult,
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
    const delRes = await invokeCmd("delete_session", { sessionId: session.id });
    expect(delRes).toEqual({
      deleted: true,
      deletedSessionIds: [session.id],
    });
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
    const snap = beginPendingSnapshot(tracker);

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

    const reconciled = reconcilePendingSnapshot(tracker, prev, snapshot, snap.startSeq);
    expect(reconciled.map((q) => q.id)).toEqual(["q-snap-keep", "q-live-new"]);
    endPendingSnapshot(tracker, snap.token);
  });

  it("retains >1000 evicted session markers until older pending snapshots finish", () => {
    const tracker = createPendingReconcileTracker();
    const snap = beginPendingSnapshot(tracker);

    const bulkSessionIds = Array.from({ length: 1400 }, (_, i) => `bulk-s-${i}`);
    recordPendingSessionsEvicted(tracker, bulkSessionIds);

    const snapshot = [
      makePending("q-first", "bulk-s-0", "bulk-s-0"),
      makePending("q-last", "bulk-s-1399", "bulk-s-1399"),
      makePending("q-surviving", "alive-s", "alive-s"),
    ];
    const reconciled = reconcilePendingSnapshot(tracker, [], snapshot, snap.startSeq);
    expect(reconciled.map((q) => q.id)).toEqual(["q-surviving"]);

    endPendingSnapshot(tracker, snap.token);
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

  it("preserves newer live status, config changes, and newly spawned sessions during project refresh", () => {
    const tracker = createSessionStatusTracker();
    const snap = beginSessionSnapshot(tracker);

    // While list_sessions is in flight:
    // - sub-1 finishes -> status becomes idle
    recordSessionStatusEvent(tracker, "sub-1");
    // - sub-cfg changes model, thinkingLevel, and approvalMode
    recordSessionConfigEvent(tracker, "sub-cfg");
    // - sub-new spawns
    recordSessionStatusEvent(tracker, "sub-new", true);
    // - sub-del is deleted
    recordSessionsDeleted(tracker, ["sub-del"]);

    const prev = [
      makeSession("sub-1", { status: "idle" }),
      makeSession("sub-cfg", {
        status: "idle",
        model: "openai/gpt-5",
        thinkingLevel: "high",
        approvalMode: "auto",
      }),
      makeSession("sub-new", { status: "starting" }),
    ];
    const snapshot = [
      makeSession("sub-1", { status: "running" }),
      makeSession("sub-cfg", {
        status: "idle",
        model: "anthropic/claude-sonnet-4-5",
        thinkingLevel: "low",
        approvalMode: "ask",
      }),
      makeSession("sub-del", { status: "idle" }),
      makeSession("sub-unchanged", { status: "paused" }),
    ];

    const merged = reconcileSessionSnapshot(
      tracker,
      prev,
      snapshot,
      "proj-1",
      snap.startSeq
    );
    expect(merged.map((s) => [s.id, s.status, s.model, s.thinkingLevel, s.approvalMode])).toEqual([
      ["sub-new", "starting", null, null, "ask"],
      ["sub-1", "idle", null, null, "ask"],
      ["sub-cfg", "idle", "openai/gpt-5", "high", "auto"],
      ["sub-unchanged", "paused", null, null, "ask"],
    ]);

    // Older concurrent config change does not overwrite newer config change
    expect(shouldApplySessionConfigResult(tracker, "sub-cfg", snap.startSeq)).toBe(false);
    endSessionSnapshot(tracker, snap.token);
  });

  it("blocks late snapshots from restoring unseen deleted descendants or >1000 bulk deletions", () => {
    const tracker = createSessionStatusTracker();
    const snap = beginSessionSnapshot(tracker);

    // Bulk delete >1000 sessions + remove folder fld-b (even with an unseen descendant in fld-c)
    const bulkIds = Array.from({ length: 1300 }, (_, i) => `bulk-${i}`);
    recordSessionsDeleted(tracker, [...bulkIds, "deleted-b", "unseen-c"], {
      folderId: "fld-b",
    });

    const staleSnapshot = [
      makeSession("bulk-0", { folderId: "fld-a" }),
      makeSession("bulk-1299", { folderId: "fld-a" }),
      makeSession("deleted-b", { folderId: "fld-b", parentSessionId: "root-1" }),
      makeSession("unseen-c", { folderId: "fld-c", parentSessionId: "deleted-b" }),
      makeSession("unseen-grandchild-d", {
        folderId: "fld-a",
        parentSessionId: "unseen-c",
      }),
      makeSession("unseen-in-deleted-folder", {
        folderId: "fld-b",
        parentSessionId: "root-1",
      }),
      makeSession("root-1", { scope: "folder", folderId: "fld-a" }),
      makeSession("survivor-c", { folderId: "fld-c", parentSessionId: "root-1" }),
    ];

    const merged = reconcileSessionSnapshot(
      tracker,
      [],
      staleSnapshot,
      "proj-1",
      snap.startSeq
    );
    expect(merged.map((s) => s.id)).toEqual(["root-1", "survivor-c"]);

    const subMap = reconcileSubagentsByParentSnapshot(
      tracker,
      {},
      staleSnapshot,
      new Map([
        ["fld-a", "a"],
        ["fld-b", "b"],
        ["fld-c", "c"],
      ]),
      "proj-1",
      snap.startSeq,
      (st) => st === "running" || st === "starting",
      (subSession, folderAlias, completed) => ({
        subSession,
        folderAlias,
        prompt: subSession.title,
        completed,
      })
    );
    expect(Object.keys(subMap)).toEqual(["root-1"]);
    expect(subMap["root-1"].map((x) => x.subSession.id)).toEqual(["survivor-c"]);

    endSessionSnapshot(tracker, snap.token);
  });

  it("preserves updated subagent config in subagentsByParent across stale project refresh", () => {
    const tracker = createSessionStatusTracker();
    const snap = beginSessionSnapshot(tracker);

    const updatedSub = makeSession("sub-1", {
      parentSessionId: "root-1",
      model: "openai/gpt-5",
      thinkingLevel: "high",
      approvalMode: "auto",
      status: "paused",
    });
    recordSessionConfigEvent(tracker, "sub-1");

    const staleSnap = [
      makeSession("sub-1", {
        parentSessionId: "root-1",
        model: "anthropic/claude-sonnet-4-5",
        thinkingLevel: "low",
        approvalMode: "ask",
        status: "paused",
      }),
    ];

    const merged = reconcileSubagentsByParentSnapshot(
      tracker,
      {
        "root-1": [
          {
            subSession: updatedSub,
            folderAlias: "a",
            prompt: "work",
            completed: true,
          },
        ],
      },
      staleSnap,
      new Map([["fld-a", "a"]]),
      "proj-1",
      snap.startSeq,
      (st) => st === "running" || st === "starting",
      (subSession, folderAlias, completed) => ({
        subSession,
        folderAlias,
        prompt: subSession.title,
        completed,
      })
    );

    expect(merged["root-1"][0].subSession.model).toBe("openai/gpt-5");
    expect(merged["root-1"][0].subSession.thinkingLevel).toBe("high");
    expect(merged["root-1"][0].subSession.approvalMode).toBe("auto");
    endSessionSnapshot(tracker, snap.token);
  });
});

describe("AskUserQuestionCard ARIA tab semantics", () => {
  it("renders tablist, tab roles, aria-selected, roving tabIndex, and tabpanel", () => {
    const request: AskUserQuestionRequest = {
      id: "q-aria",
      sessionId: "s-1",
      rootSessionId: "s-1",
      toolCallId: "tc-aria",
      cwd: "/tmp/repo",
      nodeHost: "local",
      questions: [
        {
          header: "Scope",
          question: "Pick a scope",
          options: [
            { label: "One", description: "First" },
            { label: "Two", description: "Second" },
          ],
        },
        {
          header: "Mode",
          question: "Pick a mode",
          options: [
            { label: "Fast", description: "Quick" },
            { label: "Safe", description: "Thorough" },
          ],
        },
      ],
      createdAt: "2026-12-04T00:00:00Z",
    };

    const html = renderToStaticMarkup(
      React.createElement(AskUserQuestionCard, {
        request,
        onRespond: async () => {},
      })
    );

    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tab"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('aria-selected="false"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('tabindex="-1"');

    // Tablist is labelled by an existing heading ID
    const tablistLabelMatch = html.match(/role="tablist"[^>]*aria-labelledby="([^"]+)"/);
    expect(tablistLabelMatch).not.toBeNull();
    expect(html).toContain(`id="${tablistLabelMatch![1]}"`);

    // Every tab's aria-controls points to a mounted tabpanel; inactive panels are hidden
    const controlledIds = [...html.matchAll(/aria-controls="([^"]+)"/g)].map((m) => m[1]);
    expect(controlledIds).toHaveLength(3);
    for (const panelId of controlledIds) {
      expect(html).toContain(`id="${panelId}"`);
    }
    const hiddenPanelMatches = [...html.matchAll(/role="tabpanel"[^>]*hidden=""/g)];
    expect(hiddenPanelMatches).toHaveLength(2);
  });
});

describe("Commit-bound lease release, container filtering, serialized config, and bounded epoch guards", () => {
  it("does not release a newer snapshot lease when an earlier React commit runs", () => {
    const queue = createCommitBoundReleaseQueue();
    const released: string[] = [];

    queue.schedule(1, () => released.push("snap-1"));
    queue.schedule(2, () => released.push("snap-2"));

    // Earlier commit (gen=1) must not release gen=2's lease
    queue.drainCommitted(1);
    expect(released).toEqual(["snap-1"]);
    expect(queue.pendingCount()).toBe(1);

    // Matching commit (gen=2) releases gen=2
    queue.drainCommitted(2);
    expect(released).toEqual(["snap-1", "snap-2"]);
    expect(queue.pendingCount()).toBe(0);
  });

  it("filters deleted folders and projects out of late container snapshots", () => {
    const tracker = createSessionStatusTracker();
    const snap = beginSessionSnapshot(tracker);

    recordSessionsDeleted(tracker, [], { folderId: "fld-removed" });
    recordSessionsDeleted(tracker, [], { projectId: "proj-removed" });

    const folders = reconcileFolderSnapshot(tracker, [
      {
        id: "fld-removed",
        projectId: "proj-keep",
        alias: "gone",
        locationType: "local",
        sshServerId: null,
        path: "/tmp/gone",
        description: "",
        createdAt: "2026-12-04T00:00:00Z",
        updatedAt: "2026-12-04T00:00:00Z",
      },
      {
        id: "fld-in-removed-proj",
        projectId: "proj-removed",
        alias: "gone-proj",
        locationType: "local",
        sshServerId: null,
        path: "/tmp/gp",
        description: "",
        createdAt: "2026-12-04T00:00:00Z",
        updatedAt: "2026-12-04T00:00:00Z",
      },
      {
        id: "fld-keep",
        projectId: "proj-keep",
        alias: "keep",
        locationType: "local",
        sshServerId: null,
        path: "/tmp/keep",
        description: "",
        createdAt: "2026-12-04T00:00:00Z",
        updatedAt: "2026-12-04T00:00:00Z",
      },
    ]);
    expect(folders.map((f) => f.id)).toEqual(["fld-keep"]);

    const projects = reconcileProjectSnapshot(tracker, [
      {
        id: "proj-removed",
        name: "Gone",
        description: "",
        defaultModel: null,
        defaultApprovalMode: "ask",
        createdAt: "2026-12-04T00:00:00Z",
        updatedAt: "2026-12-04T00:00:00Z",
      },
      {
        id: "proj-keep",
        name: "Keep",
        description: "",
        defaultModel: null,
        defaultApprovalMode: "ask",
        createdAt: "2026-12-04T00:00:00Z",
        updatedAt: "2026-12-04T00:00:00Z",
      },
    ]);
    expect(projects.map((p) => p.id)).toEqual(["proj-keep"]);

    endSessionSnapshot(tracker, snap.token);
  });

  it("serializes overlapping config writes to both different fields and the same field", async () => {
    const tracker = createSessionStatusTracker();
    const queue = createKeyedSerialQueue();
    let backendRecord = makeSession("s-cfg", {
      model: "anthropic/claude-sonnet-4-5",
      thinkingLevel: "low",
      approvalMode: "ask",
    });
    let projected = { ...backendRecord };
    const order: string[] = [];

    const writeConfig = (
      label: string,
      delayMs: number,
      patch: Partial<Pick<AgentSessionRecord, "model" | "thinkingLevel" | "approvalMode">>
    ) =>
      queue.enqueue("s-cfg", async () => {
        const startSeq = captureStatusSeq(tracker);
        order.push(`start:${label}`);
        await new Promise((r) => setTimeout(r, delayMs));
        backendRecord = { ...backendRecord, ...patch };
        const updated = { ...backendRecord };
        expect(shouldApplySessionConfigResult(tracker, "s-cfg", startSeq)).toBe(true);
        recordSessionConfigEvent(tracker, "s-cfg");
        projected = updated;
        order.push(`end:${label}`);
      });

    // Overlapping writes: first slower write changes model, second changes approvalMode,
    // third overrides model again
    await Promise.all([
      writeConfig("model-1", 25, { model: "openai/gpt-5" }),
      writeConfig("approval", 5, { approvalMode: "auto" }),
      writeConfig("model-2", 5, { model: "google/gemini-2.5-pro", thinkingLevel: "high" }),
    ]);

    expect(order).toEqual([
      "start:model-1",
      "end:model-1",
      "start:approval",
      "end:approval",
      "start:model-2",
      "end:model-2",
    ]);
    expect(projected.model).toBe("google/gemini-2.5-pro");
    expect(projected.thinkingLevel).toBe("high");
    expect(projected.approvalMode).toBe("auto");
    expect(queue.size()).toBe(0);
  });

  it("retains in-flight epoch entries only while requests are active and leaks nothing on bulk eviction", () => {
    const guard = createInFlightEpochGuard();

    // Bulk eviction of 5000 never-loaded IDs allocates zero entries
    guard.invalidateMany(Array.from({ length: 5000 }, (_, i) => `idle-${i}`));
    expect(guard.size()).toBe(0);

    // Active load invalidated mid-flight is discarded and reclaimed on end()
    const start1 = guard.begin("s-1");
    expect(guard.size()).toBe(1);
    expect(guard.isCurrent("s-1", start1)).toBe(true);
    guard.invalidate("s-1");
    expect(guard.isCurrent("s-1", start1)).toBe(false);
    guard.end("s-1");
    expect(guard.size()).toBe(0);

    // Superseding load invalidates older concurrent request, then reclaims on completion
    const seqA = guard.begin("s-2", true);
    const seqB = guard.begin("s-2", true);
    expect(guard.isCurrent("s-2", seqA)).toBe(false);
    expect(guard.isCurrent("s-2", seqB)).toBe(true);
    guard.end("s-2");
    expect(guard.isCurrent("s-2", seqB)).toBe(true);
    guard.end("s-2");
    expect(guard.size()).toBe(0);
  });
});

describe("Tool call intent", () => {
  const intent = "确认构建设置后再继续";
  const call = { toolCallId: "tc", args: {}, status: "running" as const, output: "" };

  it.each([
    ["ask_user_question", AskUserQuestionResultCard],
    ["subagent", SubagentToolCallPill],
    ["todo", TodoToolCallPill],
    ["server_bash", ServerBashToolCard],
  ] as const)("renders intent beside the %s tool name", (toolName, Card) => {
    const html = renderToStaticMarkup(React.createElement(Card, {
      toolCall: { ...call, toolName, intent },
    }));
    expect(html).toContain(`title="${intent}">${intent}</span>`);
  });

  it("shows the intent and proposed arguments before the decision buttons", () => {
    const request: ApprovalRequest = {
      id: "a", sessionId: "s", rootSessionId: "s", toolCallId: "tc",
      toolName: "bash", args: { command: "pnpm test" }, intent, cwd: "/repo",
      nodeHost: "local", source: "ask_mode", riskSummary: null, createdAt: "2026-12-05T00:00:00Z",
    };
    const html = renderToStaticMarkup(React.createElement(ApprovalCard, { request, onDecide: async () => {} }));
    expect(html).toMatch(/确认构建设置后再继续[\s\S]*pnpm test[\s\S]*允许/);
  });

  it("renders server_bash target, command, exit status, and remote approval card", () => {
    const html = renderToStaticMarkup(
      React.createElement(ServerBashToolCard, {
        toolCall: {
          toolCallId: "tc-sb",
          toolName: "server_bash",
          intent: "检查生产磁盘空间",
          args: { serverIdOrName: "prod", command: "df -h" },
          status: "error",
          isError: true,
          output: "permission denied\n\nCommand exited with code 1",
          details: {
            nodeHost: "srv-1",
            serverName: "prod",
            folderAlias: "api",
            cwd: "/srv/api",
            exitCode: 1,
            truncated: false,
            timedOut: false,
            durationMs: 42,
          },
        },
      })
    );
    expect(html).toContain("server_bash");
    expect(html).toContain("prod · api");
    expect(html).toContain("/srv/api");
    expect(html).toContain("$ df -h");
    expect(html).toContain("exit 1");
    expect(html).toContain("失败");

    const timeoutHtml = renderToStaticMarkup(
      React.createElement(ServerBashToolCard, {
        toolCall: {
          toolCallId: "tc-to",
          toolName: "server_bash",
          args: { serverIdOrName: "local", command: "sleep 10" },
          status: "error",
          isError: true,
          output: "Command timed out after 5 seconds",
          details: {
            nodeHost: "local",
            serverName: null,
            folderAlias: null,
            cwd: "/tmp",
            exitCode: null,
            truncated: false,
            timedOut: true,
            durationMs: 5000,
          },
        },
      })
    );
    expect(timeoutHtml).toContain("local");
    expect(timeoutHtml).toContain("超时");

    const approvalRequest: ApprovalRequest = {
      id: "a-sb",
      sessionId: "coord-1",
      rootSessionId: "coord-1",
      toolCallId: "tc-sb",
      toolName: "server_bash",
      args: { serverIdOrName: "prod", command: "systemctl restart app" },
      intent: "重启服务",
      cwd: "/srv/api",
      nodeHost: "srv-1",
      source: "ask_mode",
      riskSummary: null,
      createdAt: "2026-12-05T00:00:00Z",
    };
    const approvalHtml = renderToStaticMarkup(
      React.createElement(ApprovalCard, {
        request: approvalRequest,
        serverName: "prod",
        onDecide: async () => {},
      })
    );
    expect(approvalHtml).toContain("server_bash");
    expect(approvalHtml).toContain("prod");
    expect(approvalHtml).toContain("/srv/api");
    expect(approvalHtml).toContain("systemctl restart app");
  });
});
