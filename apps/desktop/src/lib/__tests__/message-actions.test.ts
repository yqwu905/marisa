import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  AgentSessionRecord,
  ChatMessageView,
  MessageTokenUsage,
} from "@marisa/shared";
import {
  bindMessageEntryId,
  evaluateHistoryLoadGuard,
  isNewerProjectSessionSnapshot,
  normalizeSessionHistory,
  resolveAssistantMessageActions,
  resolvePersistedForkTarget,
  selectStaleTurnSessionsAfterResync,
} from "../messageActions";
import { ChatPane } from "../../components/ChatPane";
import { SideChatPanel } from "../../components/SideChatPanel";
import { SubagentDetailPanel } from "../../components/SubagentDetailPanel";
import { deriveSessionTodosFromMessages, invokeCmd } from "../tauri";
import type { FlattenedSubagentRun } from "../subagents";

function makeMessage(
  id: string,
  role: ChatMessageView["role"],
  content: string,
  overrides: Partial<ChatMessageView> = {}
): ChatMessageView {
  return {
    id,
    role,
    content,
    timestamp: "2026-12-07T00:00:00Z",
    ...overrides,
  };
}

function makeZeroUsage(): MessageTokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    provider: "anthropic",
    model: "anthropic/claude-sonnet-4-5",
    durationMs: 120,
    ttftMs: null,
    generationDurationMs: null,
    outputTokensPerSec: null,
  };
}

function makeSession(
  id = "sess-1",
  overrides: Partial<AgentSessionRecord> = {}
): AgentSessionRecord {
  return {
    id,
    projectId: "proj-1",
    scope: "project",
    folderId: null,
    parentSessionId: null,
    linkedTaskId: null,
    title: "测试会话",
    model: "anthropic/claude-sonnet-4-5",
    thinkingLevel: "medium",
    approvalMode: "smart",
    status: "idle",
    nodeHost: "local",
    createdAt: "2026-12-07T00:00:00Z",
    updatedAt: "2026-12-07T00:00:00Z",
    ...overrides,
  };
}

function renderChatPaneMarkup(
  session: AgentSessionRecord,
  messages: ChatMessageView[],
  overrides: Partial<React.ComponentProps<typeof ChatPane>> = {}
): string {
  return renderToStaticMarkup(
    React.createElement(ChatPane, {
      session,
      onChangeDraft: () => {},
      onRestoreDraft: () => {},
      recentSessions: [],
      messages,
      messagesBySession: { [session.id]: messages },
      todosBySession: {},
      todoCompletedHiddenBySession: {},
      sessionStats: null,
      sessionStatsBySession: {},
      sessionStatsLoading: false,
      sessionStatsError: null,
      liveSpeed: null,
      liveSpeedBySession: {},
      subagentRuns: [],
      selectedSubagentId: null,
      pendingQuestions: [],
      pendingApprovals: [],
      folders: [],
      servers: [],
      tasks: [],
      models: [],
      modelCatalog: new Map(),
      projectModel: null,
      onSendPrompt: async () => {},
      onForkSession: async () => {},
      onAbort: async () => {},
      onUpdateConfig: async () => {},
      onRespondQuestion: async () => {},
      onRespondApproval: async () => {},
      onSelectSubagent: () => {},
      onRetrySessionStats: () => {},
      onCreateQuickProjectSession: () => {},
      onSelectSession: () => {},
      onFocusTask: () => {},
      onOpenTasksBoard: () => {},
      onOpenSettings: () => {},
      onOpenGlobalTokenStats: () => {},
      ...overrides,
    })
  );
}

