import React, { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { ChatToolCallView } from "@marisa/shared";
import { ToolCallIntent } from "./ToolCallIntent";

interface SubagentToolCallPillProps {
  toolCall: ChatToolCallView;
  knownSubagentIds?: ReadonlySet<string>;
  onSelectSubagent?: (subSessionId: string) => void;
}

function resolveToolCallSubSessionId(toolCall: ChatToolCallView): string | null {
  const fromArgs = toolCall.args?.subSessionId;
  if (typeof fromArgs === "string" && fromArgs.trim()) return fromArgs.trim();
  const details = toolCall.details as
    | { subSessionId?: unknown; subSession?: { id?: unknown } }
    | null
    | undefined;
  if (typeof details?.subSessionId === "string" && details.subSessionId.trim()) {
    return details.subSessionId.trim();
  }
  if (
    typeof details?.subSession?.id === "string" &&
    details.subSession.id.trim()
  ) {
    return details.subSession.id.trim();
  }
  return null;
}

export const SubagentToolCallPill: React.FC<SubagentToolCallPillProps> = ({
  toolCall,
  knownSubagentIds,
  onSelectSubagent,
}) => {
  const [expanded, setExpanded] = useState(false);
  const action = String(toolCall.args?.action ?? "");
  const folder = toolCall.args?.folderIdOrAlias
    ? String(toolCall.args.folderIdOrAlias)
    : null;
  const model = toolCall.args?.model ? String(toolCall.args.model) : null;
  const fullSubId = resolveToolCallSubSessionId(toolCall);
  const subId = fullSubId ? fullSubId.slice(0, 6) : null;
  const promptText = toolCall.args?.prompt ? String(toolCall.args.prompt) : null;
  const canInspectSubagent = Boolean(
    onSelectSubagent &&
      fullSubId &&
      (!knownSubagentIds || knownSubagentIds.has(fullSubId))
  );

  const verbClass =
    action === "steer"
      ? "bg-[var(--warning-bg)] text-[var(--warning-text)]"
      : action === "resume"
      ? "bg-[var(--success-bg)] text-[var(--success-text)]"
      : "bg-[var(--surface-2)] text-[var(--fg)]";

  return (
    <div className="overflow-hidden rounded-[9px] border border-[var(--border-card)] bg-[var(--surface)]">
      <div
        role="button"
        aria-expanded={expanded}
        tabIndex={0}
        onClick={() => setExpanded((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setExpanded((v) => !v);
          }
        }}
        className="flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-2 text-left text-[12px] transition hover:bg-[var(--surface-hover)]"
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
          {subId &&
            (canInspectSubagent ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (fullSubId) onSelectSubagent?.(fullSubId);
                }}
                aria-label="查看子 Agent"
                className="font-mono-code shrink-0 rounded-[4px] px-1 py-0.5 text-[11px] text-[var(--info)] transition hover:bg-[var(--info-bg)]"
              >
                #{subId}
              </button>
            ) : (
              <span className="font-mono-code shrink-0 text-[11px] text-[var(--fg-3)]">
                #{subId}
              </span>
            ))}
          {model && (
            <span className="font-mono-code shrink-0 rounded-[4px] border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] text-[var(--fg-2)]">
              {model}
            </span>
          )}
          {toolCall.intent ? (
            <ToolCallIntent intent={toolCall.intent} />
          ) : (
            promptText && (
              <span className="truncate text-[var(--fg-3)]">{promptText}</span>
            )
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
      </div>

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
