import { WebFetchCard, ArtifactCard, BackgroundCard } from "./WorkbenchToolCard";
import { SessionDisplayStatus } from "../lib/sessionActivity";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  AtSign,
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  Laptop,
  Loader2,
  Pause,
  Play,
  Server,
  Sparkles,
  Wrench,
  Zap,
} from "lucide-react";
import type {
  AgentSessionRecord,
  ApprovalDecision,
  ApprovalRequest,
  AskUserQuestionRequest,
  AskUserQuestionResponse,
  ChatMessageView,
  ProjectFolder,
  ProjectTask,
  PromptReference,
  PromptSkillInvocation,
  SessionContextUsage,
  SessionTodoState,
  SessionTokenStats,
  SkillCatalogItem,
  SshServer,
  WorkspacePathSearchKind,
  WorkspacePathSearchResult,
} from "@marisa/shared";
import type {
  ForkSessionRequest,
  LiveStreamingSpeed,
} from "../state/useMarisaStore";
import type { ModelOption } from "../lib/modelOptions";
import {
  isSubagentActiveStatus,
  resolveSubagentName,
  resolveSubagentTokenUsage,
  resolveSubagentWorkspace,
  subagentStatusMeta,
  type FlattenedSubagentRun,
} from "../lib/subagents";
import {
  formatCostUsd,
  formatDurationMs,
  formatTokenCount,
  formatTokenExact,
  formatTokenSpeed,
} from "../lib/tokenFormat";
import { DiffViewer, LightweightMarkdown } from "../lib/markdown";
import { ApprovalCard } from "./ApprovalCard";
import {
  AskUserQuestionCard,
  AskUserQuestionResultCard,
} from "./AskUserQuestionCard";
import { OptionPicker } from "./OptionPicker";
import { ScheduleTaskToolCallPill } from "./ScheduleTaskToolCallPill";
import { ServerBashToolCard } from "./ServerBashToolCard";
import { SubagentToolCallPill } from "./SubagentCard";
import { SubagentStatusIcon } from "./SubagentFloatingWindow";
import { MiniTodoStrip, TodoToolCallPill } from "./TodoDock";
import { ToolCallIntent } from "./ToolCallIntent";
import {
  EMPTY_COMPOSER_DRAFT,
  mergeRestoredComposerDraft,
  reconcileTrackedReferences,
  reconcileTrackedSkill,
  toPromptSkillInvocation,
  type ComposerDraft,
} from "../lib/composer";
import { ComposerInput, type ComposerInputHandle } from "./ComposerInput";
import { ComposerContextStatus } from "./ComposerContextStatus";
import { UserMessageContent } from "./UserMessageContent";
import { MessageActionBar } from "./MessageActionBar";
import {
  resolveAssistantMessageActions,
  type AssistantMessageActionState,
} from "../lib/messageActions";

export interface SubagentDetailPanelProps {
  runs: FlattenedSubagentRun[];
  selectedRun: FlattenedSubagentRun;
  projectSessions?: AgentSessionRecord[];
  folders?: ProjectFolder[];
  servers?: SshServer[];
  tasks?: ProjectTask[];
  messagesBySession: Record<string, ChatMessageView[]>;
  todosBySession: Record<string, SessionTodoState>;
  sessionStatsBySession: Record<string, SessionTokenStats>;
  contextUsageBySession?: Record<string, SessionContextUsage>;
  liveSpeedBySession: Record<string, LiveStreamingSpeed>;
  streamingMessageIdBySession?: Record<string, string>;
  modelCatalog?: ReadonlyMap<string, ModelOption>;
  projectModel?: string | null;
  pendingQuestions: AskUserQuestionRequest[];
  pendingApprovals: ApprovalRequest[];
  folderMap: ReadonlyMap<string, ProjectFolder>;
  serverMap: ReadonlyMap<string, SshServer>;
  onSelectSubagent: (subSessionId: string) => void;
  onLoadMessages: (sessionId: string) => Promise<void>;
  onLoadTodos: (sessionId: string) => Promise<void>;
  onLoadTokenStats: (sessionId: string) => Promise<SessionTokenStats | null>;
  onSendPrompt: (
    sessionId: string,
    text: string,
    streamingBehavior?: "steer" | "followUp",
    options?: {
      images?: import("@marisa/shared").PromptImage[];
      references?: PromptReference[];
      skill?: PromptSkillInvocation | null;
    }
  ) => Promise<void>;
  onSearchPaths?: (args: {
    projectId: string;
    folderId?: string | null;
    query?: string;
    kind?: WorkspacePathSearchKind;
    limit?: number;
  }) => Promise<WorkspacePathSearchResult>;
  onListSkills?: (args: {
    projectId?: string | null;
    folderId?: string | null;
  }) => Promise<SkillCatalogItem[]>;
  onPauseSubagent: (sessionId: string) => Promise<AgentSessionRecord>;
  onResumeSubagent: (
    sessionId: string,
    opts?: {
      prompt?: string | null;
      model?: string | null;
      thinkingLevel?: string | null;
    }
  ) => Promise<AgentSessionRecord>;
  onRespondQuestion: (response: AskUserQuestionResponse) => Promise<void>;
  onRespondApproval: (decision: ApprovalDecision) => Promise<void>;
  onForkSession?: (request: ForkSessionRequest) => Promise<unknown>;
}

