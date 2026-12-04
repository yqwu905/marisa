import { describe, expect, it } from "vitest";
import type { AskUserQuestionRequest, TodoItem } from "@marisa/shared";
import {
  buildAnswersPayload,
  type QuestionDraft,
} from "../../components/AskUserQuestionCard";
import { computeCompactTodoView } from "../../components/TodoDock";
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
