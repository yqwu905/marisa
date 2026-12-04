import React, { useMemo, useState } from "react";
import {
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Columns3,
  List,
  MessageSquarePlus,
  Plus,
  Trash2,
  Link2,
  Send,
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
  projectId: string;
  tasks: ProjectTask[];
  folders: ProjectFolder[];
  focusedTaskId: string | null;
  onSelectTask: (taskId: string | null) => void;
  onCreateTask: (input: CreateTaskInput) => Promise<ProjectTask>;
  onUpdateTask: (taskId: string, patch: UpdateTaskInput) => Promise<ProjectTask>;
  onDeleteTask: (taskId: string) => Promise<void>;
  onLaunchTaskSession: (task: ProjectTask, folderId?: string | null) => void;
}

const STATUS_META: Record<TaskStatus, { label: string; cls: string }> = {
  todo: { label: "待办", cls: "bg-zinc-800 text-zinc-300" },
  in_progress: { label: "进行中", cls: "bg-indigo-500/20 text-indigo-300" },
  blocked: { label: "阻塞", cls: "bg-rose-500/20 text-rose-300" },
  in_review: { label: "待复核", cls: "bg-amber-500/20 text-amber-300" },
  done: { label: "已完成", cls: "bg-emerald-500/20 text-emerald-300" },
  cancelled: { label: "已取消", cls: "bg-zinc-800/60 text-zinc-500 line-through" },
};

const PRIORITY_META: Record<TaskPriority, { label: string; cls: string }> = {
  low: { label: "低", cls: "text-zinc-400" },
  medium: { label: "中", cls: "text-sky-300" },
  high: { label: "高", cls: "text-amber-300" },
  urgent: { label: "紧急", cls: "text-rose-400 font-semibold" },
};

const KANBAN_STATUSES: TaskStatus[] = ["todo", "in_progress", "blocked", "in_review", "done"];

