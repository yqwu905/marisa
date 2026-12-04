import React, { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FolderGit2,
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

  const isRunning = !completed || subSession.status === "running" || subSession.status === "starting";

  return (
    <div className="overflow-hidden rounded-xl border border-indigo-500/25 bg-zinc-900/75">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition hover:bg-zinc-800/60"
      >
        <div className="flex min-w-0 items-center gap-2">
          {expanded ? (
            <ChevronDown className="h-4 w-4 shrink-0 text-zinc-400" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0 text-zinc-400" />
          )}
          <FolderGit2 className="h-4 w-4 shrink-0 text-indigo-400" />
          <span className="font-mono-code text-[13px] font-medium text-indigo-200">
            {folderAlias}
          </span>
          <span className="inline-flex items-center gap-1 rounded bg-zinc-800/90 px-2 py-0.5 text-[11.5px] font-medium text-zinc-300">
            {subSession.nodeHost === "local" ? (
              <>
                <Laptop className="h-3.5 w-3.5 text-emerald-400" />
                本机
              </>
            ) : (
              <>
                <Server className="h-3.5 w-3.5 text-sky-400" />
                {serverName || subSession.nodeHost}
              </>
            )}
          </span>
          <span className="truncate text-[13px] text-zinc-300">{prompt}</span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="font-mono-code text-[11.5px] text-zinc-400">
            {subSession.id.slice(0, 8)}
          </span>
          {isRunning ? (
            <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
          ) : isError ? (
            <AlertCircle className="h-4 w-4 text-rose-400" />
          ) : (
            <CheckCircle2 className="h-4 w-4 text-emerald-400" />
          )}
        </div>
      </button>

      {expanded && (
        <div className="space-y-3 border-t border-zinc-800/80 bg-zinc-950/60 p-3.5">
          {messages.length === 0 ? (
            <div className="text-[13px] text-zinc-400">
              {isRunning ? "目录子 Agent 正在执行..." : summary || "暂无详细轨迹记录"}
            </div>
          ) : (
            messages.map((m) => (
              <div key={m.id} className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] font-medium text-zinc-400">
                  <span>{m.role === "user" ? "主会话委派" : m.role === "assistant" ? "目录子 Agent" : "系统"}</span>
                  {m.role === "assistant" && m.usage && (
                    <span className="inline-flex items-center gap-2 font-mono-code text-[10.5px] font-normal text-zinc-500">
                      <span>
                        入 {formatTokenCount(m.usage.inputTokens)} · 出{" "}
                        {formatTokenCount(m.usage.outputTokens)}
                      </span>
                      {m.usage.outputTokensPerSec != null && (
                        <span className="inline-flex items-center gap-0.5 text-emerald-400/90">
                          <Zap className="h-2.5 w-2.5" />
                          {formatTokenSpeed(m.usage.outputTokensPerSec)}
                        </span>
                      )}
                    </span>
                  )}
                </div>
                {m.content && <LightweightMarkdown content={m.content} className="text-[13px]" />}
                {m.toolCalls && m.toolCalls.length > 0 && (
                  <div className="space-y-1.5">
                    {m.toolCalls.map((tc) => (
                      <div
                        key={tc.toolCallId}
                        className="rounded-lg border border-zinc-800 bg-zinc-900/70 p-2.5"
                      >
                        <div className="flex items-center justify-between text-[12.5px]">
                          <span className="inline-flex items-center gap-1.5 font-mono-code text-zinc-200">
                            <Wrench className="h-4 w-4 text-indigo-400" />
                            {tc.toolName}
                          </span>
                          <span
                            className={
                              tc.status === "running"
                                ? "text-amber-400"
                                : tc.isError
                                ? "text-rose-400"
                                : "text-emerald-400"
                            }
                          >
                            {tc.status === "running" ? "执行中" : tc.isError ? "失败" : "完成"}
                          </span>
                        </div>
                        {tc.diff && (
                          <div className="mt-1.5">
                            <DiffViewer diff={tc.diff} />
                          </div>
                        )}
                        {!tc.diff && tc.output && (
                          <pre className="font-mono-code mt-1.5 max-h-36 overflow-auto rounded bg-zinc-950 p-2 text-[12px] text-zinc-300">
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
