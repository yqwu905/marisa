import React, { useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Circle,
  Link2,
  Loader2,
} from "lucide-react";
import type { ChatToolCallView, SessionTodoState, TodoItem } from "@marisa/shared";
import { ToolCallIntent } from "./ToolCallIntent";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";

export const COMPACT_ROW_BUDGET = 8;

export interface CompactTodoView {
  displayTasks: TodoItem[];
  overflowHiddenCompleted: number;
  overflowHiddenPending: number;
}

export function computeCompactTodoView(
  filteredTasks: TodoItem[],
  showAllOverflow: boolean,
  budget = COMPACT_ROW_BUDGET
): CompactTodoView {
  if (showAllOverflow || filteredTasks.length <= budget) {
    return {
      displayTasks: filteredTasks,
      overflowHiddenCompleted: 0,
      overflowHiddenPending: 0,
    };
  }
  const maxVisible = Math.max(1, budget - 1);
  const unfinished = filteredTasks.filter((t) => t.status !== "completed");
  const completed = filteredTasks.filter((t) => t.status === "completed");

  if (unfinished.length >= maxVisible) {
    return {
      displayTasks: unfinished.slice(0, maxVisible),
      overflowHiddenCompleted: completed.length,
      overflowHiddenPending: unfinished.length - maxVisible,
    };
  }
  const keepCompletedCount = maxVisible - unfinished.length;
  // Drop newest completed first per rpiv-todo rule (oldest completed stay last to drop)
  const keptCompletedIds = new Set(
    completed.slice(0, keepCompletedCount).map((t) => t.id)
  );
  return {
    displayTasks: filteredTasks.filter(
      (t) => t.status !== "completed" || keptCompletedIds.has(t.id)
    ),
    overflowHiddenCompleted: completed.length - keepCompletedCount,
    overflowHiddenPending: 0,
  };
}

interface TodoDockProps {
  todoState: SessionTodoState | null | undefined;
  hiddenCompletedIds?: number[];
}

