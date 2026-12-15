import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  AgentSessionRecord,
  ChatMessageView,
  ProjectFolder,
  SessionTokenStats,
  SshServer,
} from "@marisa/shared";
import type {
  LiveStreamingSpeed,
  SubagentRunSummary,
} from "../../state/useMarisaStore";
import {
  collectAncestorSessionIds,
  collectDescendantSubagents,
  resolveSubagentName,
  resolveSubagentTokenUsage,
  resolveSubagentWorkspace,
} from "../subagents";
import { sessionDisplayStatus, SessionDisplayStatus } from "../sessionActivity";
import { ChatPane } from "../../components/ChatPane";
import { SubagentDetailPanel } from "../../components/SubagentDetailPanel";
import { SubagentFloatingWindow } from "../../components/SubagentFloatingWindow";

function makeSession(
  id: string,
  overrides: Partial<AgentSessionRecord> = {}
): AgentSessionRecord {
  return {
    id,
    projectId: "proj-1",
    scope: "subagent",
    folderId: "fld-local",
    parentSessionId: "root-1",
    linkedTaskId: null,
    title: id,
    model: "anthropic/claude-sonnet-4-5",
    thinkingLevel: "medium",
    approvalMode: "smart",
    status: "idle",
    nodeHost: "local",
    createdAt: "2026-12-05T00:00:00Z",
    updatedAt: "2026-12-05T00:00:00Z",
    ...overrides,
  };
}

function makeStats(
  sessionId: string,
  directTotal: number,
  subagentTotal = 0
): SessionTokenStats {
  return {
    sessionId,
    direct: {
      inputTokens: Math.round(directTotal * 0.8),
      outputTokens: Math.round(directTotal * 0.2),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: directTotal,
      costUsd: 0.02,
    },
    subagents: {
      inputTokens: Math.round(subagentTotal * 0.8),
      outputTokens: Math.round(subagentTotal * 0.2),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: subagentTotal,
      costUsd: 0.01,
    },
    total: {
      inputTokens: Math.round((directTotal + subagentTotal) * 0.8),
      outputTokens: Math.round((directTotal + subagentTotal) * 0.2),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: directTotal + subagentTotal,
      costUsd: 0.03,
    },
    directResponseCount: 1,
    subagentResponseCount: subagentTotal > 0 ? 1 : 0,
    totalResponseCount: subagentTotal > 0 ? 2 : 1,
    avgOutputTokensPerSec: 42.5,
    lastOutputTokensPerSec: 42.5,
    peakOutputTokensPerSec: 42.5,
    avgTtftMs: 500,
    totalDurationMs: 2000,
    modelDurationMs: 2500,
    toolDurationMs: 1200,
    contextUsage: null,
    byModel: [],
    lastUpdatedAt: "2026-12-05T00:00:00Z",
  };
}

const localFolder: ProjectFolder = {
  id: "fld-local",
  projectId: "proj-1",
  alias: "web-client",
  locationType: "local",
  sshServerId: null,
  path: "/Users/demo/workspace/web-client",
  description: "",
  createdAt: "2026-12-05T00:00:00Z",
  updatedAt: "2026-12-05T00:00:00Z",
};

const remoteFolder: ProjectFolder = {
  id: "fld-remote",
  projectId: "proj-1",
  alias: "gpu-trainer",
  locationType: "ssh",
  sshServerId: "srv-1",
  path: "/data/projects/trainer",
  description: "",
  createdAt: "2026-12-05T00:00:00Z",
  updatedAt: "2026-12-05T00:00:00Z",
};

const remoteServer: SshServer = {
  id: "srv-1",
  name: "gpu-a100-lab",
  host: "10.0.0.8",
  port: 22,
  username: "dev",
  authMethod: "key",
  privateKeyPath: "~/.ssh/id_ed25519",
  hasStoredSecret: true,
  os: "linux",
  arch: "x86_64",
  notes: "",
  proxyEnabled: true,
  proxyBashEnabled: false,
  upstreamProxyMode: "system",
  upstreamProxyUrl: null,
  defaultApprovalMode: "smart",
  status: "connected",
  deployedAgentVersion: "0.2.1",
  lastError: null,
  createdAt: "2026-12-05T00:00:00Z",
  updatedAt: "2026-12-05T00:00:00Z",
};