describe("normalizeSessionHistory", () => {
  it("restores each model error after its original reply, including empty and partial replies", () => {
    const history = [
      makeMessage("u", "user", "提问"),
      makeMessage("a1", "assistant", "", { stopReason: "error", errorMessage: "429 rate limit" }),
      makeMessage("a2", "assistant", "部分回复", { stopReason: "error", errorMessage: "连接中断" }),
      makeMessage("a3", "assistant", "重试成功", { stopReason: "stop" }),
    ];
    const messages = normalizeSessionHistory(history);
    expect(messages.map((m) => m.content)).toEqual([
      "提问", "", "错误：429 rate limit", "部分回复", "错误：连接中断", "重试成功",
    ]);
    expect(messages[1]).toMatchObject({ id: "a1", entryId: "a1", stopReason: "error" });
    expect(messages[2]).toMatchObject({ role: "system", entryId: null, timestamp: history[1].timestamp });
    expect(new Set(messages.map((m) => m.id)).size).toBe(messages.length);
    const html = renderChatPaneMarkup(makeSession(), messages);
    expect(html.match(/错误：429 rate limit/g)).toHaveLength(1);
    expect(html.match(/错误：连接中断/g)).toHaveLength(1);
    expect(html.match(/data-action="fork"/g)).toHaveLength(1);
  });

  it("matches the live fallback for missing error details and skips cancellations", () => {
    const messages = normalizeSessionHistory([
      makeMessage("failed", "assistant", "", { stopReason: "error" }),
      makeMessage("cancelled", "assistant", "", { stopReason: "aborted", errorMessage: "Aborted" }),
    ]);
    expect(messages.filter((m) => m.role === "system").map((m) => m.content))
      .toEqual(["错误：Model request failed"]);
  });
});

