import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  AgentSessionRecord,
  SessionContextUsage,
  SessionTokenStats,
} from "@marisa/shared";
import type { ModelOption } from "../modelOptions";
import {
  computeContextPopoverPosition,
  formatApproxCompactCount,
  formatContextCompactCount,
  formatContextDurationZh,
  formatContextTps,
  formatExactTokensWithUnit,
  pickNewerContextUsage,
  resolveContextStatusViewModel,
} from "../contextStatus";
import {
  ComposerContextCard,
  ComposerContextStatus,
} from "../../components/ComposerContextStatus";
import { ChatPane } from "../../components/ChatPane";
import { SideChatPanel } from "../../components/SideChatPanel";
import { EMPTY_COMPOSER_DRAFT } from "../composer";

function makeModelOption(
  fullId: string,
  contextWindow: number | null
): ModelOption {
  const [provider, id] = fullId.split("/");
  return {
    provider,
    providerName: provider,
    id,
    fullId,
    name: id,
    hasAuth: true,
    contextWindow,
  };
}

function makeStats(
  overrides: Partial<SessionTokenStats> = {}
): SessionTokenStats {
  return {
    sessionId: "sess-1",
    direct: {
      inputTokens: 318_827_611,
      outputTokens: 850_747,
      cacheReadTokens: 23_482_560,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 343_160_918,
      costUsd: 12.5,
    },
    subagents: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    },
    total: {
      inputTokens: 318_827_611,
      outputTokens: 850_747,
      cacheReadTokens: 23_482_560,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 343_160_918,
      costUsd: 12.5,
    },
    directResponseCount: 12,
    subagentResponseCount: 0,
    totalResponseCount: 12,
    avgOutputTokensPerSec: 46.2,
    lastOutputTokensPerSec: 48.0,
    peakOutputTokensPerSec: 60.0,
    avgTtftMs: 4_500,
    totalDurationMs: 18_000_000,
    modelDurationMs: (391 * 60 + 2) * 1_000,
    toolDurationMs: (624 * 60 + 52) * 1_000,
    contextUsage: {
      usedTokens: 361_000,
      contextWindow: 1_000_000,
      systemPromptTokens: 2_400,
      toolDefinitionsTokens: 36_500,
      conversationTokens: 277_000,
      model: "anthropic/claude-sonnet-4-5",
      isEstimated: false,
      updatedAt: "2026-12-07T10:00:00.000Z",
    },
    byModel: [],
    lastUpdatedAt: "2026-12-07T10:00:00.000Z",
    ...overrides,
  };
}

function makeSession(
  overrides: Partial<AgentSessionRecord> = {}
): AgentSessionRecord {
  return {
    id: "sess-1",
    projectId: "proj-1",
    scope: "folder",
    folderId: "fld-1",
    parentSessionId: null,
    linkedTaskId: null,
    title: "Context Demo",
    model: "anthropic/claude-sonnet-4-5",
    thinkingLevel: "medium",
    approvalMode: "smart",
    status: "idle",
    nodeHost: "local",
    createdAt: "2026-12-07T09:00:00.000Z",
    updatedAt: "2026-12-07T10:00:00.000Z",
    ...overrides,
  };
}

