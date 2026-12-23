import { useState } from "react";
import {
  ArrowUpRight,
  CalendarClock,
  ChevronDown,
  GitPullRequest,
  MessageSquare,
  NotebookText,
  Plus,
  RefreshCw,
  Sunrise,
} from "lucide-react";
import type { ScheduledTaskRecord } from "@marisa/shared";
import { nextRunLabel, scheduleLabel, shortTime } from "../../lib/schedules";
import { invokeCmd } from "../../lib/tauri";
import { ScheduleEditor, type ScheduleDraft } from "./ScheduleEditor";
import { type Context, Notice, useAction, useQuery } from "./shared";

const templates = [
  {
    title: "每日项目简报",
    icon: Sunrise,
    color: "bg-[var(--warning-bg)] text-[var(--warning-text)]",
    schedule: "工作日 09:00",
    draft: { mode: "weekly", message: "汇总昨日的提交和任务进展，列出今天需要跟进的事项。" },
  },
  {
    title: "检查拉取请求",
    icon: GitPullRequest,
    color: "bg-[var(--info-bg)] text-[var(--info)]",
    schedule: "每小时",
    draft: { mode: "interval", message: "检查当前项目的拉取请求，列出新增评论和未通过的检查。" },
  },
  {
    title: "生成项目周报",
    icon: NotebookText,
    color: "bg-[var(--violet-bg)] text-[var(--violet)]",
    schedule: "每周五 17:00",
    draft: {
      mode: "weekly",
      days: [5],
      time: "17:00",
      message: "整理本周已合并的改动和已完成的任务，汇总遗留问题与下周计划。",
    },
  },
] satisfies { title: string; icon: typeof Sunrise; color: string; schedule: string; draft: ScheduleDraft }[];

function isCurrent(task: ScheduledTaskRecord) {
  return task.status === "pending" || task.status === "paused";
}

function finishedAt(task: ScheduledTaskRecord) {
  return task.cancelledAt ?? task.deliveredAt ?? task.updatedAt;
}

const statusDot = {
  pending: "bg-[var(--info)]",
  paused: "bg-[var(--warning)]",
  delivered: "bg-[var(--success)]",
  cancelled: "bg-[var(--fg-4)]",
};

function timestamp(value: string) {
  return new Date(value).toLocaleString("zh-CN", { hour12: false });
}

