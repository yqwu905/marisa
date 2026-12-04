import React, { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Server,
  Laptop,
  Wrench,
  Zap,
} from "lucide-react";
import type { ChatMessageView } from "@marisa/shared";
import type { SubagentRunSummary } from "../state/useMarisaStore";
import { formatTokenCount, formatTokenSpeed } from "../lib/tokenFormat";
import { DiffViewer, LightweightMarkdown } from "../lib/markdown";

interface SubagentCardProps {
  run: SubagentRunSummary;
  messages: ChatMessageView[];
  serverName?: string;
  onLoadMessages: (sessionId: string) => Promise<void>;
}

export const SubagentCard: React.FC<SubagentCardProps> = ({
  run,
  messages,
  serverName,
  onLoadMessages,
}) => {
  const [expanded, setExpanded] = useState(false);
  const { subSession, folderAlias, prompt, summary, isError, completed } = run;

  useEffect(() => {
    if (expanded && messages.length === 0) {
      void onLoadMessages(subSession.id).catch(() => {});
    }
  }, [expanded, messages.length, onLoadMessages, subSession.id]);

  const isRunning =
    !completed || subSession.status === "running" || subSession.status === "starting";

  return (
    <div className="overflow-hidden rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition hover:bg-[var(--surface-hover)]"
      >
        <div className="flex min-w-0 items-center gap-2">
          {isRunning ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--working)]" />
          ) : isError ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--danger)]" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
          )}

          <span className="text-[12px] text-[var(--fg-3)]">子 Agent</span>
          <span className="font-mono-code text-[12.5px] font-medium text-[var(--fg)]">
            {folderAlias}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-[5px] bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--fg-3)]">
            {subSession.nodeHost === "local" ? (
              <>
                <Laptop className="h-3 w-3 text-[var(--success)]" />
                local
              </>
            ) : (
              <>
                <Server className="h-3 w-3 text-[var(--info)]" />
                {serverName || subSession.nodeHost}
              </>
            )}
          </span>
          <span className="truncate text-[12.5px] text-[var(--fg-2)]">{prompt}</span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="font-mono-code text-[11px] text-[var(--fg-3)]">
            {subSession.id.slice(0, 8)}
          </span>
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
          )}
        </div>
      </button>

      {!expanded && summary && (
        <div className="border-t border-[var(--border)] px-3 py-2 text-[12.5px] text-[var(--fg-2)]">
          {summary}
        </div>
      )}

      {expanded && (
        <div className="space-y-3 border-t border-[var(--border)] bg-[var(--code-bg)] p-3">
          {messages.length === 0 ? (
            <div className="text-[12.5px] text-[var(--fg-3)]">
              {isRunning ? "执行中…" : summary || "无记录"}
            </div>
          ) : (
            messages.map((m) => (
              <div key={m.id} className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] font-medium text-[var(--fg-3)]">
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
                    {m.toolCalls.map((tc) => (
                      <div
                        key={tc.toolCallId}
                        className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-2.5"
                      >
                        <div className="flex items-center justify-between text-[12px]">
                          <span className="font-mono-code inline-flex items-center gap-1.5 text-[var(--fg)]">
                            <Wrench className="h-3.5 w-3.5 text-[var(--fg-3)]" />
                            {tc.toolName}
                          </span>
                          <span
                            className={
                              tc.status === "running"
                                ? "text-[var(--working)]"
                                : tc.isError
                                ? "text-[var(--danger)]"
                                : "text-[var(--success-text)]"
                            }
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
                    ))}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
};