describe("resolveAssistantMessageActions", () => {
  it("exposes copy and fork only on the final assistant message of each completed turn", () => {
    const messages: ChatMessageView[] = [
      makeMessage("u-1", "user", "帮我查看配置并总结"),
      makeMessage("a-1", "assistant", "我先读一下文件", {
        thinking: "检查配置文件",
        toolCalls: [
          {
            toolCallId: "tc-1",
            toolName: "read",
            args: { path: "package.json" },
            status: "done",
            output: '{"name":"marisa"}',
          },
        ],
      }),
      makeMessage("a-2", "assistant", "总结如下：\n- 使用 pnpm monorepo", {
        thinking: "整理结论",
        entryId: "entry-a2",
      }),
      makeMessage("u-2", "user", "再解释一下构建命令"),
      makeMessage("a-3", "assistant", "运行 `pnpm build:desktop` 即可。"),
    ];

    const actions = resolveAssistantMessageActions(messages, {
      isRunning: false,
    });

    expect(actions.has("u-1")).toBe(false);
    expect(actions.has("a-1")).toBe(false);
    expect(actions.get("a-2")).toEqual({
      canCopy: true,
      copyText: "总结如下：\n- 使用 pnpm monorepo",
      canFork: true,
      forkTargetId: "entry-a2",
      assistantOrdinal: 1,
      sameContentOccurrence: 0,
      showBar: true,
    });
    expect(actions.get("a-3")).toEqual({
      canCopy: true,
      copyText: "运行 `pnpm build:desktop` 即可。",
      canFork: true,
      forkTargetId: "a-3",
      assistantOrdinal: 2,
      sameContentOccurrence: 0,
      showBar: true,
    });
  });

  it("hides actions on the active turn while running, even when an optimistic queued user message is appended", () => {
    const messages: ChatMessageView[] = [
      makeMessage("u-1", "user", "第一轮"),
      makeMessage("a-1", "assistant", "第一轮回答"),
      makeMessage("u-2", "user", "第二轮"),
      makeMessage("a-2-step", "assistant", "先读一下文件", {
        entryId: null,
        toolCalls: [
          {
            toolCallId: "tc-1",
            toolName: "read",
            args: { path: "README.md" },
            status: "done",
            output: "ok",
          },
        ],
      }),
      // Queued followUp/steer user message not yet accepted by runtime:
      makeMessage("optimistic-user-1700000000-abcd", "user", "顺便检查测试"),
    ];

    const actions = resolveAssistantMessageActions(messages, {
      isRunning: true,
    });

    expect(actions.has("a-1")).toBe(true);
    expect(actions.has("a-2-step")).toBe(false);
  });

  it("hides actions while streaming delta or tool execution is still active", () => {
    const messages: ChatMessageView[] = [
      makeMessage("u-1", "user", "执行测试"),
      makeMessage("a-1", "assistant", "运行中", {
        toolCalls: [
          {
            toolCallId: "tc-1",
            toolName: "bash",
            args: { command: "pnpm test" },
            status: "running",
            output: "",
          },
        ],
      }),
    ];

    expect(
      resolveAssistantMessageActions(messages, { isRunning: false }).size
    ).toBe(0);

    const streamingOnly = [
      makeMessage("u-1", "user", "你好"),
      makeMessage("a-live", "assistant", "半句话", { entryId: null }),
    ];
    expect(
      resolveAssistantMessageActions(streamingOnly, {
        isRunning: false,
        activeStreamingMessageId: "a-live",
      }).size
    ).toBe(0);
  });

  it("distinguishes unmapped live UUIDs (entryId: null) from persisted history IDs", () => {
    const messages: ChatMessageView[] = [
      makeMessage("u-1", "user", "第一轮"),
      makeMessage("history-e1", "assistant", "历史消息"),
      makeMessage("u-2", "user", "第二轮"),
      makeMessage("live-uuid-99", "assistant", "直播未映射消息", {
        entryId: null,
      }),
    ];

    const actions = resolveAssistantMessageActions(messages, {
      isRunning: false,
    });

    expect(actions.get("history-e1")?.forkTargetId).toBe("history-e1");
    expect(actions.get("live-uuid-99")?.forkTargetId).toBeNull();
    expect(actions.get("live-uuid-99")?.canFork).toBe(true);
    expect(actions.get("live-uuid-99")?.assistantOrdinal).toBe(1);
  });

  it("skips empty failed messages even with zeroed usage, skips tool-calling/error/aborted messages (even across steers on older runtimes), and does not shadow earlier completed output", () => {
    const thinkingOnly: ChatMessageView[] = [
      makeMessage("u-1", "user", "推理一下"),
      makeMessage("a-1", "assistant", "   ", {
        thinking: "已完成思考",
        stopReason: "stop",
      }),
    ];
    const thinkingOnlyActions = resolveAssistantMessageActions(thinkingOnly, {
      isRunning: false,
    });
    expect(thinkingOnlyActions.get("a-1")).toEqual({
      canCopy: false,
      copyText: "   ",
      canFork: true,
      forkTargetId: "a-1",
      assistantOrdinal: 0,
      sameContentOccurrence: 0,
      showBar: true,
    });

    const legacyToolThenSteerRunning: ChatMessageView[] = [
      makeMessage("u-1", "user", "查看文件"),
      makeMessage("a-tool-legacy", "assistant", "我先读取一下", {
        toolCalls: [
          {
            toolCallId: "tc-steer-1",
            toolName: "read",
            args: { path: "README.md" },
            status: "done",
            output: "ok",
          },
        ],
      }),
      makeMessage("u-2", "user", "改一下要求"),
      makeMessage("a-steer-streaming", "assistant", "好的，正在处理", {
        entryId: null,
      }),
    ];
    expect(
      resolveAssistantMessageActions(legacyToolThenSteerRunning, {
        isRunning: true,
        activeStreamingMessageId: "a-steer-streaming",
      }).size
    ).toBe(0);

    const legacyToolThenSteerFailed: ChatMessageView[] = [
      makeMessage("u-1", "user", "查看文件"),
      makeMessage("a-tool-legacy", "assistant", "我先读取一下", {
        toolCalls: [
          {
            toolCallId: "tc-steer-2",
            toolName: "read",
            args: { path: "README.md" },
            status: "done",
            output: "ok",
          },
        ],
      }),
      makeMessage("u-2", "user", "改一下要求"),
      makeMessage("a-steer-err", "assistant", "", {
        stopReason: "error",
        usage: makeZeroUsage(),
      }),
      makeMessage("err-steer", "system", "错误：请求失败"),
    ];
    expect(
      resolveAssistantMessageActions(legacyToolThenSteerFailed, {
        isRunning: false,
      }).size
    ).toBe(0);

    const toolUseThenFailed: ChatMessageView[] = [
      makeMessage("u-1", "user", "查看文件并总结"),
      makeMessage("a-tool", "assistant", "我先读取一下", {
        stopReason: "toolUse",
        toolCalls: [
          {
            toolCallId: "tc-tool",
            toolName: "read",
            args: { path: "README.md" },
            status: "done",
            output: "ok",
          },
        ],
      }),
      makeMessage("a-err", "assistant", "", {
        stopReason: "error",
        usage: makeZeroUsage(),
      }),
      makeMessage("err-1", "system", "错误：429"),
    ];
    expect(
      resolveAssistantMessageActions(toolUseThenFailed, { isRunning: false }).size
    ).toBe(0);

    const legacyToolThenFailed: ChatMessageView[] = [
      makeMessage("u-1", "user", "读取文件"),
      makeMessage("a-tool-legacy", "assistant", "我先读取一下", {
        toolCalls: [
          {
            toolCallId: "tc-legacy",
            toolName: "read",
            args: { path: "README.md" },
            status: "done",
            output: "ok",
          },
        ],
      }),
      makeMessage("a-failed-legacy", "assistant", "", {
        stopReason: "error",
        usage: makeZeroUsage(),
      }),
      makeMessage("err-legacy", "system", "错误：请求失败"),
    ];
    expect(
      resolveAssistantMessageActions(legacyToolThenFailed, { isRunning: false }).size
    ).toBe(0);

    const emptyFailedWithZeroUsage: ChatMessageView[] = [
      makeMessage("u-1", "user", "测试"),
      makeMessage("a-empty", "assistant", "", {
        usage: makeZeroUsage(),
        stopReason: "error",
      }),
      makeMessage("err-1", "system", "错误：429"),
    ];
    expect(
      resolveAssistantMessageActions(emptyFailedWithZeroUsage, {
        isRunning: false,
      }).size
    ).toBe(0);

    const completedThenZeroUsageFail: ChatMessageView[] = [
      makeMessage("u-1", "user", "测试"),
      makeMessage("a-real", "assistant", "先执行一步", {
        stopReason: "stop",
      }),
      makeMessage("a-empty", "assistant", "", {
        usage: makeZeroUsage(),
      }),
      makeMessage("err-1", "system", "错误：超时"),
    ];
    const fallbackActions = resolveAssistantMessageActions(
      completedThenZeroUsageFail,
      { isRunning: false }
    );
    expect(fallbackActions.has("a-real")).toBe(true);
    expect(fallbackActions.has("a-empty")).toBe(false);

    const completedThenAbortedPartial: ChatMessageView[] = [
      makeMessage("u-1", "user", "测试中止"),
      makeMessage("a-real", "assistant", "已完成第一步", {
        stopReason: "stop",
      }),
      makeMessage("a-aborted", "assistant", "说到一半被中止", {
        stopReason: "aborted",
        usage: makeZeroUsage(),
      }),
    ];
    const abortedActions = resolveAssistantMessageActions(
      completedThenAbortedPartial,
      { isRunning: false }
    );
    expect(abortedActions.has("a-real")).toBe(true);
    expect(abortedActions.has("a-aborted")).toBe(false);
  });

  it("supports copy-only mode when fork is disabled", () => {
    const messages = [
      makeMessage("u-1", "user", "问个问题"),
      makeMessage("a-1", "assistant", "简要答复"),
    ];
    const actions = resolveAssistantMessageActions(messages, {
      isRunning: false,
      allowFork: false,
    });
    expect(actions.get("a-1")).toEqual({
      canCopy: true,
      copyText: "简要答复",
      canFork: false,
      forkTargetId: "a-1",
      assistantOrdinal: 0,
      sameContentOccurrence: 0,
      showBar: true,
    });
  });
});

