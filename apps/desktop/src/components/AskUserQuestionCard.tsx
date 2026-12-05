import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  Laptop,
  Server,
  X,
} from "lucide-react";
import type {
  AskUserQuestionAnswer,
  AskUserQuestionItem,
  AskUserQuestionRequest,
  AskUserQuestionResponse,
  ChatToolCallView,
} from "@marisa/shared";
import { LightweightMarkdown } from "../lib/markdown";
import { ToolCallIntent } from "./ToolCallIntent";

export interface QuestionDraft {
  optionIndex: number | null;
  selectedIndexes: number[];
  customText: string;
  note: string;
}

interface AskUserQuestionCardProps {
  request: AskUserQuestionRequest;
  serverName?: string;
  onRespond: (response: AskUserQuestionResponse) => Promise<void>;
}

function stripRecommended(label: string): { text: string; recommended: boolean } {
  const match = label.match(/^(.*?)\s*\(Recommended\)$/);
  if (!match) return { text: label, recommended: false };
  return { text: match[1] || label, recommended: true };
}

function isQuestionAnswered(q: AskUserQuestionItem, draft: QuestionDraft): boolean {
  if (q.multiSelect) {
    return draft.selectedIndexes.length > 0 || draft.customText.trim().length > 0;
  }
  return draft.optionIndex !== null || draft.customText.trim().length > 0;
}

function summarizeDraft(q: AskUserQuestionItem, draft: QuestionDraft): string | null {
  const custom = draft.customText.trim();
  if (q.multiSelect) {
    const labels = draft.selectedIndexes
      .map((idx) => q.options[idx]?.label)
      .filter((v): v is string => Boolean(v));
    if (custom) labels.push(custom);
    return labels.length > 0 ? labels.join(", ") : null;
  }
  if (custom) return custom;
  if (draft.optionIndex !== null) {
    return q.options[draft.optionIndex]?.label ?? null;
  }
  return null;
}

export function buildAnswersPayload(
  request: AskUserQuestionRequest,
  drafts: QuestionDraft[],
  globalNote: string
): AskUserQuestionResponse {
  const answers: AskUserQuestionAnswer[] = [];
  const unanswered: number[] = [];

  request.questions.forEach((q, idx) => {
    const draft = drafts[idx];
    if (!draft || !isQuestionAnswered(q, draft)) {
      unanswered.push(idx);
      return;
    }
    const custom = draft.customText.trim();
    const notes = draft.note.trim() || undefined;
    if (q.multiSelect) {
      const selected = draft.selectedIndexes
        .map((optIdx) => q.options[optIdx]?.label)
        .filter((v): v is string => Boolean(v));
      answers.push({
        questionIndex: idx,
        question: q.question,
        kind: "multi",
        answer: custom || null,
        selected,
        ...(notes ? { notes } : {}),
      });
      return;
    }
    if (custom) {
      answers.push({
        questionIndex: idx,
        question: q.question,
        kind: "custom",
        answer: custom,
        ...(notes ? { notes } : {}),
      });
      return;
    }
    if (draft.optionIndex !== null) {
      const opt = q.options[draft.optionIndex];
      if (opt) {
        answers.push({
          questionIndex: idx,
          question: q.question,
          kind: "option",
          answer: opt.label,
          ...(notes ? { notes } : {}),
          ...(opt.preview ? { preview: opt.preview } : {}),
        });
      }
    }
  });

  const trimmedGlobal = globalNote.trim() || undefined;
  return {
    requestId: request.id,
    answers,
    cancelled: false,
    ...(trimmedGlobal ? { globalNote: trimmedGlobal } : {}),
    ...(unanswered.length > 0 ? { unanswered } : {}),
  };
}

