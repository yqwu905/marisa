import React, { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Link2,
  Maximize2,
  MessageSquarePlus,
  Plus,
  Send,
  Trash2,
  X,
} from "lucide-react";
import type {
  CreateTaskInput,
  ProjectFolder,
  ProjectTask,
  TaskPriority,
  TaskStatus,
  UpdateTaskInput,
} from "@marisa/shared";

interface TaskBoardPanelProps {
  variant?: "drawer" | "kanban";
  projectId: string;
  tasks: ProjectTask[];
  folders: ProjectFolder[];
  focusedTaskId: string | null;
  onSelectTask: (taskId: string | null) => void;
  onCreateTask: (input: CreateTaskInput) => Promise<ProjectTask>;
  onUpdateTask: (taskId: string, patch: UpdateTaskInput) => Promise<ProjectTask>;
  onDeleteTask: (taskId: string) => Promise<void>;
  onLaunchTaskSession: (task: ProjectTask, folderId?: string | null) => void;
  onOpenFullBoard?: () => void;
}

const STATUS_META: Record<TaskStatus, { label: string; dot: string }> = {
  in_progress: { label: "进行中", dot: "bg-[var(--working)]" },
  blocked: { label: "阻塞", dot: "bg-[var(--danger)]" },
  in_review: { label: "待复核", dot: "bg-[var(--info)]" },
  todo: { label: "待办", dot: "bg-[var(--fg-4)]" },
  done: { label: "已完成", dot: "bg-[var(--success)]" },
  cancelled: { label: "已取消", dot: "bg-[var(--fg-4)] opacity-50" },
};

const PRIORITY_META: Record<TaskPriority, { label: string; cls: string }> = {
  low: { label: "低", cls: "bg-[var(--surface-2)] text-[var(--fg-3)]" },
  medium: { label: "中", cls: "bg-[var(--info-bg)] text-[var(--info)]" },
  high: { label: "高", cls: "bg-[var(--warning-bg)] text-[var(--warning-text)]" },
  urgent: { label: "紧急", cls: "bg-[var(--danger-bg)] text-[var(--danger)] font-semibold" },
};

const DRAWER_GROUP_ORDER: TaskStatus[] = [
  "in_progress",
  "blocked",
  "in_review",
  "todo",
  "done",
  "cancelled",
];

const KANBAN_COLUMNS: TaskStatus[] = [
  "todo",
  "in_progress",
  "blocked",
  "in_review",
  "done",
];