function ScheduleRow({
  task,
  ctx,
  reload,
}: {
  task: ScheduledTaskRecord;
  ctx: Context;
  reload: () => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const action = useAction();
  const session = ctx.sessions.find((s) => s.id === task.sessionId)?.title || task.sessionId;
  const current = isCurrent(task);
  const pending = task.status === "pending";
  const label = scheduleLabel(task);
  const change = (operation: "pause" | "resume" | "cancel") =>
    action.run(async () => {
      await invokeCmd("manage_schedules", {
        input: { action: operation, sessionId: task.sessionId, taskId: task.id },
      });
      await reload();
    });

  return (
    <li className="min-w-0 px-3 py-3.5">
      <div className="flex items-start gap-2">
        <button
          className="group flex min-w-0 flex-1 items-start gap-2.5 rounded-md text-left"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded(!expanded);
            setConfirming(false);
          }}
        >
          <span className="relative mt-1 shrink-0 text-[var(--fg-3)]">
            <CalendarClock size={15} />
            <span className={`absolute -right-0.5 -top-0.5 size-2 rounded-full ring-2 ring-[var(--surface)] ${statusDot[task.status]}`} />
          </span>
          <span className={`text-[13px] font-medium ${expanded
            ? "max-h-48 select-text overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]"
            : "truncate"}`}>
            {task.message}
          </span>
          <ChevronDown
            size={13}
            className="-ml-1 mt-1 shrink-0 text-[var(--fg-3)] transition-transform group-hover:text-[var(--fg)] group-aria-expanded:rotate-180"
          />
        </button>
        {current && (task.cron || task.intervalSeconds) && (
          <button
            role="switch"
            className="orca-switch disabled:opacity-50"
            aria-label={`启用任务 ${task.message.slice(0, 60)}`}
            title={pending ? "暂停" : "恢复"}
            aria-checked={pending}
            disabled={action.busy}
            onClick={() => {
              setConfirming(false);
              void change(pending ? "pause" : "resume");
            }}
          />
        )}
      </div>
      <div className="mt-1 space-y-1 pl-[24px] text-[11.5px] text-[var(--fg-3)]">
        <div className="flex items-center gap-1.5">
          <span className="truncate" title={task.cron ?? label}>{label}</span>
          <span aria-hidden="true">·</span>
          {pending && (
            <time className="shrink-0" dateTime={task.runAt} title={`下次执行 ${timestamp(task.runAt)}`}>
              {nextRunLabel(task.runAt, Date.now())}
            </time>
          )}
          {task.status === "paused" && <span className="shrink-0 text-[var(--warning-text)]">已暂停</span>}
          {task.status === "delivered" && <span className="shrink-0 text-[var(--success-text)]">已投递</span>}
          {task.status === "cancelled" && <span className="shrink-0">已取消</span>}
        </div>
        <div className="flex items-center gap-2">
          <button
            className="inline-flex min-w-0 items-center gap-1.5 rounded hover:text-[var(--fg)] hover:underline"
            title={session}
            onClick={() => ctx.openSession(task.projectId, task.sessionId)}
          >
            <MessageSquare size={12} className="shrink-0" />
            <span className="truncate">{session}</span>
          </button>
          {!current && (
            <time className="ml-auto shrink-0" dateTime={finishedAt(task)} title={timestamp(finishedAt(task))}>
              {shortTime(finishedAt(task), Date.now())}
            </time>
          )}
        </div>
      </div>
      {expanded && (
        <div className="mt-3 flex flex-col gap-2 border-t border-[var(--border)] pt-3">
          <div className="space-y-1 text-[11.5px] text-[var(--fg-3)] [overflow-wrap:anywhere]">
            {task.cron && <div className="font-mono-code select-text">Cron · {task.cron}</div>}
            <div>{pending ? "下次执行" : "计划时间"} · {timestamp(task.runAt)}</div>
            {task.deliveredAt && <div>上次投递 · {timestamp(task.deliveredAt)}</div>}
            {task.cancelledAt && <div>取消时间 · {timestamp(task.cancelledAt)}</div>}
          </div>
          {current && (
            <div className="flex items-center justify-end gap-2">
              <button
                className="h-8 rounded-md px-2 text-[var(--danger)] hover:bg-[var(--danger-bg)]"
                disabled={action.busy}
                onClick={() => {
                  if (confirming) void change("cancel");
                  else setConfirming(true);
                }}
              >
                {confirming ? "确认取消" : "取消任务"}
              </button>
              {confirming && (
                <button className="orca-btn-ghost h-8 px-2" disabled={action.busy} onClick={() => setConfirming(false)}>
                  保留任务
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <Notice error={action.error} />
    </li>
  );
}

export function Schedules({ ctx }: { ctx: Context }) {
  const projectId = ctx.project!.id;
  const [history, setHistory] = useState(false);
  const [draft, setDraft] = useState<ScheduleDraft | null>(null);
  const result = useQuery(
    () => invokeCmd("manage_schedules", { input: { projectId, action: "list" } }),
    projectId,
    0,
    5000
  );
  const tasks = result.data ?? [];
  const current = tasks.filter(isCurrent);
  const visible = history
    ? tasks.filter((t) => !isCurrent(t)).sort((a, b) => Date.parse(finishedAt(b)) - Date.parse(finishedAt(a)))
    : current;

  return (
    <div className="flex h-full min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <div className="panel-switch flex" role="group" aria-label="任务筛选">
          <button aria-pressed={!history} onClick={() => setHistory(false)}>
            当前 <span className="tabular-nums text-[var(--fg-3)]">{current.length}</span>
          </button>
          <button aria-pressed={history} onClick={() => setHistory(true)}>历史</button>
        </div>
        <div className="flex items-center gap-1.5">
          <button className="orca-icon-btn size-8" onClick={result.reload} title="刷新" aria-label="刷新">
            <RefreshCw size={13} />
          </button>
          <button className="orca-btn-primary h-8.5 px-2.5 text-[12px]" onClick={() => setDraft({})}>
            <Plus size={14} />
            新建
          </button>
        </div>
      </div>
      <div className="min-h-0 overflow-auto" key={history ? "history" : "current"}>
        <Notice error={result.error} loading={result.loading} empty={history && !visible.length} />
        {visible.length > 0 ? (
          <ul className="divide-y divide-[var(--border)] rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)]">
            {visible.map((task) => (
              <ScheduleRow key={task.id} task={task} ctx={ctx} reload={result.reload} />
            ))}
          </ul>
        ) : !history && !result.loading && !result.error && (
          <div className="flex flex-col gap-2.5 pt-2">
            <h3 className="text-[12px] font-medium text-[var(--fg-3)]">常用模板</h3>
            {templates.map(({ title, icon: Icon, color, schedule, draft }) => (
              <button
                key={title}
                onClick={() => setDraft(draft)}
                className="group flex items-center gap-3 rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] p-3 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]"
              >
                <span className={`flex size-10 shrink-0 items-center justify-center rounded-lg ${color}`}>
                  <Icon size={17} />
                </span>
                <span className="flex-1">
                  <span className="block font-medium">{title}</span>
                  <span className="text-[11.5px] text-[var(--fg-3)]">{schedule}</span>
                </span>
                <ArrowUpRight size={15} className="text-[var(--fg-3)] group-hover:text-[var(--fg)]" />
              </button>
            ))}
          </div>
        )}
      </div>
      {draft && (
        <ScheduleEditor
          ctx={ctx}
          initial={draft}
          onClose={() => setDraft(null)}
          onCreated={() => {
            setDraft(null);
            setHistory(false);
            void result.reload();
          }}
        />
      )}
    </div>
  );
}