const folderMap = new Map<string, ProjectFolder>([
  [localFolder.id, localFolder],
  [remoteFolder.id, remoteFolder],
]);
const serverMap = new Map<string, SshServer>([[remoteServer.id, remoteServer]]);

describe("subagents helpers", () => {
  it("keeps every ancestor running until the last active descendant settles", () => {
    const root = makeSession("root", { scope: "project", parentSessionId: null });
    const parent = makeSession("parent", { parentSessionId: root.id });
    const grandchild = makeSession("grandchild", { parentSessionId: parent.id, status: "waiting_approval" });
    const sibling = makeSession("sibling", { parentSessionId: root.id, status: "starting" });
    const side = makeSession("side", { scope: "folder", sessionKind: "side_chat", parentSessionId: root.id, status: "running" });
    const records = [root, parent, grandchild, sibling, side];
    expect(sessionDisplayStatus(records)(root)).toBe("running");
    expect(sessionDisplayStatus(records)(parent)).toBe("running");
    grandchild.status = "idle";
    expect(sessionDisplayStatus(records)(root)).toBe("running");
    expect(sessionDisplayStatus(records)(parent)).toBe("idle");
    sibling.status = "paused";
    expect(sessionDisplayStatus(records)(root)).toBe("idle");
  });
  it("collects direct and nested descendant subagents in pre-order and guards against cycles", () => {
    const childA: SubagentRunSummary = {
      subSession: makeSession("sub-a", { title: "Worker A", parentSessionId: "root-1" }),
      folderAlias: "web-client",
      prompt: "do A",
      completed: true,
    };
    const grandChild: SubagentRunSummary = {
      subSession: makeSession("sub-a-1", { title: "Worker A1", parentSessionId: "sub-a" }),
      folderAlias: "gpu-trainer",
      prompt: "do A1",
      completed: false,
    };
    const childB: SubagentRunSummary = {
      subSession: makeSession("sub-b", { title: "Worker B", parentSessionId: "root-1" }),
      folderAlias: "web-client",
      prompt: "do B",
      completed: true,
    };

    const flattened = collectDescendantSubagents("root-1", {
      "root-1": [childA, childB],
      "sub-a": [grandChild],
      "sub-a-1": [childA], // artificial cycle
    });

    expect(
      flattened.map((item) => ({
        id: item.run.subSession.id,
        depth: item.depth,
        parent: item.parentSessionId,
      }))
    ).toEqual([
      { id: "sub-a", depth: 0, parent: "root-1" },
      { id: "sub-a-1", depth: 1, parent: "sub-a" },
      { id: "sub-b", depth: 0, parent: "root-1" },
    ]);
  });

  it("collects ancestor session IDs across sessions and subagent maps", () => {
    const root = makeSession("root-1", { scope: "project", parentSessionId: null });
    const child = makeSession("sub-a", { parentSessionId: "root-1" });
    const grand = makeSession("sub-a-1", { parentSessionId: "sub-a" });
    expect(
      collectAncestorSessionIds("sub-a-1", [root, child], {
        "sub-a": [
          {
            subSession: grand,
            folderAlias: "web-client",
            prompt: "work",
            completed: false,
          },
        ],
      })
    ).toEqual(["sub-a", "root-1"]);
  });

  it("resolves subagent name without leaking prompt body", () => {
    const withTitle: SubagentRunSummary = {
      subSession: makeSession("sub-1", { title: "前端排查" }),
      folderAlias: "web-client",
      prompt: "very long prompt text",
      completed: true,
    };
    const withoutTitle: SubagentRunSummary = {
      subSession: makeSession("sub-2", { title: "   " }),
      folderAlias: "web-client",
      prompt: "very long prompt text",
      completed: true,
    };
    expect(resolveSubagentName(withTitle)).toBe("前端排查");
    expect(resolveSubagentName(withoutTitle)).toBe("web-client");
  });

  it("resolves local and remote workspace labels and full path tooltips", () => {
    const localRun: SubagentRunSummary = {
      subSession: makeSession("sub-1", { folderId: "fld-local", nodeHost: "local" }),
      folderAlias: "web-client",
      prompt: "local work",
      completed: true,
    };
    const remoteRun: SubagentRunSummary = {
      subSession: makeSession("sub-2", { folderId: "fld-remote", nodeHost: "srv-1" }),
      folderAlias: "gpu-trainer",
      prompt: "remote work",
      completed: false,
    };

    expect(resolveSubagentWorkspace(localRun, folderMap, serverMap)).toEqual({
      label: "local · web-client",
      dirAlias: "web-client",
      hostLabel: "local",
      path: "/Users/demo/workspace/web-client",
      isRemote: false,
      tooltip: "/Users/demo/workspace/web-client",
    });
    expect(resolveSubagentWorkspace(remoteRun, folderMap, serverMap)).toEqual({
      label: "gpu-a100-lab · gpu-trainer",
      dirAlias: "gpu-trainer",
      hostLabel: "gpu-a100-lab",
      path: "/data/projects/trainer",
      isRemote: true,
      tooltip: "gpu-a100-lab: /data/projects/trainer",
    });
  });

  it("resolves subagent direct tokens, message fallback, and live streaming delta without double counting", () => {
    const statsBySession = {
      "sub-1": makeStats("sub-1", 12400, 9900),
    };
    const messagesBySession: Record<string, ChatMessageView[]> = {
      "sub-1": [
        {
          id: "m1",
          role: "assistant",
          content: "done",
          timestamp: "2026-12-05T00:00:00Z",
          usage: {
            inputTokens: 1000,
            outputTokens: 200,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 1200,
            costUsd: 0,
            provider: "anthropic",
            model: "anthropic/claude-sonnet-4-5",
            durationMs: 1000,
            ttftMs: 100,
            generationDurationMs: 900,
            outputTokensPerSec: 20,
          },
        },
        {
          id: "m2-live",
          role: "assistant",
          content: "streaming...",
          timestamp: "2026-12-05T00:01:00Z",
        },
      ],
    };
    const liveSpeedBySession: Record<string, LiveStreamingSpeed> = {
      "sub-1": {
        messageId: "m2-live",
        outputTokens: 300,
        elapsedMs: 1500,
        outputTokensPerSec: 200,
        estimated: true,
      },
    };

    // Uses direct (12400, not total 22300) + unfinished live delta (300)
    const streaming = resolveSubagentTokenUsage(
      "sub-1",
      statsBySession,
      messagesBySession,
      liveSpeedBySession
    );
    expect(streaming.totalTokens).toBe(12700);
    expect(streaming.estimated).toBe(true);

    // Once m1 already has usage and live points at m1, does not double-count
    const finalized = resolveSubagentTokenUsage(
      "sub-1",
      statsBySession,
      messagesBySession,
      {
        "sub-1": {
          messageId: "m1",
          outputTokens: 200,
          elapsedMs: 900,
          outputTokensPerSec: 20,
          estimated: false,
        },
      }
    );
    expect(finalized.totalTokens).toBe(12400);
    expect(finalized.estimated).toBe(false);
  });
});