export const SubagentDetailPanel: React.FC<SubagentDetailPanelProps> = ({
  runs,
  selectedRun,
  projectSessions = [],
  folders = [],
  servers = [],
  tasks = [],
  messagesBySession,
  todosBySession,
  sessionStatsBySession,
  contextUsageBySession = {},
  liveSpeedBySession,
  streamingMessageIdBySession,
  modelCatalog,
  projectModel = null,
  pendingQuestions,
  pendingApprovals,
  folderMap,
  serverMap,
  onSelectSubagent,
  onLoadMessages,
  onLoadTodos,
  onLoadTokenStats,
  onSendPrompt,
  onSearchPaths,
  onListSkills,
  onPauseSubagent,
  onResumeSubagent,
  onRespondQuestion,
  onRespondApproval,
  onForkSession,
}) => {
  const displayStatus = React.useContext(SessionDisplayStatus);
  const { run } = selectedRun;
  const { subSession, isError, summary } = run;
  const subId = subSession.id;

  const [draftsBySession, setDraftsBySession] = useState<
    Record<string, ComposerDraft>
  >({});
  const [busyAction, setBusyAction] = useState(false);
  const [forkingMessageId, setForkingMessageId] = useState<string | null>(null);
  const [openThinkingIds, setOpenThinkingIds] = useState<
    Record<string, boolean>
  >({});
  const fetchedMessagesRef = useRef<Set<string>>(new Set());
  const fetchedTodosRef = useRef<Set<string>>(new Set());
  const fetchedStatsRef = useRef<Set<string>>(new Set());
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<ComposerInputHandle | null>(null);

  const messages = messagesBySession[subId] ?? [];
  const todoState = todosBySession[subId];
  const sessionStats = sessionStatsBySession[subId] ?? null;
  const liveContextUsage = contextUsageBySession[subId] ?? null;
  const liveSpeed = liveSpeedBySession[subId] ?? null;
  const effectiveModelId = subSession.model ?? projectModel ?? null;
  const effectiveModelOption = effectiveModelId
    ? modelCatalog?.get(effectiveModelId) ?? null
    : null;

  const status = subSession.status;
  const isActive = isSubagentActiveStatus(status);
  const canSteer =
    status === "running" ||
    status === "waiting_approval" ||
    status === "waiting_input";
  const isPaused = status === "paused";
  const isClosed = status === "closed";

  const activeStreamingMessageId =
    streamingMessageIdBySession?.[subId] ?? liveSpeed?.messageId ?? null;
  const allowFork = Boolean(onForkSession);
  const assistantActions = useMemo(
    () =>
      resolveAssistantMessageActions(messages, {
        isRunning: isActive,
        activeStreamingMessageId,
        allowFork,
      }),
    [messages, isActive, activeStreamingMessageId, allowFork]
  );

  useEffect(() => {
    setForkingMessageId(null);
  }, [subId]);

  const handleForkMessage = async (
    msg: ChatMessageView,
    action: AssistantMessageActionState
  ) => {
    if (!onForkSession || forkingMessageId !== null) return;
    const sourceSessionId = subId;
    const uiMessageId = msg.id;
    setForkingMessageId(uiMessageId);
    try {
      await onForkSession({
        sourceSessionId,
        messageId: action.forkTargetId,
        fallback: {
          uiMessageId,
          assistantOrdinal: action.assistantOrdinal,
          content: msg.content,
          toolCallIds: msg.toolCalls?.map((tc) => tc.toolCallId),
          sameContentOccurrence: action.sameContentOccurrence,
        },
      });
    } catch {
      // Store surfaces error banner
    } finally {
      setForkingMessageId((curr) => (curr === uiMessageId ? null : curr));
    }
  };

  useEffect(() => {
    if (!fetchedMessagesRef.current.has(subId)) {
      fetchedMessagesRef.current.add(subId);
      void onLoadMessages(subId).catch(() => {});
    }
    if (!todoState && !fetchedTodosRef.current.has(subId)) {
      fetchedTodosRef.current.add(subId);
      void onLoadTodos(subId).catch(() => {});
    }
    if (!sessionStats && !fetchedStatsRef.current.has(subId)) {
      fetchedStatsRef.current.add(subId);
      void onLoadTokenStats(subId).catch(() => {});
    }
  }, [
    onLoadMessages,
    onLoadTodos,
    onLoadTokenStats,
    sessionStats,
    subId,
    todoState,
  ]);

  const subQuestions = useMemo(
    () => pendingQuestions.filter((q) => q.sessionId === subId),
    [pendingQuestions, subId]
  );
  const subApprovals = useMemo(
    () => pendingApprovals.filter((a) => a.sessionId === subId),
    [pendingApprovals, subId]
  );
  const knownSubagentIds = useMemo(
    () => new Set(runs.map((item) => item.run.subSession.id)),
    [runs]
  );
  const childRuns = useMemo(
    () => runs.filter((item) => item.parentSessionId === subId),
    [runs, subId]
  );

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [subId, messages.length, subApprovals.length, subQuestions.length]);

  const currentDraft = draftsBySession[subId] ?? EMPTY_COMPOSER_DRAFT;
  const input = currentDraft.text;
  const setSessionDraft = (sessionId: string, next: ComposerDraft) => {
    setDraftsBySession((prev) => ({ ...prev, [sessionId]: next }));
  };

  const name = resolveSubagentName(run);
  const meta = subagentStatusMeta(displayStatus(subSession), isError);
  const workspace = resolveSubagentWorkspace(run, folderMap, serverMap);
  const tokenUsage = resolveSubagentTokenUsage(
    subId,
    sessionStatsBySession,
    messagesBySession,
    liveSpeedBySession
  );
  const shortModel = subSession.model
    ? subSession.model.split("/").pop() ?? subSession.model
    : null;
  const speedValue =
    liveSpeed?.outputTokensPerSec ?? sessionStats?.avgOutputTokensPerSec ?? null;

  const pendingSteers = useMemo(() => {
    if (!run.steers || run.steers.length === 0) return [];
    const userMessageTexts = new Set(
      messages.filter((m) => m.role === "user").map((m) => m.content.trim())
    );
    return run.steers.filter((entry) => !userMessageTexts.has(entry.text.trim()));
  }, [messages, run.steers]);

  const pickerOptions = useMemo(
    () =>
      runs.map((item) => {
        const label = resolveSubagentName(item.run);
        const prefix = item.depth > 0 ? `${"· ".repeat(Math.min(item.depth, 3))}` : "";
        return {
          value: item.run.subSession.id,
          label: `${prefix}${label}`,
          title: label,
          icon: (
            <SubagentStatusIcon
              status={displayStatus(item.run.subSession)}
              isError={item.run.isError}
              className="h-3.5 w-3.5 shrink-0"
            />
          ),
        };
      }),
    [runs, displayStatus]
  );

  const handleSubmit = async (streamingBehavior?: "steer" | "followUp") => {
    if (composerRef.current?.readingImages()) return;
    const targetSubId = subId;
    const trimmed = currentDraft.text.trim() || (currentDraft.images?.length ? "请查看图片" : "");
    if (!trimmed || busyAction || isClosed) return;
    if (isActive && !canSteer) return;
    const submittedRefs = reconcileTrackedReferences(trimmed, currentDraft.references);
    const submittedSkill = reconcileTrackedSkill(trimmed, currentDraft.activeSkill);
    const promptRefs = submittedRefs.map((item) => item.reference);
    const promptSkill = toPromptSkillInvocation(submittedSkill);
    const failedDraft: ComposerDraft = {
      text: trimmed,
      images: currentDraft.images,
      references: submittedRefs,
      activeSkill: submittedSkill,
    };
    setBusyAction(true);
    setSessionDraft(targetSubId, EMPTY_COMPOSER_DRAFT);
    try {
      await onSendPrompt(targetSubId, trimmed, streamingBehavior, {
        ...(currentDraft.images?.length ? { images: currentDraft.images } : {}),
        ...(promptRefs.length > 0 ? { references: promptRefs } : {}),
        ...(promptSkill ? { skill: promptSkill } : {}),
      });
    } catch {
      setDraftsBySession((prev) => ({
        ...prev,
        [targetSubId]: mergeRestoredComposerDraft(prev[targetSubId], failedDraft),
      }));
    } finally {
      setBusyAction(false);
    }
  };

  const handlePause = async () => {
    if (busyAction || !isActive) return;
    setBusyAction(true);
    try {
      await onPauseSubagent(subId);
    } finally {
      setBusyAction(false);
    }
  };

  const handleResumeDefault = async () => {
    if (busyAction || isActive || isClosed) return;
    setBusyAction(true);
    try {
      await onResumeSubagent(subId);
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-drawer)]">
      {/* Header */}
      <div className="shrink-0 space-y-2 border-b border-[var(--border)] px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          {runs.length > 1 ? (
            <OptionPicker
              variant="composer"
              options={pickerOptions}
              value={subId}
              label="子 Agent"
              menuMinWidth={200}
              className="h-7 min-w-0 flex-1"
              onChange={onSelectSubagent}
            />
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <SubagentStatusIcon status={displayStatus(subSession)} isError={isError} />
              <span
                className="truncate text-[13px] font-semibold text-[var(--fg)]"
                title={name}
              >
                {name}
              </span>
            </div>
          )}

          <div className="flex shrink-0 items-center gap-1.5">
            <span
              className={`rounded-[5px] px-1.5 py-0.5 text-[10.5px] font-medium ${meta.badgeClass}`}
            >
              {meta.label}
            </span>
            {isActive ? (
              <button
                type="button"
                disabled={busyAction}
                onClick={() => void handlePause()}
                title="暂停"
                className="orca-btn-ghost h-6.5 px-2 text-[11.5px]"
              >
                <Pause className="h-3 w-3" />
                暂停
              </button>
            ) : isPaused ? (
              <button
                type="button"
                disabled={busyAction}
                onClick={() => void handleResumeDefault()}
                title="继续"
                className="orca-btn-primary h-6.5 px-2 text-[11.5px]"
              >
                <Play className="h-3 w-3" />
                继续
              </button>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--fg-2)]">
          <span
            className="font-mono-code inline-flex max-w-full items-center gap-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5"
            title={workspace.tooltip}
          >
            {workspace.isRemote ? (
              <Server className="h-3 w-3 shrink-0 text-[var(--info)]" />
            ) : (
              <Laptop className="h-3 w-3 shrink-0 text-[var(--success)]" />
            )}
            <span className="truncate">{workspace.label}</span>
          </span>

          {shortModel && (
            <span
              className="font-mono-code truncate rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 text-[var(--fg-2)]"
              title={subSession.model ?? undefined}
            >
              {shortModel}
            </span>
          )}

          <span
            className="font-mono-code inline-flex items-center gap-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 text-[var(--fg-2)]"
            title={`入 ${formatTokenExact(tokenUsage.inputTokens)} · 出 ${formatTokenExact(tokenUsage.outputTokens)}`}
          >
            <span>
              {tokenUsage.estimated ? "~" : ""}
              {formatTokenCount(tokenUsage.totalTokens)} tok
            </span>
            {speedValue != null && (
              <span className="inline-flex items-center gap-0.5 text-[var(--success-text)]">
                <Zap className="h-2.5 w-2.5" />
                {formatTokenSpeed(speedValue, Boolean(liveSpeed?.estimated))}
              </span>
            )}
          </span>
        </div>

        {workspace.path && (
          <div
            className="font-mono-code truncate text-[11px] text-[var(--fg-3)]"
            title={workspace.path}
          >
            {workspace.path}
          </div>
        )}
      </div>

      {/* Scrollable Content */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
        <MiniTodoStrip todoState={todoState} />

        {messages.length === 0 ? (
          <div className="py-4 text-[12.5px] text-[var(--fg-3)]">
            {isActive ? (
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--working)]" />
                运行中
              </span>
            ) : summary ? (
              <LightweightMarkdown content={summary} className="text-[12.5px]" />
            ) : (
              <span>无记录</span>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {messages.map((msg) => {
              const showThinking = Boolean(openThinkingIds[msg.id]);

              if (msg.role === "user") {
                return (
                  <div
                    key={msg.id}
                    data-chat-session={subId}
                    data-chat-message={msg.id}
                    className="flex justify-end"
                  >
                    <div className="min-w-0 max-w-[90%] rounded-[11px] border border-[var(--border-card)] bg-[var(--user-bubble)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--fg)]">
                      <UserMessageContent
                        content={msg.content}
                        images={msg.images}
                        compact
                        className="text-[12.5px]"
                      />
                    </div>
                  </div>
                );
              }

              if (msg.role === "system") {
                return (
                  <div
                    key={msg.id} data-chat-session={subId} data-chat-message={msg.id}
                    className="min-w-0 rounded-[8px] border border-[var(--danger)]/30 bg-[var(--danger-bg)] px-2.5 py-2 text-[12px] text-[var(--danger)]"
                  >
                    <LightweightMarkdown
                      content={msg.content}
                      copyLabel="复制消息"
                      className="text-[12px]"
                    />
                  </div>
                );
              }

              return (
                <div key={msg.id} data-chat-session={subId} data-chat-message={msg.id} className="flex min-w-0 flex-col gap-2">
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
                        className="inline-flex items-center gap-1 text-[11.5px] text-[var(--fg-3)] transition hover:text-[var(--fg-2)]"
                      >
                        <span>思考过程</span>
                        {showThinking ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                      </button>
                      {showThinking && (
                        <pre className="mt-1 whitespace-pre-wrap rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)] p-2.5 text-[11.5px] leading-relaxed text-[var(--fg-3)]">
                          {msg.thinking}
                        </pre>
                      )}
                    </div>
                  )}

                  {msg.toolCalls && msg.toolCalls.length > 0 && (
                    <div className="space-y-1.5">
                      {msg.toolCalls.map((tc) => {
                        if (tc.toolName === "todo") {
                          return (
                            <TodoToolCallPill
                              key={tc.toolCallId}
                              toolCall={tc}
                            />
                          );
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
                            <SubagentToolCallPill
                              key={tc.toolCallId}
                              toolCall={tc}
                              knownSubagentIds={knownSubagentIds}
                              onSelectSubagent={onSelectSubagent}
                            />
                          );
                        }
                        if (
                          tc.details?.jobId &&
                          tc.details.tool === tc.toolName &&
                          tc.details.state === "running"
                        ) {
                          return <BackgroundCard key={tc.toolCallId} toolCall={tc} />;
                        }
                        if (tc.toolName === "web_fetch") {
                          return <WebFetchCard key={tc.toolCallId} toolCall={tc} />;
                        }
                        if (tc.toolName === "artifact") {
                          return <ArtifactCard key={tc.toolCallId} toolCall={tc} />;
                        }
                        if (tc.toolName === "schedule_task") {
                          return (
                            <ScheduleTaskToolCallPill
                              key={tc.toolCallId}
                              toolCall={tc}
                            />
                          );
                        }
                        if (tc.toolName === "server_bash") {
                          return (
                            <ServerBashToolCard
                              key={tc.toolCallId}
                              toolCall={tc}
                              serverMap={serverMap}
                              folderMap={folderMap}
                              compact
                            />
                          );
                        }
                        return (
                          <div
                            key={tc.toolCallId}
                            className="rounded-[8px] border border-[var(--border-card)] bg-[var(--surface)] p-2"
                          >
                            <div className="flex items-center justify-between gap-2 text-[11.5px]">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className="font-mono-code inline-flex shrink-0 items-center gap-1 font-medium text-[var(--fg)]">
                                  <Wrench className="h-3 w-3 text-[var(--fg-3)]" />
                                  {tc.toolName}
                                </span>
                                <ToolCallIntent intent={tc.intent} />
                              </div>
                              <span
                                className={`shrink-0 text-[11px] font-medium ${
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
                              <pre className="font-mono-code mt-1.5 max-h-20 overflow-auto rounded-[6px] bg-[var(--code-bg)] px-2 py-1 text-[11px] text-[var(--fg-3)]">
                                {JSON.stringify(tc.args)}
                              </pre>
                            )}

                            {tc.diff && (
                              <div className="mt-1.5">
                                <DiffViewer diff={tc.diff} />
                              </div>
                            )}

                            {!tc.diff && tc.output && (
                              <pre className="font-mono-code mt-1.5 max-h-36 overflow-auto rounded-[6px] bg-[var(--code-bg)] p-2 text-[11px] text-[var(--fg-2)]">
                                {tc.output}
                              </pre>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {msg.content && (
                    <LightweightMarkdown
                      content={msg.content}
                      copyLabel="复制消息"
                      className="text-[12.5px]"
                    />
                  )}

                  {(() => {
                    const action = assistantActions.get(msg.id);
                    if (!action?.showBar && !msg.usage) return null;
                    return (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        {action?.showBar && (
                          <MessageActionBar
                            key={`${subId}:${msg.id}`}
                            canCopy={action.canCopy}
                            copyText={action.copyText}
                            canFork={action.canFork}
                            forking={forkingMessageId === msg.id}
                            forkDisabled={
                              forkingMessageId !== null &&
                              forkingMessageId !== msg.id
                            }
                            onFork={
                              action.canFork
                                ? () => void handleForkMessage(msg, action)
                                : undefined
                            }
                            compact
                          />
                        )}
                        {msg.usage && (
                          <div className="font-mono-code flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-[var(--fg-3)]">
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
                  })()}
                </div>
              );
            })}
          </div>
        )}

        {pendingSteers.length > 0 && (
          <div className="space-y-1.5">
            {pendingSteers.map((entry, idx) => (
              <div
                key={`${entry.timestamp}-${idx}`}
                className="rounded-[7px] border border-[var(--border)] border-l-2 border-l-[var(--working)] bg-[var(--surface)] px-2.5 py-1.5 text-[12px]"
              >
                <div className="mb-0.5 flex items-center gap-1.5 text-[10.5px] font-medium text-[var(--warning-text)]">
                  <CornerDownLeft className="h-3 w-3" />
                  插队
                </div>
                <UserMessageContent
                  content={entry.text}
                  compact
                  className="text-[12px] text-[var(--fg-2)]"
                />
              </div>
            ))}
          </div>
        )}

        {childRuns.length > 0 && (
          <div className="space-y-1.5 pt-1">
            <div className="text-[11px] font-medium text-[var(--fg-3)]">
              子 Agent ({childRuns.length})
            </div>
            <div className="space-y-1">
              {childRuns.map(({ run: child }) => {
                const childMeta = subagentStatusMeta(
                  displayStatus(child.subSession),
                  child.isError
                );
                const childWorkspace = resolveSubagentWorkspace(
                  child,
                  folderMap,
                  serverMap
                );
                const childTokens = resolveSubagentTokenUsage(
                  child.subSession.id,
                  sessionStatsBySession,
                  messagesBySession,
                  liveSpeedBySession
                );
                return (
                  <button
                    key={child.subSession.id}
                    type="button"
                    onClick={() => onSelectSubagent(child.subSession.id)}
                    className="flex w-full flex-col gap-0.5 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-left transition hover:border-[var(--border-strong)]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <SubagentStatusIcon
                          status={displayStatus(child.subSession)}
                          isError={child.isError}
                        />
                        <span className="truncate text-[12px] font-medium text-[var(--fg)]">
                          {resolveSubagentName(child)}
                        </span>
                      </span>
                      <span
                        className={`shrink-0 rounded-[4px] px-1.5 py-0.5 text-[10px] font-medium ${childMeta.badgeClass}`}
                      >
                        {childMeta.label}
                      </span>
                    </div>
                    <div className="font-mono-code flex items-center justify-between gap-2 pl-5 text-[10.5px] text-[var(--fg-3)]">
                      <span className="truncate">{childWorkspace.label}</span>
                      <span className="shrink-0">
                        {formatTokenCount(childTokens.totalTokens)} tok
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {subQuestions.length > 0 && (
          <div className="space-y-2">
            {subQuestions.map((req) => (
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

        {subApprovals.length > 0 && (
          <div className="space-y-2">
            {subApprovals.map((req) => (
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

      {/* Follow-up Composer */}
      <div className="shrink-0 border-t border-[var(--border)] bg-[var(--bg-drawer)] p-2.5">
        <div className="rounded-[11px] border border-[var(--border-strong)] bg-[var(--surface)] p-2 shadow-[var(--shadow-card)] transition focus-within:border-[var(--fg-3)]">
          <ComposerInput
            ref={composerRef}
            projectId={subSession.projectId}
            sessionId={subId}
            preferredFolderId={subSession.folderId}
            folders={folders}
            servers={servers}
            sessions={projectSessions}
            tasks={tasks}
            draft={currentDraft}
            onChangeDraft={(next) => setSessionDraft(subId, next)}
            disabled={busyAction || isClosed || (isActive && !canSteer)}
            compact
            rows={2}
            placeholder={
              isClosed
                ? "已关闭"
                : isActive
                ? canSteer
                  ? "追问或插队…"
                  : "启动中…"
                : "发起追问…"
            }
            onSubmit={() => {
              if (isActive) {
                if (canSteer) void handleSubmit("steer");
              } else {
                void handleSubmit();
              }
            }}
            onSearchPaths={onSearchPaths}
            onListSkills={onListSkills}
          />

          <div className="mt-1.5 flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1 text-[11px] text-[var(--fg-3)]">
              <button
                type="button"
                disabled={busyAction || isClosed || (isActive && !canSteer)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => composerRef.current?.triggerMention()}
                title="@ 引用"
                aria-label="引用"
                className="orca-icon-btn h-6 w-6 shrink-0 disabled:opacity-40"
              >
                <AtSign className="h-3 w-3" />
              </button>
              <button
                type="button"
                disabled={busyAction || isClosed || (isActive && !canSteer)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => composerRef.current?.triggerSlash()}
                title="/ Skill"
                aria-label="Skill"
                className="orca-icon-btn h-6 w-6 shrink-0 disabled:opacity-40"
              >
                <Sparkles className="h-3 w-3" />
              </button>
              {status === "waiting_approval" ? (
                <span className="inline-flex items-center gap-1 text-[var(--warning-text)]">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  待审批
                </span>
              ) : status === "waiting_input" ? (
                <span className="inline-flex items-center gap-1 text-[var(--warning-text)]">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  待确认
                </span>
              ) : isActive ? (
                <span className="inline-flex items-center gap-1 text-[var(--fg-2)]">
                  <Loader2 className="h-3 w-3 animate-spin text-[var(--working)]" />
                  <span>{status === "starting" ? "启动中" : "运行中"}</span>
                </span>
              ) : null}
            </div>

            <div className="ml-auto flex items-center gap-1.5">
              <ComposerContextStatus
                sessionId={subId}
                sessionStats={sessionStats}
                liveContextUsage={liveContextUsage}
                liveSpeed={liveSpeed}
                effectiveModelOption={effectiveModelOption}
                modelCatalog={modelCatalog}
                onOpen={() => {
                  if (!sessionStats) {
                    void onLoadTokenStats(subId).catch(() => {});
                  }
                }}
                compact
              />
              {isActive ? (
                <>
                  <button
                    type="button"
                    disabled={busyAction || !canSteer || (!input.trim() && !currentDraft.images?.length)}
                    onClick={() => void handleSubmit("steer")}
                    className="orca-btn-ghost h-7 px-2 text-[11.5px]"
                  >
                    <CornerDownLeft className="h-3 w-3" />
                    插队
                  </button>
                  <button
                    type="button"
                    disabled={busyAction || !canSteer || (!input.trim() && !currentDraft.images?.length)}
                    onClick={() => void handleSubmit("followUp")}
                    className="orca-btn-ghost h-7 px-2 text-[11.5px]"
                  >
                    追问
                  </button>
                </>
              ) : !isClosed ? (
                <button
                  type="button"
                  disabled={busyAction || (!input.trim() && !currentDraft.images?.length)}
                  onClick={() => void handleSubmit()}
                  title="追问"
                  aria-label="追问"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-[var(--primary)] text-[var(--primary-fg)] transition hover:bg-[var(--primary-hover)] disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
