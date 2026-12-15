import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentSessionRecord, ChatMessageView } from "@marisa/shared";
import {
  computeTurnScrollTop,
  extractUserTurnNavItems,
  formatUserTurnPreview,
  getNextTurnIndex,
  getTurnRailRowHeightClass,
  resolveActiveUserTurnId,
} from "../chatTurnNavigator";
import { ChatTurnNavigator } from "../../components/ChatTurnNavigator";
import { ChatPane } from "../../components/ChatPane";

function makeMessage(
  id: string,
  role: ChatMessageView["role"],
  content: string,
  timestamp = "2026-12-07T00:00:00Z"
): ChatMessageView {
  return { id, role, content, timestamp };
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

describe("chatTurnNavigator helpers", () => {
  it("extracts only user messages in chronological order and strips wire decorations", () => {
    const decoratedPrompt =
      '<skill name="deploy" location="/skills/deploy/SKILL.md">\n' +
      "References are relative to /skills/deploy\n" +
      "Deploy instructions\n" +
      "</skill>\n\n" +
      "<marisa_context>\n" +
      '<!--marisa_refs:{"refs":[{"kind":"file","folderId":"f1","folderAlias":"app","path":"src/App.tsx"}]}-->\n' +
      "context payload\n" +
      "</marisa_context>\n\n" +
      "帮我检查   App.tsx\n里的状态同步";

    const messages: ChatMessageView[] = [
      makeMessage("sys-1", "system", "系统提示"),
      makeMessage("u-1", "user", "第一条用户输入"),
      makeMessage("a-1", "assistant", "第一条回复"),
      makeMessage("u-2", "user", decoratedPrompt),
      makeMessage("a-2", "assistant", "第二条回复"),
      makeMessage("u-3", "user", "   \n  "),
    ];

    const turns = extractUserTurnNavItems(messages);
    expect(turns).toHaveLength(3);
    expect(turns[0]).toMatchObject({
      messageId: "u-1",
      index: 0,
      number: 1,
      label: "第一条用户输入",
    });
    expect(turns[1]).toMatchObject({
      messageId: "u-2",
      index: 1,
      number: 2,
      label: "帮我检查 App.tsx 里的状态同步",
    });
    expect(turns[2]).toMatchObject({
      messageId: "u-3",
      index: 2,
      number: 3,
      label: "#3",
    });
  });

  it("truncates overly long user prompt previews cleanly", () => {
    const longPrompt = "A".repeat(200);
    const preview = formatUserTurnPreview(longPrompt, 1, 20);
    expect(preview.length).toBe(20);
    expect(preview.endsWith("…")).toBe(true);
  });

  it("computes clamped scroll top for turn navigation", () => {
    const metrics = {
      scrollTop: 100,
      clientHeight: 500,
      scrollHeight: 1400,
    };
    expect(computeTurnScrollTop(10, metrics)).toBe(0);
    expect(computeTurnScrollTop(420, metrics)).toBe(400);
    expect(computeTurnScrollTop(1200, metrics)).toBe(900);
    expect(
      computeTurnScrollTop(300, {
        scrollTop: 0,
        clientHeight: 600,
        scrollHeight: 400,
      })
    ).toBe(0);
  });

  it("resolves active turn accurately across scroll positions", () => {
    const positions = [
      { messageId: "u-1", top: 20 },
      { messageId: "u-2", top: 460 },
      { messageId: "u-3", top: 1020 },
      { messageId: "u-4", top: 1580 },
    ];

    expect(
      resolveActiveUserTurnId([], {
        scrollTop: 0,
        clientHeight: 600,
        scrollHeight: 600,
      })
    ).toBeNull();

    expect(
      resolveActiveUserTurnId([positions[0]!], {
        scrollTop: 0,
        clientHeight: 600,
        scrollHeight: 2000,
      })
    ).toBe("u-1");

    // Non-scrollable short conversation defaults to the latest user turn
    expect(
      resolveActiveUserTurnId(
        [
          { messageId: "u-1", top: 20 },
          { messageId: "u-2", top: 220 },
        ],
        {
          scrollTop: 0,
          clientHeight: 700,
          scrollHeight: 500,
        }
      )
    ).toBe("u-2");

    // Top of scrollable conversation
    expect(
      resolveActiveUserTurnId(positions, {
        scrollTop: 0,
        clientHeight: 600,
        scrollHeight: 2200,
      })
    ).toBe("u-1");

    // Scrolled right to turn 2 (with 20px top padding)
    expect(
      resolveActiveUserTurnId(positions, {
        scrollTop: 440,
        clientHeight: 600,
        scrollHeight: 2200,
      })
    ).toBe("u-2");

    // Scrolled into turn 3's assistant response
    expect(
      resolveActiveUserTurnId(positions, {
        scrollTop: 1200,
        clientHeight: 600,
        scrollHeight: 2200,
      })
    ).toBe("u-3");

    // Scrolled to bottom resolves to the last turn even if its top is below anchorY
    expect(
      resolveActiveUserTurnId(positions, {
        scrollTop: 1596,
        clientHeight: 600,
        scrollHeight: 2200,
      })
    ).toBe("u-4");

    // Closely spaced adjacent user turns still stay pinned to the scrolled target
    expect(
      resolveActiveUserTurnId(
        [
          { messageId: "u-1", top: 20 },
          { messageId: "u-2", top: 400 },
          { messageId: "u-3", top: 470 },
        ],
        {
          scrollTop: 380,
          clientHeight: 600,
          scrollHeight: 2200,
        }
      )
    ).toBe("u-2");
  });

  it("adapts rail row density and supports keyboard index navigation", () => {
    expect(getTurnRailRowHeightClass(5)).toBe("h-3.5");
    expect(getTurnRailRowHeightClass(24)).toBe("h-2.5");
    expect(getTurnRailRowHeightClass(48)).toBe("h-2");

    expect(getNextTurnIndex("ArrowDown", 0, 3)).toBe(1);
    expect(getNextTurnIndex("ArrowDown", 2, 3)).toBe(0);
    expect(getNextTurnIndex("ArrowUp", 0, 3)).toBe(2);
    expect(getNextTurnIndex("ArrowUp", 2, 3)).toBe(1);
    expect(getNextTurnIndex("Home", 2, 3)).toBe(0);
    expect(getNextTurnIndex("End", 0, 3)).toBe(2);
    expect(getNextTurnIndex("Enter", 1, 3)).toBeNull();
    expect(getNextTurnIndex("ArrowDown", 0, 0)).toBeNull();
  });
});

describe("ChatTurnNavigator component rendering", () => {
  it("renders nothing when there are no user turns", () => {
    const html = renderToStaticMarkup(
      React.createElement(ChatTurnNavigator, {
        sessionId: "sess-1",
        turns: [],
        activeTurnId: null,
        onJumpToTurn: () => {},
      })
    );
    expect(html).toBe("");
  });

  it("renders a vertical column of horizontal bars with active state and jump labels", () => {
    const turns = extractUserTurnNavItems([
      makeMessage("u-1", "user", "初始化项目结构"),
      makeMessage("a-1", "assistant", "已完成初始化"),
      makeMessage("u-2", "user", "加上暗色主题支持"),
    ]);

    const html = renderToStaticMarkup(
      React.createElement(ChatTurnNavigator, {
        sessionId: "sess-1",
        turns,
        activeTurnId: "u-2",
        onJumpToTurn: () => {},
      })
    );

    expect(html).toContain('data-chat-turn-navigator="true"');
    expect(html).toContain('data-turn-bar-id="u-1"');
    expect(html).toContain('data-turn-bar-id="u-2"');
    expect(html).toContain("跳转到第 1 条用户输入：初始化项目结构");
    expect(html).toContain("跳转到第 2 条用户输入：加上暗色主题支持");
    expect(html).toContain('aria-current="location"');
    expect(html).toContain("w-5 bg-[var(--fg)]");
    expect(html).toContain("w-3 bg-[var(--fg-4)]");
  });
});

describe("ChatPane user turn navigator integration", () => {
  const baseChatPaneProps = (messages: ChatMessageView[]) => {
    const session = makeSession("root-1");
    return {
      session,
      onChangeDraft: () => {},
      onRestoreDraft: () => {},
      recentSessions: [session],
      messages,
      messagesBySession: { "root-1": messages },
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
    };
  };

  it("omits the user turn navigator when there are no user messages", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        ChatPane,
        baseChatPaneProps([makeMessage("a-1", "assistant", "仅有助手回复")])
      )
    );
    expect(html).not.toContain('data-chat-turn-navigator="true"');
    expect(html).not.toContain("data-user-turn-id=");
  });

  it("renders user turn anchors and horizontal bar navigation for every user input", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        ChatPane,
        baseChatPaneProps([
          makeMessage("u-1", "user", "分析当前架构"),
          makeMessage("a-1", "assistant", "这是分析结果"),
          makeMessage("u-2", "user", "给右侧加一个导航条"),
          makeMessage("a-2", "assistant", "已添加导航条"),
        ])
      )
    );

    expect(html).toContain('data-user-turn-id="u-1"');
    expect(html).toContain('data-user-turn-id="u-2"');
    expect(html).toContain('data-chat-turn-navigator="true"');
    expect(html).toContain('data-turn-bar-id="u-1"');
    expect(html).toContain('data-turn-bar-id="u-2"');
  });
});
