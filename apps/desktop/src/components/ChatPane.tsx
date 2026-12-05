import React, { useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowUp,
  BarChart3,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Clock,
  Columns3,
  CornerDownLeft,
  Laptop,
  Loader2,
  Server,
  Settings,
  Shield,
  Sparkles,
  Square,
  Wrench,
  Zap,
} from "lucide-react";
import type {
  AgentSessionRecord,
  ApprovalDecision,
  ApprovalMode,
  ApprovalRequest,
  AskUserQuestionRequest,
  AskUserQuestionResponse,
  ChatMessageView,
  ProjectFolder,
  ProjectTask,
  SessionTodoState,
  SessionTokenStats,
  SshServer,
} from "@marisa/shared";
import type {
  LiveStreamingSpeed,
  SubagentRunSummary,
} from "../state/useMarisaStore";
import {
  formatCostUsd,
  formatDurationMs,
  formatTokenCount,
  formatTokenExact,
  formatTokenSpeed,
} from "../lib/tokenFormat";
import { DiffViewer, LightweightMarkdown } from "../lib/markdown";
import { ApprovalCard } from "./ApprovalCard";
import { ToolCallIntent } from "./ToolCallIntent";
import {
  AskUserQuestionCard,
  AskUserQuestionResultCard,
} from "./AskUserQuestionCard";
import { SubagentCard, SubagentToolCallPill } from "./SubagentCard";
import { TodoDock, TodoToolCallPill } from "./TodoDock";
import { ModelPicker } from "./ModelPicker";
import type { ModelOption } from "../lib/modelOptions";

interface ChatPaneProps {
  session: AgentSessionRecord | null;
  recentSessions: AgentSessionRecord[];
  messages: ChatMessageView[];
  messagesBySession: Record<string, ChatMessageView[]>;
  todosBySession: Record<string, SessionTodoState>;
  todoCompletedHiddenBySession: Record<string, number[]>;
  sessionStats: SessionTokenStats | null;
  sessionStatsLoading: boolean;
  sessionStatsError: string | null;
  liveSpeed: LiveStreamingSpeed | null;
  subagentRuns: SubagentRunSummary[];
  subagentsByParent: Record<string, SubagentRunSummary[]>;
  pendingQuestions: AskUserQuestionRequest[];
  pendingApprovals: ApprovalRequest[];
  folders: ProjectFolder[];
  servers: SshServer[];
  tasks: ProjectTask[];
  models: ModelOption[];
  modelCatalog: Map<string, ModelOption>;
  projectModel: string | null;
  onSendPrompt: (
    sessionId: string,
    text: string,
    streamingBehavior?: "steer" | "followUp"
  ) => Promise<void>;
  onAbort: (sessionId: string) => Promise<void>;
  onUpdateConfig: (
    sessionId: string,
    patch: {
      model?: string | null;
      thinkingLevel?: string | null;
      approvalMode?: ApprovalMode;
    }
  ) => Promise<void>;
  onRespondQuestion: (response: AskUserQuestionResponse) => Promise<void>;
  onRespondApproval: (decision: ApprovalDecision) => Promise<void>;
  onLoadSessionMessages: (sessionId: string) => Promise<void>;
  onLoadSessionTodos: (sessionId: string) => Promise<void>;
  onPauseSubagent: (sessionId: string) => Promise<AgentSessionRecord>;
  onResumeSubagent: (
    sessionId: string,
    opts?: {
      prompt?: string | null;
      model?: string | null;
      thinkingLevel?: string | null;
    }
  ) => Promise<AgentSessionRecord>;
  onSteerSubagent: (sessionId: string, text: string) => Promise<boolean>;
  onRetrySessionStats: (sessionId: string) => void;
  onCreateQuickProjectSession: () => void;
  onSelectSession: (projectId: string, sessionId: string) => void;
  onFocusTask: (taskId: string) => void;
  onOpenTasksBoard: () => void;
  onOpenSettings: () => void;
  onOpenGlobalTokenStats: (projectId?: string | null) => void;
}