describe("resolvePersistedForkTarget & bindMessageEntryId", () => {
  it("recovers persisted JSONL entry IDs by toolCallIds, ordinal, or unique content", () => {
    const persisted: ChatMessageView[] = [
      makeMessage("u-1", "user", "一"),
      makeMessage("entry-1", "assistant", "", {
        toolCalls: [
          {
            toolCallId: "tc-uniq-1",
            toolName: "write",
            args: {},
            status: "done",
            output: "ok",
          },
        ],
      }),
      makeMessage("u-2", "user", "二"),
      makeMessage("entry-2", "assistant", "第二轮回答"),
    ];

    expect(
      resolvePersistedForkTarget(persisted, {
        uiMessageId: "live-1",
        assistantOrdinal: 99,
        content: "",
        toolCallIds: ["tc-uniq-1"],
      })
    ).toBe("entry-1");

    expect(
      resolvePersistedForkTarget(persisted, {
        uiMessageId: "live-2",
        assistantOrdinal: 1,
        content: "第二轮回答",
      })
    ).toBe("entry-2");

    expect(
      resolvePersistedForkTarget(persisted, {
        uiMessageId: "live-missing",
        assistantOrdinal: 5,
        content: "尚未落盘的内容",
      })
    ).toBeNull();

    // Repeated identical replies ("好的"): if Turn 2 is not yet persisted, never return Turn 1's ID.
    const repeatedPersistedOnlyTurn1: ChatMessageView[] = [
      makeMessage("u-1", "user", "第一轮"),
      makeMessage("entry-ok-1", "assistant", "好的"),
    ];
    const liveTwoOkTurns: ChatMessageView[] = [
      makeMessage("u-1", "user", "第一轮"),
      makeMessage("live-1", "assistant", "好的", { entryId: "entry-ok-1" }),
      makeMessage("u-2", "user", "第二轮"),
      makeMessage("live-2", "assistant", "好的", { entryId: null }),
    ];
    const liveActions = resolveAssistantMessageActions(liveTwoOkTurns, {
      isRunning: false,
    });
    const turn2Action = liveActions.get("live-2")!;
    expect(turn2Action.sameContentOccurrence).toBe(1);
    expect(
      resolvePersistedForkTarget(
        repeatedPersistedOnlyTurn1,
        {
          uiMessageId: "live-2",
          assistantOrdinal: turn2Action.assistantOrdinal,
          content: "好的",
          sameContentOccurrence: turn2Action.sameContentOccurrence,
        },
        new Set(["entry-ok-1"])
      )
    ).toBeNull();
    // Even if Turn 1 was also unmapped (empty claimedEntryIds), sameContentOccurrence prevents matching Turn 1.
    expect(
      resolvePersistedForkTarget(repeatedPersistedOnlyTurn1, {
        uiMessageId: "live-2",
        assistantOrdinal: turn2Action.assistantOrdinal,
        content: "好的",
        sameContentOccurrence: turn2Action.sameContentOccurrence,
      })
    ).toBeNull();
    // Partial live tail (initial history load interrupted): never match Turn 1 by ordinal or content!
    expect(
      resolvePersistedForkTarget(repeatedPersistedOnlyTurn1, {
        uiMessageId: "live-2-only",
        assistantOrdinal: 0,
        content: "好的",
        sameContentOccurrence: 0,
        historyComplete: false,
      })
    ).toBeNull();
    // Unique toolCallIds still safely resolve even on a partial live tail.
    expect(
      resolvePersistedForkTarget(persisted, {
        uiMessageId: "live-partial-tool",
        assistantOrdinal: 0,
        content: "",
        toolCallIds: ["tc-uniq-1"],
        historyComplete: false,
      })
    ).toBe("entry-1");

    // Once Turn 2 is persisted, it resolves cleanly to entry-ok-2.
    const repeatedPersistedBoth: ChatMessageView[] = [
      ...repeatedPersistedOnlyTurn1,
      makeMessage("u-2", "user", "第二轮"),
      makeMessage("entry-ok-2", "assistant", "好的"),
    ];
    expect(
      resolvePersistedForkTarget(
        repeatedPersistedBoth,
        {
          uiMessageId: "live-2",
          assistantOrdinal: turn2Action.assistantOrdinal,
          content: "好的",
          sameContentOccurrence: turn2Action.sameContentOccurrence,
        },
        new Set(["entry-ok-1"])
      )
    ).toBe("entry-ok-2");
  });

  it("enforces assistant-only, non-overwriting, 1-to-1 entryId bindings", () => {
    const initial: ChatMessageView[] = [
      makeMessage("u-1", "user", "hi"),
      makeMessage("a-live-1", "assistant", "one", { entryId: null }),
      makeMessage("a-live-2", "assistant", "two", { entryId: null }),
    ];

    // Rejects binding user messages
    expect(bindMessageEntryId(initial, "u-1", "e-user")).toBeNull();

    // First valid binding succeeds
    const afterFirst = bindMessageEntryId(initial, "a-live-1", "entry-1");
    expect(afterFirst).not.toBeNull();
    expect(afterFirst![1]!.entryId).toBe("entry-1");

    // Rejects overwriting an already-bound message with a conflicting entryId
    expect(bindMessageEntryId(afterFirst!, "a-live-1", "entry-other")).toBeNull();

    // Rejects binding the same entryId to a different assistant message
    expect(bindMessageEntryId(afterFirst!, "a-live-2", "entry-1")).toBeNull();

    // Distinct entryId for the second message succeeds
    const afterSecond = bindMessageEntryId(afterFirst!, "a-live-2", "entry-2");
    expect(afterSecond![2]!.entryId).toBe("entry-2");
  });

  it("prevents history reloads from dropping active streaming replies and defers historyComplete until settled", () => {
    // Reopening a streaming Side Chat between last text_delta and message_end must skip reload.
    expect(
      evaluateHistoryLoadGuard({
        hasStreamingMessage: true,
        hasActiveTurnAssistants: true,
        isSessionActive: true,
        hasLocalMessages: true,
      })
    ).toEqual({ skipLoad: true, markHistoryComplete: false });

    // Reopening during tool execution (after message_end, before next message_start) must skip reload.
    expect(
      evaluateHistoryLoadGuard({
        hasStreamingMessage: false,
        hasActiveTurnAssistants: true,
        isSessionActive: true,
        hasLocalMessages: true,
      })
    ).toEqual({ skipLoad: true, markHistoryComplete: false });

    // Reopening a running session with local messages (e.g. optimistic prompt or steer gap) must skip reload.
    expect(
      evaluateHistoryLoadGuard({
        hasStreamingMessage: false,
        hasActiveTurnAssistants: false,
        isSessionActive: true,
        hasLocalMessages: true,
      })
    ).toEqual({ skipLoad: true, markHistoryComplete: false });

    // First-time open of an already-running session loads prior history but does NOT mark historyComplete.
    expect(
      evaluateHistoryLoadGuard({
        hasStreamingMessage: false,
        hasActiveTurnAssistants: false,
        isSessionActive: true,
        hasLocalMessages: false,
      })
    ).toEqual({ skipLoad: false, markHistoryComplete: false });

    // Once settled (idle/paused/error), reload proceeds and marks historyComplete.
    expect(
      evaluateHistoryLoadGuard({
        hasStreamingMessage: false,
        hasActiveTurnAssistants: false,
        isSessionActive: false,
        hasLocalMessages: true,
      })
    ).toEqual({ skipLoad: false, markHistoryComplete: true });
  });

  it("reconciles stale pre-reconnect streaming and speed state only for confirmed-inactive sessions while preserving post-reconnect events and unconfirmed sessions", () => {
    const confirmedInactive = new Set(["finished-offline", "usage-only-speed"]);
    const stale = selectStaleTurnSessionsAfterResync({
      candidateSessionIds: [
        "finished-offline",
        "finished-offline",
        "usage-only-speed",
        "post-reconnect-event",
        "still-running",
        "unrefreshed-project-session",
      ],
      resyncSeq: 10,
      touchSeqBySession: {
        "finished-offline": 8,
        "usage-only-speed": 7,
        "post-reconnect-event": 11,
        "still-running": 9,
        "unrefreshed-project-session": 6,
      },
      isConfirmedInactive: (sid) => confirmedInactive.has(sid),
    });
    expect(stale).toEqual(["finished-offline", "usage-only-speed"]);

    // Lexicographic (batchSeq, resolvedSeq) snapshot ordering:
    // - Same refreshAll batch: higher individual resolvedSeq wins (delayed tree loser is rejected).
    expect(
      isNewerProjectSessionSnapshot(
        { batchSeq: 10, resolvedSeq: 1 },
        { batchSeq: 10, resolvedSeq: 2 }
      )
    ).toBe(false);
    expect(
      isNewerProjectSessionSnapshot(
        { batchSeq: 10, resolvedSeq: 2 },
        { batchSeq: 10, resolvedSeq: 1 }
      )
    ).toBe(true);
    // - Newer batch (e.g. sessions event) always beats older batch even if older resolved later.
    expect(
      isNewerProjectSessionSnapshot(
        { batchSeq: 10, resolvedSeq: 99 },
        { batchSeq: 11, resolvedSeq: 1 }
      )
    ).toBe(false);
    expect(
      isNewerProjectSessionSnapshot(
        { batchSeq: 11, resolvedSeq: 1 },
        { batchSeq: 10, resolvedSeq: 99 }
      )
    ).toBe(true);
  });
});

