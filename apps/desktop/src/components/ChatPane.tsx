import { WebFetchCard, ArtifactCard, BackgroundCard } from "./WorkbenchToolCard";
import { SessionDisplayStatus } from "../lib/sessionActivity";
import React, { useEffect, useRef, useState } from "react";
import {
  Activity,
  Archive,
  ArchiveRestore,
  ArrowUp,
  AtSign,
  BarChart3,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Clock,
  Columns3,
  CornerDownLeft,
  Laptop,
  Loader2,
  Pencil,
  Server,
  Settings,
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
import type { FlattenedSubagentRun } from "../lib/subagents";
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
import { SubagentToolCallPill } from "./SubagentCard";
import { SubagentFloatingWindow } from "./SubagentFloatingWindow";
import { ScheduleTaskToolCallPill } from "./ScheduleTaskToolCallPill";
import { ServerBashToolCard } from "./ServerBashToolCard";
import { TodoDock, TodoToolCallPill } from "./TodoDock";
import { ModelPicker } from "./ModelPicker";
import { ApprovalModePicker, OptionPicker } from "./OptionPicker";
import type { ModelOption } from "../lib/modelOptions";
import { effortLabel, resolveSelectedThinkingLevel } from "../lib/picker";
import { parseBtwCommand } from "../lib/rightPanel";
import { canArchiveSession, isArchivedSession } from "../lib/sessionArchive";
import {
  EMPTY_COMPOSER_DRAFT,
  isComposerDraftEmpty,
  mergeRestoredComposerDraft,
  parseRecapCommand,
  reconcileTrackedReferences,
  reconcileTrackedSkill,
  toPromptSkillInvocation,
  type ComposerDraft,
  type TrackedPromptReference,
} from "../lib/composer";
import { ComposerInput, type ComposerInputHandle } from "./ComposerInput";
import { ComposerContextStatus } from "./ComposerContextStatus";
import { UserMessageContent } from "./UserMessageContent";
import { ChatTurnNavigator } from "./ChatTurnNavigator";
import { MessageActionBar } from "./MessageActionBar";
import {
  resolveAssistantMessageActions,
  type AssistantMessageActionState,
} from "../lib/messageActions";
import {
  computeTurnScrollTop,
  extractUserTurnNavItems,
  resolveActiveUserTurnId,
  type UserTurnPosition,
} from "../lib/chatTurnNavigator";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";

interface ChatPaneProps {
  session: AgentSessionRecord | null;
  projectSessions?: AgentSessionRecord[];
  recentSessions: AgentSessionRecord[];
  messages: ChatMessageView[];
  messagesBySession: Record<string, ChatMessageView[]>;
  todosBySession: Record<string, SessionTodoState>;
  todoCompletedHiddenBySession: Record<string, number[]>;
  sessionStats: SessionTokenStats | null;
  contextUsage?: SessionContextUsage | null;
  sessionStatsBySession: Record<string, SessionTokenStats>;
  sessionStatsLoading: boolean;
  sessionStatsError: string | null;
  liveSpeed: LiveStreamingSpeed | null;
  liveSpeedBySession: Record<string, LiveStreamingSpeed>;
  streamingMessageId?: string | null;
  recappingTitle?: boolean;
  subagentRuns: FlattenedSubagentRun[];
  selectedSubagentId: string | null;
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
    streamingBehavior?: "steer" | "followUp",
    options?: {
      images?: import("@marisa/shared").PromptImage[];
      references?: PromptReference[];
      skill?: PromptSkillInvocation | null;
    }
  ) => Promise<void>;
  onSendBtw?: (
    text: string,
    references?: TrackedPromptReference[],
    images?: import("@marisa/shared").PromptImage[]
  ) => Promise<boolean | void>;
  onRenameSession?: (sessionId: string, title: string) => Promise<unknown>;
  onRecapTitle?: (sessionId: string, hint?: string) => Promise<unknown>;
  onSetSessionArchived?: (
    sessionId: string,
    archived: boolean
  ) => Promise<unknown> | void;
  onForkSession?: (request: ForkSessionRequest) => Promise<unknown>;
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
  onSelectSubagent: (subSessionId: string) => void;
  onRetrySessionStats: (sessionId: string) => void;
  onCreateQuickProjectSession: () => void;
  onSelectSession: (projectId: string, sessionId: string) => void;
  onFocusTask: (taskId: string) => void;
  onOpenTasksBoard: () => void;
  onOpenSettings: () => void;
  onOpenGlobalTokenStats: (projectId?: string | null) => void;
}

