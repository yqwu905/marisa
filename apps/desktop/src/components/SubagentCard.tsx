import React, { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  HelpCircle,
  Laptop,
  Loader2,
  Pause,
  PauseCircle,
  Play,
  Server,
  ShieldAlert,
  Wrench,
  Zap,
} from "lucide-react";
import type {
  AgentSessionRecord,
  ChatMessageView,
  ChatToolCallView,
  SessionTodoState,
  SshServer,
} from "@marisa/shared";
import type { SubagentRunSummary } from "../state/useMarisaStore";
import { formatTokenCount, formatTokenSpeed } from "../lib/tokenFormat";
import { DiffViewer, LightweightMarkdown } from "../lib/markdown";
import { AskUserQuestionResultCard } from "./AskUserQuestionCard";
import { ServerBashToolCard } from "./ServerBashToolCard";
import { ToolCallIntent } from "./ToolCallIntent";
import { MiniTodoStrip, TodoToolCallPill } from "./TodoDock";

interface SubagentCardProps {
  run: SubagentRunSummary;
  messagesBySession: Record<string, ChatMessageView[]>;
  todosBySession: Record<string, SessionTodoState>;
  subagentsByParent: Record<string, SubagentRunSummary[]>;
  serverMap: Map<string, SshServer>;
  onLoadMessages: (sessionId: string) => Promise<void>;
  onLoadTodos: (sessionId: string) => Promise<void>;
  onPause: (sessionId: string) => Promise<AgentSessionRecord>;
  onResume: (
    sessionId: string,
    opts?: {
      prompt?: string | null;
      model?: string | null;
      thinkingLevel?: string | null;
    }
  ) => Promise<AgentSessionRecord>;
  onSteer: (sessionId: string, text: string) => Promise<boolean>;
  depth?: number;
}

function shortModel(model: string | null): string | null {
  if (!model) return null;
  return model;
}

function statusMeta(
  status: AgentSessionRecord["status"],
  isError?: boolean
): { label: string; badgeClass: string } {
  if (status === "starting") {
    return {
      label: "启动中",
      badgeClass: "bg-[var(--warning-bg)] text-[var(--warning-text)]",
    };
  }
  if (status === "running") {
    return {
      label: "运行中",
      badgeClass: "bg-[var(--warning-bg)] text-[var(--warning-text)]",
    };
  }
  if (status === "paused") {
    return {
      label: "已暂停",
      badgeClass: "border border-[var(--border)] bg-[var(--surface-2)] text-[var(--fg-2)]",
    };
  }
  if (status === "waiting_input") {
    return {
      label: "待确认",
      badgeClass: "bg-[var(--warning-bg)] text-[var(--warning-text)]",
    };
  }
  if (status === "waiting_approval") {
    return {
      label: "待审批",
      badgeClass: "bg-[var(--warning-bg)] text-[var(--warning-text)]",
    };
  }
  if (status === "error" || isError) {
    return {
      label: "失败",
      badgeClass: "bg-[var(--danger-bg)] text-[var(--danger)]",
    };
  }
  return {
    label: "已完成",
    badgeClass: "bg-[var(--success-bg)] text-[var(--success-text)]",
  };
}