export const TaskBoardPanel: React.FC<TaskBoardPanelProps> = ({
  variant = "drawer",
  projectId,
  tasks,
  folders,
  focusedTaskId,
  onSelectTask,
  onCreateTask,
  onUpdateTask,
  onDeleteTask,
  onLaunchTaskSession,
  onOpenFullBoard,
}) => {
  const [filterFolderId, setFilterFolderId] = useState<string>("");
  const [creatingState, setCreatingState] = useState<{
    parentId: string | null;
    status: TaskStatus;
  } | null>(null);
  const [newTitle, setNewTitle] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newPriority, setNewPriority] = useState<TaskPriority>("medium");
  const [newFolderIds, setNewFolderIds] = useState<string[]>([]);
  const [newBlockedBy, setNewBlockedBy] = useState<string[]>([]);
  const [noteInput, setNoteInput] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({
    done: true,
    cancelled: true,
  });
  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);
  const [dragOverStatus, setDragOverStatus] = useState<TaskStatus | null>(null);

  const folderMap = useMemo(
    () => new Map(folders.map((f) => [f.id, f])),
    [folders]
  );

  const taskMap = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  const filteredTasks = useMemo(() => {
    if (!filterFolderId) return tasks;
    return tasks.filter((t) => t.folderIds.includes(filterFolderId));
  }, [tasks, filterFolderId]);

  const rootTasks = useMemo(
    () => filteredTasks.filter((t) => !t.parentTaskId),
    [filteredTasks]
  );

  const subtasksByParent = useMemo(() => {
    const map = new Map<string, ProjectTask[]>();
    for (const t of filteredTasks) {
      if (t.parentTaskId) {
        const list = map.get(t.parentTaskId) ?? [];
        list.push(t);
        map.set(t.parentTaskId, list);
      }
    }
    return map;
  }, [filteredTasks]);

  const selectedTask = focusedTaskId ? taskMap.get(focusedTaskId) ?? null : null;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!creatingState || !newTitle.trim()) return;
    await onCreateTask({
      projectId,
      parentTaskId: creatingState.parentId,
      title: newTitle.trim(),
      description: newDesc.trim(),
      status: creatingState.status,
      priority: newPriority,
      folderIds: newFolderIds,
      blockedBy: newBlockedBy,
    });
    setNewTitle("");
    setNewDesc("");
    setNewPriority("medium");
    setNewFolderIds([]);
    setNewBlockedBy([]);
    setCreatingState(null);
  };

  const handleAddNote = async () => {
    if (!selectedTask || !noteInput.trim()) return;
    await onUpdateTask(selectedTask.id, {
      appendNote: { author: "user", content: noteInput.trim() },
    });
    setNoteInput("");
  };

  const renderCreateForm = () => {
    if (!creatingState) return null;
    return (
      <form
        onSubmit={(e) => void handleCreate(e)}
        className="space-y-2.5 border-b border-[var(--border)] bg-[var(--surface)] p-3"
      >
        <div className="flex items-center justify-between text-[12px] font-semibold text-[var(--fg)]">
          <span>
            {creatingState.parentId
              ? `子任务 · ${taskMap.get(creatingState.parentId)?.key ?? ""}`
              : "新建任务"}
          </span>
          <button
            type="button"
            onClick={() => setCreatingState(null)}
            className="orca-icon-btn h-6 w-6"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <input
          type="text"
          required
          value={newTitle}
          onChange={(e) => setNewTitle(e.target.value)}
          placeholder="任务标题"
          className="orca-input h-8 w-full px-2.5 text-[12.5px]"
        />

        <textarea
          rows={2}
          value={newDesc}
          onChange={(e) => setNewDesc(e.target.value)}
          placeholder="任务描述"
          className="orca-input w-full resize-none px-2.5 py-1.5 text-[12.5px]"
        />

        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
          <select
            value={creatingState.status}
            onChange={(e) =>
              setCreatingState({
                ...creatingState,
                status: e.target.value as TaskStatus,
              })
            }
            className="orca-input h-7 pl-2 pr-7 text-[11.5px]"
          >
            {(Object.keys(STATUS_META) as TaskStatus[]).map((st) => (
              <option key={st} value={st}>
                {STATUS_META[st].label}
              </option>
            ))}
          </select>

          <select
            value={newPriority}
            onChange={(e) => setNewPriority(e.target.value as TaskPriority)}
            className="orca-input h-7 pl-2 pr-7 text-[11.5px]"
          >
            <option value="low">低</option>
            <option value="medium">中</option>
            <option value="high">高</option>
            <option value="urgent">紧急</option>
          </select>

          {folders.map((f) => {
            const checked = newFolderIds.includes(f.id);
            return (
              <button
                key={f.id}
                type="button"
                onClick={() =>
                  setNewFolderIds((prev) =>
                    checked ? prev.filter((x) => x !== f.id) : [...prev, f.id]
                  )
                }
                className={`font-mono-code rounded-[6px] border px-2 py-0.5 text-[11px] transition ${
                  checked
                    ? "border-[var(--border-strong)] bg-[var(--surface-2)] font-medium text-[var(--fg)]"
                    : "border-[var(--border)] text-[var(--fg-3)] hover:text-[var(--fg)]"
                }`}
              >
                {f.alias}
              </button>
            );
          })}
        </div>

        {tasks.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
            <span className="text-[var(--fg-3)]">依赖</span>
            {tasks.slice(0, 8).map((t) => {
              const selected = newBlockedBy.includes(t.id);
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() =>
                    setNewBlockedBy((prev) =>
                      selected ? prev.filter((x) => x !== t.id) : [...prev, t.id]
                    )
                  }
                  className={`font-mono-code rounded-[5px] px-1.5 py-0.5 text-[11px] ${
                    selected
                      ? "bg-[var(--warning-bg)] text-[var(--warning-text)]"
                      : "bg-[var(--surface-2)] text-[var(--fg-3)]"
                  }`}
                >
                  {t.key}
                </button>
              );
            })}
          </div>
        )}

        <div className="flex justify-end gap-1.5">
          <button
            type="button"
            onClick={() => setCreatingState(null)}
            className="orca-btn-ghost h-7 px-2.5 text-[12px]"
          >
            取消
          </button>
          <button type="submit" className="orca-btn-primary h-7 px-3 text-[12px]">
            创建
          </button>
        </div>
      </form>
    );
  };

  const renderTaskDetail = (task: ProjectTask, compact: boolean) => {
    const subtasks = subtasksByParent.get(task.id) ?? [];
    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => onSelectTask(null)}
            className="text-[12px] font-medium text-[var(--fg-2)] transition hover:text-[var(--fg)]"
          >
            {compact ? "← 返回" : "关闭"}
          </button>
          <button
            type="button"
            onClick={() => {
              void onDeleteTask(task.id);
              onSelectTask(null);
            }}
            className="inline-flex items-center gap-1 rounded-[6px] px-2 py-1 text-[11.5px] font-medium text-[var(--danger)] transition hover:bg-[var(--danger-bg)]"
          >
            <Trash2 className="h-3.5 w-3.5" />
            删除
          </button>
        </div>

        <div className="space-y-3 rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] p-3.5 shadow-[var(--shadow-card)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono-code text-[11.5px] font-semibold text-[var(--fg-3)]">
              {task.key}
            </span>
            <div className="flex items-center gap-1.5">
              <select
                value={task.priority}
                onChange={(e) =>
                  void onUpdateTask(task.id, {
                    priority: e.target.value as TaskPriority,
                  })
                }
                aria-label="优先级"
                className="orca-input h-7 pl-2 pr-7 text-[11.5px]"
              >
                {(Object.keys(PRIORITY_META) as TaskPriority[]).map((p) => (
                  <option key={p} value={p}>
                    {PRIORITY_META[p].label}
                  </option>
                ))}
              </select>
              <select
                value={task.status}
                onChange={(e) =>
                  void onUpdateTask(task.id, {
                    status: e.target.value as TaskStatus,
                  })
                }
                aria-label="状态"
                className="orca-input h-7 pl-2 pr-7 text-[11.5px]"
              >
                {(Object.keys(STATUS_META) as TaskStatus[]).map((st) => (
                  <option key={st} value={st}>
                    {STATUS_META[st].label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <h3 className="text-[14px] font-semibold leading-snug text-[var(--fg)]">
            {task.title}
          </h3>

          {task.description && (
            <p className="whitespace-pre-wrap text-[12.5px] leading-relaxed text-[var(--fg-2)]">
              {task.description}
            </p>
          )}

          {task.blockedBy.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--warning-text)]">
              <Link2 className="h-3.5 w-3.5" />
              {task.blockedBy.map((bid) => (
                <span
                  key={bid}
                  className="font-mono-code rounded-[5px] bg-[var(--warning-bg)] px-1.5 py-0.5"
                >
                  {taskMap.get(bid)?.key ?? bid}
                </span>
              ))}
            </div>
          )}

          {task.folderIds.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {task.folderIds.map((fid) => (
                <span
                  key={fid}
                  className="font-mono-code rounded-[5px] bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--fg-3)]"
                >
                  {folderMap.get(fid)?.alias ?? fid}
                </span>
              ))}
            </div>
          )}

          <div className="flex flex-wrap gap-1.5 pt-1">
            <button
              type="button"
              onClick={() => onLaunchTaskSession(task, null)}
              className="orca-btn-primary h-7 px-2.5 text-[12px]"
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
              发起会话
            </button>
            {task.folderIds.length === 1 && (
              <button
                type="button"
                onClick={() => onLaunchTaskSession(task, task.folderIds[0])}
                className="orca-btn-ghost h-7 px-2.5 text-[12px]"
              >
                目录会话
              </button>
            )}
            {!task.parentTaskId && (
              <button
                type="button"
                onClick={() =>
                  setCreatingState({ parentId: task.id, status: "todo" })
                }
                className="orca-btn-ghost h-7 px-2.5 text-[12px]"
              >
                <Plus className="h-3.5 w-3.5" />
                子任务
              </button>
            )}
          </div>
        </div>

        {subtasks.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--fg-3)]">
              子任务 ({subtasks.length})
            </div>
            {subtasks.map((sub) => (
              <button
                key={sub.id}
                type="button"
                onClick={() => onSelectTask(sub.id)}
                className="flex w-full items-center justify-between gap-2 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-left text-[12px] transition hover:border-[var(--border-strong)]"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${STATUS_META[sub.status].dot}`}
                  />
                  <span className="truncate text-[var(--fg)]">{sub.title}</span>
                </span>
                <span className="font-mono-code shrink-0 text-[10.5px] text-[var(--fg-3)]">
                  {sub.key}
                </span>
              </button>
            ))}
          </div>
        )}

        {/* Notes */}
        <div className="space-y-2">
          <div className="text-[11px] font-medium text-[var(--fg-3)]">
            记录 ({task.notes.length})
          </div>
          {task.notes.length > 0 && (
            <div className="space-y-1.5">
              {task.notes.map((n) => (
                <div
                  key={n.id}
                  className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-2.5 text-[12px]"
                >
                  <div className="mb-1 flex items-center justify-between text-[10.5px] text-[var(--fg-3)]">
                    <span>{n.author === "agent" ? "Agent" : "User"}</span>
                    <span className="font-mono-code">
                      {new Date(n.createdAt).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                  </div>
                  <div className="whitespace-pre-wrap text-[var(--fg-2)]">
                    {n.content}
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="flex gap-1.5">
            <input
              type="text"
              value={noteInput}
              onChange={(e) => setNoteInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleAddNote();
                }
              }}
              placeholder="添加记录"
              className="orca-input h-8 flex-1 px-2.5 text-[12px]"
            />
            <button
              type="button"
              disabled={!noteInput.trim()}
              onClick={() => void handleAddNote()}
              className="orca-btn-primary h-8 w-8 p-0"
            >
              <Send className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>
    );
  };

  /* =========================================================
     VARIANT A: FULL-PAGE KANBAN BOARD
     ========================================================= */
  if (variant === "kanban") {
    const hasCancelled = rootTasks.some((t) => t.status === "cancelled");
    const columns: TaskStatus[] = hasCancelled
      ? [...KANBAN_COLUMNS, "cancelled"]
      : KANBAN_COLUMNS;

    return (
      <div className="flex h-full min-h-0 flex-1 flex-col bg-[var(--bg)]">
        {/* Kanban Toolbar */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setFilterFolderId("")}
              className={`h-7 rounded-[7px] border px-2.5 text-[12px] font-medium transition ${
                filterFolderId === ""
                  ? "border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--fg)]"
                  : "border-[var(--border)] text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
              }`}
            >
              全部
            </button>
            {folders.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilterFolderId(f.id)}
                className={`font-mono-code h-7 rounded-[7px] border px-2.5 text-[12px] font-medium transition ${
                  filterFolderId === f.id
                    ? "border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--fg)]"
                    : "border-[var(--border)] text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                }`}
              >
                {f.alias}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setCreatingState({ parentId: null, status: "todo" })}
            className="orca-btn-primary h-8 px-3 text-[12.5px]"
          >
            <Plus className="h-4 w-4" />
            新任务
          </button>
        </div>

        {renderCreateForm()}

        <div className="flex min-h-0 flex-1">
          {/* Kanban Columns */}
          <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto p-4">
            {columns.map((status) => {
              const colTasks = rootTasks.filter((t) => t.status === status);
              const meta = STATUS_META[status];
              const isDropTarget = dragOverStatus === status;

              return (
                <div
                  key={status}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOverStatus(status);
                  }}
                  onDragLeave={() => {
                    if (dragOverStatus === status) setDragOverStatus(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOverStatus(null);
                    const id =
                      draggingTaskId ?? e.dataTransfer.getData("text/plain");
                    setDraggingTaskId(null);
                    if (id) {
                      const task = taskMap.get(id);
                      if (task && task.status !== status) {
                        void onUpdateTask(id, { status });
                      }
                    }
                  }}
                  className={`flex min-h-0 w-[236px] shrink-0 flex-col rounded-[11px] border transition xl:w-[252px] ${
                    isDropTarget
                      ? "border-[var(--fg-3)] bg-[var(--surface-2)]"
                      : "border-[var(--border)] bg-[var(--bg-drawer)]"
                  }`}
                >
                  <div className="flex shrink-0 items-center justify-between border-b border-[var(--border)] px-3 py-2.5">
                    <span className="inline-flex items-center gap-2 text-[12.5px] font-medium text-[var(--fg)]">
                      <span className={`h-2 w-2 rounded-full ${meta.dot}`} />
                      {meta.label}
                      <span className="font-mono-code text-[11px] text-[var(--fg-3)]">
                        {colTasks.length}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setCreatingState({ parentId: null, status })
                      }
                      title="新建任务"
                      className="orca-icon-btn h-6 w-6"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">
                    {colTasks.map((task) => {
                      const subs = subtasksByParent.get(task.id) ?? [];
                      const doneSubs = subs.filter((s) => s.status === "done").length;
                      const prio = PRIORITY_META[task.priority];
                      const active = task.id === focusedTaskId;

                      return (
                        <div
                          key={task.id}
                          draggable
                          onDragStart={(e) => {
                            setDraggingTaskId(task.id);
                            e.dataTransfer.setData("text/plain", task.id);
                          }}
                          onDragEnd={() => {
                            setDraggingTaskId(null);
                            setDragOverStatus(null);
                          }}
                          onClick={() => onSelectTask(task.id)}
                          className={`group cursor-pointer rounded-[9px] border bg-[var(--surface)] p-3 shadow-[var(--shadow-card)] transition hover:border-[var(--border-strong)] ${
                            active
                              ? "border-[var(--fg-3)]"
                              : "border-[var(--border-card)]"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono-code text-[11px] text-[var(--fg-3)]">
                              {task.key}
                            </span>
                            <span
                              className={`rounded-[4px] px-1.5 py-0.5 text-[10px] font-medium ${prio.cls}`}
                            >
                              {prio.label}
                            </span>
                          </div>

                          <div className="mt-1.5 text-[13px] font-medium leading-snug text-[var(--fg)]">
                            {task.title}
                          </div>

                          <div className="mt-2.5 flex items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1">
                              {task.folderIds.slice(0, 2).map((fid) => (
                                <span
                                  key={fid}
                                  className="font-mono-code rounded-[4px] bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] text-[var(--fg-3)]"
                                >
                                  {folderMap.get(fid)?.alias ?? fid}
                                </span>
                              ))}
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {subs.length > 0 && (
                                <span className="font-mono-code text-[10.5px] text-[var(--fg-3)]">
                                  {doneSubs}/{subs.length}
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onLaunchTaskSession(task, null);
                                }}
                                title="发起会话"
                                className="orca-icon-btn h-6 w-6 opacity-0 transition group-hover:opacity-100"
                              >
                                <MessageSquarePlus className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Right Slide-Over Task Detail inside Kanban */}
          {selectedTask && (
            <div className="w-80 shrink-0 overflow-y-auto border-l border-[var(--border)] bg-[var(--bg-drawer)] p-3.5">
              {renderTaskDetail(selectedTask, false)}
            </div>
          )}
        </div>
      </div>
    );
  }

  /* =========================================================
     VARIANT B: RIGHT SIDEBAR — GROUPED BY STATUS
     ========================================================= */
  return (
    <div className="flex h-full flex-col bg-[var(--bg-drawer)]">
      {/* Compact Drawer Toolbar */}
      <div className="flex shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border)] px-2.5 py-2">
        <select
          value={filterFolderId}
          onChange={(e) => setFilterFolderId(e.target.value)}
          aria-label="按文件夹筛选"
          className="orca-input h-7 min-w-0 flex-1 pl-2 pr-7 text-[11.5px]"
        >
          <option value="">全部目录</option>
          {folders.map((f) => (
            <option key={f.id} value={f.id}>
              {f.alias}
            </option>
          ))}
        </select>

        <div className="flex shrink-0 items-center gap-1">
          {onOpenFullBoard && (
            <button
              type="button"
              onClick={onOpenFullBoard}
              title="打开任务看板"
              className="orca-icon-btn h-7 w-7"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setCreatingState({ parentId: null, status: "todo" })}
            title="新建任务"
            className="orca-icon-btn h-7 w-7"
          >
            <Plus className="h-4 w-4" />
          </button>
        </div>
      </div>

      {renderCreateForm()}

      <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
        {selectedTask ? (
          renderTaskDetail(selectedTask, true)
        ) : rootTasks.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-10 text-center text-[12px] text-[var(--fg-3)]">
            <span>暂无任务</span>
            <button
              type="button"
              onClick={() => setCreatingState({ parentId: null, status: "todo" })}
              className="orca-btn-ghost h-7 px-2.5 text-[12px]"
            >
              <Plus className="h-3.5 w-3.5" />
              新任务
            </button>
          </div>
        ) : (
          <div className="space-y-2.5">
            {DRAWER_GROUP_ORDER.map((status) => {
              const groupTasks = rootTasks.filter((t) => t.status === status);
              if (groupTasks.length === 0) return null;
              const meta = STATUS_META[status];
              const isCollapsed = Boolean(collapsedGroups[status]);

              return (
                <div key={status} className="space-y-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setCollapsedGroups((prev) => ({
                        ...prev,
                        [status]: !prev[status],
                      }))
                    }
                    className="flex w-full items-center justify-between rounded-[6px] px-1.5 py-1 text-[11.5px] font-medium text-[var(--fg-2)] transition hover:bg-[var(--surface-hover)]"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {isCollapsed ? (
                        <ChevronRight className="h-3 w-3 text-[var(--fg-3)]" />
                      ) : (
                        <ChevronDown className="h-3 w-3 text-[var(--fg-3)]" />
                      )}
                      <span className={`h-2 w-2 rounded-full ${meta.dot}`} />
                      <span>{meta.label}</span>
                    </span>
                    <span className="font-mono-code text-[11px] text-[var(--fg-3)]">
                      {groupTasks.length}
                    </span>
                  </button>

                  {!isCollapsed && (
                    <div className="space-y-1.5">
                      {groupTasks.map((task) => {
                        const prio = PRIORITY_META[task.priority];
                        const subs = subtasksByParent.get(task.id) ?? [];
                        const doneSubs = subs.filter(
                          (s) => s.status === "done"
                        ).length;

                        return (
                          <div
                            key={task.id}
                            onClick={() => onSelectTask(task.id)}
                            className="group cursor-pointer rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-2.5 shadow-[var(--shadow-card)] transition hover:border-[var(--border-strong)]"
                          >
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="font-mono-code text-[10.5px] text-[var(--fg-3)]">
                                {task.key}
                              </span>
                              <span
                                className={`rounded-[4px] px-1.5 py-0.5 text-[10px] font-medium ${prio.cls}`}
                              >
                                {prio.label}
                              </span>
                            </div>

                            <div className="mt-1 text-[12.5px] font-medium leading-snug text-[var(--fg)]">
                              {task.title}
                            </div>

                            {(task.folderIds.length > 0 || subs.length > 0) && (
                              <div className="mt-2 flex items-center justify-between gap-1.5">
                                <div className="flex flex-wrap gap-1">
                                  {task.folderIds.slice(0, 2).map((fid) => (
                                    <span
                                      key={fid}
                                      className="font-mono-code rounded-[4px] bg-[var(--surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--fg-3)]"
                                    >
                                      {folderMap.get(fid)?.alias ?? fid}
                                    </span>
                                  ))}
                                </div>
                                {subs.length > 0 && (
                                  <span className="font-mono-code text-[10px] text-[var(--fg-3)]">
                                    {doneSubs}/{subs.length}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
