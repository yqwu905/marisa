import React, { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Clock } from "lucide-react";
import type { ChatToolCallView, ScheduledTaskRecord } from "@marisa/shared";
import { ToolCallIntent } from "./ToolCallIntent";

interface ScheduleTaskDetails {
  task?: Partial<ScheduledTaskRecord>;
  tasks?: Partial<ScheduledTaskRecord>[];
  cancelled?: boolean;
  currentTime?: string;
  timeZone?: string | null;
}

function formatDelaySeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.round(seconds);
  if (total < 60) return `+${total}s`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return m > 0 ? `+${h}h${m}m` : `+${h}h`;
  return s > 0 ? `+${m}m${s}s` : `+${m}m`;
}

function formatScheduledTime(iso: string | undefined): string | null {
  if (!iso || !iso.trim()) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso.trim();
  const pad = (n: number) => String(n).padStart(2, "0");
  const now = new Date();
  const sameDay =
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate();
  const time = `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}:${pad(parsed.getSeconds())}`;
  if (sameDay) return time;
  const date = `${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
  return parsed.getFullYear() === now.getFullYear()
    ? `${date} ${time}`
    : `${parsed.getFullYear()}-${date} ${time}`;
}

export const ScheduleTaskToolCallPill: React.FC<{
  toolCall: ChatToolCallView;
}> = ({ toolCall }) => {
  const [expanded, setExpanded] = useState(false);
  const action = String(toolCall.args?.action ?? "");
  const details = (toolCall.details ?? null) as ScheduleTaskDetails | null;

  const task = details?.task;
  const tasks = Array.isArray(details?.tasks) ? details.tasks : null;

  const cron = task?.cron ?? toolCall.args?.cron;
  const seconds = task?.intervalSeconds ?? toolCall.args?.intervalSeconds;
  const recurrence =
    typeof cron === "string"
      ? cron
      : typeof seconds === "number"
        ? "每 " + formatDelaySeconds(seconds).slice(1)
        : null;

  const timeBadge = useMemo(() => {
    const targetIso =
      typeof task?.runAt === "string"
        ? task.runAt
        : typeof toolCall.args?.runAt === "string"
        ? toolCall.args.runAt
        : undefined;
    const formatted = formatScheduledTime(targetIso);
    if (formatted) return formatted;
    if (typeof toolCall.args?.delaySeconds === "number") {
      return formatDelaySeconds(toolCall.args.delaySeconds);
    }
    return null;
  }, [task?.runAt, toolCall.args?.runAt, toolCall.args?.delaySeconds]);

  const fallbackSummary = useMemo(() => {
    const msg =
      typeof task?.message === "string"
        ? task.message
        : typeof toolCall.args?.message === "string"
        ? toolCall.args.message
        : "";
    if (msg) return msg;
    const id =
      typeof task?.id === "string"
        ? task.id
        : typeof toolCall.args?.taskId === "string"
        ? toolCall.args.taskId
        : "";
    if (id) return `#${id.slice(0, 6)}`;
    if (tasks) return `${tasks.length} 项`;
    return action || "schedule_task";
  }, [action, task?.id, task?.message, tasks, toolCall.args?.message, toolCall.args?.taskId]);

  const statusText =
    toolCall.status === "running"
      ? "运行中"
      : toolCall.isError
      ? "失败"
      : action === "pause" ? "已暂停"
      : action === "resume" ? "已恢复"
      : action === "cancel" && details?.cancelled
      ? "已取消"
      : action === "list" && tasks
      ? `${tasks.length} 项`
      : "完成";

  const statusClass =
    toolCall.status === "running"
      ? "text-[var(--working)]"
      : toolCall.isError
      ? "text-[var(--danger)]"
      : "text-[var(--success-text)]";

  return (
    <div className="overflow-hidden rounded-[9px] border border-[var(--border-card)] bg-[var(--surface)]">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-[12px] transition hover:bg-[var(--surface-hover)]"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="font-mono-code inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--fg)]">
            <Clock className="h-3 w-3 text-[var(--fg-3)]" />
            schedule_task{action ? ` · ${action}` : ""}
          </span>
          {recurrence && (
            <span className="font-mono-code shrink-0 rounded-[4px] bg-[var(--info-bg)] px-1.5 py-0.5 text-[10.5px] text-[var(--info)]">{recurrence}</span>
          )}
          {timeBadge && (
            <span className="font-mono-code shrink-0 rounded-[4px] border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] text-[var(--fg-2)]">
              {timeBadge}
            </span>
          )}
          {toolCall.intent ? (
            <ToolCallIntent intent={toolCall.intent} />
          ) : (
            <span className="truncate text-[var(--fg-2)]">{fallbackSummary}</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <span className={`text-[11px] font-medium ${statusClass}`}>
            {statusText}
          </span>
          {expanded ? (
            <ChevronUp className="h-3.5 w-3.5 text-[var(--fg-3)]" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 text-[var(--fg-3)]" />
          )}
        </div>
      </button>

      {expanded && (
        <div className="space-y-1.5 border-t border-[var(--border)] bg-[var(--code-bg)] p-2.5">
          {toolCall.args && Object.keys(toolCall.args).length > 0 && (
            <pre className="font-mono-code max-h-28 overflow-auto text-[11px] text-[var(--fg-3)]">
              {JSON.stringify(toolCall.args)}
            </pre>
          )}
          {toolCall.output && (
            <pre className="font-mono-code max-h-40 overflow-auto text-[11.5px] text-[var(--fg-2)]">
              {toolCall.output}
            </pre>
          )}
        </div>
      )}
    </div>
  );
};