export const SubagentCard: React.FC<SubagentCardProps> = ({
  run,
  messagesBySession,
  todosBySession,
  subagentsByParent,
  serverMap,
  onLoadMessages,
  onLoadTodos,
  onPause,
  onResume,
  onSteer,
  depth = 0,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [inputText, setInputText] = useState("");
  const [busyAction, setBusyAction] = useState(false);

  const { subSession, folderAlias, prompt, summary, isError } = run;
  const messages = messagesBySession[subSession.id] ?? [];
  const todoState = todosBySession[subSession.id];
  const nestedRuns = subagentsByParent[subSession.id] ?? [];
  const serverName =
    subSession.nodeHost !== "local"
      ? serverMap.get(subSession.nodeHost)?.name
      : undefined;

  useEffect(() => {
    if (!expanded) return;
    if (messages.length === 0) {
      void onLoadMessages(subSession.id).catch(() => {});
    }
    if (!todoState) {
      void onLoadTodos(subSession.id).catch(() => {});
    }
  }, [expanded, messages.length, onLoadMessages, onLoadTodos, subSession.id, todoState]);

  const status = subSession.status;
  const isActive =
    status === "running" ||
    status === "starting" ||
    status === "waiting_approval" ||
    status === "waiting_input";
  const canSteer =
    status === "running" ||
    status === "waiting_approval" ||
    status === "waiting_input";
  const isPaused = status === "paused";
  const meta = statusMeta(status, isError);
  const modelLabel = shortModel(subSession.model);

  const lastUsage = [...messages]
    .reverse()
    .find((m) => m.role === "assistant" && m.usage)?.usage;

  const handlePause = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (busyAction) return;
    setBusyAction(true);
    try {
      await onPause(subSession.id);
    } finally {
      setBusyAction(false);
    }
  };

  const handleResume = async (e?: React.MouseEvent, customPrompt?: string) => {
    e?.stopPropagation();
    if (busyAction) return;
    setBusyAction(true);
    try {
      const trimmed = customPrompt?.trim();
      await onResume(subSession.id, trimmed ? { prompt: trimmed } : undefined);
      if (trimmed) setInputText("");
      setExpanded(true);
    } finally {
      setBusyAction(false);
    }
  };

  const handleSteer = async () => {
    const trimmed = inputText.trim();
    if (!trimmed || busyAction) return;
    setBusyAction(true);
    try {
      await onSteer(subSession.id, trimmed);
      setInputText("");
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <div
      className={`overflow-hidden rounded-[10px] border bg-[var(--surface)] shadow-[var(--shadow-card)] ${
        isActive || isPaused
          ? "border-[var(--border-strong)]"
          : "border-[var(--border-card)]"
      }`}
    >
      {/* 2-Row Structured Orca Header */}
      <div
        role="button"
        tabIndex={0}
        onClick={() => setExpanded((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setExpanded((v) => !v);
          }
        }}
        className="flex cursor-pointer items-start justify-between gap-2.5 px-3 py-2.5 text-left transition hover:bg-[var(--surface-hover)]"
      >
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <span className="mt-0.5 shrink-0">
            {status === "running" || status === "starting" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--working)]" />
            ) : status === "paused" ? (
              <PauseCircle className="h-3.5 w-3.5 text-[var(--fg-2)]" />
            ) : status === "waiting_input" ? (
              <HelpCircle className="h-3.5 w-3.5 text-[var(--warning-text)]" />
            ) : status === "waiting_approval" ? (
              <ShieldAlert className="h-3.5 w-3.5 text-[var(--warning-text)]" />
            ) : status === "error" || isError ? (
              <AlertCircle className="h-3.5 w-3.5 text-[var(--danger)]" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5 text-[var(--success)]" />
            )}
          </span>

          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-[13px] font-semibold text-[var(--fg)]">
                {subSession.title || prompt}
              </span>
              <span
                className={`rounded-[5px] px-1.5 py-0.5 text-[10.5px] font-medium ${meta.badgeClass}`}
              >
                {meta.label}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {modelLabel && (
                <span className="font-mono-code rounded-[5px] border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--fg-2)]">
                  {modelLabel}
                </span>
              )}
              <span className="font-mono-code inline-flex items-center gap-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--fg-2)]">
                {subSession.nodeHost === "local" ? (
                  <Laptop className="h-3 w-3 text-[var(--success)]" />
                ) : (
                  <Server className="h-3 w-3 text-[var(--info)]" />
                )}
                <span>
                  {subSession.nodeHost === "local"
                    ? "local"
                    : serverName || subSession.nodeHost}
                </span>
                <span>·</span>
                <span>{folderAlias}</span>
              </span>
              <span className="font-mono-code text-[11px] text-[var(--fg-3)]">
                #{subSession.id.slice(0, 6)}
              </span>
            </div>
          </div>
        </div>

        <div
          className="flex shrink-0 items-center gap-1.5"
          onClick={(e) => e.stopPropagation()}
        >
          {lastUsage && (
            <span className="font-mono-code hidden items-center gap-1 text-[11px] text-[var(--fg-3)] sm:inline-flex">
              <span>{formatTokenCount(lastUsage.totalTokens)}</span>
              {lastUsage.outputTokensPerSec != null && (
                <span className="inline-flex items-center gap-0.5 text-[var(--success-text)]">
                  <Zap className="h-2.5 w-2.5" />
                  {formatTokenSpeed(lastUsage.outputTokensPerSec)}
                </span>
              )}
            </span>
          )}

          {isActive ? (
            <button
              type="button"
              disabled={busyAction}
              onClick={(e) => void handlePause(e)}
              className="orca-btn-ghost h-6.5 px-2 text-[11.5px]"
            >
              <Pause className="h-3 w-3" />
              暂停
            </button>
          ) : (
            <button
              type="button"
              disabled={busyAction}
              onClick={(e) => void handleResume(e)}
              className="orca-btn-primary h-6.5 px-2.5 text-[11.5px]"
            >
              <Play className="h-3 w-3" />
              {isPaused ? "继续" : "追问"}
            </button>
          )}

          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="orca-icon-btn h-6 w-6"
            aria-label={expanded ? "收起" : "展开"}
          >
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>

      {/* Collapsed Summary */}
      {!expanded && summary && (
        <div className="border-t border-[var(--border)] px-3 py-2 text-[12px] text-[var(--fg-2)]">
          {summary}
        </div>
      )}

      {/* Expanded Body */}
      {expanded && (
        <div className="space-y-2.5 border-t border-[var(--border)] bg-[var(--code-bg)] p-3">
          <MiniTodoStrip todoState={todoState} />

          {messages.length === 0 ? (
            <div className="text-[12.5px] text-[var(--fg-3)]">
              {isActive ? "执行中…" : summary || "无记录"}
            </div>
          ) : (
            <div className="space-y-2.5">
              {messages.map((m) => (
                <div key={m.id} className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-medium text-[var(--fg-3)]">
                    <span>
                      {m.role === "user"
                        ? "委派"
                        : m.role === "assistant"
                        ? "子 Agent"
                        : "系统"}
                    </span>
                    {m.role === "assistant" && m.usage && (
                      <span className="font-mono-code inline-flex items-center gap-2 text-[10.5px] font-normal text-[var(--fg-3)]">
                        <span>
                          入 {formatTokenCount(m.usage.inputTokens)} · 出{" "}
                          {formatTokenCount(m.usage.outputTokens)}
                        </span>
                        {m.usage.outputTokensPerSec != null && (
                          <span className="inline-flex items-center gap-0.5 text-[var(--success-text)]">
                            <Zap className="h-2.5 w-2.5" />
                            {formatTokenSpeed(m.usage.outputTokensPerSec)}
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                  {m.content && (
                    <LightweightMarkdown content={m.content} className="text-[12.5px]" />
                  )}
                  {m.toolCalls && m.toolCalls.length > 0 && (
                    <div className="space-y-1.5">
                      {m.toolCalls.map((tc) => {
                        if (tc.toolName === "todo") {
                          return <TodoToolCallPill key={tc.toolCallId} toolCall={tc} />;
                        }
                        if (tc.toolName === "ask_user_question") {
                          return (
                            <AskUserQuestionResultCard
                              key={tc.toolCallId}
                              toolCall={tc}
                            />
                          );
                        }
                        if (tc.toolName === "subagent") {
                          return (
                            <SubagentToolCallPill key={tc.toolCallId} toolCall={tc} />
                          );
                        }
                        if (tc.toolName === "server_bash") {
                          return (
                            <ServerBashToolCard
                              key={tc.toolCallId}
                              toolCall={tc}
                              serverMap={serverMap}
                              compact
                            />
                          );
                        }
                        return (
                          <div
                            key={tc.toolCallId}
                            className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-2"
                          >
                            <div className="flex items-center justify-between gap-2 text-[12px]">
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="font-mono-code inline-flex shrink-0 items-center gap-1.5 text-[var(--fg)]">
                                  <Wrench className="h-3.5 w-3.5 text-[var(--fg-3)]" />
                                  {tc.toolName}
                                </span>
                                <ToolCallIntent intent={tc.intent} />
                              </div>
                              <span
                                className={`shrink-0 ${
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
                            {tc.diff && (
                              <div className="mt-1.5">
                                <DiffViewer diff={tc.diff} />
                              </div>
                            )}
                            {!tc.diff && tc.output && (
                              <pre className="font-mono-code mt-1.5 max-h-36 overflow-auto rounded bg-[var(--code-bg)] p-2 text-[11.5px] text-[var(--fg-2)]">
                                {tc.output}
                              </pre>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Steer History Badges (when parent/user steered) */}
          {run.steers && run.steers.length > 0 && (
            <div className="space-y-1.5">
              {run.steers.map((entry, idx) => (
                <div
                  key={`${entry.timestamp}-${idx}`}
                  className="rounded-[7px] border border-[var(--border)] border-l-2 border-l-[var(--working)] bg-[var(--surface)] px-2.5 py-1.5 text-[12px]"
                >
                  <div className="mb-0.5 flex items-center gap-1.5 text-[10.5px] font-medium text-[var(--warning-text)]">
                    <CornerDownLeft className="h-3 w-3" />
                    Steer
                  </div>
                  <div className="text-[var(--fg-2)]">{entry.text}</div>
                </div>
              ))}
            </div>
          )}

          {/* Nested Child Subagents */}
          {nestedRuns.length > 0 && (
            <div className="ml-1.5 space-y-2 border-l border-[var(--border-strong)] pl-3">
              {nestedRuns.map((child) => (
                <SubagentCard
                  key={child.subSession.id}
                  run={child}
                  messagesBySession={messagesBySession}
                  todosBySession={todosBySession}
                  subagentsByParent={subagentsByParent}
                  serverMap={serverMap}
                  onLoadMessages={onLoadMessages}
                  onLoadTodos={onLoadTodos}
                  onPause={onPause}
                  onResume={onResume}
                  onSteer={onSteer}
                  depth={depth + 1}
                />
              ))}
            </div>
          )}

          {/* Inline Control Bar */}
          <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border)] pt-2.5">
            <input
              type="text"
              value={inputText}
              disabled={busyAction || (isActive && !canSteer)}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (isActive) {
                    if (canSteer) void handleSteer();
                  } else {
                    void handleResume(undefined, inputText);
                  }
                }
              }}
              placeholder={
                isActive ? (canSteer ? "插话引导…" : "启动中…") : "继续指令…"
              }
              className="orca-input h-8 min-w-[180px] flex-1 bg-[var(--surface)] px-2.5 text-[12px] disabled:opacity-50"
            />
            {isActive ? (
              <>
                <button
                  type="button"
                  disabled={busyAction || !canSteer || !inputText.trim()}
                  onClick={() => void handleSteer()}
                  className="orca-btn-primary h-8 px-3 text-[12px]"
                >
                  插话
                </button>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={(e) => void handlePause(e)}
                  className="orca-btn-ghost h-8 px-2.5 text-[12px]"
                >
                  暂停
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={busyAction}
                onClick={(e) => void handleResume(e, inputText)}
                className="orca-btn-primary h-8 px-3 text-[12px]"
              >
                {isPaused ? "继续" : "发送"}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

interface SubagentToolCallPillProps {
  toolCall: ChatToolCallView;
}

export const SubagentToolCallPill: React.FC<SubagentToolCallPillProps> = ({
  toolCall,
}) => {
  const [expanded, setExpanded] = useState(false);
  const action = String(toolCall.args?.action ?? "");
  const folder = toolCall.args?.folderIdOrAlias
    ? String(toolCall.args.folderIdOrAlias)
    : null;
  const model = toolCall.args?.model ? String(toolCall.args.model) : null;
  const subId = toolCall.args?.subSessionId
    ? String(toolCall.args.subSessionId).slice(0, 6)
    : null;
  const promptText = toolCall.args?.prompt ? String(toolCall.args.prompt) : null;

  const verbClass =
    action === "steer"
      ? "bg-[var(--warning-bg)] text-[var(--warning-text)]"
      : action === "resume"
      ? "bg-[var(--success-bg)] text-[var(--success-text)]"
      : "bg-[var(--surface-2)] text-[var(--fg)]";

  return (
    <div className="overflow-hidden rounded-[9px] border border-[var(--border-card)] bg-[var(--surface)]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-[12px] transition hover:bg-[var(--surface-hover)]"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={`font-mono-code shrink-0 rounded-[5px] px-1.5 py-0.5 text-[11px] font-semibold ${verbClass}`}
          >
            subagent{action ? ` · ${action}` : ""}
          </span>
          {folder && (
            <span className="font-mono-code shrink-0 text-[11.5px] font-medium text-[var(--fg)]">
              {folder}
            </span>
          )}
          {subId && (
            <span className="font-mono-code shrink-0 text-[11px] text-[var(--fg-3)]">
              #{subId}
            </span>
          )}
          {model && (
            <span className="font-mono-code shrink-0 rounded-[4px] border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] text-[var(--fg-2)]">
              {model}
            </span>
          )}
          {toolCall.intent ? (
            <ToolCallIntent intent={toolCall.intent} />
          ) : promptText && (
            <span className="truncate text-[var(--fg-3)]">{promptText}</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <span
            className={`text-[11px] font-medium ${
              toolCall.status === "running"
                ? "text-[var(--working)]"
                : toolCall.isError
                ? "text-[var(--danger)]"
                : "text-[var(--success-text)]"
            }`}
          >
            {toolCall.status === "running"
              ? "运行中"
              : toolCall.isError
              ? "失败"
              : "完成"}
          </span>
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 text-[var(--fg-3)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-[var(--fg-3)]" />
          )}
        </div>
      </button>

      {expanded && (
        <div className="space-y-1.5 border-t border-[var(--border)] bg-[var(--code-bg)] p-2.5">
          {toolCall.args && Object.keys(toolCall.args).length > 0 && (
            <pre className="font-mono-code max-h-28 overflow-auto text-[11px] text-[var(--fg-3)]">
              {JSON.stringify(toolCall.args, null, 2)}
            </pre>
          )}
          {toolCall.output && (
            <pre className="font-mono-code max-h-48 overflow-auto text-[11.5px] text-[var(--fg-2)]">
              {toolCall.output}
            </pre>
          )}
        </div>
      )}
    </div>
  );
};