const THINKING_LEVELS = ["off", "low", "medium", "high"];

function effortLabel(level: string): string {
  switch (level) {
    case "off":
      return "Off";
    case "minimal":
      return "Minimal";
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "XHigh";
    case "max":
      return "Max";
    default:
      return level;
  }
}

function approvalToneClass(mode: ApprovalMode): string {
  switch (mode) {
    case "smart":
      return "text-[var(--warning-text)]";
    case "auto":
      return "text-[var(--success-text)]";
    case "ask":
      return "text-[var(--fg-2)]";
  }
}

export const ChatPane: React.FC<ChatPaneProps> = ({
  session,
  recentSessions,
  messages,
  messagesBySession,
  todosBySession,
  todoCompletedHiddenBySession,
  sessionStats,
  sessionStatsLoading,
  sessionStatsError,
  liveSpeed,
  subagentRuns,
  subagentsByParent,
  pendingQuestions,
  pendingApprovals,
  folders,
  servers,
  tasks,
  models,
  modelCatalog,
  projectModel,
  onSendPrompt,
  onAbort,
  onUpdateConfig,
  onRespondQuestion,
  onRespondApproval,
  onLoadSessionMessages,
  onLoadSessionTodos,
  onPauseSubagent,
  onResumeSubagent,
  onSteerSubagent,
  onRetrySessionStats,
  onCreateQuickProjectSession,
  onSelectSession,
  onFocusTask,
  onOpenTasksBoard,
  onOpenSettings,
  onOpenGlobalTokenStats,
}) => {
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [openThinkingIds, setOpenThinkingIds] = useState<Record<string, boolean>>({});
  const [statsExpanded, setStatsExpanded] = useState(false);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setStatsExpanded(false);
  }, [session?.id]);

  const serverMap = React.useMemo(
    () => new Map(servers.map((s) => [s.id, s])),
    [servers]
  );
  const folderMap = React.useMemo(
    () => new Map(folders.map((f) => [f.id, f])),
    [folders]
  );

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [
    messages.length,
    subagentRuns.length,
    pendingApprovals.length,
    pendingQuestions.length,
  ]);

  if (!session) {
    return (
      <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-6 bg-[var(--bg)] p-8">
        <div className="flex flex-col items-center gap-3">
          <div className="flex h-12 w-12 items-center justify-center rounded-[12px] border border-[var(--border-strong)] bg-[var(--surface-2)] text-[20px] font-bold tracking-tight text-[var(--fg)] shadow-[var(--shadow-card)]">
            M
          </div>
          <h2 className="text-[18px] font-semibold tracking-tight text-[var(--fg)]">
            Marisa
          </h2>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            onClick={onCreateQuickProjectSession}
            className="orca-btn-primary h-9 px-4 text-[13px]"
          >
            <Sparkles className="h-4 w-4" />
            新建协调会话
          </button>
          <button
            type="button"
            onClick={onOpenTasksBoard}
            className="orca-btn-ghost h-9 px-3.5 text-[13px]"
          >
            <Columns3 className="h-4 w-4" />
            任务看板
          </button>
          <button
            type="button"
            onClick={onOpenSettings}
            className="orca-btn-ghost h-9 px-3.5 text-[13px]"
          >
            <Settings className="h-4 w-4" />
            设置
          </button>
        </div>

        {recentSessions.length > 0 && (
          <div className="w-full max-w-md overflow-hidden rounded-[11px] border border-[var(--border-card)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
            <div className="border-b border-[var(--border)] px-3.5 py-2 text-[11.5px] font-medium text-[var(--fg-3)]">
              最近会话
            </div>
            <div className="divide-y divide-[var(--border)]">
              {recentSessions.slice(0, 5).map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => onSelectSession(s.projectId, s.id)}
                  className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-[13px] text-[var(--fg-2)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        s.status === "running" ||
                        s.status === "starting" ||
                        s.status === "waiting_approval" ||
                        s.status === "waiting_input"
                          ? "bg-[var(--working)]"
                          : s.status === "error"
                          ? "bg-[var(--danger)]"
                          : s.status === "paused"
                          ? "bg-[var(--fg-4)]"
                          : "bg-[var(--success)]"
                      }`}
                    />
                    <span className="truncate">{s.title}</span>
                  </span>
                  {s.model && (
                    <span className="font-mono-code shrink-0 text-[11px] text-[var(--fg-3)]">
                      {s.model.split("/").pop()}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  const currentModel = session.model ? modelCatalog.get(session.model) : undefined;
  const inheritedModel = projectModel ? modelCatalog.get(projectModel) : undefined;
  const customModel = (currentModel ?? (!session.model ? inheritedModel : undefined))?.custom;
  const levels = customModel?.thinkingLevels ?? THINKING_LEVELS;
  const defaultThinking = customModel?.defaultThinkingLevel ?? "medium";
  const currentThinking = session.thinkingLevel ?? defaultThinking;

  const isRunning =
    session.status === "running" ||
    session.status === "starting" ||
    session.status === "waiting_approval" ||
    session.status === "waiting_input";
  const folder = session.folderId ? folderMap.get(session.folderId) : undefined;
  const sshServer =
    session.nodeHost !== "local" ? serverMap.get(session.nodeHost) : undefined;
  const linkedTask = session.linkedTaskId
    ? tasks.find((t) => t.id === session.linkedTaskId)
    : undefined;

  const sessionQuestions = pendingQuestions.filter(
    (q) => q.sessionId === session.id || q.rootSessionId === session.id
  );
  const sessionApprovals = pendingApprovals.filter(
    (a) => a.sessionId === session.id || a.rootSessionId === session.id
  );
  const sessionTodos = todosBySession[session.id];
  const hiddenCompletedTodoIds = todoCompletedHiddenBySession[session.id] ?? [];

  const handleSubmit = async (streamingBehavior?: "steer" | "followUp") => {
    const text = input.trim();
    if (!text || sending) return;
    setSending(true);
    setInput("");
    try {
      await onSendPrompt(session.id, text, streamingBehavior);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg)]">
      {/* Slim Contextual Meta Header */}
      <div className="shrink-0 border-b border-[var(--border)] bg-[var(--bg)]">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[13.5px] font-semibold text-[var(--fg)]">
              {session.title}
            </span>
            {session.scope === "project" ? (
              <span className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--fg-2)]">
                <Sparkles className="h-3 w-3 text-[var(--violet)]" />
                项目主协调
              </span>
            ) : session.nodeHost === "local" ? (
              <span className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--fg-2)]">
                <Laptop className="h-3 w-3 text-[var(--success)]" />
                {folder?.alias ?? "local"}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--fg-2)]">
                <Server className="h-3 w-3 text-[var(--info)]" />
                {sshServer?.name ?? session.nodeHost} · {folder?.alias ?? "ssh"}
              </span>
            )}

            {linkedTask && (
              <button
                type="button"
                onClick={() => onFocusTask(linkedTask.id)}
                className="font-mono-code inline-flex items-center gap-1 rounded-[6px] border border-[var(--border)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--fg-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
              >
                <CheckSquare className="h-3 w-3 text-[var(--info)]" />
                {linkedTask.key}
              </button>
            )}
          </div>

          {/* Compact Token Telemetry Controls */}
          <div className="flex items-center gap-2 text-[11.5px] text-[var(--fg-3)]">
            {sessionStatsError && !sessionStats ? (
              <button
                type="button"
                onClick={() => onRetrySessionStats(session.id)}
                title={sessionStatsError}
                className="inline-flex items-center gap-1 rounded-[6px] bg-[var(--danger-bg)] px-2 py-0.5 text-[var(--danger)]"
              >
                <Activity className="h-3 w-3" />
                <span>重试统计</span>
              </button>
            ) : sessionStatsLoading && !sessionStats ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--fg-3)]" />
            ) : sessionStats ? (
              <button
                type="button"
                onClick={() => setStatsExpanded((v) => !v)}
                className="font-mono-code inline-flex items-center gap-2 rounded-[6px] px-2 py-0.5 transition hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
              >
                <span>{formatTokenCount(sessionStats.total.totalTokens)} tok</span>
                {(liveSpeed?.outputTokensPerSec ?? sessionStats.avgOutputTokensPerSec) !=
                  null && (
                  <span className="inline-flex items-center gap-0.5 text-[var(--success-text)]">
                    <Zap className="h-3 w-3" />
                    {formatTokenSpeed(
                      liveSpeed?.outputTokensPerSec ??
                        sessionStats.avgOutputTokensPerSec,
                      Boolean(liveSpeed?.estimated)
                    )}
                  </span>
                )}
                {sessionStats.total.costUsd > 0 && (
                  <span>{formatCostUsd(sessionStats.total.costUsd)}</span>
                )}
                {statsExpanded ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
              </button>
            ) : null}

            <button
              type="button"
              onClick={() => onOpenGlobalTokenStats(session.projectId)}
              title="Token 统计"
              className="orca-icon-btn h-6 w-6"
            >
              <BarChart3 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Expandable Token Telemetry Details */}
        {statsExpanded && sessionStats && (
          <div className="border-t border-[var(--border)] bg-[var(--bg-drawer)] px-4 py-2.5 text-[11.5px] text-[var(--fg-2)]">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono-code">
              <span>入 {formatTokenExact(sessionStats.total.inputTokens)}</span>
              <span>出 {formatTokenExact(sessionStats.total.outputTokens)}</span>
              {sessionStats.total.cacheReadTokens > 0 && (
                <span>缓存读 {formatTokenCount(sessionStats.total.cacheReadTokens)}</span>
              )}
              {sessionStats.total.cacheWriteTokens > 0 && (
                <span>缓存写 {formatTokenCount(sessionStats.total.cacheWriteTokens)}</span>
              )}
              {sessionStats.avgTtftMs != null && (
                <span className="inline-flex items-center gap-1">
                  <Clock className="h-3 w-3 text-[var(--fg-3)]" />
                  首字 {formatDurationMs(sessionStats.avgTtftMs)}
                </span>
              )}
              {sessionStats.totalDurationMs > 0 && (
                <span>总耗时 {formatDurationMs(sessionStats.totalDurationMs)}</span>
              )}
            </div>
            {sessionStats.byModel.length > 0 && (
              <div className="mt-2 space-y-1 border-t border-[var(--border)] pt-2">
                {sessionStats.byModel.map((m) => (
                  <div
                    key={m.key}
                    className="font-mono-code flex items-center justify-between gap-2 text-[11px]"
                  >
                    <span className="truncate text-[var(--fg)]">{m.label}</span>
                    <div className="flex shrink-0 items-center gap-3 text-[var(--fg-3)]">
                      <span>{formatTokenCount(m.totalTokens)}</span>
                      {m.avgOutputTokensPerSec != null && (
                        <span className="text-[var(--success-text)]">
                          {formatTokenSpeed(m.avgOutputTokensPerSec)}
                        </span>
                      )}
                      <span>{m.sharePercent.toFixed(1)}%</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Messages & Subagents Stream */}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
        <div className="mx-auto flex w-full max-w-[780px] flex-col gap-4">
          {messages.map((msg) => {
            const isUser = msg.role === "user";
            const isSystem = msg.role === "system";
            const showThinking = Boolean(openThinkingIds[msg.id]);

            if (isUser) {
              return (
                <div key={msg.id} className="flex justify-end">
                  <div className="max-w-[82%] rounded-[13px] border border-[var(--border-card)] bg-[var(--user-bubble)] px-3.5 py-2.5 text-[13.5px] leading-relaxed text-[var(--fg)]">
                    <LightweightMarkdown content={msg.content} />
                  </div>
                </div>
              );
            }

            if (isSystem) {
              return (
                <div
                  key={msg.id}
                  className="rounded-[9px] border border-[var(--danger)]/30 bg-[var(--danger-bg)] px-3.5 py-2.5 text-[13px] text-[var(--danger)]"
                >
                  <LightweightMarkdown content={msg.content} />
                </div>
              );
            }

            return (
              <div key={msg.id} className="flex flex-col gap-2.5">
                {msg.thinking && (
                  <div>
                    <button
                      type="button"
                      onClick={() =>
                        setOpenThinkingIds((prev) => ({
                          ...prev,
                          [msg.id]: !prev[msg.id],
                        }))
                      }
                      className="inline-flex items-center gap-1 text-[12px] text-[var(--fg-3)] transition hover:text-[var(--fg-2)]"
                    >
                      <span>思考过程</span>
                      {showThinking ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                    </button>
                    {showThinking && (
                      <pre className="mt-1.5 whitespace-pre-wrap rounded-[9px] border border-[var(--border)] bg-[var(--code-bg)] p-3 text-[12px] leading-relaxed text-[var(--fg-3)]">
                        {msg.thinking}
                      </pre>
                    )}
                  </div>
                )}

                {msg.toolCalls && msg.toolCalls.length > 0 && (
                  <div className="space-y-2">
                    {msg.toolCalls.map((tc) => {
                      if (tc.toolName === "ask_user_question") {
                        return (
                          <AskUserQuestionResultCard
                            key={tc.toolCallId}
                            toolCall={tc}
                          />
                        );
                      }
                      if (tc.toolName === "todo") {
                        return (
                          <TodoToolCallPill key={tc.toolCallId} toolCall={tc} />
                        );
                      }
                      if (tc.toolName === "subagent") {
                        return (
                          <SubagentToolCallPill
                            key={tc.toolCallId}
                            toolCall={tc}
                          />
                        );
                      }
                      return (
                        <div
                          key={tc.toolCallId}
                          className="rounded-[9px] border border-[var(--border-card)] bg-[var(--surface)] p-2.5"
                        >
                          <div className="flex items-center justify-between gap-2 text-[12px]">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="font-mono-code inline-flex shrink-0 items-center gap-1.5 font-medium text-[var(--fg)]">
                                <Wrench className="h-3.5 w-3.5 text-[var(--fg-3)]" />
                                {tc.toolName}
                              </span>
                              <ToolCallIntent intent={tc.intent} />
                            </div>
                            <span
                              className={`shrink-0 text-[11.5px] font-medium ${
                                tc.status === "running"
                                  ? "text-[var(--working)]"
                                  : tc.isError
                                  ? "text-[var(--danger)]"
                                  : "text-[var(--success-text)]"
                              }`}
                            >
                              {tc.status === "running"
                                ? "运行中"
                                : tc.isError
                                ? "失败"
                                : "完成"}
                            </span>
                          </div>

                          {tc.args && Object.keys(tc.args).length > 0 && (
                            <pre className="font-mono-code mt-2 max-h-24 overflow-auto rounded-[6px] bg-[var(--code-bg)] px-2.5 py-1.5 text-[11.5px] text-[var(--fg-3)]">
                              {JSON.stringify(tc.args)}
                            </pre>
                          )}

                          {tc.diff && (
                            <div className="mt-2">
                              <DiffViewer diff={tc.diff} />
                            </div>
                          )}

                          {!tc.diff && tc.output && (
                            <pre className="font-mono-code mt-2 max-h-48 overflow-auto rounded-[6px] bg-[var(--code-bg)] p-2.5 text-[11.5px] text-[var(--fg-2)]">
                              {tc.output}
                            </pre>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {msg.content && <LightweightMarkdown content={msg.content} />}

                {msg.usage && (
                  <div className="font-mono-code flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-[var(--fg-3)]">
                    {msg.usage.model && <span>{msg.usage.model}</span>}
                    <span
                      title={`入 ${formatTokenExact(msg.usage.inputTokens)} / 出 ${formatTokenExact(msg.usage.outputTokens)}`}
                    >
                      入 {formatTokenCount(msg.usage.inputTokens)} · 出{" "}
                      {formatTokenCount(msg.usage.outputTokens)}
                    </span>
                    {msg.usage.outputTokensPerSec != null && (
                      <span className="inline-flex items-center gap-0.5 text-[var(--success-text)]">
                        <Zap className="h-2.5 w-2.5" />
                        {formatTokenSpeed(msg.usage.outputTokensPerSec)}
                      </span>
                    )}
                    {msg.usage.durationMs != null && (
                      <span>{formatDurationMs(msg.usage.durationMs)}</span>
                    )}
                    {msg.usage.costUsd > 0 && (
                      <span>{formatCostUsd(msg.usage.costUsd)}</span>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {subagentRuns.length > 0 && (
            <div className="space-y-2 pt-1">
              {subagentRuns.map((run) => (
                <SubagentCard
                  key={run.subSession.id}
                  run={run}
                  messagesBySession={messagesBySession}
                  todosBySession={todosBySession}
                  subagentsByParent={subagentsByParent}
                  serverMap={serverMap}
                  onLoadMessages={onLoadSessionMessages}
                  onLoadTodos={onLoadSessionTodos}
                  onPause={onPauseSubagent}
                  onResume={onResumeSubagent}
                  onSteer={onSteerSubagent}
                />
              ))}
            </div>
          )}

          {sessionQuestions.length > 0 && (
            <div className="space-y-2.5">
              {sessionQuestions.map((req) => (
                <AskUserQuestionCard
                  key={req.id}
                  request={req}
                  serverName={
                    req.nodeHost !== "local"
                      ? serverMap.get(req.nodeHost)?.name
                      : undefined
                  }
                  onRespond={onRespondQuestion}
                />
              ))}
            </div>
          )}

          {sessionApprovals.length > 0 && (
            <div className="space-y-2.5">
              {sessionApprovals.map((req) => (
                <ApprovalCard
                  key={req.id}
                  request={req}
                  serverName={
                    req.nodeHost !== "local"
                      ? serverMap.get(req.nodeHost)?.name
                      : undefined
                  }
                  onDecide={onRespondApproval}
                />
              ))}
            </div>
          )}

          <div ref={bottomRef} />
        </div>
      </div>

      {/* Orca Live Todo Dock + Floating Composer (Approval, Model & Effort LEFT of Send) */}
      <div className="shrink-0 px-4 pb-3 pt-1">
        <TodoDock
          todoState={sessionTodos}
          hiddenCompletedIds={hiddenCompletedTodoIds}
        />
        <div className="mx-auto w-full max-w-[780px] rounded-[14px] border border-[var(--border-strong)] bg-[var(--surface)] p-2.5 shadow-[var(--shadow-card)] transition focus-within:border-[var(--fg-3)]">
          <textarea
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit(isRunning ? "steer" : undefined);
              }
            }}
            placeholder="输入消息…"
            className="w-full resize-none bg-transparent px-1.5 py-1 text-[13.5px] leading-relaxed text-[var(--fg)] placeholder-[var(--fg-4)] outline-none"
          />

          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 px-0.5">
            {/* Left status indicator while running */}
            <div className="flex min-w-0 items-center gap-2 text-[11.5px] text-[var(--fg-3)]">
              {session.status === "waiting_approval" ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--warning-text)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  等待审批
                </span>
              ) : session.status === "waiting_input" ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--warning-text)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  等待确认
                </span>
              ) : session.status === "paused" ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--fg-3)]">
                  已暂停
                </span>
              ) : isRunning ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--fg-2)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--working)]" />
                  <span>运行中</span>
                  {liveSpeed && liveSpeed.outputTokensPerSec != null && (
                    <span className="font-mono-code inline-flex items-center gap-0.5 rounded bg-[var(--success-bg)] px-1.5 py-0.5 text-[10.5px] text-[var(--success-text)]">
                      <Zap className="h-2.5 w-2.5" />
                      {formatTokenSpeed(
                        liveSpeed.outputTokensPerSec,
                        liveSpeed.estimated
                      )}
                    </span>
                  )}
                </span>
              ) : null}
            </div>

            {/* Right Controls: Approval + Model + Effort + Send */}
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              {/* Approval Mode */}
              <div
                className={`relative inline-flex h-7 items-center rounded-[7px] transition hover:bg-[var(--surface-2)] ${approvalToneClass(
                  session.approvalMode
                )}`}
              >
                <Shield
                  aria-hidden
                  className="pointer-events-none absolute left-2 h-3.5 w-3.5 shrink-0"
                />
                <select
                  aria-label="审批规则"
                  value={session.approvalMode}
                  onChange={(e) =>
                    void onUpdateConfig(session.id, {
                      approvalMode: e.target.value as ApprovalMode,
                    })
                  }
                  className="h-full cursor-pointer rounded-[7px] bg-transparent pl-7 pr-[26px] text-[12px] font-medium outline-none"
                >
                  <option value="smart" className="bg-[var(--popover)] text-[var(--fg)]">
                    智能审批
                  </option>
                  <option value="auto" className="bg-[var(--popover)] text-[var(--fg)]">
                    自动执行
                  </option>
                  <option value="ask" className="bg-[var(--popover)] text-[var(--fg)]">
                    人工审批
                  </option>
                </select>
              </div>

              {/* Model Picker */}
              <ModelPicker
                variant="composer"
                models={models}
                current={currentModel}
                value={session.model ?? ""}
                defaultLabel={projectModel ? "项目默认" : "默认模型"}
                label="切换会话模型"
                className="h-7 max-w-[170px]"
                onChange={(value) => {
                  void onUpdateConfig(session.id, {
                    model: value || null,
                    thinkingLevel: null,
                  }).catch(() => {});
                }}
              />

              {/* Effort / Thinking Level */}
              <select
                aria-label="Effort"
                value={
                  levels.includes(currentThinking) ? currentThinking : defaultThinking
                }
                onChange={(event) => {
                  void onUpdateConfig(session.id, {
                    thinkingLevel: event.target.value,
                  }).catch(() => {});
                }}
                className="h-7 cursor-pointer rounded-[7px] bg-transparent pl-2 pr-[26px] text-[12px] font-medium text-[var(--fg-2)] outline-none transition hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
              >
                {levels.map((level) => (
                  <option
                    key={level}
                    value={level}
                    className="bg-[var(--popover)] text-[var(--fg)]"
                  >
                    {effortLabel(level)}
                  </option>
                ))}
              </select>

              {/* Send / Active Controls */}
              {isRunning ? (
                <div className="ml-1 flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleSubmit("steer")}
                    disabled={!input.trim()}
                    className="orca-btn-ghost h-7 px-2.5 text-[12px]"
                  >
                    <CornerDownLeft className="h-3.5 w-3.5" />
                    插队
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSubmit("followUp")}
                    disabled={!input.trim()}
                    className="orca-btn-ghost h-7 px-2.5 text-[12px]"
                  >
                    追问
                  </button>
                  <button
                    type="button"
                    onClick={() => void onAbort(session.id)}
                    title="停止"
                    className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-[var(--danger-bg)] text-[var(--danger)] transition hover:opacity-85"
                  >
                    <Square className="h-3 w-3 fill-current" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleSubmit()}
                  disabled={!input.trim() || sending}
                  title="发送"
                  aria-label="发送"
                  className="ml-1 inline-flex h-7 w-7 items-center justify-center rounded-full bg-[var(--primary)] text-[var(--primary-fg)] transition hover:bg-[var(--primary-hover)] disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