describe("contextStatus formatters", () => {
  it("formats compact context counts without noisy trailing decimals", () => {
    expect(formatContextCompactCount(0)).toBe("0");
    expect(formatContextCompactCount(850)).toBe("850");
    expect(formatContextCompactCount(2_400)).toBe("2.4K");
    expect(formatContextCompactCount(32_000)).toBe("32K");
    expect(formatContextCompactCount(36_500)).toBe("36.5K");
    expect(formatContextCompactCount(99_960)).toBe("100K");
    expect(formatContextCompactCount(277_000)).toBe("277K");
    expect(formatContextCompactCount(361_000)).toBe("361K");
    expect(formatContextCompactCount(999_600)).toBe("1M");
    expect(formatContextCompactCount(1_000_000)).toBe("1M");
    expect(formatContextCompactCount(1_250_000)).toBe("1.25M");
    expect(formatContextCompactCount(2_000_000)).toBe("2M");
  });

  it("formats approximate counts and missing values", () => {
    expect(formatApproxCompactCount(null)).toBe("--");
    expect(formatApproxCompactCount(0)).toBe("0");
    expect(formatApproxCompactCount(2_400)).toBe("~2.4K");
    expect(formatApproxCompactCount(36_500)).toBe("~36.5K");
    expect(formatApproxCompactCount(277_000)).toBe("~277K");
  });

  it("formats Chinese durations across ms, seconds, and minutes without rollover bugs", () => {
    expect(formatContextDurationZh(null)).toBe("--");
    expect(formatContextDurationZh(0)).toBe("--");
    expect(formatContextDurationZh(420)).toBe("420ms");
    expect(formatContextDurationZh(4_500)).toBe("4.5秒");
    expect(formatContextDurationZh(12_000)).toBe("12秒");
    expect(formatContextDurationZh(59_960)).toBe("1分0秒");
    expect(formatContextDurationZh((391 * 60 + 2) * 1_000)).toBe("391分2秒");
    expect(formatContextDurationZh((624 * 60 + 52) * 1_000)).toBe("624分52秒");
  });

  it("formats output speed and exact token values", () => {
    expect(formatContextTps(null)).toBe("--");
    expect(formatContextTps(46.2)).toBe("46 tok/s");
    expect(formatContextTps(4.64)).toBe("4.6 tok/s");
    expect(formatExactTokensWithUnit(318_827_611)).toBe("318,827,611 tok");
    expect(formatExactTokensWithUnit(0)).toBe("0 tok");
  });
});