describe("SubagentFloatingWindow", () => {
  it("renders nothing when there are no subagents", () => {
    const html = renderToStaticMarkup(
      React.createElement(SubagentFloatingWindow, {
        session: makeSession("root-1", { scope: "project" }),
        runs: [],
        selectedSubagentId: null,
        folderMap,
        serverMap,
        sessionStatsBySession: {},
        messagesBySession: {},
        liveSpeedBySession: {},
        onSelectSubagent: () => {},
      })
    );
    expect(html).toBe("");
  });

  it("renders only status, workspace, name, and token count — never final output or prompt content", () => {
    const secretSummary = "SUPER_LONG_FINAL_OUTPUT_MUST_NOT_APPEAR_IN_FLOATING_WINDOW";
    const secretPrompt = "SECRET_PROMPT_CONTENT_MUST_NOT_APPEAR";
    const secretMessage = "SECRET_CHAT_BODY_MUST_NOT_APPEAR";

    const runA: SubagentRunSummary = {
      subSession: makeSession("sub-a", {
        title: "修复前端布局",
        status: "running",
        folderId: "fld-local",
        nodeHost: "local",
      }),
      folderAlias: "web-client",
      prompt: secretPrompt,
      summary: secretSummary,
      completed: false,
    };
    const runB: SubagentRunSummary = {
      subSession: makeSession("sub-b", {
        title: "训练脚本排查",
        status: "idle",
        folderId: "fld-remote",
        nodeHost: "srv-1",
        parentSessionId: "sub-a",
      }),
      folderAlias: "gpu-trainer",
      prompt: secretPrompt,
      summary: secretSummary,
      completed: true,
    };

    const html = renderToStaticMarkup(
      React.createElement(SubagentFloatingWindow, {
        session: makeSession("root-1", { scope: "project" }),
        runs: [
          { run: runA, depth: 0, parentSessionId: "root-1" },
          { run: runB, depth: 1, parentSessionId: "sub-a" },
        ],
        selectedSubagentId: "sub-b",
        folderMap,
        serverMap,
        sessionStatsBySession: {
          "sub-a": makeStats("sub-a", 12400),
          "sub-b": makeStats("sub-b", 3850),
        },
        messagesBySession: {
          "sub-a": [
            {
              id: "m-1",
              role: "assistant",
              content: secretMessage,
              timestamp: "2026-12-05T00:00:00Z",
            },
          ],
        },
        liveSpeedBySession: {},
        onSelectSubagent: () => {},
      })
    );

    expect(html).toContain('aria-label="切换到拓扑"');
    // Required 4 fields
    expect(html).toContain("修复前端布局");
    expect(html).toContain("运行中");
    expect(html).toContain("local · web-client");
    expect(html).toContain("12.4K tok");

    expect(html).toContain("训练脚本排查");
    expect(html).toContain("已完成");
    expect(html).toContain("gpu-a100-lab · gpu-trainer");
    expect(html).toContain("3.9K tok");

    // Selected state
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-pressed="false"');

    // No content leaked into the floating window
    expect(html).not.toContain(secretSummary);
    expect(html).not.toContain(secretPrompt);
    expect(html).not.toContain(secretMessage);
  });
});

