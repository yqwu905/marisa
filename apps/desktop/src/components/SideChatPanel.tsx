import React, { useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  AtSign,
  ChevronDown,
  ChevronRight,
  Loader2,
  Sparkles,
  Square,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import type {
  AgentSessionRecord,
  ChatMessageView,
  ProjectFolder,
  ProjectTask,
  PromptReference,
  PromptSkillInvocation,
  SessionContextUsage,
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
import { LightweightMarkdown } from "../lib/markdown";
import { formatTokenSpeed } from "../lib/tokenFormat";
import { ToolCallIntent } from "./ToolCallIntent";
import { ModelPicker } from "./ModelPicker";
import { OptionPicker } from "./OptionPicker";
import { effortLabel, resolveSelectedThinkingLevel } from "../lib/picker";
import { isSideChatDetachedError, sideChatDraftKey } from "../lib/rightPanel";
import {
  EMPTY_COMPOSER_DRAFT,
  isComposerDraftEmpty,
  reconcileTrackedReferences,
  reconcileTrackedSkill,
  toPromptSkillInvocation,
  type ComposerDraft,
} from "../lib/composer";
import { ComposerInput, type ComposerInputHandle } from "./ComposerInput";
import { ComposerContextStatus } from "./ComposerContextStatus";
import { UserMessageContent } from "./UserMessageContent";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";
import { MessageActionBar } from "./MessageActionBar";
import {
  resolveAssistantMessageActions,
  type AssistantMessageActionState,
} from "../lib/messageActions";

export { sideChatDraftKey };

const THINKING_LEVELS = ["off", "low", "medium", "high"];

interface SideChatPanelProps {
  mainSession: AgentSessionRecord | null;
  projectSessions?: AgentSessionRecord[];
  folders?: ProjectFolder[];
  servers?: SshServer[];
  tasks?: ProjectTask[];
  sideChats: AgentSessionRecord[];
  activeSideChatId: string | null;
  draftsByKey: Map<string, ComposerDraft>;
  onChangeDraft: (key: string, value: ComposerDraft) => void;
  onTransferDraft: (fromKey: string, toKey: string) => void;
  onRestoreDraft: (key: string, failedDraft: ComposerDraft) => void;
  messagesBySession: Record<string, ChatMessageView[]>;
  sessionStatsBySession?: Record<string, SessionTokenStats>;
  contextUsageBySession?: Record<string, SessionContextUsage>;
  liveSpeedBySession: Record<string, LiveStreamingSpeed>;
  streamingMessageIdBySession?: Record<string, string>;
  models: ModelOption[];
  modelCatalog: Map<string, ModelOption>;
  projectModel: string | null;
  onSelectSideChat: (sessionId: string) => void;
  onCreateSideChat: () => Promise<AgentSessionRecord | null>;
  onSendSidePrompt: (
    text: string,
    targetSideChatId?: string | null,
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
  onAbort: (sessionId: string) => Promise<void>;
  onUpdateConfig: (
    sessionId: string,
    patch: { model?: string | null; thinkingLevel?: string | null }
  ) => Promise<void>;
  onDeleteSideChat: (sessionId: string) => Promise<void>;
  onLoadSessionMessages: (sessionId: string) => Promise<void>;
  onForkSession?: (request: ForkSessionRequest) => Promise<unknown>;
  onLoadSessionTokenStats?: (sessionId: string) => Promise<SessionTokenStats | null>;
}

export const SideChatPanel: React.FC<SideChatPanelProps> = ({
  mainSession,
  projectSessions = [],
  folders = [],
  servers = [],
  tasks = [],
  sideChats,
  activeSideChatId,
  draftsByKey,
  onChangeDraft,
  onTransferDraft,
  onRestoreDraft,
  messagesBySession,
  sessionStatsBySession = {},
  contextUsageBySession = {},
  liveSpeedBySession,
  streamingMessageIdBySession,
  models,
  modelCatalog,
  projectModel,
  onSelectSideChat,
  onCreateSideChat,
  onSendSidePrompt,
  onSearchPaths,
  onListSkills,
  onAbort,
  onUpdateConfig,
  onDeleteSideChat,
  onLoadSessionMessages,
  onForkSession,
  onLoadSessionTokenStats,
}) => {
  const [sendingKeys, setSendingKeys] = useState<Set<string>>(() => new Set());
  const [forkingMessageId, setForkingMessageId] = useState<string | null>(null);
  const [openThinkingIds, setOpenThinkingIds] = useState<Set<string>>(
    () => new Set()
  );
  const [openToolOutputIds, setOpenToolOutputIds] = useState<Set<string>>(
    () => new Set()
  );
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<ComposerInputHandle | null>(null);
  const inFlightStatsRef = useRef<Set<string>>(new Set());
  const sessionStatsBySessionRef = useRef(sessionStatsBySession);
  sessionStatsBySessionRef.current = sessionStatsBySession;

  const activeSideChat =
    (activeSideChatId
      ? sideChats.find((s) => s.id === activeSideChatId)
      : null) ??
    sideChats[0] ??
    null;

  const preCreateKey = sideChatDraftKey(mainSession?.id, null);
  const draftKey = sideChatDraftKey(mainSession?.id, activeSideChat?.id);
  const currentDraft = (draftKey ? draftsByKey.get(draftKey) : undefined) ?? EMPTY_COMPOSER_DRAFT;
  const input = currentDraft.text;
  const sending = Boolean(draftKey && sendingKeys.has(draftKey));

  useEffect(() => {
    if (
      !preCreateKey ||
      !draftKey ||
      draftKey === preCreateKey ||
      sendingKeys.has(preCreateKey)
    ) {
      return;
    }
    if (!isComposerDraftEmpty(draftsByKey.get(preCreateKey))) {
      onTransferDraft(preCreateKey, draftKey);
    }
  }, [preCreateKey, draftKey, draftsByKey, sendingKeys, onTransferDraft]);

  const markSending = (key: string, active: boolean) => {
    if (!key) return;
    setSendingKeys((prev) => {
      const next = new Set(prev);
      if (active) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const messages = activeSideChat
    ? messagesBySession[activeSideChat.id] ?? []
    : [];
  const liveSpeed = activeSideChat
    ? liveSpeedBySession[activeSideChat.id] ?? null
    : null;
  const isRunning = Boolean(
    activeSideChat &&
      (activeSideChat.status === "running" ||
        activeSideChat.status === "starting" ||
        activeSideChat.status === "waiting_approval" ||
        activeSideChat.status === "waiting_input")
  );
  const activeStreamingMessageId =
    (activeSideChat
      ? streamingMessageIdBySession?.[activeSideChat.id]
      : null) ??
    liveSpeed?.messageId ??
    null;
  const allowFork = Boolean(activeSideChat && onForkSession);
  const assistantActions = React.useMemo(
    () =>
      resolveAssistantMessageActions(messages, {
        isRunning,
        activeStreamingMessageId,
        allowFork,
      }),
    [messages, isRunning, activeStreamingMessageId, allowFork]
  );

  useEffect(() => {
    setForkingMessageId(null);
  }, [activeSideChat?.id]);

  const handleForkMessage = async (
    msg: ChatMessageView,
    action: AssistantMessageActionState
  ) => {
    if (!activeSideChat || !onForkSession || forkingMessageId !== null) return;
    const sourceSessionId = activeSideChat.id;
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

  const ensureSideChatStats = (sessionId: string) => {
    if (
      !onLoadSessionTokenStats ||
      sessionStatsBySessionRef.current[sessionId] !== undefined ||
      inFlightStatsRef.current.has(sessionId)
    ) {
      return;
    }
    inFlightStatsRef.current.add(sessionId);
    void Promise.resolve(onLoadSessionTokenStats(sessionId))
      .catch(() => null)
      .finally(() => {
        inFlightStatsRef.current.delete(sessionId);
      });
  };

  useEffect(() => {
    if (!activeSideChat) return;
    void onLoadSessionMessages(activeSideChat.id).catch(() => {});
  }, [activeSideChat?.id, onLoadSessionMessages]);

  useEffect(() => {
    if (!activeSideChat) return;
    ensureSideChatStats(activeSideChat.id);
  }, [activeSideChat?.id, onLoadSessionTokenStats]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, activeSideChat?.id]);

  if (!mainSession) {
    return (
      <div className="flex h-full items-center justify-center text-[12px] text-[var(--fg-3)]">
        选择会话
      </div>
    );
  }

  // Resolve inherited model identically to backend: sideChat -> mainSession -> project default
  const effectiveModelId =
    activeSideChat?.model ?? mainSession.model ?? projectModel ?? null;
  const effectiveModel = effectiveModelId
    ? modelCatalog.get(effectiveModelId)
    : undefined;
  const explicitModel = activeSideChat?.model
    ? modelCatalog.get(activeSideChat.model)
    : undefined;
  const customModel = effectiveModel?.custom;
  const levels = customModel?.thinkingLevels ?? THINKING_LEVELS;
  const defaultThinking = customModel?.defaultThinkingLevel ?? "medium";
  const selectedThinking = resolveSelectedThinkingLevel(
    levels,
    activeSideChat?.thinkingLevel ?? mainSession.thinkingLevel ?? defaultThinking,
    defaultThinking
  );

  const handleSubmit = async (streamingBehavior?: "steer" | "followUp") => {
    if (composerRef.current?.readingImages()) return;
    const rawInput = currentDraft.text;
    const text = rawInput.trim() || (currentDraft.images?.length ? "请查看图片" : "");
    const submitKey = draftKey;
    if (!text || !submitKey || sending) return;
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
    markSending(submitKey, true);
    onChangeDraft(submitKey, EMPTY_COMPOSER_DRAFT);
    let targetSideChatId = activeSideChat?.id ?? null;
    let targetKey = submitKey;
    try {
      if (!targetSideChatId) {
        let created: AgentSessionRecord | null = null;
        try {
          created = await onCreateSideChat();
        } catch {
          onRestoreDraft(submitKey, failedDraft);
          return;
        }
        if (!created) {
          onRestoreDraft(submitKey, failedDraft);
          return;
        }
        targetSideChatId = created.id;
        targetKey = sideChatDraftKey(mainSession.id, targetSideChatId);
        markSending(targetKey, true);
        onTransferDraft(submitKey, targetKey);
      }
      try {
        await onSendSidePrompt(text, targetSideChatId, streamingBehavior, {
          ...(currentDraft.images?.length ? { images: currentDraft.images } : {}),
          ...(promptRefs.length > 0 ? { references: promptRefs } : {}),
          ...(promptSkill ? { skill: promptSkill } : {}),
        });
      } catch (err) {
        if (isSideChatDetachedError(err)) {
          // Restore to preCreateKey; once the surviving Side Chat list renders
          // (whether empty or after refresh), any active chat adopts preCreateKey automatically.
          if (preCreateKey && preCreateKey !== targetKey) {
            onTransferDraft(targetKey, preCreateKey);
          }
          if (preCreateKey) {
            onRestoreDraft(preCreateKey, failedDraft);
          }
        } else {
          onRestoreDraft(targetKey, failedDraft);
        }
      }
    } finally {
      markSending(submitKey, false);
      if (targetKey !== submitKey) {
        markSending(targetKey, false);
      }
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-drawer)]">
      {/* Side Chat Thread Pills */}
      {sideChats.length > 0 && (
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--border)] bg-[var(--bg)] px-2 py-1.5">
          {sideChats.map((sc) => {
            const active = activeSideChat?.id === sc.id;
            const scRunning =
              sc.status === "running" || sc.status === "starting";
            return (
              <div
                key={sc.id}
                onClick={() => onSelectSideChat(sc.id)}
                tabIndex={0}
                onContextMenu={(event) => offerContextMenu(event, [
                  { label: "打开侧聊", run: () => onSelectSideChat(sc.id) },
                  copyMenuItem("复制会话标题", sc.title),
                  { label: "删除侧聊", danger: true, run: () => void onDeleteSideChat(sc.id).catch(() => {}) },
                ])}
                className={`group inline-flex h-6 max-w-[148px] shrink-0 cursor-pointer items-center gap-1 rounded-[6px] border px-2 text-[11px] transition ${
                  active
                    ? "border-[var(--border-strong)] bg-[var(--surface-2)] font-medium text-[var(--fg)]"
                    : "border-[var(--border)] bg-[var(--surface)] text-[var(--fg-3)] hover:text-[var(--fg)]"
                }`}
                title={sc.title}
              >
                {scRunning && (
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--working)]" />
                )}
                <span className="truncate">{sc.title}</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void onDeleteSideChat(sc.id).catch(() => {});
                  }}
                  title="删除"
                  aria-label="删除"
                  className="hidden rounded p-0.5 text-[var(--fg-4)] hover:bg-[var(--surface-hover)] hover:text-[var(--danger)] group-hover:inline-flex"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Messages Stream */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {messages.length > 0 && (
          <div className="flex flex-col gap-3">
            {messages.map((msg) => {
              if (msg.role === "user") {
                return (
                  <div
                    key={msg.id}
                    data-chat-session={activeSideChat?.id}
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
                    key={msg.id} data-chat-session={activeSideChat?.id} data-chat-message={msg.id}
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

              const showThinking = openThinkingIds.has(msg.id);
              return (
                <div key={msg.id} data-chat-session={activeSideChat?.id} data-chat-message={msg.id} className="flex min-w-0 flex-col gap-2">
                  {msg.thinking && (
                    <div>
                      <button
                        type="button"
                        onClick={() =>
                          setOpenThinkingIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(msg.id)) next.delete(msg.id);
                            else next.add(msg.id);
                            return next;
                          })
                        }
                        className="inline-flex items-center gap-1 text-[11px] text-[var(--fg-3)] hover:text-[var(--fg-2)]"
                      >
                        <span>思考过程</span>
                        {showThinking ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                      </button>
                      {showThinking && (
                        <pre className="mt-1 whitespace-pre-wrap rounded-[7px] border border-[var(--border)] bg-[var(--code-bg)] p-2 text-[11px] leading-relaxed text-[var(--fg-3)]">
                          {msg.thinking}
                        </pre>
                      )}
                    </div>
                  )}

                  {msg.toolCalls && msg.toolCalls.length > 0 && (
                    <div className="space-y-1.5">
                      {msg.toolCalls.map((tc) => {
                        const openOut = openToolOutputIds.has(tc.toolCallId);
                        return (
                          <div
                            key={tc.toolCallId}
                            className="rounded-[8px] border border-[var(--border-card)] bg-[var(--surface)] px-2.5 py-1.5 text-[11.5px]"
                          >
                            <button
                              type="button"
                              onClick={() =>
                                setOpenToolOutputIds((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(tc.toolCallId)) {
                                    next.delete(tc.toolCallId);
                                  } else {
                                    next.add(tc.toolCallId);
                                  }
                                  return next;
                                })
                              }
                              className="flex w-full items-center justify-between gap-2 text-left"
                            >
                              <span className="flex min-w-0 items-center gap-1.5">
                                <Wrench className="h-3 w-3 shrink-0 text-[var(--fg-3)]" />
                                <span className="font-mono-code shrink-0 font-medium text-[var(--fg)]">
                                  {tc.toolName}
                                </span>
                                <ToolCallIntent intent={tc.intent} />
                              </span>
                              <span
                                className={`shrink-0 text-[10.5px] font-medium ${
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
                            </button>
                            {openOut && tc.output && (
                              <pre className="font-mono-code mt-1.5 max-h-40 overflow-auto rounded-[6px] bg-[var(--code-bg)] p-2 text-[11px] text-[var(--fg-2)]">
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
                    if (!action?.showBar) return null;
                    return (
                      <div className="flex items-center">
                        <MessageActionBar
                          key={`${activeSideChat?.id ?? "side"}:${msg.id}`}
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
                      </div>
                    );
                  })()}
                </div>
              );
            })}
            <div ref={bottomRef} />
          </div>
        )}
      </div>

      {/* Compact Composer (Model + Effort + Send/Abort; read-only so no Approval picker) */}
      <div className="shrink-0 border-t border-[var(--border)] bg-[var(--bg)] p-2">
        <div className="rounded-[10px] border border-[var(--border-strong)] bg-[var(--surface)] p-2 transition focus-within:border-[var(--fg-3)]">
          <ComposerInput
            ref={composerRef}
            projectId={mainSession.projectId}
            sessionId={activeSideChat?.id ?? mainSession.id}
            preferredFolderId={activeSideChat?.folderId ?? mainSession.folderId}
            folders={folders}
            servers={servers}
            sessions={projectSessions}
            tasks={tasks}
            draft={currentDraft}
            onChangeDraft={(next) => onChangeDraft(draftKey, next)}
            compact
            rows={2}
            placeholder="/btw…"
            onSubmit={() => void handleSubmit(isRunning ? "steer" : undefined)}
            onSearchPaths={onSearchPaths}
            onListSkills={onListSkills}
          />

          <div className="mt-1 flex items-center justify-between gap-1.5">
            <div className="flex min-w-0 items-center gap-1">
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => composerRef.current?.triggerMention()}
                title="@ 引用"
                aria-label="引用"
                className="orca-icon-btn h-6 w-6 shrink-0"
              >
                <AtSign className="h-3 w-3" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => composerRef.current?.triggerSlash()}
                title="/ Skill"
                aria-label="Skill"
                className="orca-icon-btn h-6 w-6 shrink-0"
              >
                <Sparkles className="h-3 w-3" />
              </button>
              {activeSideChat && (
                <>
                  <ModelPicker
                    variant="composer"
                    models={models}
                    current={explicitModel ?? effectiveModel}
                    value={activeSideChat.model ?? ""}
                    defaultLabel="同主会话"
                    label="切换 Side Chat 模型"
                    className="h-6 max-w-[126px] text-[11px]"
                    onChange={(value) => {
                      void onUpdateConfig(activeSideChat.id, {
                        model: value || null,
                        thinkingLevel: null,
                      }).catch(() => {});
                    }}
                  />
                  <OptionPicker
                    variant="composer"
                    options={levels.map((level) => ({
                      value: level,
                      label: effortLabel(level),
                    }))}
                    value={selectedThinking}
                    label="Effort"
                    menuMinWidth={108}
                    className="h-6 shrink-0 text-[11px]"
                    onChange={(thinkingLevel) => {
                      void onUpdateConfig(activeSideChat.id, {
                        thinkingLevel,
                      }).catch(() => {});
                    }}
                  />
                </>
              )}
              {isRunning && liveSpeed?.outputTokensPerSec != null && (
                <span className="font-mono-code inline-flex items-center gap-0.5 rounded bg-[var(--success-bg)] px-1 py-0.5 text-[10px] text-[var(--success-text)]">
                  <Zap className="h-2.5 w-2.5" />
                  {formatTokenSpeed(
                    liveSpeed.outputTokensPerSec,
                    liveSpeed.estimated
                  )}
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {activeSideChat && (
                <ComposerContextStatus
                  sessionId={activeSideChat.id}
                  sessionStats={sessionStatsBySession[activeSideChat.id] ?? null}
                  liveContextUsage={contextUsageBySession[activeSideChat.id] ?? null}
                  liveSpeed={liveSpeed}
                  effectiveModelOption={effectiveModel}
                  modelCatalog={modelCatalog}
                  onOpen={() => ensureSideChatStats(activeSideChat.id)}
                  compact
                />
              )}
              {isRunning && activeSideChat ? (
                <button
                  type="button"
                  onClick={() => void onAbort(activeSideChat.id)}
                  title="停止"
                  aria-label="停止"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-[var(--danger-bg)] text-[var(--danger)] transition hover:opacity-85"
                >
                  <Square className="h-2.5 w-2.5 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleSubmit()}
                  disabled={(!input.trim() && !currentDraft.images?.length) || sending}
                  title="发送"
                  aria-label="发送"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-[var(--primary)] text-[var(--primary-fg)] transition hover:bg-[var(--primary-hover)] disabled:cursor-not-allowed disabled:opacity-35"
                >
                  {sending ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <ArrowUp className="h-3.5 w-3.5" />
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