describe("resolveContextStatusViewModel", () => {
  it("computes reference metrics, breakdown segment proportions, and cache hit rate", () => {
    const model = makeModelOption("anthropic/claude-sonnet-4-5", 1_000_000);
    const view = resolveContextStatusViewModel({
      sessionStats: makeStats(),
      effectiveModelOption: model,
    });

    expect(view.displayPercent).toBe(36);
    expect(view.triggerLabel).toBe("36%");
    expect(view.usageRatioLabel).toBe("~361K / 1M");
    expect(view.severity).toBe("normal");
    expect(view.cacheHitPercent).toBe(7);
    expect(view.uncachedInputTokens).toBe(318_827_611);
    expect(view.cacheReadTokens).toBe(23_482_560);
    expect(view.outputTokens).toBe(850_747);
    expect(view.modelDurationMs).toBe((391 * 60 + 2) * 1_000);
    expect(view.toolDurationMs).toBe((624 * 60 + 52) * 1_000);

    const segmentSum =
      view.segments.systemPct +
      view.segments.toolsPct +
      view.segments.conversationPct;
    expect(segmentSum).toBeCloseTo(36.1, 4);
    expect(view.segments.fallbackPct).toBe(0);
    expect(view.segments.conversationPct).toBeGreaterThan(view.segments.toolsPct);
    expect(view.segments.toolsPct).toBeGreaterThan(view.segments.systemPct);
  });

  it("invalidates stale cross-model measurements and recalculates from breakdown", () => {
    const stats = makeStats({
      contextUsage: {
        revision: 2,
        usedTokens: 7_000,
        contextWindow: 1_000_000,
        systemPromptTokens: 100,
        toolDefinitionsTokens: 200,
        conversationTokens: 500,
        model: "anthropic/claude-sonnet-4-5",
        isEstimated: false,
        updatedAt: "2026-12-07T10:00:00.000Z",
      },
    });
    const switchedModel = makeModelOption("openai/gpt-4o", 8_000);
    const view = resolveContextStatusViewModel({
      sessionStats: stats,
      effectiveModelOption: switchedModel,
    });

    expect(view.contextWindow).toBe(8_000);
    expect(view.usedTokens).toBe(800);
    expect(view.isEstimated).toBe(true);
    expect(view.displayPercent).toBe(10);
    expect(view.usageRatioLabel).toBe("~800 / 8K");
    expect(view.severity).toBe("normal");

    // Switching to a model with unknown contextWindow must not inherit the old model's window
    const unknownWindowModel = makeModelOption("custom/unknown-window", null);
    const unknownView = resolveContextStatusViewModel({
      sessionStats: stats,
      effectiveModelOption: unknownWindowModel,
    });
    expect(unknownView.contextWindow).toBeNull();
    expect(unknownView.usedTokens).toBe(800);
    expect(unknownView.isEstimated).toBe(true);
    expect(unknownView.usageRatioLabel).toBe("~800");
  });

  it("applies warning and danger severity thresholds for matching model window", () => {
    const stats = makeStats({
      contextUsage: {
        revision: 1,
        usedTokens: 361_000,
        contextWindow: 400_000,
        systemPromptTokens: 2_400,
        toolDefinitionsTokens: 36_500,
        conversationTokens: 277_000,
        model: "openai/gpt-5",
        isEstimated: false,
        updatedAt: "2026-12-07T10:00:00.000Z",
      },
    });
    const model = makeModelOption("openai/gpt-5", 400_000);
    const view = resolveContextStatusViewModel({
      sessionStats: stats,
      effectiveModelOption: model,
    });

    expect(view.contextWindow).toBe(400_000);
    expect(view.displayPercent).toBe(90);
    expect(view.usageRatioLabel).toBe("~361K / 400K");
    expect(view.severity).toBe("danger");
  });

  it("includes cacheWriteTokens in uncached input and cache hit denominator", () => {
    const stats = makeStats({
      direct: {
        inputTokens: 1_000,
        cacheWriteTokens: 3_000,
        cacheReadTokens: 6_000,
        outputTokens: 500,
        reasoningTokens: 0,
        totalTokens: 10_500,
        costUsd: 0.01,
      },
    });
    const view = resolveContextStatusViewModel({ sessionStats: stats });
    expect(view.uncachedInputTokens).toBe(4_000);
    expect(view.cacheReadTokens).toBe(6_000);
    expect(view.cacheHitPercent).toBe(60);
  });

  it("handles brand-new empty sessions cleanly", () => {
    const emptyStats = makeStats({
      direct: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        costUsd: 0,
      },
      directResponseCount: 0,
      avgOutputTokensPerSec: null,
      avgTtftMs: null,
      modelDurationMs: 0,
      toolDurationMs: 0,
      contextUsage: null,
    });
    const view = resolveContextStatusViewModel({
      sessionStats: emptyStats,
      effectiveModelOption: makeModelOption("anthropic/claude-sonnet-4-5", 200_000),
    });

    expect(view.displayPercent).toBe(0);
    expect(view.triggerLabel).toBe("0%");
    expect(view.usageRatioLabel).toBe("0 / 200K");
    expect(view.cacheHitPercent).toBeNull();
    expect(view.modelDurationMs).toBeNull();
    expect(view.toolDurationMs).toBeNull();
    expect(view.avgTtftMs).toBeNull();
    expect(view.outputTokensPerSec).toBeNull();
  });

  it("prefers host-assigned monotonic revision and rejects stale or same-millisecond overwrites", () => {
    const rev1: SessionContextUsage = {
      revision: 1,
      usedTokens: 10_000,
      contextWindow: 200_000,
      systemPromptTokens: 2_000,
      toolDefinitionsTokens: 3_000,
      conversationTokens: 5_000,
      model: "anthropic/claude-sonnet-4-5",
      isEstimated: false,
      updatedAt: "2026-12-07T10:00:00.000Z",
    };
    const rev2SameMs: SessionContextUsage = {
      ...rev1,
      revision: 2,
      usedTokens: 25_000,
    };
    const rev1LaterClock: SessionContextUsage = {
      ...rev1,
      revision: 1,
      updatedAt: "2026-12-07T10:05:00.000Z",
    };
    const unversionedSameMs: SessionContextUsage = {
      ...rev1,
      revision: null,
      usedTokens: 12_000,
    };
    const unversionedLaterMs: SessionContextUsage = {
      ...unversionedSameMs,
      usedTokens: 18_000,
      updatedAt: "2026-12-07T10:01:00.000Z",
    };
    const unversionedSameMsSecond: SessionContextUsage = {
      ...unversionedSameMs,
      usedTokens: 99_000,
    };

    // Monotonic revision beats timestamps even within the same millisecond
    expect(pickNewerContextUsage(rev1, rev2SameMs)).toBe(rev2SameMs);
    expect(pickNewerContextUsage(rev2SameMs, rev1LaterClock)).toBe(rev2SameMs);
    expect(pickNewerContextUsage(rev2SameMs, { ...rev2SameMs, usedTokens: 1 })).toBe(rev2SameMs);
    // Versioned snapshots beat unversioned snapshots
    expect(pickNewerContextUsage(unversionedLaterMs, rev1)).toBe(rev1);
    expect(pickNewerContextUsage(rev1, unversionedLaterMs)).toBe(rev1);
    // Unversioned fallback uses strict > so same-ms delayed IPC never overwrites
    expect(pickNewerContextUsage(unversionedSameMs, unversionedSameMsSecond)).toBe(
      unversionedSameMs
    );
    expect(pickNewerContextUsage(unversionedSameMs, unversionedLaterMs)).toBe(
      unversionedLaterMs
    );

    // Host-local fallbackSeq advances unpersisted updates above stale DB reads
    // while strictly yielding to the next SQLite-persisted revision from any instance.
    const persistedRev5: SessionContextUsage = { ...rev1, revision: 5, usedTokens: 120 };
    const fallback5a: SessionContextUsage = {
      ...rev1,
      revision: 5,
      fallbackSeq: 1,
      usedTokens: 9_000,
    };
    const fallback5b: SessionContextUsage = {
      ...rev1,
      revision: 5,
      fallbackSeq: 2,
      usedTokens: 12_000,
    };
    const otherInstanceRev6: SessionContextUsage = { ...rev1, revision: 6, usedTokens: 15_000 };
    const fallback6a: SessionContextUsage = {
      ...rev1,
      revision: 6,
      fallbackSeq: 1,
      usedTokens: 18_000,
    };
    expect(pickNewerContextUsage(persistedRev5, fallback5a)).toBe(fallback5a);
    expect(pickNewerContextUsage(fallback5a, persistedRev5)).toBe(fallback5a);
    expect(pickNewerContextUsage(fallback5a, fallback5b)).toBe(fallback5b);
    expect(pickNewerContextUsage(fallback5b, fallback5a)).toBe(fallback5b);
    expect(pickNewerContextUsage(fallback5b, otherInstanceRev6)).toBe(otherInstanceRev6);
    expect(pickNewerContextUsage(otherInstanceRev6, fallback6a)).toBe(fallback6a);
    expect(pickNewerContextUsage(fallback6a, otherInstanceRev6)).toBe(fallback6a);
  });
});