describe("Message action bar rendering across ChatPane, SideChatPanel, and SubagentDetailPanel", () => {
  it("renders copy and fork buttons below completed assistant turns only in ChatPane", () => {
    const messages: ChatMessageView[] = [
      makeMessage("u-1", "user", "第一问"),
      makeMessage("a-1-step", "assistant", "中间步骤", {
        toolCalls: [
          {
            toolCallId: "tc-1",
            toolName: "read",
            args: {},
            status: "done",
            output: "content",
          },
        ],
      }),
      makeMessage("a-1-final", "assistant", "第一轮最终回答"),
      makeMessage("u-2", "user", "第二问"),
      makeMessage("a-2-final", "assistant", "第二轮最终回答"),
    ];

    const idleHtml = renderChatPaneMarkup(
      makeSession("s1", { status: "idle" }),
      messages
    );
    expect(idleHtml.match(/data-action="copy"/g)).toHaveLength(2);
    expect(idleHtml.match(/data-action="fork"/g)).toHaveLength(2);

    const runningHtml = renderChatPaneMarkup(
      makeSession("s1", { status: "running" }),
      messages
    );
    expect(runningHtml.match(/data-action="copy"/g)).toHaveLength(1);
    expect(runningHtml.match(/data-action="fork"/g)).toHaveLength(1);

    // Active streamingMessageId suppresses the in-flight message even if status is idle
    const streamingHtml = renderChatPaneMarkup(
      makeSession("s1", { status: "idle" }),
      messages,
      { streamingMessageId: "a-2-final" }
    );
    expect(streamingHtml.match(/data-action="copy"/g)).toHaveLength(1);
    expect(streamingHtml.match(/data-action="fork"/g)).toHaveLength(1);
  });

  it("renders both copy and fork buttons in SideChatPanel and SubagentDetailPanel", () => {
    const mainSession = makeSession("main-1");
    const sideSession = makeSession("side-1", {
      sessionKind: "side_chat",
      parentSessionId: "main-1",
      title: "Side Chat",
    });
    const subSession = makeSession("sub-1", {
      scope: "subagent",
      folderId: "fld-local",
      parentSessionId: "main-1",
      title: "子任务",
    });
    const msgs: ChatMessageView[] = [
      makeMessage("u-1", "user", "帮我查一下"),
      makeMessage("a-1", "assistant", "查询结果在这里"),
    ];

    const sideHtml = renderToStaticMarkup(
      React.createElement(SideChatPanel, {
        mainSession,
        sideChats: [sideSession],
        activeSideChatId: sideSession.id,
        draftsByKey: new Map(),
        onChangeDraft: () => {},
        onTransferDraft: () => {},
        onRestoreDraft: () => {},
        messagesBySession: { [sideSession.id]: msgs },
        liveSpeedBySession: {},
        models: [],
        modelCatalog: new Map(),
        projectModel: null,
        onSelectSideChat: () => {},
        onCreateSideChat: async () => null,
        onSendSidePrompt: async () => {},
        onAbort: async () => {},
        onUpdateConfig: async () => {},
        pendingApprovals: [],
        pendingQuestions: [],
        onRespondApproval: async () => {},
        onRespondQuestion: async () => {},
        todosBySession: {},
        onLoadSessionTodos: async () => {},
        onSelectSubagent: () => {},
        onDeleteSideChat: async () => {},
        onLoadSessionMessages: async () => {},
        onForkSession: async () => {},
      })
    );
    expect(sideHtml.match(/data-action="copy"/g)).toHaveLength(1);
    expect(sideHtml.match(/data-action="fork"/g)).toHaveLength(1);

    const run: FlattenedSubagentRun = {
      parentSessionId: "main-1",
      depth: 0,
      run: {
        subSession,
        folderAlias: "web-client",
        prompt: "检查文件",
        completed: true,
      },
    };
    const subHtml = renderToStaticMarkup(
      React.createElement(SubagentDetailPanel, {
        runs: [run],
        selectedRun: run,
        messagesBySession: { [subSession.id]: msgs },
        todosBySession: {},
        sessionStatsBySession: {},
        liveSpeedBySession: {},
        pendingQuestions: [],
        pendingApprovals: [],
        folderMap: new Map(),
        serverMap: new Map(),
        onSelectSubagent: () => {},
        onLoadMessages: async () => {},
        onLoadTodos: async () => {},
        onLoadTokenStats: async () => null,
        onSendPrompt: async () => {},
        onPauseSubagent: async () => subSession,
        onResumeSubagent: async () => subSession,
        onRespondQuestion: async () => {},
        onRespondApproval: async () => {},
        onForkSession: async () => {},
      })
    );
    expect(subHtml.match(/data-action="copy"/g)).toHaveLength(1);
    expect(subHtml.match(/data-action="fork"/g)).toHaveLength(1);
  });
});