const THINKING_LEVELS = ["off", "low", "medium", "high"];

export const ChatPane: React.FC<ChatPaneProps> = ({
  session,
  projectSessions = [],
  recentSessions,
  messages,
  messagesBySession,
  todosBySession,
  todoCompletedHiddenBySession,
  sessionStats,
  contextUsage = null,
  sessionStatsBySession,
  sessionStatsLoading,
  sessionStatsError,
  liveSpeed,
  liveSpeedBySession,
  streamingMessageId = null,
  recappingTitle = false,
  subagentRuns,
  selectedSubagentId,
  pendingQuestions,
  pendingApprovals,
  folders,
  servers,
  tasks,
  models,
  modelCatalog,
  projectModel,
  onSendPrompt,
  onSendBtw,
  onRenameSession,
  onRecapTitle,
  onSetSessionArchived,
  onForkSession,
  onSearchPaths,
  onListSkills,
  onAbort,
  onUpdateConfig,
  onRespondQuestion,
  onRespondApproval,
  onSelectSubagent,
  onRetrySessionStats,
  onCreateQuickProjectSession,
  onSelectSession,
  onFocusTask,
  onOpenTasksBoard,
  onOpenSettings,
  onOpenGlobalTokenStats,
}) => {
  const [draftsBySession, setDraftsBySession] = useState<
    Record<string, ComposerDraft>
  >({});
  const [sendingBySession, setSendingBySession] = useState<
    Record<string, boolean>
  >({});
  const [openThinkingIds, setOpenThinkingIds] = useState<Record<string, boolean>>({});
  const [forkingMessageId, setForkingMessageId] = useState<string | null>(null);
  const [statsExpanded, setStatsExpanded] = useState(false);
  const [editingHeaderTitle, setEditingHeaderTitle] = useState(false);
  const [headerTitleDraft, setHeaderTitleDraft] = useState("");
  const headerTitleInputRef = useRef<HTMLInputElement | null>(null);
  const headerRenameCancelledRef = useRef(false);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<ComposerInputHandle | null>(null);
  const messagesScrollRef = useRef<HTMLDivElement | null>(null);
  const messagesContentRef = useRef<HTMLDivElement | null>(null);
  const userMessageRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [activeUserTurnId, setActiveUserTurnId] = useState<string | null>(null);
  const [highlightedUserMessageId, setHighlightedUserMessageId] = useState<
    string | null
  >(null);
  const highlightTimerRef = useRef<number | null>(null);
  const scrollPinRef = useRef<{
    targetId: string;
    expectedTop: number;
    lockUntil: number;
  } | null>(null);

  const userTurns = React.useMemo(
    () => extractUserTurnNavItems(messages),
    [messages]
  );
  const userTurnsRef = useRef(userTurns);
  userTurnsRef.current = userTurns;

  const resolvedActiveUserTurnId = React.useMemo(() => {
    if (userTurns.length === 0) return null;
    if (
      activeUserTurnId &&
      userTurns.some((turn) => turn.messageId === activeUserTurnId)
    ) {
      return activeUserTurnId;
    }
    return userTurns[userTurns.length - 1]!.messageId;
  }, [activeUserTurnId, userTurns]);

  const syncActiveUserTurn = React.useCallback(() => {
    const turns = userTurnsRef.current;
    if (turns.length === 0) {
      setActiveUserTurnId((prev) => (prev === null ? prev : null));
      return;
    }
    const container = messagesScrollRef.current;
    if (!container) {
      const fallbackId = turns[turns.length - 1]!.messageId;
      setActiveUserTurnId((prev) => (prev === fallbackId ? prev : fallbackId));
      return;
    }

    const pin = scrollPinRef.current;
    if (pin) {
      const stillExists = turns.some((turn) => turn.messageId === pin.targetId);
      if (!stillExists) {
        scrollPinRef.current = null;
      } else {
        const now =
          typeof performance !== "undefined" ? performance.now() : Date.now();
        if (
          now < pin.lockUntil ||
          Math.abs(container.scrollTop - pin.expectedTop) <= 12
        ) {
          setActiveUserTurnId((prev) =>
            prev === pin.targetId ? prev : pin.targetId
          );
          return;
        }
        scrollPinRef.current = null;
      }
    }

    const containerRect = container.getBoundingClientRect();
    const positions: UserTurnPosition[] = [];
    for (const turn of turns) {
      const el = userMessageRefs.current.get(turn.messageId);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      positions.push({
        messageId: turn.messageId,
        top: rect.top - containerRect.top + container.scrollTop,
      });
    }
    const nextId = resolveActiveUserTurnId(positions, {
      scrollTop: container.scrollTop,
      clientHeight: container.clientHeight,
      scrollHeight: container.scrollHeight,
    });
    if (nextId) {
      setActiveUserTurnId((prev) => (prev === nextId ? prev : nextId));
    }
  }, []);

  const handleJumpToUserTurn = React.useCallback((messageId: string) => {
    const container = messagesScrollRef.current;
    const target = userMessageRefs.current.get(messageId);
    if (!container || !target) return;

    const containerRect = container.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const targetTop = targetRect.top - containerRect.top + container.scrollTop;
    const nextScrollTop = computeTurnScrollTop(targetTop, {
      scrollTop: container.scrollTop,
      clientHeight: container.clientHeight,
      scrollHeight: container.scrollHeight,
    });

    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const now =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    const lockDurationMs = prefersReducedMotion
      ? 0
      : Math.min(
          1200,
          Math.max(500, Math.abs(nextScrollTop - container.scrollTop) * 0.45)
        );
    scrollPinRef.current = {
      targetId: messageId,
      expectedTop: nextScrollTop,
      lockUntil: now + lockDurationMs,
    };
    setActiveUserTurnId(messageId);

    if (typeof container.scrollTo === "function") {
      container.scrollTo({
        top: nextScrollTop,
        behavior: prefersReducedMotion ? "auto" : "smooth",
      });
    } else {
      target.scrollIntoView({
        behavior: prefersReducedMotion ? "auto" : "smooth",
        block: "start",
      });
    }

    setHighlightedUserMessageId(messageId);
    if (typeof window !== "undefined") {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      highlightTimerRef.current = window.setTimeout(() => {
        highlightTimerRef.current = null;
        setHighlightedUserMessageId((curr) =>
          curr === messageId ? null : curr
        );
      }, 1200);
    }
  }, []);

  useEffect(() => {
    setStatsExpanded(false);
    setEditingHeaderTitle(false);
    setHeaderTitleDraft("");
    setForkingMessageId(null);
    scrollPinRef.current = null;
    setActiveUserTurnId(null);
    setHighlightedUserMessageId(null);
    if (highlightTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, [session?.id]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const container = messagesScrollRef.current;
    if (!container) return;

    let rafId: number | null = null;
    const scheduleSync = () => {
      if (typeof window === "undefined") return;
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        syncActiveUserTurn();
      });
    };

    const clearPin = () => {
      scrollPinRef.current = null;
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "PageUp" ||
        event.key === "PageDown" ||
        event.key === "Home" ||
        event.key === "End" ||
        event.key === " "
      ) {
        scrollPinRef.current = null;
      }
    };

    container.addEventListener("scroll", scheduleSync, { passive: true });
    container.addEventListener("wheel", clearPin, { passive: true });
    container.addEventListener("touchstart", clearPin, { passive: true });
    container.addEventListener("pointerdown", clearPin, { passive: true });
    container.addEventListener("keydown", handleKeyDown);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(scheduleSync);
      observer.observe(container);
      if (messagesContentRef.current) {
        observer.observe(messagesContentRef.current);
      }
    }

    scheduleSync();

    return () => {
      if (rafId !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(rafId);
      }
      container.removeEventListener("scroll", scheduleSync);
      container.removeEventListener("wheel", clearPin);
      container.removeEventListener("touchstart", clearPin);
      container.removeEventListener("pointerdown", clearPin);
      container.removeEventListener("keydown", handleKeyDown);
      observer?.disconnect();
    };
  }, [session?.id, syncActiveUserTurn]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const rafId = window.requestAnimationFrame(() => {
      syncActiveUserTurn();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [userTurns, syncActiveUserTurn]);

  useEffect(() => {
    if (!editingHeaderTitle) return;
    const el = headerTitleInputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, [editingHeaderTitle]);

  const setSessionDraft = (sessionId: string, next: ComposerDraft) => {
    setDraftsBySession((prev) => {
      if (isComposerDraftEmpty(next)) {
        if (!(sessionId in prev)) return prev;
        const copy = { ...prev };
        delete copy[sessionId];
        return copy;
      }
      return { ...prev, [sessionId]: next };
    });
  };

  const setSessionSending = (sessionId: string, active: boolean) => {
    setSendingBySession((prev) => {
      if (active) return { ...prev, [sessionId]: true };
      if (!prev[sessionId]) return prev;
      const copy = { ...prev };
      delete copy[sessionId];
      return copy;
    });
  };

  const serverMap = React.useMemo(
    () => new Map(servers.map((s) => [s.id, s])),
    [servers]
  );
  const folderMap = React.useMemo(
    () => new Map(folders.map((f) => [f.id, f])),
    [folders]
  );
  const displayStatus = React.useContext(SessionDisplayStatus);
  const knownSubagentIds = React.useMemo(
    () => new Set(subagentRuns.map((item) => item.run.subSession.id)),
    [subagentRuns]
  );

  const isRunning = Boolean(
    session &&
      (session.status === "running" ||
        session.status === "starting" ||
        session.status === "waiting_approval" ||
        session.status === "waiting_input")
  );
  const shownStatus = session && displayStatus(session);
  const treeRunning = isRunning || shownStatus === "running";
  const canForkSession = Boolean(session && onForkSession);
  const activeStreamingMessageId =
    streamingMessageId ?? liveSpeed?.messageId ?? null;
  const assistantActions = React.useMemo(
    () =>
      resolveAssistantMessageActions(messages, {
        isRunning,
        activeStreamingMessageId,
        allowFork: canForkSession,
      }),
    [messages, isRunning, activeStreamingMessageId, canForkSession]
  );

  useEffect(() => {
    scrollPinRef.current = null;
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [
    messages.length,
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
                        displayStatus(s) === "running" ||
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
  const effectiveModelOption = currentModel ?? (!session.model ? inheritedModel : undefined);
  const customModel = effectiveModelOption?.custom;
  const levels = customModel?.thinkingLevels ?? THINKING_LEVELS;
  const defaultThinking = customModel?.defaultThinkingLevel ?? "medium";
  const currentThinking = session.thinkingLevel ?? defaultThinking;
  const selectedThinking = resolveSelectedThinkingLevel(
    levels,
    currentThinking,
    defaultThinking
  );

  const folder = session.folderId ? folderMap.get(session.folderId) : undefined;
  const sshServer =
    session.nodeHost !== "local" ? serverMap.get(session.nodeHost) : undefined;
  const linkedTask = session.linkedTaskId
    ? tasks.find((t) => t.id === session.linkedTaskId)
    : undefined;
  const isArchived = isArchivedSession(session);
  const canArchive = Boolean(
    onSetSessionArchived &&
      canArchiveSession(session, projectSessions, pendingApprovals, pendingQuestions)
  );

  const sessionQuestions = pendingQuestions.filter(
    (q) => q.sessionId === session.id || q.rootSessionId === session.id
  );
  const sessionApprovals = pendingApprovals.filter(
    (a) => a.sessionId === session.id || a.rootSessionId === session.id
  );
  const sessionTodos = todosBySession[session.id];
  const hiddenCompletedTodoIds = todoCompletedHiddenBySession[session.id] ?? [];

  const currentDraft = draftsBySession[session.id] ?? EMPTY_COMPOSER_DRAFT;
  const input = currentDraft.text;
  const sending = Boolean(sendingBySession[session.id]);

  const handleSubmit = async (streamingBehavior?: "steer" | "followUp") => {
    if (composerRef.current?.readingImages()) return;
    const targetSessionId = session.id;
    const text = currentDraft.text.trim() || (currentDraft.images?.length ? "请查看图片" : "");
    if (!text || sending) return;
    const submittedRefs = reconcileTrackedReferences(text, currentDraft.references);
    const submittedSkill = reconcileTrackedSkill(text, currentDraft.activeSkill);
    const promptRefs = submittedRefs.map((item) => item.reference);
    const promptSkill = toPromptSkillInvocation(submittedSkill);
    const failedDraft: ComposerDraft = {
      text,
      images: currentDraft.images,
      references: submittedRefs,
      activeSkill: submittedSkill,
    };
    const restore = () => {
      setDraftsBySession((prev) => ({
        ...prev,
        [targetSessionId]: mergeRestoredComposerDraft(
          prev[targetSessionId],
          failedDraft
        ),
      }));
    };
    const recap = parseRecapCommand(text);
    if (recap.isRecap && onRecapTitle && !currentDraft.images?.length) {
      if (recappingTitle) return;
      setSessionSending(targetSessionId, true);
      setSessionDraft(targetSessionId, EMPTY_COMPOSER_DRAFT);
      try {
        await onRecapTitle(targetSessionId, recap.hint || undefined);
      } catch {
        restore();
      } finally {
        setSessionSending(targetSessionId, false);
      }
      return;
    }
    const btw = parseBtwCommand(text);
    if (btw.isBtw && onSendBtw) {
      setSessionSending(targetSessionId, true);
      setSessionDraft(targetSessionId, EMPTY_COMPOSER_DRAFT);
      try {
        const btwRefs = reconcileTrackedReferences(btw.prompt, submittedRefs);
        const handled = await onSendBtw(
          btw.prompt || (currentDraft.images?.length ? "请查看图片" : ""),
          btwRefs.length > 0 ? btwRefs : undefined,
          currentDraft.images
        );
        if (handled === false) {
          restore();
        }
      } catch {
        restore();
      } finally {
        setSessionSending(targetSessionId, false);
      }
      return;
    }
    setSessionSending(targetSessionId, true);
    setSessionDraft(targetSessionId, EMPTY_COMPOSER_DRAFT);
    try {
      await onSendPrompt(targetSessionId, text, streamingBehavior, {
        ...(currentDraft.images?.length ? { images: currentDraft.images } : {}),
        ...(promptRefs.length > 0 ? { references: promptRefs } : {}),
        ...(promptSkill ? { skill: promptSkill } : {}),
      });
    } catch {
      restore();
    } finally {
      setSessionSending(targetSessionId, false);
    }
  };

  const startHeaderRename = () => {
    if (!onRenameSession) return;
    headerRenameCancelledRef.current = false;
    setHeaderTitleDraft(session.title);
    setEditingHeaderTitle(true);
  };

  const handleForkMessage = async (
    msg: ChatMessageView,
    action: AssistantMessageActionState
  ) => {
    if (!onForkSession || forkingMessageId !== null) return;
    const sourceSessionId = session.id;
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

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg)]">
      {/* Slim Contextual Meta Header */}
      <div className="shrink-0 border-b border-[var(--border)] bg-[var(--bg)]">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
          <div className="flex min-w-0 items-center gap-2">
            {editingHeaderTitle && onRenameSession ? (
              <input
                ref={headerTitleInputRef}
                type="text"
                value={headerTitleDraft}
                onChange={(e) => setHeaderTitleDraft(e.target.value)}
                onBlur={() => {
                  if (headerRenameCancelledRef.current) {
                    headerRenameCancelledRef.current = false;
                    return;
                  }
                  headerRenameCancelledRef.current = true;
                  const next = headerTitleDraft.replace(/\s+/g, " ").trim();
                  setEditingHeaderTitle(false);
                  if (next && next !== session.title) {
                    void onRenameSession(session.id, next).catch(() => {});
                  }
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    headerRenameCancelledRef.current = true;
                    const next = headerTitleDraft.replace(/\s+/g, " ").trim();
                    setEditingHeaderTitle(false);
                    if (next && next !== session.title) {
                      void onRenameSession(session.id, next).catch(() => {});
                    }
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    headerRenameCancelledRef.current = true;
                    setEditingHeaderTitle(false);
                    setHeaderTitleDraft("");
                  }
                }}
                aria-label="重命名会话"
                className="min-w-[140px] max-w-[320px] rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-0.5 text-[13.5px] font-semibold text-[var(--fg)] outline-none focus:border-[var(--fg-3)]"
              />
            ) : (
              <div className="group flex min-w-0 items-center gap-1">
                <span
                  onDoubleClick={startHeaderRename}
                  onContextMenu={(event) => offerContextMenu(event, [
                    ...(onRenameSession ? [{ label: "重命名会话", run: startHeaderRename }] : []),
                    ...(onSetSessionArchived
                      ? isArchived
                        ? [
                            {
                              label: "取消归档",
                              run: () => {
                                void Promise.resolve(
                                  onSetSessionArchived(session.id, false)
                                ).catch(() => {});
                              },
                            },
                          ]
                        : [
                            {
                              label: "归档会话",
                              disabled: !canArchive,
                              run: () => {
                                void Promise.resolve(
                                  onSetSessionArchived(session.id, true)
                                ).catch(() => {});
                              },
                            },
                          ]
                      : []),
                    copyMenuItem("复制会话标题", session.title),
                  ])}
                  title={session.title}
                  className="truncate text-[13.5px] font-semibold text-[var(--fg)]"
                >
                  {session.title}
                </span>
                {recappingTitle ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--fg-3)]" />
                ) : onRenameSession ? (
                  <button
                    type="button"
                    onClick={startHeaderRename}
                    title="重命名"
                    aria-label="重命名会话"
                    className="orca-icon-btn h-5 w-5 opacity-0 transition group-hover:opacity-100"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                ) : null}
              </div>
            )}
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

            {isArchived && (
              <span className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--fg-3)]">
                <Archive className="h-3 w-3" />
                已归档
              </span>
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

            {onSetSessionArchived &&
              (isArchived ? (
                <button
                  type="button"
                  onClick={() => {
                    void Promise.resolve(
                      onSetSessionArchived(session.id, false)
                    ).catch(() => {});
                  }}
                  title="取消归档"
                  aria-label="取消归档"
                  className="orca-btn-ghost h-6 px-2 text-[11.5px]"
                >
                  <ArchiveRestore className="h-3.5 w-3.5" />
                  <span>取消归档</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!canArchive}
                  onClick={() => {
                    void Promise.resolve(
                      onSetSessionArchived(session.id, true)
                    ).catch(() => {});
                  }}
                  title="归档会话"
                  aria-label="归档会话"
                  className="orca-icon-btn h-6 w-6 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Archive className="h-3.5 w-3.5" />
                </button>
              ))}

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

      {/* Messages Stream + Right User Turn Rail + Top-Right Floating Subagents */}
      <div className="relative min-h-0 flex-1">
        <div
          ref={messagesScrollRef}
          className={`h-full overflow-y-auto py-5 ${
            userTurns.length > 0 ? "pl-5 pr-10 sm:px-10" : "px-5"
          }`}
        >
          <div
            ref={messagesContentRef}
            className="mx-auto flex w-full max-w-[780px] flex-col gap-4"
          >
          {messages.map((msg) => {
            const isUser = msg.role === "user";
            const isSystem = msg.role === "system";
            const showThinking = Boolean(openThinkingIds[msg.id]);

            if (isUser) {
              const isHighlighted = highlightedUserMessageId === msg.id;
              return (
                <div
                  key={msg.id} data-chat-session={session?.id} data-chat-message={msg.id}
                  ref={(node) => {
                    if (node) {
                      userMessageRefs.current.set(msg.id, node);
                    } else {
                      userMessageRefs.current.delete(msg.id);
                    }
                  }}
                  data-user-turn-id={msg.id}
                  className="flex scroll-mt-5 justify-end"
                >
                  <div
                    className={`min-w-0 max-w-[82%] rounded-[13px] border bg-[var(--user-bubble)] px-3.5 py-2.5 text-[13.5px] leading-relaxed text-[var(--fg)] transition-[border-color,box-shadow] duration-300 ${
                      isHighlighted
                        ? "border-[var(--fg-3)] shadow-[0_0_0_2px_var(--border-strong)]"
                        : "border-[var(--border-card)]"
                    }`}
                  >
                    <UserMessageContent content={msg.content} images={msg.images} />
                  </div>
                </div>
              );
            }

            if (isSystem) {
              return (
                <div
                  key={msg.id} data-chat-session={session?.id} data-chat-message={msg.id}
                  className="min-w-0 rounded-[9px] border border-[var(--danger)]/30 bg-[var(--danger-bg)] px-3.5 py-2.5 text-[13px] text-[var(--danger)]"
                >
                  <LightweightMarkdown content={msg.content} copyLabel="复制消息" />
                </div>
              );
            }

            return (
              <div key={msg.id} data-chat-session={session?.id} data-chat-message={msg.id} className="flex min-w-0 flex-col gap-2.5">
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

                {msg.content && <LightweightMarkdown content={msg.content} copyLabel="复制消息" />}

                {(() => {
                  const action = assistantActions.get(msg.id);
                  if (!action?.showBar && !msg.usage) return null;
                  return (
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                      {action?.showBar && (
                        <MessageActionBar
                          key={`${session.id}:${msg.id}`}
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
                        />
                      )}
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
                })()}
              </div>
            );
          })}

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

        <ChatTurnNavigator
          sessionId={session.id}
          turns={userTurns}
          activeTurnId={resolvedActiveUserTurnId}
          onJumpToTurn={handleJumpToUserTurn}
        />

        <SubagentFloatingWindow
          sessionId={session.id}
          runs={subagentRuns}
          selectedSubagentId={selectedSubagentId}
          folderMap={folderMap}
          serverMap={serverMap}
          sessionStatsBySession={sessionStatsBySession}
          messagesBySession={messagesBySession}
          liveSpeedBySession={liveSpeedBySession}
          onSelectSubagent={onSelectSubagent}
        />
      </div>

      {/* Orca Live Todo Dock + Floating Composer (Approval, Model & Effort LEFT of Send) */}
      <div className="shrink-0 px-4 pb-3 pt-1">
        <TodoDock
          todoState={sessionTodos}
          hiddenCompletedIds={hiddenCompletedTodoIds}
        />
        <div className="mx-auto w-full max-w-[780px] rounded-[14px] border border-[var(--border-strong)] bg-[var(--surface)] p-2.5 shadow-[var(--shadow-card)] transition focus-within:border-[var(--fg-3)]">
          <ComposerInput
            ref={composerRef}
            projectId={session.projectId}
            sessionId={session.id}
            preferredFolderId={session.folderId}
            folders={folders}
            servers={servers}
            sessions={projectSessions}
            tasks={tasks}
            draft={currentDraft}
            onChangeDraft={(next) => setSessionDraft(session.id, next)}
            allowBtw={Boolean(onSendBtw)}
            allowRecap={Boolean(onRecapTitle)}
            rows={2}
            placeholder="输入消息"
            onSubmit={() => void handleSubmit(isRunning ? "steer" : undefined)}
            onSearchPaths={onSearchPaths}
            onListSkills={onListSkills}
          />

          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 px-0.5">
            {/* Left triggers & status indicator */}
            <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-[var(--fg-3)]">
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => composerRef.current?.triggerMention()}
                title="@ 引用"
                aria-label="引用"
                className="orca-icon-btn h-6.5 w-6.5"
              >
                <AtSign className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => composerRef.current?.triggerSlash()}
                title="/ Skill"
                aria-label="Skill"
                className="orca-icon-btn h-6.5 w-6.5"
              >
                <Sparkles className="h-3.5 w-3.5" />
              </button>
              {shownStatus === "waiting_approval" ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--warning-text)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  等待审批
                </span>
              ) : shownStatus === "waiting_input" ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--warning-text)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  等待确认
                </span>
              ) : shownStatus === "paused" ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--fg-3)]">
                  已暂停
                </span>
              ) : treeRunning ? (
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
              <ApprovalModePicker
                variant="composer"
                value={session.approvalMode}
                label="审批规则"
                className="h-7 shrink-0"
                onChange={(approvalMode) => {
                  void onUpdateConfig(session.id, { approvalMode }).catch(() => {});
                }}
              />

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
              <OptionPicker
                variant="composer"
                options={levels.map((level) => ({
                  value: level,
                  label: effortLabel(level),
                }))}
                value={selectedThinking}
                label="Effort"
                menuMinWidth={124}
                className="h-7 shrink-0"
                onChange={(thinkingLevel) => {
                  void onUpdateConfig(session.id, { thinkingLevel }).catch(() => {});
                }}
              />

              {/* Context Status */}
              <ComposerContextStatus
                sessionId={session.id}
                sessionStats={sessionStats}
                liveContextUsage={contextUsage}
                liveSpeed={liveSpeed}
                effectiveModelOption={effectiveModelOption}
                modelCatalog={modelCatalog}
                onOpen={() => {
                  if (!sessionStats && !sessionStatsLoading) {
                    onRetrySessionStats(session.id);
                  }
                }}
              />

              {/* Send / Active Controls */}
              {isRunning ? (
                <div className="ml-1 flex items-center gap-1.5">
                  {onRecapTitle && parseRecapCommand(input).isRecap ? (
                    <button
                      type="button"
                      onClick={() => void handleSubmit()}
                      disabled={sending || recappingTitle}
                      className="orca-btn-primary h-7 px-2.5 text-[12px]"
                    >
                      /recap
                    </button>
                  ) : onSendBtw && parseBtwCommand(input).isBtw ? (
                    <button
                      type="button"
                      onClick={() => void handleSubmit()}
                      disabled={sending}
                      className="orca-btn-primary h-7 px-2.5 text-[12px]"
                    >
                      /btw
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => void handleSubmit("steer")}
                        disabled={(!input.trim() && !currentDraft.images?.length)}
                        className="orca-btn-ghost h-7 px-2.5 text-[12px]"
                      >
                        <CornerDownLeft className="h-3.5 w-3.5" />
                        插队
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSubmit("followUp")}
                        disabled={(!input.trim() && !currentDraft.images?.length)}
                        className="orca-btn-ghost h-7 px-2.5 text-[12px]"
                      >
                        追问
                      </button>
                    </>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleSubmit()}
                  disabled={(!input.trim() && !currentDraft.images?.length) || sending}
                  title="发送"
                  aria-label="发送"
                  className="ml-1 inline-flex h-7 w-7 items-center justify-center rounded-full bg-[var(--primary)] text-[var(--primary-fg)] transition hover:bg-[var(--primary-hover)] disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              )}
              {treeRunning && (
                <button
                  type="button"
                  onClick={() => void onAbort(session.id)}
                  title="停止"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-[var(--danger-bg)] text-[var(--danger)] transition hover:opacity-85"
                >
                  <Square className="h-3 w-3 fill-current" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
