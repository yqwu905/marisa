import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentSessionRecord, ChatMessageView } from "@marisa/shared";
import { resolveAssistantMessageActions } from "../messageActions";
import { ChatPane } from "../../components/ChatPane";
import { invokeCmd } from "../tauri";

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
      showBar: true,
    });
    expect(actions.get("a-3")).toEqual({
      canCopy: true,
      copyText: "运行 `pnpm build:desktop` 即可。",
      canFork: true,
      forkTargetId: "a-3",
      showBar: true,
    });
  });

  it("hides actions on the active turn while running, while preserving actions on earlier completed turns", () => {
    const messages: ChatMessageView[] = [
      makeMessage("u-1", "user", "第一轮"),
      makeMessage("a-1", "assistant", "第一轮回答"),
      makeMessage("u-2", "user", "第二轮"),
      makeMessage("a-2", "assistant", "正在输出中..."),
    ];

    const actions = resolveAssistantMessageActions(messages, {
      isRunning: true,
    });

    expect(actions.has("a-1")).toBe(true);
    expect(actions.has("a-2")).toBe(false);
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
      makeMessage("a-live", "assistant", "半句话"),
    ];
    expect(
      resolveAssistantMessageActions(streamingOnly, {
        isRunning: false,
        activeStreamingMessageId: "a-live",
      }).size
    ).toBe(0);
  });

  it("omits copy for tool-only completed responses while allowing fork, and skips empty failed stubs", () => {
    const toolOnly: ChatMessageView[] = [
      makeMessage("u-1", "user", "创建文件"),
      makeMessage("a-1", "assistant", "   ", {
        toolCalls: [
          {
            toolCallId: "tc-1",
            toolName: "write",
            args: { path: "a.txt" },
            status: "done",
            output: "ok",
          },
        ],
      }),
    ];
    const toolOnlyActions = resolveAssistantMessageActions(toolOnly, {
      isRunning: false,
    });
    expect(toolOnlyActions.get("a-1")).toEqual({
      canCopy: false,
      copyText: "   ",
      canFork: true,
      forkTargetId: "a-1",
      showBar: true,
    });

    const emptyFailed: ChatMessageView[] = [
      makeMessage("u-1", "user", "测试"),
      makeMessage("a-empty", "assistant", ""),
      makeMessage("err-1", "system", "错误：429"),
    ];
    expect(
      resolveAssistantMessageActions(emptyFailed, { isRunning: false }).size
    ).toBe(0);

    const completedThenEmptyFail: ChatMessageView[] = [
      makeMessage("u-1", "user", "测试"),
      makeMessage("a-real", "assistant", "先执行一步", {
        toolCalls: [
          {
            toolCallId: "tc-1",
            toolName: "read",
            args: {},
            status: "done",
            output: "ok",
          },
        ],
      }),
      makeMessage("a-empty", "assistant", ""),
      makeMessage("err-1", "system", "错误：超时"),
    ];
    const fallbackActions = resolveAssistantMessageActions(
      completedThenEmptyFail,
      { isRunning: false }
    );
    expect(fallbackActions.has("a-real")).toBe(true);
    expect(fallbackActions.has("a-empty")).toBe(false);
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
      showBar: true,
    });
  });
});

describe("ChatPane message action bar rendering", () => {
  it("renders copy and fork buttons below completed assistant turns only", () => {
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

    const idleHtml = renderChatPaneMarkup(makeSession("s1", { status: "idle" }), messages);
    expect(idleHtml.match(/data-action="copy"/g)).toHaveLength(2);
    expect(idleHtml.match(/data-action="fork"/g)).toHaveLength(2);

    const runningHtml = renderChatPaneMarkup(
      makeSession("s1", { status: "running" }),
      messages
    );
    expect(runningHtml.match(/data-action="copy"/g)).toHaveLength(1);
    expect(runningHtml.match(/data-action="fork"/g)).toHaveLength(1);
  });
});

describe("mock fork_session command", () => {
  it("forks a session up to the target assistant message with deduplicated title", async () => {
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

    const fork1 = await invokeCmd("fork_session", {
      input: {
        sourceSessionId: created.id,
        messageId: assistants[0]!.id,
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

    // Cleanup mock sessions
    await invokeCmd("delete_session", { sessionId: fork2.id });
    await invokeCmd("delete_session", { sessionId: fork1.id });
    await invokeCmd("delete_session", { sessionId: created.id });
  });
});