export const TaskBoardPanel: React.FC<TaskBoardPanelProps> = ({
  projectId,
  tasks,
  folders,
  focusedTaskId,
  onSelectTask,
  onCreateTask,
  onUpdateTask,
  onDeleteTask,
  onLaunchTaskSession,
}) => {
  const [viewMode, setViewMode] = useState<"list" | "kanban">("list");
  const [filterFolderId, setFilterFolderId] = useState<string>("");
  const [creatingParentId, setCreatingParentId] = useState<string | null | undefined>(
    undefined
  );
  const [newTitle, setNewTitle] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newPriority, setNewPriority] = useState<TaskPriority>("medium");
  const [newFolderIds, setNewFolderIds] = useState<string[]>([]);
  const [newBlockedBy, setNewBlockedBy] = useState<string[]>([]);
  const [noteInput, setNoteInput] = useState("");
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({});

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
    if (!newTitle.trim()) return;
    await onCreateTask({
      projectId,
      parentTaskId: creatingParentId ?? null,
      title: newTitle.trim(),
      description: newDesc.trim(),
      priority: newPriority,
      folderIds: newFolderIds,
      blockedBy: newBlockedBy,
    });
    setNewTitle("");
    setNewDesc("");
    setNewPriority("medium");
    setNewFolderIds([]);
    setNewBlockedBy([]);
    setCreatingParentId(undefined);
  };

  const handleAddNote = async () => {
    if (!selectedTask || !noteInput.trim()) return;
    await onUpdateTask(selectedTask.id, {
      appendNote: { author: "user", content: noteInput.trim() },
    });
    setNoteInput("");
  };

  return (
    <div className="flex h-full flex-col">
      {/* Toolbar */}
      <div className="flex items-center justify-between gap-2 border-b border-zinc-800/80 px-3 py-2.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setViewMode("list")}
            className={`rounded-md p-1.5 ${
              viewMode === "list"
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
            title="层级列表视图"
          >
            <List className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setViewMode("kanban")}
            className={`rounded-md p-1.5 ${
              viewMode === "kanban"
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
            title="看板视图"
          >
            <Columns3 className="h-4 w-4" />
          </button>

          <select
            value={filterFolderId}
            onChange={(e) => setFilterFolderId(e.target.value)}
            className="max-w-[135px] rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[12px] text-zinc-200 outline-none"
          >
            <option value="">全部文件夹</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.alias}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          onClick={() => setCreatingParentId(null)}
          className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1.5 text-[12px] font-medium text-white hover:bg-indigo-500"
        >
          <Plus className="h-4 w-4" />
          新任务
        </button>
      </div>

      {/* Create Task Inline Form */}
      {creatingParentId !== undefined && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="space-y-2.5 border-b border-zinc-800 bg-zinc-900/70 p-3"
        >
          <div className="flex items-center justify-between text-[12.5px] font-semibold text-zinc-200">
            <span>
              {creatingParentId
                ? `添加子任务 -> ${taskMap.get(creatingParentId)?.key ?? ""}`
                : "新建项目任务"}
            </span>
            <button
              type="button"
              onClick={() => setCreatingParentId(undefined)}
              className="text-zinc-400 hover:text-zinc-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <input
            type="text"
            required
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="任务标题"
            className="w-full rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-[13px] text-zinc-100 outline-none focus:border-indigo-500"
          />
          <textarea
            rows={2}
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
            placeholder="Markdown 详细说明或验收标准（可选）"
            className="w-full rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-[13px] text-zinc-200 outline-none focus:border-indigo-500"
          />
          <div className="flex flex-wrap items-center gap-2 text-[12px]">
            <select
              value={newPriority}
              onChange={(e) => setNewPriority(e.target.value as TaskPriority)}
              className="rounded border border-zinc-800 bg-zinc-950 px-2 py-1 text-zinc-200"
            >
              <option value="low">低优先级</option>
              <option value="medium">中优先级</option>
              <option value="high">高优先级</option>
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
                  className={`rounded border px-2 py-0.5 font-mono-code ${
                    checked
                      ? "border-indigo-500/60 bg-indigo-500/20 text-indigo-200"
                      : "border-zinc-800 text-zinc-400"
                  }`}
                >
                  {f.alias}
                </button>
              );
            })}
          </div>
          {tasks.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
              <span className="text-zinc-400">前置依赖:</span>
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
                    className={`rounded px-1.5 py-0.5 font-mono-code ${
                      selected
                        ? "bg-amber-500/20 text-amber-300"
                        : "bg-zinc-800/70 text-zinc-400"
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
              type="submit"
              className="rounded-md bg-indigo-600 px-3.5 py-1.5 text-[12.5px] font-medium text-white hover:bg-indigo-500"
            >
              创建
            </button>
          </div>
        </form>
      )}

      {/* Main Task Body */}
      <div className="flex-1 overflow-y-auto p-3">
        {selectedTask ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={() => onSelectTask(null)}
                className="text-[12.5px] font-medium text-indigo-400 hover:underline"
              >
                ← 返回任务列表
              </button>
              <button
                type="button"
                onClick={() => {
                  void onDeleteTask(selectedTask.id);
                  onSelectTask(null);
                }}
                title="物理删除任务（仅 UI 人工可执行）"
                className="inline-flex items-center gap-1 rounded px-2 py-1 text-[12px] font-medium text-rose-400 hover:bg-rose-500/15"
              >
                <Trash2 className="h-4 w-4" />
                删除
              </button>
            </div>

            <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono-code text-[12px] font-semibold text-indigo-300">
                  {selectedTask.key}
                </span>
                <select
                  value={selectedTask.status}
                  onChange={(e) =>
                    void onUpdateTask(selectedTask.id, {
                      status: e.target.value as TaskStatus,
                    })
                  }
                  className="rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-[12px] text-zinc-200"
                >
                  {Object.entries(STATUS_META).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v.label}
                    </option>
                  ))}
                </select>
              </div>

              <h3 className="text-[14.5px] font-semibold text-zinc-100">
                {selectedTask.title}
              </h3>

              {selectedTask.description && (
                <p className="whitespace-pre-wrap text-[13px] text-zinc-300">
                  {selectedTask.description}
                </p>
              )}

              {selectedTask.blockedBy.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-amber-300">
                  <Link2 className="h-4 w-4" />
                  <span>依赖：</span>
                  {selectedTask.blockedBy.map((bid) => (
                    <span
                      key={bid}
                      className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono-code"
                    >
                      {taskMap.get(bid)?.key ?? bid}
                    </span>
                  ))}
                </div>
              )}

              {selectedTask.folderIds.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {selectedTask.folderIds.map((fid) => (
                    <span
                      key={fid}
                      className="rounded bg-zinc-800 px-2 py-0.5 font-mono-code text-[11.5px] text-zinc-300"
                    >
                      {folderMap.get(fid)?.alias ?? fid}
                    </span>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => onLaunchTaskSession(selectedTask, null)}
                  className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600/90 px-3 py-1.5 text-[12.5px] font-medium text-white hover:bg-indigo-500"
                >
                  <MessageSquarePlus className="h-4 w-4" />
                  发起项目会话执行
                </button>
                {selectedTask.folderIds.length === 1 && (
                  <button
                    type="button"
                    onClick={() =>
                      onLaunchTaskSession(selectedTask, selectedTask.folderIds[0])
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-[12.5px] text-zinc-200 hover:bg-zinc-700"
                  >
                    在绑定目录发起
                  </button>
                )}
                {!selectedTask.parentTaskId && (
                  <button
                    type="button"
                    onClick={() => setCreatingParentId(selectedTask.id)}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-700 px-2.5 py-1.5 text-[12px] text-zinc-200 hover:bg-zinc-800"
                  >
                    <Plus className="h-4 w-4" />
                    子任务
                  </button>
                )}
              </div>
            </div>

            {/* Append-only Progress Notes */}
            <div className="space-y-2">
              <div className="text-[12px] font-semibold uppercase tracking-wider text-zinc-400">
                进展记录 ({selectedTask.notes.length})
              </div>
              <div className="space-y-2">
                {selectedTask.notes.map((n) => (
                  <div
                    key={n.id}
                    className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 p-2.5 text-[12.5px]"
                  >
                    <div className="mb-1 flex items-center justify-between text-[11.5px] text-zinc-400">
                      <span
                        className={
                          n.author === "agent"
                            ? "font-medium text-indigo-300"
                            : "font-medium text-emerald-300"
                        }
                      >
                        {n.author === "agent" ? "Agent" : "用户"}
                      </span>
                      <span>{new Date(n.createdAt).toLocaleString()}</span>
                    </div>
                    <p className="whitespace-pre-wrap text-zinc-200">{n.content}</p>
                  </div>
                ))}
              </div>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={noteInput}
                  onChange={(e) => setNoteInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleAddNote();
                  }}
                  placeholder="追加一条进展备注..."
                  className="flex-1 rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-[12.5px] text-zinc-200 outline-none focus:border-indigo-500"
                />
                <button
                  type="button"
                  onClick={() => void handleAddNote()}
                  className="rounded-md bg-zinc-800 px-2.5 py-1.5 text-zinc-200 hover:bg-zinc-700"
                >
                  <Send className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        ) : viewMode === "list" ? (
          rootTasks.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2.5 py-12 text-center text-[13px] text-zinc-400">
              <CheckSquare className="h-7 w-7 text-zinc-600" />
              <p className="font-medium">暂无项目任务</p>
              <p className="text-[12px] text-zinc-500">用户和 Agent 均可在此创建、拆解与更新任务</p>
            </div>
          ) : (
            <div className="space-y-2">
              {rootTasks.map((task) => {
                const subs = subtasksByParent.get(task.id) ?? [];
                const expanded = expandedParents[task.id] ?? true;
                return (
                  <div
                    key={task.id}
                    className="rounded-lg border border-zinc-800/80 bg-zinc-900/45 p-2.5 transition hover:border-zinc-700"
                  >
                    <div
                      onClick={() => onSelectTask(task.id)}
                      className="cursor-pointer space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5">
                          {subs.length > 0 && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setExpandedParents((p) => ({
                                  ...p,
                                  [task.id]: !expanded,
                                }));
                              }}
                              className="text-zinc-400 hover:text-zinc-100"
                            >
                              {expanded ? (
                                <ChevronDown className="h-4 w-4" />
                              ) : (
                                <ChevronRight className="h-4 w-4" />
                              )}
                            </button>
                          )}
                          <span className="font-mono-code text-[11.5px] text-zinc-400">
                            {task.key}
                          </span>
                          <span
                            className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                              STATUS_META[task.status].cls
                            }`}
                          >
                            {STATUS_META[task.status].label}
                          </span>
                        </div>
                        <span className={`text-[11.5px] font-medium ${PRIORITY_META[task.priority].cls}`}>
                          {PRIORITY_META[task.priority].label}
                        </span>
                      </div>

                      <div className="text-[13.5px] font-medium text-zinc-100">
                        {task.title}
                      </div>

                      {task.folderIds.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {task.folderIds.map((fid) => (
                            <span
                              key={fid}
                              className="rounded bg-zinc-800/90 px-1.5 py-0.5 font-mono-code text-[11px] text-zinc-300"
                            >
                              {folderMap.get(fid)?.alias ?? fid}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    {subs.length > 0 && expanded && (
                      <div className="mt-2 space-y-1 border-l border-zinc-800 pl-2.5">
                        {subs.map((sub) => (
                          <div
                            key={sub.id}
                            onClick={() => onSelectTask(sub.id)}
                            className="flex cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 text-[12.5px] hover:bg-zinc-800/60"
                          >
                            <span className="truncate text-zinc-200">
                              <span className="mr-1.5 font-mono-code text-[11px] text-zinc-400">
                                {sub.key}
                              </span>
                              {sub.title}
                            </span>
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] ${
                                STATUS_META[sub.status].cls
                              }`}
                            >
                              {STATUS_META[sub.status].label}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )
        ) : (
          <div className="space-y-3">
            {KANBAN_STATUSES.map((st) => {
              const items = filteredTasks.filter((t) => t.status === st);
              return (
                <div key={st} className="space-y-1.5">
                  <div className="flex items-center justify-between px-1 text-[12px] font-medium text-zinc-300">
                    <span>{STATUS_META[st].label}</span>
                    <span className="rounded bg-zinc-800 px-1.5 text-[11px]">
                      {items.length}
                    </span>
                  </div>
                  <div className="space-y-1.5">
                    {items.map((t) => (
                      <div
                        key={t.id}
                        onClick={() => onSelectTask(t.id)}
                        className="cursor-pointer rounded-md border border-zinc-800/80 bg-zinc-900/60 p-2.5 hover:border-zinc-700"
                      >
                        <div className="flex items-center justify-between text-[11.5px]">
                          <span className="font-mono-code text-zinc-400">{t.key}</span>
                          <span className={PRIORITY_META[t.priority].cls}>
                            {PRIORITY_META[t.priority].label}
                          </span>
                        </div>
                        <div className="mt-1 text-[13px] font-medium text-zinc-100">{t.title}</div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