describe("SubagentDetailPanel", () => {
  it("renders full subagent content, working directory path, nested children, and follow-up controls", () => {
    const parentRun: SubagentRunSummary = {
      subSession: makeSession("sub-a", {
        title: "前端重构",
        status: "idle",
        folderId: "fld-local",
      }),
      folderAlias: "web-client",
      prompt: "重构侧边栏",
      summary: "已完成重构",
      completed: true,
      steers: [
        { text: "已经送达的指令", timestamp: "2026-12-05T00:00:01Z" },
        { text: "待送达的新指令", timestamp: "2026-12-05T00:00:02Z" },
      ],
    };
    const childRun: SubagentRunSummary = {
      subSession: makeSession("sub-a-1", {
        title: "样式验证",
        status: "running",
        folderId: "fld-remote",
        nodeHost: "srv-1",
        parentSessionId: "sub-a",
      }),
      folderAlias: "gpu-trainer",
      prompt: "验证样式",
      completed: false,
    };

    const runs = [
      { run: parentRun, depth: 0, parentSessionId: "root-1" },
      { run: childRun, depth: 1, parentSessionId: "sub-a" },
    ];

    const html = renderToStaticMarkup(
      React.createElement(SubagentDetailPanel, {
        runs,
        selectedRun: runs[0],
        messagesBySession: {
          "sub-a": [
            {
              id: "u1",
              role: "user",
              content: "已经送达的指令",
              timestamp: "2026-12-05T00:00:01Z",
            },
            {
              id: "a1",
              role: "assistant",
              content: "这里展示了子 Agent 的具体执行报告。",
              thinking: "内部推理过程",
              timestamp: "2026-12-05T00:00:05Z",
            },
          ],
        },
        todosBySession: {},
        sessionStatsBySession: {
          "sub-a": makeStats("sub-a", 8400),
          "sub-a-1": makeStats("sub-a-1", 1500),
        },
        liveSpeedBySession: {},
        pendingQuestions: [],
        pendingApprovals: [],
        folderMap,
        serverMap,
        onSelectSubagent: () => {},
        onLoadMessages: async () => {},
        onLoadTodos: async () => {},
        onLoadTokenStats: async () => null,
        onSendPrompt: async () => {},
        onPauseSubagent: async () => parentRun.subSession,
        onResumeSubagent: async () => parentRun.subSession,
        onRespondQuestion: async () => {},
        onRespondApproval: async () => {},
      })
    );

    expect(html).toContain("前端重构");
    expect(html).toContain("/Users/demo/workspace/web-client");
    expect(html).toContain("8.4K tok");
    expect(html).toContain("这里展示了子 Agent 的具体执行报告。");
    expect(html).toContain("思考过程");
    expect(html).toContain("样式验证");
    expect(html).toContain("发起追问…");
    // Steer already present in messages should not be duplicated as a pending badge
    expect(html.match(/已经送达的指令/g)).toHaveLength(1);
    expect(html).toContain("待送达的新指令");
  });

  it("renders steer, followUp, and pause controls when the subagent is active", () => {
    const runningRun: SubagentRunSummary = {
      subSession: makeSession("sub-run", {
        title: "运行中任务",
        status: "running",
      }),
      folderAlias: "web-client",
      prompt: "run tests",
      completed: false,
    };
    const runs = [{ run: runningRun, depth: 0, parentSessionId: "root-1" }];
    const html = renderToStaticMarkup(
      React.createElement(SubagentDetailPanel, {
        runs,
        selectedRun: runs[0],
        messagesBySession: {},
        todosBySession: {},
        sessionStatsBySession: {},
        liveSpeedBySession: {},
        pendingQuestions: [],
        pendingApprovals: [],
        folderMap,
        serverMap,
        onSelectSubagent: () => {},
        onLoadMessages: async () => {},
        onLoadTodos: async () => {},
        onLoadTokenStats: async () => null,
        onSendPrompt: async () => {},
        onPauseSubagent: async () => runningRun.subSession,
        onResumeSubagent: async () => runningRun.subSession,
        onRespondQuestion: async () => {},
        onRespondApproval: async () => {},
      })
    );

    expect(html).toContain("暂停");
    expect(html).toContain("插队");
    expect(html).toContain("追问");
  });

  it("renders running server_bash tool calls with resolved folder alias, host, and relative cwd", () => {
    const runningRun: SubagentRunSummary = {
      subSession: makeSession("sub-bash", {
        title: "检查服务",
        status: "running",
      }),
      folderAlias: "gpu-trainer",
      prompt: "check service",
      completed: false,
    };
    const runs = [{ run: runningRun, depth: 0, parentSessionId: "root-1" }];
    const html = renderToStaticMarkup(
      React.createElement(SubagentDetailPanel, {
        runs,
        selectedRun: runs[0],
        messagesBySession: {
          "sub-bash": [
            {
              id: "m-bash",
              role: "assistant",
              content: "",
              timestamp: "2026-12-05T00:00:00Z",
              toolCalls: [
                {
                  toolCallId: "tc-sub-sb",
                  toolName: "server_bash",
                  intent: "检查部署脚本",
                  args: {
                    folderIdOrAlias: "fld-remote",
                    cwd: "deploy",
                    command: "ls -la",
                  },
                  status: "running",
                  output: "",
                },
              ],
            },
          ],
        },
        todosBySession: {},
        sessionStatsBySession: {},
        liveSpeedBySession: {},
        pendingQuestions: [],
        pendingApprovals: [],
        folderMap,
        serverMap,
        onSelectSubagent: () => {},
        onLoadMessages: async () => {},
        onLoadTodos: async () => {},
        onLoadTokenStats: async () => null,
        onSendPrompt: async () => {},
        onPauseSubagent: async () => runningRun.subSession,
        onResumeSubagent: async () => runningRun.subSession,
        onRespondQuestion: async () => {},
        onRespondApproval: async () => {},
      })
    );

    expect(html).toContain("server_bash");
    expect(html).toContain("gpu-a100-lab · gpu-trainer");
    expect(html).toContain("/data/projects/trainer/deploy");
    expect(html).toContain("$ ls -la");
    expect(html).not.toContain("fld-remote");
  });
});