export const AskUserQuestionCard: React.FC<AskUserQuestionCardProps> = ({
  request,
  serverName,
  onRespond,
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const [activeTab, setActiveTab] = useState(0);
  const [drafts, setDrafts] = useState<QuestionDraft[]>(() =>
    request.questions.map(() => ({
      optionIndex: null,
      selectedIndexes: [],
      customText: "",
      note: "",
    }))
  );
  const [globalNote, setGlobalNote] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setDrafts(
      request.questions.map(() => ({
        optionIndex: null,
        selectedIndexes: [],
        customText: "",
        note: "",
      }))
    );
    setActiveTab(0);
    setGlobalNote("");
    setCollapsed(false);
  }, [request.id, request.questions]);

  const questionCount = request.questions.length;
  const submitTabIndex = questionCount;
  const isBubbled = request.sessionId !== request.rootSessionId;

  const answeredCount = useMemo(
    () =>
      request.questions.reduce(
        (acc, q, idx) => acc + (drafts[idx] && isQuestionAnswered(q, drafts[idx]) ? 1 : 0),
        0
      ),
    [drafts, request.questions]
  );

  const unansweredIndexes = useMemo(
    () =>
      request.questions
        .map((q, idx) => (drafts[idx] && isQuestionAnswered(q, drafts[idx]) ? -1 : idx))
        .filter((idx) => idx >= 0),
    [drafts, request.questions]
  );

  const updateDraft = (index: number, patch: Partial<QuestionDraft>) => {
    setDrafts((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, ...patch } : item))
    );
  };

  const handleSelectOption = (qIndex: number, optionIdx: number) => {
    const q = request.questions[qIndex];
    const draft = drafts[qIndex];
    if (!q || !draft) return;
    if (q.multiSelect) {
      const exists = draft.selectedIndexes.includes(optionIdx);
      const next = exists
        ? draft.selectedIndexes.filter((x) => x !== optionIdx)
        : [...draft.selectedIndexes, optionIdx].sort((a, b) => a - b);
      updateDraft(qIndex, { selectedIndexes: next });
    } else {
      updateDraft(qIndex, { optionIndex: optionIdx, customText: "" });
    }
  };

  const handleCancel = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      const trimmedGlobal = globalNote.trim() || undefined;
      await onRespond({
        requestId: request.id,
        answers: [],
        cancelled: true,
        ...(trimmedGlobal ? { globalNote: trimmedGlobal } : {}),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await onRespond(buildAnswersPayload(request, drafts, globalNote));
    } finally {
      setSubmitting(false);
    }
  };

  const tabIdPrefix = useId();
  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const selectTab = (nextIndex: number, moveFocus = false) => {
    setActiveTab(nextIndex);
    if (moveFocus) {
      tabButtonRefs.current[nextIndex]?.focus();
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    const isEditingText =
      target?.tagName === "INPUT" ||
      target?.tagName === "TEXTAREA" ||
      Boolean(target?.isContentEditable);

    if (event.key === "Escape") {
      event.preventDefault();
      void handleCancel();
      return;
    }

    if (isEditingText) return;

    if (
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight" ||
      event.key === "Home" ||
      event.key === "End"
    ) {
      const inTabList = Boolean(target?.closest('[role="tablist"]'));
      if (inTabList) {
        event.preventDefault();
        const totalTabs = questionCount + 1;
        const nextIdx =
          event.key === "Home"
            ? 0
            : event.key === "End"
            ? totalTabs - 1
            : event.key === "ArrowLeft"
            ? (activeTab - 1 + totalTabs) % totalTabs
            : (activeTab + 1) % totalTabs;
        selectTab(nextIdx, true);
        return;
      }
    }

    if (activeTab < questionCount && /^[1-4]$/.test(event.key)) {
      const optIdx = Number(event.key) - 1;
      if (optIdx < request.questions[activeTab].options.length) {
        event.preventDefault();
        handleSelectOption(activeTab, optIdx);
      }
    }
  };

  if (collapsed) {
    return (
      <div
        role="button"
        tabIndex={0}
        onClick={() => setCollapsed(false)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setCollapsed(false);
          }
        }}
        className="flex cursor-pointer items-center justify-between gap-3 rounded-[10px] border border-[var(--border-strong)] bg-[var(--surface)] px-3.5 py-2.5 shadow-[var(--shadow-card)] transition hover:bg-[var(--surface-hover)]"
      >
        <div className="flex min-w-0 items-center gap-2">
          <HelpCircle className="h-4 w-4 shrink-0 text-[var(--warning-text)]" />
          <span className="text-[13px] font-medium text-[var(--warning-text)]">
            {isBubbled ? "子 Agent 待确认" : "待确认"}
          </span>
          <span className="font-mono-code rounded-[5px] border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--fg-2)]">
            {answeredCount}/{questionCount}
          </span>
          <span className="truncate text-[12px] text-[var(--fg-3)]">
            {request.questions.map((q) => q.header).join(" / ")}
          </span>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px] text-[var(--fg-3)]">
          展开
          <ChevronDown className="h-3.5 w-3.5" />
        </span>
      </div>
    );
  }

  return (
    <div
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="rounded-[10px] border border-[var(--border-strong)] bg-[var(--surface)] p-3.5 shadow-[var(--shadow-card)] outline-none"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <HelpCircle className="h-4 w-4 shrink-0 text-[var(--warning-text)]" />
          <span
            id={`${tabIdPrefix}-heading`}
            className="text-[13px] font-medium text-[var(--warning-text)]"
          >
            {isBubbled ? "子 Agent 待确认" : "待确认"}
          </span>
          <span className="font-mono-code rounded-[5px] border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--fg-2)]">
            ask_user_question
          </span>
          {isBubbled && (request.sessionTitle || request.folderAlias) && (
            <span className="rounded-[5px] bg-[var(--info-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--info)]">
              {request.folderAlias || request.sessionTitle}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2 text-[11.5px] text-[var(--fg-3)]">
          <span className="inline-flex items-center gap-1.5">
            {request.nodeHost === "local" ? (
              <Laptop className="h-3.5 w-3.5 text-[var(--success)]" />
            ) : (
              <Server className="h-3.5 w-3.5 text-[var(--info)]" />
            )}
            <span>
              {request.nodeHost === "local" ? "local" : serverName || request.nodeHost}
            </span>
            {request.folderAlias && (
              <>
                <span>·</span>
                <span className="font-mono-code">{request.folderAlias}</span>
              </>
            )}
          </span>
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            className="orca-icon-btn h-6 gap-1 px-1.5 text-[11.5px]"
          >
            <span>收起</span>
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Tab Strip */}
      <div
        role="tablist"
        aria-orientation="horizontal"
        aria-labelledby={`${tabIdPrefix}-heading`}
        className="mt-2.5 flex flex-wrap items-center gap-1 border-b border-[var(--border)] pb-2"
      >
        {request.questions.map((q, idx) => {
          const answered = Boolean(drafts[idx] && isQuestionAnswered(q, drafts[idx]));
          const active = activeTab === idx;
          return (
            <button
              key={`${q.header}-${idx}`}
              ref={(el) => {
                tabButtonRefs.current[idx] = el;
              }}
              id={`${tabIdPrefix}-tab-${idx}`}
              role="tab"
              type="button"
              aria-selected={active}
              aria-controls={`${tabIdPrefix}-panel-${idx}`}
              tabIndex={active ? 0 : -1}
              onClick={() => selectTab(idx)}
              className={`inline-flex items-center gap-1.5 rounded-[7px] border px-2.5 py-1 text-[12px] font-medium transition ${
                active
                  ? "border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--fg)]"
                  : "border-transparent text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg-2)]"
              }`}
            >
              <span
                className={
                  answered ? "text-[var(--success)]" : "text-[var(--fg-4)]"
                }
              >
                {answered ? "✓" : "○"}
              </span>
              <span>{q.header}</span>
            </button>
          );
        })}

        <button
          ref={(el) => {
            tabButtonRefs.current[submitTabIndex] = el;
          }}
          id={`${tabIdPrefix}-tab-${submitTabIndex}`}
          role="tab"
          type="button"
          aria-selected={activeTab === submitTabIndex}
          aria-controls={`${tabIdPrefix}-panel-${submitTabIndex}`}
          tabIndex={activeTab === submitTabIndex ? 0 : -1}
          onClick={() => selectTab(submitTabIndex)}
          className={`inline-flex items-center gap-1.5 rounded-[7px] border px-2.5 py-1 text-[12px] font-medium transition ${
            activeTab === submitTabIndex
              ? "border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--fg)]"
              : "border-transparent text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg-2)]"
          }`}
        >
          确认提交
        </button>
      </div>

      {/* Body Panels (all mounted so every tab's aria-controls target exists) */}
      {request.questions.map((question, qIdx) => {
        const draft = drafts[qIdx] ?? {
          optionIndex: null,
          selectedIndexes: [],
          customText: "",
          note: "",
        };
        const isActivePanel = activeTab === qIdx;
        const hasPreview = Boolean(
          !question.multiSelect &&
            question.options.some((o) => Boolean(o.preview?.trim()))
        );
        const previewOption = !question.multiSelect
          ? question.options[draft.optionIndex ?? 0] ?? null
          : null;

        return (
          <div
            key={`${question.header}-${qIdx}`}
            id={`${tabIdPrefix}-panel-${qIdx}`}
            role="tabpanel"
            aria-labelledby={`${tabIdPrefix}-tab-${qIdx}`}
            hidden={!isActivePanel}
            className="mt-3 space-y-2.5"
          >
            <div className="flex items-baseline justify-between gap-2">
              <div className="text-[13.5px] font-semibold text-[var(--fg)]">
                {question.question}
              </div>
              <span className="shrink-0 text-[11.5px] text-[var(--fg-3)]">
                {question.multiSelect ? "多选" : "单选"} · {qIdx + 1}/
                {questionCount}
              </span>
            </div>

            <div
              className={
                hasPreview
                  ? "grid grid-cols-1 gap-2.5 md:grid-cols-[1.04fr_0.96fr]"
                  : "space-y-1.5"
              }
            >
              <div className="space-y-1.5">
                {question.options.map((opt, oi) => {
                  const selected = question.multiSelect
                    ? draft.selectedIndexes.includes(oi)
                    : draft.optionIndex === oi &&
                      draft.customText.trim().length === 0;
                  const { text, recommended } = stripRecommended(opt.label);

                  return (
                    <button
                      key={`${opt.label}-${oi}`}
                      type="button"
                      onClick={() => handleSelectOption(qIdx, oi)}
                      className={`flex w-full items-start gap-2.5 rounded-[8px] border px-2.5 py-2 text-left transition ${
                        selected
                          ? "border-[var(--fg)] bg-[var(--surface-2)]"
                          : "border-[var(--border)] bg-[var(--code-bg)] hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]"
                      }`}
                    >
                      {question.multiSelect ? (
                        <span
                          className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border text-[10px] ${
                            selected
                              ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-fg)]"
                              : "border-[var(--border-strong)] bg-[var(--surface)] text-transparent"
                          }`}
                        >
                          <Check className="h-3 w-3" />
                        </span>
                      ) : (
                        <span
                          className={`font-mono-code mt-0.5 inline-flex h-[19px] w-[19px] shrink-0 items-center justify-center rounded-[5px] border text-[11px] font-semibold ${
                            selected
                              ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-fg)]"
                              : "border-[var(--border-strong)] bg-[var(--surface)] text-[var(--fg-3)]"
                          }`}
                        >
                          {oi + 1}
                        </span>
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-semibold text-[var(--fg)]">
                          <span>{text}</span>
                          {recommended && (
                            <span className="rounded-[4px] bg-[var(--success-bg)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--success-text)]">
                              推荐
                            </span>
                          )}
                        </span>
                        {opt.description && (
                          <span className="mt-0.5 block text-[11.5px] leading-snug text-[var(--fg-3)]">
                            {opt.description}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}

                {/* Custom Answer Row */}
                <div
                  className={`rounded-[8px] border px-2.5 py-2 transition ${
                    draft.customText.trim()
                      ? "border-[var(--fg)] bg-[var(--surface-2)]"
                      : "border-dashed border-[var(--border-strong)] bg-[var(--code-bg)]"
                  }`}
                >
                  <div className="mb-1 text-[11px] text-[var(--fg-3)]">自定义回答</div>
                  <textarea
                    rows={1}
                    value={draft.customText}
                    onChange={(e) => {
                      const value = e.target.value;
                      updateDraft(qIdx, {
                        customText: value,
                        ...(!question.multiSelect && value.trim()
                          ? { optionIndex: null }
                          : {}),
                      });
                    }}
                    placeholder="输入回答…"
                    className="w-full resize-none bg-transparent text-[12.5px] text-[var(--fg)] placeholder-[var(--fg-4)] outline-none"
                  />
                </div>
              </div>

              {/* Side-by-Side Preview Pane */}
              {hasPreview && previewOption?.preview && (
                <div className="flex flex-col overflow-hidden rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)]">
                  <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-[11px] text-[var(--fg-3)]">
                    <span className="truncate">
                      {stripRecommended(previewOption.label).text}
                    </span>
                    <span className="font-mono-code shrink-0">preview</span>
                  </div>
                  <pre className="font-mono-code m-0 flex-1 overflow-auto whitespace-pre-wrap p-2.5 text-[11.5px] leading-relaxed text-[var(--fg-2)]">
                    {previewOption.preview}
                  </pre>
                </div>
              )}
            </div>

            <input
              type="text"
              value={draft.note}
              onChange={(e) => updateDraft(qIdx, { note: e.target.value })}
              placeholder="本题备注"
              className="orca-input h-8 w-full px-2.5 text-[12.5px]"
            />
          </div>
        );
      })}

      {/* Submit Review Panel */}
      <div
        id={`${tabIdPrefix}-panel-${submitTabIndex}`}
        role="tabpanel"
        aria-labelledby={`${tabIdPrefix}-tab-${submitTabIndex}`}
        hidden={activeTab !== submitTabIndex}
        className="mt-3 space-y-2.5"
      >
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[13.5px] font-semibold text-[var(--fg)]">
            核对并提交
          </span>
          <span className="font-mono-code text-[11.5px] text-[var(--fg-3)]">
            {answeredCount}/{questionCount}
          </span>
        </div>

        {unansweredIndexes.length > 0 && (
          <div className="flex items-center justify-between gap-2 rounded-[7px] bg-[var(--warning-bg)] px-2.5 py-1.5 text-[12px] text-[var(--warning-text)]">
            <span className="truncate">
              未作答：
              {unansweredIndexes
                .map((idx) => request.questions[idx]?.header)
                .join("、")}
            </span>
            <button
              type="button"
              onClick={() => selectTab(unansweredIndexes[0], true)}
              className="orca-btn-ghost h-6 shrink-0 px-2 text-[11.5px]"
            >
              去补答
            </button>
          </div>
        )}

        <div className="space-y-1.5">
          {request.questions.map((q, idx) => {
            const summary = drafts[idx] ? summarizeDraft(q, drafts[idx]) : null;
            const note = drafts[idx]?.note.trim();
            return (
              <div
                key={`${q.header}-${idx}`}
                className="flex items-start justify-between gap-2 rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)] px-2.5 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[11.5px] text-[var(--fg-3)]">
                    {q.header} · {q.question}
                  </div>
                  <div
                    className={`mt-0.5 text-[12.5px] font-medium ${
                      summary ? "text-[var(--fg)]" : "text-[var(--warning-text)]"
                    }`}
                  >
                    {summary || "未作答"}
                  </div>
                  {note && (
                    <div className="mt-0.5 text-[11.5px] text-[var(--fg-3)]">
                      {note}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => selectTab(idx, true)}
                  className="orca-btn-ghost h-6 shrink-0 px-2 text-[11.5px]"
                >
                  修改
                </button>
              </div>
            );
          })}
        </div>

        <input
          type="text"
          value={globalNote}
          onChange={(e) => setGlobalNote(e.target.value)}
          placeholder="全局备注"
          className="orca-input h-8 w-full px-2.5 text-[12.5px]"
        />
      </div>

      {/* Footer */}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border)] pt-2.5">
        <button
          type="button"
          disabled={submitting}
          onClick={() => void handleCancel()}
          className="orca-btn-ghost h-8 px-3 text-[12.5px]"
        >
          <X className="h-3.5 w-3.5" />
          跳过
        </button>
        {activeTab < questionCount ? (
          <button
            type="button"
            disabled={submitting}
            onClick={() => {
              if (questionCount === 1 && answeredCount === 1) {
                void handleSubmit();
              } else {
                setActiveTab((curr) => Math.min(submitTabIndex, curr + 1));
              }
            }}
            className="orca-btn-primary h-8 px-3.5 text-[12.5px]"
          >
            {questionCount === 1 && answeredCount === 1
              ? "提交"
              : activeTab === questionCount - 1
              ? "核对提交"
              : "下一题"}
          </button>
        ) : (
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleSubmit()}
            className="orca-btn-primary h-8 px-3.5 text-[12.5px]"
          >
            <Check className="h-3.5 w-3.5" />
            提交
          </button>
        )}
      </div>
    </div>
  );
};

interface AskUserQuestionResultCardProps {
  toolCall: ChatToolCallView;
}

export const AskUserQuestionResultCard: React.FC<AskUserQuestionResultCardProps> = ({
  toolCall,
}) => {
  const details = toolCall.details as
    | {
        answers?: AskUserQuestionAnswer[];
        cancelled?: boolean;
        globalNote?: string;
        unanswered?: number[];
        error?: string;
      }
    | null
    | undefined;
  const rawQuestions = Array.isArray(toolCall.args?.questions)
    ? (toolCall.args.questions as AskUserQuestionItem[])
    : [];

  const answers = Array.isArray(details?.answers) ? details.answers : [];
  const cancelled = Boolean(details?.cancelled);
  const running = toolCall.status === "running";

  const formatAnswer = (a: AskUserQuestionAnswer): string => {
    if (a.kind === "multi") {
      const items = [...(a.selected ?? [])];
      if (a.answer) items.push(a.answer);
      return items.join(", ") || "-";
    }
    return a.answer || "-";
  };

  return (
    <div className="rounded-[9px] border border-[var(--border-card)] bg-[var(--surface)] px-3 py-2.5">
      <div className="flex items-center justify-between gap-2 text-[12px]">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-mono-code inline-flex shrink-0 items-center gap-1.5 font-medium text-[var(--fg)]">
            <HelpCircle className="h-3.5 w-3.5 text-[var(--fg-3)]" />
            ask_user_question
          </span>
          <ToolCallIntent intent={toolCall.intent} />
        </div>
        <span
          className={`shrink-0 text-[11.5px] font-medium ${
            running
              ? "text-[var(--working)]"
              : details?.error || toolCall.isError
              ? "text-[var(--danger)]"
              : cancelled
              ? "text-[var(--fg-3)]"
              : "text-[var(--success-text)]"
          }`}
        >
          {running
            ? "等待回答"
            : details?.error || toolCall.isError
            ? "失败"
            : cancelled
            ? "已跳过"
            : `已提交 ${answers.length}/${rawQuestions.length || answers.length}`}
        </span>
      </div>

      {answers.length > 0 && (
        <div className="mt-2 space-y-1.5">
          {answers.map((a) => {
            const header =
              rawQuestions[a.questionIndex]?.header || `Q${a.questionIndex + 1}`;
            return (
              <div
                key={`${a.questionIndex}-${a.question}`}
                className="flex flex-wrap items-baseline gap-2 text-[12px]"
              >
                <span className="rounded-[5px] border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--fg-2)]">
                  {header}
                </span>
                <span className="font-medium text-[var(--fg)]">{formatAnswer(a)}</span>
                {a.notes && (
                  <span className="text-[11.5px] text-[var(--fg-3)]">{a.notes}</span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {details?.globalNote && (
        <div className="mt-2 border-t border-[var(--border)] pt-1.5 text-[11.5px] text-[var(--fg-3)]">
          {details.globalNote}
        </div>
      )}

      {!running && answers.length === 0 && !cancelled && toolCall.output && (
        <div className="mt-1.5 text-[12px] text-[var(--fg-3)]">
          <LightweightMarkdown content={toolCall.output} />
        </div>
      )}
    </div>
  );
};