export const TodoDock: React.FC<TodoDockProps> = ({
  todoState,
  hiddenCompletedIds = [],
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const [showAllOverflow, setShowAllOverflow] = useState(false);
  const [showFadedCompleted, setShowFadedCompleted] = useState(false);
  const [expandedTaskId, setExpandedTaskId] = useState<number | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.ctrlKey &&
        event.shiftKey &&
        !event.metaKey &&
        !event.altKey &&
        event.key.toLowerCase() === "t"
      ) {
        event.preventDefault();
        setCollapsed((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const liveTasks = useMemo(
    () => (todoState?.tasks ?? []).filter((t) => t.status !== "deleted"),
    [todoState?.tasks]
  );

  const hiddenSet = useMemo(() => new Set(hiddenCompletedIds), [hiddenCompletedIds]);

  const fadedCompletedCount = useMemo(
    () =>
      liveTasks.filter((t) => t.status === "completed" && hiddenSet.has(t.id)).length,
    [liveTasks, hiddenSet]
  );

  const completedCount = useMemo(
    () => liveTasks.filter((t) => t.status === "completed").length,
    [liveTasks]
  );
  const totalCount = liveTasks.length;

  const activeTask = useMemo(
    () => liveTasks.find((t) => t.status === "in_progress") ?? null,
    [liveTasks]
  );

  const completedIdSet = useMemo(
    () => new Set(liveTasks.filter((t) => t.status === "completed").map((t) => t.id)),
    [liveTasks]
  );

  const filteredTasks = useMemo(() => {
    if (showFadedCompleted || fadedCompletedCount === 0) return liveTasks;
    return liveTasks.filter((t) => !(t.status === "completed" && hiddenSet.has(t.id)));
  }, [liveTasks, showFadedCompleted, fadedCompletedCount, hiddenSet]);

  if (totalCount === 0) return null;
  // Hide completely once every completed task faded out at turn boundary (unless user opted in)
  if (filteredTasks.length === 0 && !showFadedCompleted) return null;

  const { displayTasks, overflowHiddenCompleted, overflowHiddenPending } =
    computeCompactTodoView(filteredTasks, showAllOverflow, COMPACT_ROW_BUDGET);

  const overflowTotal = overflowHiddenCompleted + overflowHiddenPending;
  const hasDependencies = displayTasks.some((t) => (t.blockedBy?.length ?? 0) > 0);
  const pct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;
  const allDone = completedCount === totalCount;

  return (
    <div className="mx-auto mb-2 w-full max-w-[780px] overflow-hidden rounded-[10px] border border-[var(--border-strong)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
      {/* Header */}
      <div
        role="button"
        aria-expanded={!collapsed}
        tabIndex={0}
        onClick={() => setCollapsed((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setCollapsed((v) => !v);
          }
        }}
        className="flex cursor-pointer items-center justify-between gap-2.5 px-3 py-2 select-none transition hover:bg-[var(--surface-hover)]"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              allDone ? "bg-[var(--success)]" : "bg-[var(--working)]"
            }`}
          />
          <span className="shrink-0 text-[12.5px] font-semibold text-[var(--fg)]">
            执行清单
          </span>
          <span className="font-mono-code shrink-0 text-[11.5px] text-[var(--fg-3)]">
            {completedCount}/{totalCount}
          </span>
          <div className="h-1 w-14 shrink-0 overflow-hidden rounded-full bg-[var(--border-strong)]">
            <div
              className="h-full rounded-full bg-[var(--fg)] transition-all duration-200"
              style={{ width: `${pct}%` }}
            />
          </div>
          {activeTask && (
            <span className="truncate text-[11.5px] text-[var(--fg-3)]">
              {activeTask.activeForm || activeTask.subject}
            </span>
          )}
        </div>

        <div
          className="flex shrink-0 items-center gap-1.5"
          onClick={(e) => e.stopPropagation()}
        >
          {fadedCompletedCount > 0 && (
            <button
              type="button"
              onClick={() => setShowFadedCompleted((v) => !v)}
              className="orca-btn-ghost h-6 px-2 text-[11px]"
            >
              {showFadedCompleted ? "隐藏已完成" : `已完成 ${fadedCompletedCount}`}
            </button>
          )}
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            className="orca-icon-btn h-6 w-6"
            aria-label={collapsed ? "展开" : "收起"}
          >
            {collapsed ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronUp className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>

      {/* Rows (bounded scroll area so expanding long lists never pushes composer off-screen) */}
      {!collapsed && (
        <div className="max-h-64 space-y-0.5 overflow-y-auto border-t border-[var(--border)] bg-[var(--code-bg)] px-2 py-1.5">
          {displayTasks.map((task, idx) => {
            const isLast = idx === displayTasks.length - 1 && overflowTotal === 0;
            const isDone = task.status === "completed";
            const isProg = task.status === "in_progress";
            const deps = task.blockedBy ?? [];
            const stillBlocked = deps.some((id) => !completedIdSet.has(id));
            const hasDetails = Boolean(task.description || task.owner);
            const expanded = expandedTaskId === task.id;

            return (
              <div
                key={task.id}
                onContextMenu={(event) => offerContextMenu(event, [
                  ...(hasDetails ? [{
                    label: expanded ? "折叠详情" : "展开详情",
                    run: () => setExpandedTaskId(expanded ? null : task.id),
                  }] : []),
                  copyMenuItem("复制待办事项", task.subject),
                ])}
                onClick={() => {
                  if (hasDetails) {
                    setExpandedTaskId((curr) => (curr === task.id ? null : task.id));
                  }
                }}
                className={`rounded-[7px] px-2 py-1 transition ${
                  hasDetails ? "cursor-pointer" : ""
                } ${
                  isProg
                    ? "border border-[var(--border-strong)] bg-[var(--surface)]"
                    : "border border-transparent hover:bg-[var(--surface-hover)]"
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="font-mono-code shrink-0 text-[11px] text-[var(--fg-4)]">
                    {isLast ? "└─" : "├─"}
                  </span>

                  {isDone ? (
                    <Check className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
                  ) : isProg ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--working)]" />
                  ) : (
                    <Circle className="h-3 w-3 shrink-0 text-[var(--fg-4)]" />
                  )}

                  {hasDependencies && (
                    <span className="font-mono-code shrink-0 text-[11px] text-[var(--fg-3)]">
                      #{task.id}
                    </span>
                  )}

                  <span
                    className={`min-w-0 truncate text-[12.5px] ${
                      isDone
                        ? "text-[var(--fg-3)] line-through opacity-75"
                        : isProg
                        ? "font-semibold text-[var(--fg)]"
                        : "text-[var(--fg)]"
                    }`}
                  >
                    {task.subject}
                  </span>

                  {isProg && task.activeForm && (
                    <span className="shrink-0 rounded-[5px] bg-[var(--warning-bg)] px-1.5 py-0.5 text-[11px] text-[var(--warning-text)]">
                      {task.activeForm}
                    </span>
                  )}

                  {deps.length > 0 && (
                    <span
                      className={`font-mono-code ml-auto inline-flex shrink-0 items-center gap-1 rounded-[5px] border px-1.5 py-0.5 text-[10.5px] ${
                        stillBlocked
                          ? "border-[var(--warning)]/35 bg-[var(--warning-bg)] text-[var(--warning-text)]"
                          : "border-[var(--border)] bg-[var(--surface)] text-[var(--fg-3)]"
                      }`}
                    >
                      <Link2 className="h-2.5 w-2.5" />
                      {deps.map((id) => `#${id}`).join(",")}
                    </span>
                  )}
                </div>

                {expanded && hasDetails && (
                  <div className="mt-1.5 ml-9 space-y-1 rounded-[6px] border border-[var(--border)] bg-[var(--code-bg)] px-2.5 py-1.5 text-[11.5px] text-[var(--fg-3)]">
                    {task.description && (
                      <div className="whitespace-pre-wrap">{task.description}</div>
                    )}
                    {task.owner && (
                      <div className="font-mono-code text-[11px] text-[var(--fg-2)]">
                        owner: {task.owner}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {overflowTotal > 0 && (
            <div className="flex items-center justify-between px-2 py-1 pl-7 text-[11.5px] text-[var(--fg-3)]">
              <span>
                └─ +{overflowTotal} 项
                {overflowHiddenCompleted > 0 || overflowHiddenPending > 0
                  ? ` · ${[
                      overflowHiddenCompleted > 0
                        ? `${overflowHiddenCompleted} 已完成`
                        : null,
                      overflowHiddenPending > 0
                        ? `${overflowHiddenPending} 待处理`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" / ")}`
                  : ""}
              </span>
              <button
                type="button"
                onClick={() => setShowAllOverflow(true)}
                className="text-[11.5px] font-medium text-[var(--fg)] underline underline-offset-2 hover:opacity-80"
              >
                展开全部
              </button>
            </div>
          )}

          {showAllOverflow && filteredTasks.length > COMPACT_ROW_BUDGET && (
            <div className="flex justify-end px-2 pt-0.5">
              <button
                type="button"
                onClick={() => setShowAllOverflow(false)}
                className="text-[11.5px] text-[var(--fg-3)] hover:text-[var(--fg)]"
              >
                收起
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

interface MiniTodoStripProps {
  todoState: SessionTodoState | null | undefined;
}

export const MiniTodoStrip: React.FC<MiniTodoStripProps> = ({ todoState }) => {
  const live = (todoState?.tasks ?? []).filter((t) => t.status !== "deleted");
  if (live.length === 0) return null;
  const done = live.filter((t) => t.status === "completed").length;
  const active = live.find((t) => t.status === "in_progress");

  return (
    <div className="flex items-center justify-between gap-2 rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--fg-2)]">
      <span className="flex min-w-0 items-center gap-1.5">
        {done === live.length ? (
          <Check className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
        ) : (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--working)]" />
        )}
        <span className="font-mono-code shrink-0 font-semibold text-[var(--fg)]">
          清单 {done}/{live.length}
        </span>
        {active && (
          <span className="truncate text-[var(--fg-3)]">
            · {active.activeForm || active.subject}
          </span>
        )}
      </span>
    </div>
  );
};

interface TodoToolCallPillProps {
  toolCall: ChatToolCallView;
}

export const TodoToolCallPill: React.FC<TodoToolCallPillProps> = ({ toolCall }) => {
  const [expanded, setExpanded] = useState(false);
  const action = String(toolCall.args?.action ?? "");
  const details = toolCall.details as
    | { tasks?: TodoItem[]; error?: string }
    | null
    | undefined;
  const live = Array.isArray(details?.tasks)
    ? details.tasks.filter((t) => t.status !== "deleted")
    : [];
  const done = live.filter((t) => t.status === "completed").length;

  const summary = useMemo(() => {
    if (details?.error) return details.error;
    if (toolCall.output) {
      const firstLine = toolCall.output.split("\n")[0] || "";
      if (firstLine) return firstLine;
    }
    if (action === "create") {
      if (Array.isArray(toolCall.args?.tasks)) {
        return `创建 ${toolCall.args.tasks.length} 项`;
      }
      return String(toolCall.args?.subject ?? "创建任务");
    }
    if (action === "update") {
      const id = toolCall.args?.id;
      const status = toolCall.args?.status;
      return status ? `#${id} → ${status}` : `#${id}`;
    }
    return action || "todo";
  }, [action, details?.error, toolCall.args, toolCall.output]);

  return (
    <div className="overflow-hidden rounded-[9px] border border-[var(--border-card)] bg-[var(--surface)]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-[12px] transition hover:bg-[var(--surface-hover)]"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-mono-code shrink-0 rounded-[5px] border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--fg)]">
            todo{action ? ` · ${action}` : ""}
          </span>
          {toolCall.intent ? (
            <ToolCallIntent intent={toolCall.intent} />
          ) : (
            <span className="truncate text-[var(--fg-2)]">{summary}</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {toolCall.status === "running" ? (
            <span className="text-[11px] text-[var(--working)]">运行中</span>
          ) : toolCall.isError || details?.error ? (
            <span className="text-[11px] text-[var(--danger)]">失败</span>
          ) : live.length > 0 ? (
            <span className="font-mono-code text-[11px] text-[var(--success-text)]">
              {done}/{live.length}
            </span>
          ) : (
            <span className="text-[11px] text-[var(--success-text)]">完成</span>
          )}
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
