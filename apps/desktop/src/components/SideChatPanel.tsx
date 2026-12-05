import React, { useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Loader2,
  Square,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import type { AgentSessionRecord, ChatMessageView } from "@marisa/shared";
import type { LiveStreamingSpeed } from "../state/useMarisaStore";
import type { ModelOption } from "../lib/modelOptions";
import { LightweightMarkdown } from "../lib/markdown";
import { formatTokenSpeed } from "../lib/tokenFormat";
import { ToolCallIntent } from "./ToolCallIntent";
import { ModelPicker } from "./ModelPicker";
import { OptionPicker } from "./OptionPicker";
import { effortLabel, resolveSelectedThinkingLevel } from "../lib/picker";

const THINKING_LEVELS = ["off", "low", "medium", "high"];

interface SideChatPanelProps {
  mainSession: AgentSessionRecord | null;
  sideChats: AgentSessionRecord[];
  activeSideChatId: string | null;
  messagesBySession: Record<string, ChatMessageView[]>;
  liveSpeedBySession: Record<string, LiveStreamingSpeed>;
  models: ModelOption[];
  modelCatalog: Map<string, ModelOption>;
  projectModel: string | null;
  onSelectSideChat: (sessionId: string) => void;
  onCreateSideChat: () => Promise<AgentSessionRecord | null>;
  onSendSidePrompt: (
    text: string,
    targetSideChatId?: string | null,
    streamingBehavior?: "steer" | "followUp"
  ) => Promise<void>;
  onAbort: (sessionId: string) => Promise<void>;
  onUpdateConfig: (
    sessionId: string,
    patch: { model?: string | null; thinkingLevel?: string | null }
  ) => Promise<void>;
  onDeleteSideChat: (sessionId: string) => Promise<void>;
  onLoadSessionMessages: (sessionId: string) => Promise<void>;
}

export const SideChatPanel: React.FC<SideChatPanelProps> = ({
  mainSession,
  sideChats,
  activeSideChatId,
  messagesBySession,
  liveSpeedBySession,
  models,
  modelCatalog,
  projectModel,
  onSelectSideChat,
  onSendSidePrompt,
  onAbort,
  onUpdateConfig,
  onDeleteSideChat,
  onLoadSessionMessages,
}) => {
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [openThinkingIds, setOpenThinkingIds] = useState<Record<string, boolean>>({});
  const [openToolOutputIds, setOpenToolOutputIds] = useState<Record<string, boolean>>({});
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const activeSideChat =
    (activeSideChatId
      ? sideChats.find((s) => s.id === activeSideChatId)
      : null) ??
    sideChats[0] ??
    null;

  const messages = activeSideChat
    ? messagesBySession[activeSideChat.id] ?? []
    : [];
  const liveSpeed = activeSideChat
    ? liveSpeedBySession[activeSideChat.id] ?? null
    : null;

  useEffect(() => {
    if (!activeSideChat) return;
    if (messagesBySession[activeSideChat.id] === undefined) {
      void onLoadSessionMessages(activeSideChat.id);
    }
  }, [activeSideChat?.id, messagesBySession, onLoadSessionMessages]);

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

  const isRunning = Boolean(
    activeSideChat &&
      (activeSideChat.status === "running" ||
        activeSideChat.status === "starting" ||
        activeSideChat.status === "waiting_approval" ||
        activeSideChat.status === "waiting_input")
  );

  const effectiveModelId = activeSideChat?.model ?? mainSession.model ?? null;
  const currentModel = effectiveModelId
    ? modelCatalog.get(effectiveModelId)
    : undefined;
  const inheritedModel = projectModel ? modelCatalog.get(projectModel) : undefined;
  const customModel = (
    currentModel ?? (!effectiveModelId ? inheritedModel : undefined)
  )?.custom;
  const levels = customModel?.thinkingLevels ?? THINKING_LEVELS;
  const defaultThinking = customModel?.defaultThinkingLevel ?? "medium";
  const selectedThinking = resolveSelectedThinkingLevel(
    levels,
    activeSideChat?.thinkingLevel ?? mainSession.thinkingLevel ?? defaultThinking,
    defaultThinking
  );

  const handleSubmit = async (streamingBehavior?: "steer" | "followUp") => {
    const text = input.trim();
    if (!text || sending) return;
    setSending(true);
    setInput("");
    try {
      await onSendSidePrompt(text, activeSideChat?.id ?? null, streamingBehavior);
    } finally {
      setSending(false);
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
                    void onDeleteSideChat(sc.id);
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
        {messages.length === 0 ? (
          <div className="flex h-full items-center justify-center text-[12px] text-[var(--fg-3)]">
            /btw
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {messages.map((msg) => {
              if (msg.role === "user") {
                return (
                  <div key={msg.id} className="flex justify-end">
                    <div className="max-w-[90%] rounded-[11px] border border-[var(--border-card)] bg-[var(--user-bubble)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--fg)]">
                      <LightweightMarkdown
                        content={msg.content}
                        className="text-[12.5px]"
                      />
                    </div>
                  </div>
                );
              }
              if (msg.role === "system") {
                return (
                  <div
                    key={msg.id}
                    className="rounded-[8px] border border-[var(--danger)]/30 bg-[var(--danger-bg)] px-2.5 py-2 text-[12px] text-[var(--danger)]"
                  >
                    <LightweightMarkdown
                      content={msg.content}
                      className="text-[12px]"
                    />
                  </div>
                );
              }

              const showThinking = Boolean(openThinkingIds[msg.id]);
              return (
                <div key={msg.id} className="flex flex-col gap-2">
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
                        const openOut = Boolean(openToolOutputIds[tc.toolCallId]);
                        return (
                          <div
                            key={tc.toolCallId}
                            className="rounded-[8px] border border-[var(--border-card)] bg-[var(--surface)] px-2.5 py-1.5 text-[11.5px]"
                          >
                            <button
                              type="button"
                              onClick={() =>
                                setOpenToolOutputIds((prev) => ({
                                  ...prev,
                                  [tc.toolCallId]: !prev[tc.toolCallId],
                                }))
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
                      className="text-[12.5px]"
                    />
                  )}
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
            placeholder="/btw…"
            className="w-full resize-none bg-transparent px-1 py-0.5 text-[12.5px] leading-relaxed text-[var(--fg)] placeholder-[var(--fg-4)] outline-none"
          />

          <div className="mt-1 flex items-center justify-between gap-1.5">
            <div className="flex min-w-0 items-center gap-1">
              {activeSideChat && (
                <>
                  <ModelPicker
                    variant="composer"
                    models={models}
                    current={currentModel}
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
                  disabled={!input.trim() || sending}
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