describe("ChatPane subagent layout", () => {
  it("shows subagents in the top-right floating window without rendering subagent final output in the chat stream", () => {
    const mainSession = makeSession("root-1", {
      scope: "project",
      folderId: null,
      parentSessionId: null,
      title: "主协调会话",
    });
    const subRun: SubagentRunSummary = {
      subSession: makeSession("sub-1", {
        title: "代码分析子Agent",
        status: "idle",
        folderId: "fld-local",
      }),
      folderAlias: "web-client",
      prompt: "分析架构",
      summary: "LONG_SUBAGENT_SUMMARY_SHOULD_NOT_RENDER_IN_CHAT_PANE",
      completed: true,
    };

    const pane = React.createElement(ChatPane, {
        session: mainSession,
        onChangeDraft: () => {},
        onRestoreDraft: () => {},
        recentSessions: [mainSession],
        messages: [
          {
            id: "m-main",
            role: "assistant",
            content: "主 Agent 的结论输出",
            timestamp: "2026-12-05T00:00:00Z",
          },
        ],
        messagesBySession: {
          "root-1": [
            {
              id: "m-main",
              role: "assistant",
              content: "主 Agent 的结论输出",
              timestamp: "2026-12-05T00:00:00Z",
            },
          ],
        },
        todosBySession: {},
        todoCompletedHiddenBySession: {},
        sessionStats: null,
        sessionStatsBySession: {
          "sub-1": makeStats("sub-1", 5600),
        },
        sessionStatsLoading: false,
        sessionStatsError: null,
        liveSpeed: null,
        liveSpeedBySession: {},
        subagentRuns: [{ run: subRun, depth: 0, parentSessionId: "root-1" }],
        selectedSubagentId: null,
        pendingQuestions: [],
        pendingApprovals: [],
        folders: [localFolder],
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
      });
    const html = renderToStaticMarkup(pane);

    expect(html).toContain("主 Agent 的结论输出");
    expect(html).toContain("代码分析子Agent");
    expect(html).toContain("local · web-client");
    expect(html).toContain("5.6K tok");
    expect(html).toContain("已完成");
    expect(html).not.toContain("LONG_SUBAGENT_SUMMARY_SHOULD_NOT_RENDER_IN_CHAT_PANE");
    const nested = makeSession("nested", { parentSessionId: subRun.subSession.id, status: "running" });
    const display = sessionDisplayStatus([mainSession, subRun.subSession, nested]);
    const working = renderToStaticMarkup(React.createElement(SessionDisplayStatus.Provider, { value: display }, pane));
    expect(working).toContain("<span>运行中</span>");
    expect(working).toContain('title="停止"');
    expect(working).toContain('aria-label="发送"');

  });
});