describe("mock fork_session command", () => {
  it("forks a session up to the target assistant message with deduplicated title and point-in-time todos", async () => {
    const projects = await invokeCmd("list_projects", {});
    const project = projects[0]!;
    const created = await invokeCmd("create_session", {
      input: {
        projectId: project.id,
        scope: "project",
        title: "需求讨论",
      },
    });

    await invokeCmd("send_session_prompt", {
      sessionId: created.id,
      text: "第一轮问题",
    });
    await invokeCmd("send_session_prompt", {
      sessionId: created.id,
      text: "第二轮问题",
    });

    const sourceMessages = await invokeCmd("get_session_messages", {
      sessionId: created.id,
    });
    const assistants = sourceMessages.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(2);

    // Attach distinct point-in-time Todo tool states to turn 1 and turn 2
    assistants[0]!.toolCalls = [
      {
        toolCallId: "todo-call-1",
        toolName: "todo",
        args: { action: "create", subject: "任务一" },
        status: "done",
        output: "created",
        details: {
          nextId: 2,
          tasks: [{ id: 1, subject: "任务一", status: "pending" }],
        },
      },
    ];
    assistants[1]!.toolCalls = [
      {
        toolCallId: "todo-call-2",
        toolName: "todo",
        args: { action: "create", subject: "任务二" },
        status: "done",
        output: "created",
        details: {
          nextId: 3,
          tasks: [
            { id: 1, subject: "任务一", status: "completed" },
            { id: 2, subject: "任务二", status: "pending" },
          ],
        },
      },
    ];

    expect(deriveSessionTodosFromMessages(sourceMessages).tasks).toHaveLength(2);

    const fork1 = await invokeCmd("fork_session", {
      input: {
        sourceSessionId: created.id,
        messageId: `  ${assistants[0]!.id}  `,
      },
    });
    expect(fork1.id).not.toBe(created.id);
    expect(fork1.projectId).toBe(created.projectId);
    expect(fork1.scope).toBe("project");
    expect(fork1.parentSessionId).toBeNull();
    expect(fork1.title).toBe("需求讨论 (Fork)");

    const fork1Messages = await invokeCmd("get_session_messages", {
      sessionId: fork1.id,
    });
    expect(fork1Messages).toHaveLength(2);
    expect(fork1Messages[1]!.id).toBe(assistants[0]!.id);

    // Earlier fork must NOT inherit Todo mutations from turn 2
    const fork1Todos = await invokeCmd("get_session_todos", {
      sessionId: fork1.id,
    });
    expect(fork1Todos).toEqual({
      nextId: 2,
      tasks: [{ id: 1, subject: "任务一", status: "pending" }],
    });

    const fork2 = await invokeCmd("fork_session", {
      input: {
        sourceSessionId: created.id,
        messageId: assistants[1]!.id,
      },
    });
    expect(fork2.title).toBe("需求讨论 (Fork 2)");

    const fork2Messages = await invokeCmd("get_session_messages", {
      sessionId: fork2.id,
    });
    expect(fork2Messages).toHaveLength(4);
    const fork2Todos = await invokeCmd("get_session_todos", {
      sessionId: fork2.id,
    });
    expect(fork2Todos.tasks).toHaveLength(2);

    // Forking a Side Chat inherits parent model/thinking/approval as a standalone standard session
    const sideChat = await invokeCmd("create_side_chat", {
      input: {
        parentSessionId: created.id,
        title: "旁路追问",
      },
    });
    await invokeCmd("send_session_prompt", {
      sessionId: sideChat.id,
      text: "补充提问",
    });
    const sideMsgs = await invokeCmd("get_session_messages", {
      sessionId: sideChat.id,
    });
    const sideAssistant = sideMsgs.find((m) => m.role === "assistant")!;
    const forkedSide = await invokeCmd("fork_session", {
      input: {
        sourceSessionId: sideChat.id,
        messageId: sideAssistant.id,
      },
    });
    expect(forkedSide.sessionKind).toBe("standard");
    expect(forkedSide.parentSessionId).toBeNull();
    expect(forkedSide.model).toBe(created.model);
    expect(forkedSide.thinkingLevel).toBe(created.thinkingLevel);
    expect(forkedSide.approvalMode).toBe(created.approvalMode);

    // Cleanup mock sessions
    await invokeCmd("delete_session", { sessionId: forkedSide.id });
    await invokeCmd("delete_session", { sessionId: sideChat.id });
    await invokeCmd("delete_session", { sessionId: fork2.id });
    await invokeCmd("delete_session", { sessionId: fork1.id });
    await invokeCmd("delete_session", { sessionId: created.id });
  });
});