describe("computeContextPopoverPosition", () => {
  it("opens upward and right-aligned above the composer trigger", () => {
    const pos = computeContextPopoverPosition({
      anchor: { left: 700, right: 760, top: 680, bottom: 708, width: 60 },
      viewport: { width: 1200, height: 800 },
    });
    expect(pos.width).toBe("328px");
    expect(pos.left).toBe("432px");
    expect(pos.top).toBe("auto");
    expect(pos.bottom).toBe("126px");
  });

  it("clamps horizontally on narrow viewports and flips downward near top", () => {
    const pos = computeContextPopoverPosition({
      anchor: { left: 20, right: 80, top: 60, bottom: 88, width: 60 },
      viewport: { width: 320, height: 600 },
    });
    expect(pos.width).toBe("304px");
    expect(pos.left).toBe("8px");
    expect(pos.top).toBe("94px");
    expect(pos.bottom).toBe("auto");
  });
});

describe("ComposerContextStatus rendering", () => {
  it("renders all reference sections cleanly without parenthetical explanatory text", () => {
    const view = resolveContextStatusViewModel({
      sessionStats: makeStats(),
      effectiveModelOption: makeModelOption("anthropic/claude-sonnet-4-5", 1_000_000),
    });
    const html = renderToStaticMarkup(
      React.createElement(ComposerContextCard, { view })
    );

    expect(html).toContain("上下文已用");
    expect(html).toContain("36%");
    expect(html).toContain("~361K / 1M");
    expect(html).toContain("系统提示词");
    expect(html).toContain("~2.4K");
    expect(html).toContain("工具定义");
    expect(html).toContain("~36.5K");
    expect(html).toContain("对话消息");
    expect(html).toContain("~277K");
    expect(html).toContain("会话统计");
    expect(html).toContain("模型用时");
    expect(html).toContain("391分2秒");
    expect(html).toContain("工具调用用时");
    expect(html).toContain("624分52秒");
    expect(html).toContain("首 token 平均");
    expect(html).toContain("4.5秒");
    expect(html).toContain("输出速度");
    expect(html).toContain("46 tok/s");
    expect(html).toContain("Token 用量");
    expect(html).toContain("缓存命中");
    expect(html).toContain("7%");
    expect(html).toContain("未缓存输入");
    expect(html).toContain("318,827,611 tok");
    expect(html).toContain("缓存读取");
    expect(html).toContain("23,482,560 tok");
    expect(html).toContain("输出");
    expect(html).toContain("850,747 tok");
    // Ensure AGENTS.md rule 4 (no parenthetical explanations) is respected
    expect(html).not.toContain("(TTFT)");
    expect(html).not.toContain("(TPS)");
  });

  it("renders the context trigger inside ChatPane and SideChatPanel composers", () => {
    const model = makeModelOption("anthropic/claude-sonnet-4-5", 1_000_000);
    const catalog = new Map([[model.fullId, model]]);
    const session = makeSession();
    const stats = makeStats();

    const triggerHtml = renderToStaticMarkup(
      React.createElement(ComposerContextStatus, {
        sessionId: session.id,
        sessionStats: stats,
        effectiveModelOption: model,
        modelCatalog: catalog,
      })
    );
    expect(triggerHtml).toContain('aria-label="上下文已用 36%"');
    expect(triggerHtml).toContain("36%");

    const chatHtml = renderToStaticMarkup(
      React.createElement(ChatPane, {
        session,
        onChangeDraft: () => {},
        onRestoreDraft: () => {},
        recentSessions: [session],
        messages: [],
        messagesBySession: {},
        todosBySession: {},
        todoCompletedHiddenBySession: {},
        sessionStats: stats,
        contextUsage: stats.contextUsage,
        sessionStatsBySession: { [session.id]: stats },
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
        models: [model],
        modelCatalog: catalog,
        projectModel: model.fullId,
        onSendPrompt: async () => {},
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
      })
    );
    expect(chatHtml).toContain('aria-label="上下文已用 36%"');

    const sideChat = makeSession({
      id: "side-1",
      sessionKind: "side_chat",
      parentSessionId: session.id,
    });
    const sideHtml = renderToStaticMarkup(
      React.createElement(SideChatPanel, {
        mainSession: session,
        sideChats: [sideChat],
        activeSideChatId: sideChat.id,
        draftsByKey: new Map([["sess-1::side-1", EMPTY_COMPOSER_DRAFT]]),
        onChangeDraft: () => {},
        onTransferDraft: () => {},
        onRestoreDraft: () => {},
        messagesBySession: { [sideChat.id]: [] },
        sessionStatsBySession: {
          [sideChat.id]: makeStats({ sessionId: sideChat.id }),
        },
        liveSpeedBySession: {},
        models: [model],
        modelCatalog: catalog,
        projectModel: model.fullId,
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
      })
    );
    expect(sideHtml).toContain('aria-label="上下文已用 36%"');
  });
});
