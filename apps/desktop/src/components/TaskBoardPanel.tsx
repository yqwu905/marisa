import { TaskMentions, TaskField, TaskText } from "./TaskMentions";
import { parseTaskText } from "../lib/taskText";
import { useExperiments } from "../lib/experiments";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  ChevronRight,
  GripVertical,
  Link2,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  Plus,
  Send,
  Trash2,
  X,
} from "lucide-react";
import type {
  AgentSessionRecord,
  SshServer,
  CreateTaskInput,
  ProjectFolder,
  ProjectTask,
  TaskPriority,
  TaskStatus,
  UpdateTaskInput,
} from "@marisa/shared";
import {
  TOUCH_LONG_PRESS_DELAY_MS,
  applyOptimisticTaskStatuses,
  clipRectToBounds,
  computeContainerAutoScroll,
  createTaskStatusCommitController,
  getDrawerDockStatuses,
  getKanbanColumns,
  getPointerDragActivationMode,
  getVisibleDrawerStatuses,
  isDragActivationExceeded,
  resolveDropTargetStatus,
  resolveStatusTransition,
  type DropZoneRect,
  type OptimisticStatusMap,
  type Point2D,
} from "../lib/taskBoardDrag";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";

interface TaskBoardPanelProps {
  variant?: "drawer" | "kanban";
  projectId: string;
  tasks: ProjectTask[];
  sessions?: AgentSessionRecord[];
  servers?: SshServer[];
  onOpenSession?: (id: string) => void;
  folders: ProjectFolder[];
  focusedTaskId: string | null;
  onSelectTask: (taskId: string | null) => void;
  onCreateTask: (input: CreateTaskInput) => Promise<ProjectTask>;
  onUpdateTask: (taskId: string, patch: UpdateTaskInput) => Promise<ProjectTask>;
  onDeleteTask: (taskId: string) => Promise<void>;
  onLaunchTaskSession: (task: ProjectTask, folderId?: string | null) => void;
  onOpenFullBoard?: () => void;
}

interface PendingDragSession {
  taskId: string;
  originStatus: TaskStatus;
  pointerId: number;
  activationMode: "distance" | "long_press";
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  offsetX: number;
  offsetY: number;
  width: number;
  longPressTimer: number | null;
}

interface ActiveDragState {
  taskId: string;
  originStatus: TaskStatus;
  pointerId: number;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  width: number;
}

interface RegisteredDropZone {
  status: TaskStatus;
  el: HTMLElement;
  clipToScroll: boolean;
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

function RelatedConversations({ task }: { task: ProjectTask }) {
  const { sessions, openSession } = React.useContext(TaskMentions);
  const mentioned = new Set(task.mentionedSessionIds);
  const updated = new Set(task.updatedSessionIds);
  for (const note of task.notes) {
    if (note.author === "agent" && note.sessionId) updated.add(note.sessionId);
  }
  const related = sessions
    .filter((s) => s.projectId === task.projectId && (mentioned.has(s.id) || updated.has(s.id)))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (!related.length) return null;

  return (
    <section aria-label="关联对话" className="space-y-1.5">
      <div className="text-[11px] font-medium text-[var(--fg-3)]">
        关联对话 ({related.length})
      </div>
      <div className="max-h-48 overflow-y-auto rounded-[8px] border border-[var(--border)] bg-[var(--surface)]">
        {related.map((session) => (
          <button
            key={session.id}
            type="button"
            title={session.title}
            disabled={!openSession}
            onClick={() => openSession?.(session.id)}
            className="flex w-full items-center gap-1.5 border-b border-[var(--border)] px-2.5 py-2 text-left text-[12px] last:border-b-0 hover:bg-[var(--surface-hover)]"
          >
            <MessageSquare className="h-3.5 w-3.5 shrink-0 text-[var(--violet)]" />
            <span className="flex-1 truncate text-[var(--fg)]">{session.title || "未命名对话"}</span>
            {mentioned.has(session.id) && (
              <span className="shrink-0 rounded bg-[var(--info-bg)] px-1.5 py-0.5 text-[10.5px] text-[var(--info)]">提及</span>
            )}
            {updated.has(session.id) && (
              <span className="shrink-0 rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] text-[var(--fg-2)]">更新</span>
            )}
          </button>
        ))}
      </div>
    </section>
  );
}

function TaskContent({
  task,
  onUpdateTask,
}: {
  task: ProjectTask;
  onUpdateTask: TaskBoardPanelProps["onUpdateTask"];
}) {
  const [draft, setDraft] = useState<Pick<
    UpdateTaskInput,
    "title" | "description"
  > | null>(null);
  const [saving, setSaving] = useState(false);

  if (!draft) {
    return (
      <>
        <div className="flex items-start justify-between gap-2">
          <h3 className="min-w-0 break-words text-[14px] font-semibold leading-snug text-[var(--fg)]">
            <TaskText value={task.title} />
          </h3>
          <button
            type="button"
            className="orca-btn-ghost inline-flex h-6 shrink-0 items-center gap-1 px-2 text-[11.5px]"
            onClick={() => setDraft({})}
          >
            <Pencil className="h-3.5 w-3.5" />
            编辑
          </button>
        </div>
        {task.description && (
          <p className="whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-[var(--fg-2)]">
            <TaskText value={task.description} />
          </p>
        )}
      </>
    );
  }

  const title = draft.title ?? task.title;
  const description = draft.description ?? task.description;
  const patch: UpdateTaskInput = {};
  if (title.trim() !== task.title.trim()) patch.title = title.trim();
  if (description !== task.description) patch.description = description;
  const canSave = !saving && !!title.trim() && Object.keys(patch).length > 0;

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    try {
      await onUpdateTask(task.id, patch);
      setDraft(null);
    } catch {
      // The store displays the error. Keep the draft for retry.
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="space-y-2.5"
      onSubmit={save}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape" && !saving) {
          event.stopPropagation();
          setDraft(null);
        }
      }}
    >
      <TaskField
        exclude={task.id}
        autoFocus
        required
        placeholder="任务标题"
        value={title}
        disabled={saving}
        onChange={(title) => setDraft({ ...draft, title })}
        className="orca-input h-8 w-full px-2.5 text-[12.5px]"
      />
      <TaskField
        exclude={task.id}
        rows={5}
        placeholder="任务描述"
        value={description}
        disabled={saving}
        onChange={(description) => setDraft({ ...draft, description })}
        className="orca-input w-full resize-y px-2.5 py-1.5 text-[12.5px]"
      />
      <div className="flex justify-end gap-1.5">
        <button
          type="button"
          disabled={saving}
          onClick={() => setDraft(null)}
          className="orca-btn-ghost h-7 px-2.5 text-[12px]"
        >
          取消
        </button>
        <button
          type="submit"
          disabled={!canSave}
          className="orca-btn-primary h-7 px-3 text-[12px] disabled:opacity-50"
        >
          保存
        </button>
      </div>
    </form>
  );
}

export function TaskBoardPanel(props: TaskBoardPanelProps) {
  const { experiments, openExperiment } = useExperiments();
  return (
    <TaskMentions.Provider value={{
      sessions: props.sessions ?? [],
      servers: props.servers ?? [],
      tasks: props.tasks,
      experiments,
      openExperiment,
      folders: props.folders,
      openSession: props.onOpenSession,
      openTask: props.onSelectTask,
    }}>
      <TaskBoardBody {...props} />
    </TaskMentions.Provider>
  );
}

const TaskBoardBody: React.FC<TaskBoardPanelProps> = ({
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
  const [optimisticStatuses, setOptimisticStatuses] =
    useState<OptimisticStatusMap>({});
  const [activeDrag, setActiveDrag] = useState<ActiveDragState | null>(null);
  const [dragOverStatus, setDragOverStatus] = useState<TaskStatus | null>(null);

  const onUpdateTaskRef = useRef(onUpdateTask);
  onUpdateTaskRef.current = onUpdateTask;

  const commitControllerRef = useRef<ReturnType<
    typeof createTaskStatusCommitController
  > | null>(null);

  useEffect(() => {
    const controller = createTaskStatusCommitController({
      persistStatus: (taskId, status) =>
        onUpdateTaskRef.current(taskId, { status }),
      onOverrideChange: (taskId, override) => {
        setOptimisticStatuses((prev) => {
          if (override === null) {
            if (!(taskId in prev)) return prev;
            const next = { ...prev };
            delete next[taskId];
            return next;
          }
          const existing = prev[taskId];
          if (
            existing &&
            existing.status === override.status &&
            existing.seq === override.seq
          ) {
            return prev;
          }
          return { ...prev, [taskId]: override };
        });
      },
    });
    commitControllerRef.current = controller;
    return () => {
      controller.dispose();
      if (commitControllerRef.current === controller) {
        commitControllerRef.current = null;
      }
      setOptimisticStatuses({});
    };
  }, [projectId]);

  const effectiveTasks = useMemo(
    () => applyOptimisticTaskStatuses(tasks, optimisticStatuses),
    [tasks, optimisticStatuses]
  );

  const folderMap = useMemo(
    () => new Map(folders.map((f) => [f.id, f])),
    [folders]
  );

  const taskMap = useMemo(
    () => new Map(effectiveTasks.map((t) => [t.id, t])),
    [effectiveTasks]
  );
  const taskMapRef = useRef(taskMap);
  taskMapRef.current = taskMap;

  const filteredTasks = useMemo(() => {
    if (!filterFolderId) return effectiveTasks;
    return effectiveTasks.filter((t) => t.folderIds.includes(filterFolderId));
  }, [effectiveTasks, filterFolderId]);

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

  const commitTaskStatus = useCallback(
    (taskId: string, targetStatus: TaskStatus) => {
      const currentTask = taskMapRef.current.get(taskId);
      if (!currentTask) return;
      const controller = commitControllerRef.current;
      if (controller) {
        void controller.commit(taskId, targetStatus, currentTask.status);
      } else if (currentTask.status !== targetStatus) {
        void onUpdateTaskRef.current(taskId, { status: targetStatus }).catch(
          () => {}
        );
      }
    },
    []
  );

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const dropZoneRefs = useRef<Map<string, RegisteredDropZone>>(new Map());
  const pendingDragRef = useRef<PendingDragSession | null>(null);
  const activeDragRef = useRef<ActiveDragState | null>(null);
  const dragOverStatusRef = useRef<TaskStatus | null>(null);
  const suppressNextClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const autoScrollFrameRef = useRef<number | null>(null);
  const bodyStyleRestoreRef = useRef<{
    userSelect: string;
    cursor: string;
  } | null>(null);
  const cleanupListenersRef = useRef<(() => void) | null>(null);

  const setDropZoneRef = useCallback(
    (
      key: string,
      status: TaskStatus,
      clipToScroll: boolean,
      el: HTMLElement | null
    ) => {
      if (el) {
        dropZoneRefs.current.set(key, { status, el, clipToScroll });
      } else {
        dropZoneRefs.current.delete(key);
      }
    },
    []
  );

  const setDragOverStatusSynced = useCallback((next: TaskStatus | null) => {
    if (dragOverStatusRef.current === next) return;
    dragOverStatusRef.current = next;
    setDragOverStatus(next);
  }, []);

  const measureDropTarget = useCallback(
    (point: Point2D): TaskStatus | null => {
      const containerRect = scrollContainerRef.current?.getBoundingClientRect();
      const scrollBounds = containerRect
        ? {
            left: containerRect.left,
            right: containerRect.right,
            top: containerRect.top,
            bottom: containerRect.bottom,
          }
        : null;

      const zones: DropZoneRect[] = [];
      for (const zone of dropZoneRefs.current.values()) {
        const rect = zone.el.getBoundingClientRect();
        const clipped = clipRectToBounds(
          {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
          },
          zone.clipToScroll ? scrollBounds : null
        );
        if (clipped) {
          zones.push({ status: zone.status, ...clipped });
        }
      }
      const next = resolveDropTargetStatus(point, zones);
      setDragOverStatusSynced(next);
      return next;
    },
    [setDragOverStatusSynced]
  );

  const restoreBodyDragStyles = useCallback(() => {
    if (typeof document === "undefined" || !bodyStyleRestoreRef.current) return;
    document.body.style.userSelect = bodyStyleRestoreRef.current.userSelect;
    document.body.style.cursor = bodyStyleRestoreRef.current.cursor;
    bodyStyleRestoreRef.current = null;
  }, []);

  const stopAutoScroll = useCallback(() => {
    if (
      autoScrollFrameRef.current !== null &&
      typeof window !== "undefined"
    ) {
      window.cancelAnimationFrame(autoScrollFrameRef.current);
      autoScrollFrameRef.current = null;
    }
  }, []);

  const clearPendingDrag = useCallback(() => {
    const pending = pendingDragRef.current;
    if (
      pending &&
      pending.longPressTimer !== null &&
      typeof window !== "undefined"
    ) {
      window.clearTimeout(pending.longPressTimer);
    }
    pendingDragRef.current = null;
  }, []);

  const finishDragSession = useCallback(
    (wasActive: boolean) => {
      clearPendingDrag();
      stopAutoScroll();
      cleanupListenersRef.current?.();
      cleanupListenersRef.current = null;
      restoreBodyDragStyles();
      activeDragRef.current = null;
      setActiveDrag(null);
      setDragOverStatusSynced(null);

      if (wasActive && typeof window !== "undefined") {
        suppressNextClickRef.current = true;
        if (suppressClickTimerRef.current !== null) {
          window.clearTimeout(suppressClickTimerRef.current);
        }
        suppressClickTimerRef.current = window.setTimeout(() => {
          suppressNextClickRef.current = false;
          suppressClickTimerRef.current = null;
        }, 0);
      }
    },
    [
      clearPendingDrag,
      restoreBodyDragStyles,
      setDragOverStatusSynced,
      stopAutoScroll,
    ]
  );

  const startAutoScrollLoop = useCallback(() => {
    if (typeof window === "undefined") return;
    stopAutoScroll();

    const tick = () => {
      const drag = activeDragRef.current;
      const container = scrollContainerRef.current;
      if (!drag) {
        autoScrollFrameRef.current = null;
        return;
      }
      if (container) {
        const rect = container.getBoundingClientRect();
        const axis = variant === "kanban" ? "x" : "y";
        const delta = computeContainerAutoScroll(
          { x: drag.x, y: drag.y },
          {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
          },
          axis
        );
        if (delta !== 0) {
          if (axis === "x") {
            const before = container.scrollLeft;
            container.scrollLeft += delta;
            if (container.scrollLeft !== before) {
              measureDropTarget({ x: drag.x, y: drag.y });
            }
          } else {
            const before = container.scrollTop;
            container.scrollTop += delta;
            if (container.scrollTop !== before) {
              measureDropTarget({ x: drag.x, y: drag.y });
            }
          }
        }
      }
      autoScrollFrameRef.current = window.requestAnimationFrame(tick);
    };

    autoScrollFrameRef.current = window.requestAnimationFrame(tick);
  }, [measureDropTarget, stopAutoScroll, variant]);

  useEffect(() => {
    if (!activeDrag) return;
    if (!taskMap.has(activeDrag.taskId)) {
      finishDragSession(true);
    }
  }, [activeDrag, finishDragSession, taskMap]);

  const isDragActive = activeDrag !== null;

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!isDragActive || !container) return;
    const handleScroll = () => {
      const drag = activeDragRef.current;
      if (drag) {
        measureDropTarget({ x: drag.x, y: drag.y });
      }
    };
    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScroll);
    };
  }, [isDragActive, measureDropTarget]);

  useEffect(() => {
    return () => {
      finishDragSession(false);
      if (
        suppressClickTimerRef.current !== null &&
        typeof window !== "undefined"
      ) {
        window.clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = null;
      }
    };
  }, [finishDragSession, projectId, variant]);

  const handleCardPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, task: ProjectTask) => {
      if (typeof window === "undefined" || typeof document === "undefined") {
        return;
      }
      const mode = getPointerDragActivationMode({
        button: e.button,
        pointerType: e.pointerType,
        target: e.target as Element | null,
      });
      if (mode === "ignore") return;

      finishDragSession(false);

      const cardRect = e.currentTarget.getBoundingClientRect();
      const pending: PendingDragSession = {
        taskId: task.id,
        originStatus: task.status,
        pointerId: e.pointerId,
        activationMode: mode,
        startX: e.clientX,
        startY: e.clientY,
        currentX: e.clientX,
        currentY: e.clientY,
        offsetX: e.clientX - cardRect.left,
        offsetY: e.clientY - cardRect.top,
        width: cardRect.width,
        longPressTimer: null,
      };
      pendingDragRef.current = pending;

      const preventTouchScroll = (evt: TouchEvent) => {
        if (activeDragRef.current) {
          evt.preventDefault();
        }
      };

      const activateDrag = (x: number, y: number) => {
        const currentPending = pendingDragRef.current;
        if (!currentPending) return;
        clearPendingDrag();

        window.getSelection()?.removeAllRanges();
        if (!bodyStyleRestoreRef.current) {
          bodyStyleRestoreRef.current = {
            userSelect: document.body.style.userSelect,
            cursor: document.body.style.cursor,
          };
          document.body.style.userSelect = "none";
          document.body.style.cursor = "grabbing";
        }

        const nextActive: ActiveDragState = {
          taskId: currentPending.taskId,
          originStatus: currentPending.originStatus,
          pointerId: currentPending.pointerId,
          x,
          y,
          offsetX: currentPending.offsetX,
          offsetY: currentPending.offsetY,
          width: currentPending.width,
        };
        activeDragRef.current = nextActive;
        setActiveDrag(nextActive);
        measureDropTarget({ x, y });
        window.requestAnimationFrame(() => {
          const latest = activeDragRef.current;
          if (latest) {
            measureDropTarget({ x: latest.x, y: latest.y });
          }
        });
        startAutoScrollLoop();
      };

      const handlePointerMove = (evt: PointerEvent) => {
        const drag = activeDragRef.current;
        if (drag) {
          if (evt.pointerId !== drag.pointerId) return;
          const updated: ActiveDragState = {
            ...drag,
            x: evt.clientX,
            y: evt.clientY,
          };
          activeDragRef.current = updated;
          setActiveDrag(updated);
          measureDropTarget({ x: evt.clientX, y: evt.clientY });
          return;
        }

        const currentPending = pendingDragRef.current;
        if (!currentPending || evt.pointerId !== currentPending.pointerId) {
          return;
        }
        currentPending.currentX = evt.clientX;
        currentPending.currentY = evt.clientY;

        if (
          isDragActivationExceeded(
            { x: currentPending.startX, y: currentPending.startY },
            { x: evt.clientX, y: evt.clientY }
          )
        ) {
          if (currentPending.activationMode === "distance") {
            activateDrag(evt.clientX, evt.clientY);
          } else {
            finishDragSession(false);
          }
        }
      };

      const handlePointerUp = (evt: PointerEvent) => {
        const drag = activeDragRef.current;
        if (drag) {
          if (evt.pointerId !== drag.pointerId) return;
          const finalStatus =
            measureDropTarget({ x: evt.clientX, y: evt.clientY }) ??
            dragOverStatusRef.current;
          const transition = resolveStatusTransition(
            taskMapRef.current.get(drag.taskId),
            finalStatus
          );
          finishDragSession(true);
          if (transition) {
            commitTaskStatus(transition.taskId, transition.toStatus);
          }
          return;
        }

        const currentPending = pendingDragRef.current;
        if (currentPending && evt.pointerId === currentPending.pointerId) {
          finishDragSession(false);
        }
      };

      const handlePointerCancel = (evt: PointerEvent) => {
        const drag = activeDragRef.current;
        if (drag && evt.pointerId === drag.pointerId) {
          finishDragSession(true);
          return;
        }
        const currentPending = pendingDragRef.current;
        if (currentPending && evt.pointerId === currentPending.pointerId) {
          finishDragSession(false);
        }
      };

      const handleKeyDown = (evt: KeyboardEvent) => {
        if (evt.key === "Escape") {
          finishDragSession(Boolean(activeDragRef.current));
        }
      };

      const handleWindowBlur = () => {
        finishDragSession(Boolean(activeDragRef.current));
      };

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerUp);
      window.addEventListener("pointercancel", handlePointerCancel);
      window.addEventListener("keydown", handleKeyDown);
      window.addEventListener("blur", handleWindowBlur);
      window.addEventListener("touchmove", preventTouchScroll, {
        passive: false,
      });

      cleanupListenersRef.current = () => {
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
        window.removeEventListener("pointercancel", handlePointerCancel);
        window.removeEventListener("keydown", handleKeyDown);
        window.removeEventListener("blur", handleWindowBlur);
        window.removeEventListener("touchmove", preventTouchScroll);
      };

      if (mode === "long_press") {
        pending.longPressTimer = window.setTimeout(() => {
          const currentPending = pendingDragRef.current;
          if (!currentPending) return;
          activateDrag(currentPending.currentX, currentPending.currentY);
        }, TOUCH_LONG_PRESS_DELAY_MS);
      }
    },
    [
      clearPendingDrag,
      commitTaskStatus,
      finishDragSession,
      measureDropTarget,
      startAutoScrollLoop,
    ]
  );

  const handleCardClick = useCallback(
    (taskId: string) => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        return;
      }
      onSelectTask(taskId);
    },
    [onSelectTask]
  );

  const deleteTask = (taskId: string) => {
    void onDeleteTask(taskId);
    if (focusedTaskId === taskId) onSelectTask(null);
  };

  const openTaskContextMenu = (event: React.MouseEvent<HTMLElement>, task: ProjectTask) => {
    offerContextMenu(event, [
      { label: "查看任务", run: () => onSelectTask(task.id) },
      { label: "发起会话", run: () => onLaunchTaskSession(task, null) },
      ...Object.entries(STATUS_META).flatMap(([status, meta]) =>
        status === task.status ? [] : [{
          label: `移至${meta.label}`,
          run: () => commitTaskStatus(task.id, status as TaskStatus),
        }]
      ),
      copyMenuItem("复制任务编号", task.key),
      { label: "删除任务", danger: true, run: () => deleteTask(task.id) },
    ]);
  };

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

  const draggingTask = activeDrag
    ? taskMap.get(activeDrag.taskId) ?? null
    : null;
  const isDragging = draggingTask !== null;

  const renderDragOverlay = () => {
    if (!activeDrag || !draggingTask || typeof document === "undefined") {
      return null;
    }
    const prio = PRIORITY_META[draggingTask.priority];
    const subs = subtasksByParent.get(draggingTask.id) ?? [];
    const doneSubs = subs.filter((s) => s.status === "done").length;
    const previewStatus = dragOverStatus ?? draggingTask.status;
    const isKanban = variant === "kanban";

    return createPortal(
      <div
        aria-hidden="true"
        data-task-drag-overlay="true"
        style={{
          width: `${activeDrag.width}px`,
          transform: `translate3d(${activeDrag.x - activeDrag.offsetX}px, ${
            activeDrag.y - activeDrag.offsetY
          }px, 0) scale(1.02)`,
        }}
        className={`pointer-events-none fixed left-0 top-0 z-50 border border-[var(--border-strong)] bg-[var(--surface)] shadow-[var(--shadow-popover)] ${
          isKanban ? "rounded-[9px] p-3" : "rounded-[8px] p-2.5"
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${STATUS_META[previewStatus].dot}`}
            />
            <span
              className={`font-mono-code text-[var(--fg-3)] ${
                isKanban ? "text-[11px]" : "text-[10.5px]"
              }`}
            >
              {draggingTask.key}
            </span>
          </span>
          <span
            className={`rounded-[4px] px-1.5 py-0.5 text-[10px] font-medium ${prio.cls}`}
          >
            {prio.label}
          </span>
        </div>

        <div
          className={`font-medium leading-snug text-[var(--fg)] ${
            isKanban ? "mt-1.5 text-[13px]" : "mt-1 text-[12.5px]"
          }`}
        >
          {parseTaskText(draggingTask.title).text}
        </div>

        {(draggingTask.folderIds.length > 0 || subs.length > 0) && (
          <div
            className={`flex items-center justify-between gap-2 ${
              isKanban ? "mt-2.5" : "mt-2"
            }`}
          >
            <div className="flex flex-wrap items-center gap-1">
              {draggingTask.folderIds.slice(0, 2).map((fid) => (
                <span
                  key={fid}
                  className={`font-mono-code rounded-[4px] bg-[var(--surface-2)] px-1.5 py-0.5 text-[var(--fg-3)] ${
                    isKanban ? "text-[10.5px]" : "text-[10px]"
                  }`}
                >
                  {folderMap.get(fid)?.alias ?? fid}
                </span>
              ))}
            </div>
            {subs.length > 0 && (
              <span
                className={`font-mono-code shrink-0 text-[var(--fg-3)] ${
                  isKanban ? "text-[10.5px]" : "text-[10px]"
                }`}
              >
                {doneSubs}/{subs.length}
              </span>
            )}
          </div>
        )}
      </div>,
      document.body
    );
  };

  const renderCreateForm = () => {
    if (!creatingState) return null;
    return (
      <form
        onSubmit={(e) => void handleCreate(e)}
        className="max-h-[75%] shrink-0 space-y-2.5 overflow-y-auto border-b border-[var(--border)] bg-[var(--surface)] p-3"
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

        <TaskField
          required
          value={newTitle}
          onChange={setNewTitle}
          placeholder="任务标题"
          className="orca-input h-8 w-full px-2.5 text-[12.5px]"
        />

        <TaskField
          rows={2}
          value={newDesc}
          onChange={setNewDesc}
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

        {effectiveTasks.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
            <span className="text-[var(--fg-3)]">依赖</span>
            {effectiveTasks.slice(0, 8).map((t) => {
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
            onClick={() => deleteTask(task.id)}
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
                  commitTaskStatus(task.id, e.target.value as TaskStatus)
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

          <TaskContent key={task.id} task={task} onUpdateTask={onUpdateTask} />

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
                  <span className="truncate text-[var(--fg)]">{parseTaskText(sub.title).text}</span>
                </span>
                <span className="font-mono-code shrink-0 text-[10.5px] text-[var(--fg-3)]">
                  {sub.key}
                </span>
              </button>
            ))}
          </div>
        )}

        <RelatedConversations key={task.id} task={task} />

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
                    <TaskText value={n.content} />
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="flex gap-1.5">
            <TaskField
              exclude={task.id}
              value={noteInput}
              onChange={setNoteInput}
              onEnter={() => void handleAddNote()}
              placeholder="添加记录"
              className="orca-input h-8 w-full px-2.5 text-[12px]"
            />
            <button
              type="button"
              disabled={!noteInput.trim()}
              onClick={() => void handleAddNote()}
              aria-label="添加备注"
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
    const columns = getKanbanColumns();

    return (
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg)]">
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

        <div className="@container flex min-h-0 flex-1">
          {/* Kanban Columns */}
          <div
            ref={scrollContainerRef}
            className={`flex min-h-0 min-w-0 flex-1 gap-3 overflow-x-auto p-4 ${
              selectedTask ? "@max-[520px]:hidden" : ""
            }`}
          >
            {columns.map((status) => {
              const colTasks = rootTasks.filter((t) => t.status === status);
              const meta = STATUS_META[status];
              const isDropTarget = dragOverStatus === status;
              const isTransferTarget =
                isDropTarget &&
                draggingTask !== null &&
                draggingTask.status !== status;

              return (
                <div
                  key={status}
                  ref={(el) => setDropZoneRef(`kanban:${status}`, status, true, el)}
                  data-task-drop-status={status}
                  data-drop-active={isTransferTarget ? "true" : "false"}
                  className={`flex min-h-0 w-[236px] shrink-0 flex-col rounded-[11px] border transition xl:w-[252px] ${
                    isTransferTarget
                      ? "border-[var(--fg-3)] bg-[var(--surface-2)] ring-1 ring-[var(--fg-3)]/20"
                      : isDropTarget
                        ? "border-[var(--border-strong)] bg-[var(--bg-drawer)]"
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
                      const isDraggingThis = activeDrag?.taskId === task.id;

                      return (
                        <div
                          key={task.id}
                          data-task-card-id={task.id}
                          tabIndex={0}
                          onContextMenu={(event) => openTaskContextMenu(event, task)}
                          data-dragging={isDraggingThis ? "true" : "false"}
                          onDragStart={(e) => e.preventDefault()}
                          onPointerDown={(e) => handleCardPointerDown(e, task)}
                          onClick={() => handleCardClick(task.id)}
                          className={`group select-none rounded-[9px] border bg-[var(--surface)] p-3 shadow-[var(--shadow-card)] transition ${
                            isDraggingThis
                              ? "cursor-grabbing border-dashed border-[var(--border-strong)] opacity-35"
                              : active
                                ? "cursor-grab border-[var(--fg-3)] hover:border-[var(--border-strong)]"
                                : "cursor-grab border-[var(--border-card)] hover:border-[var(--border-strong)]"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1">
                              <span
                                data-task-drag-handle="true"
                                aria-hidden="true"
                                className="inline-flex touch-none items-center text-[var(--fg-4)] opacity-45 transition group-hover:opacity-90"
                              >
                                <GripVertical className="h-3.5 w-3.5" />
                              </span>
                              <span className="font-mono-code text-[11px] text-[var(--fg-3)]">
                                {task.key}
                              </span>
                            </span>
                            <span
                              className={`rounded-[4px] px-1.5 py-0.5 text-[10px] font-medium ${prio.cls}`}
                            >
                              {prio.label}
                            </span>
                          </div>

                          <div className="mt-1.5 text-[13px] font-medium leading-snug text-[var(--fg)]">
                            {parseTaskText(task.title).text}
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

                    {isTransferTarget && (
                      <div
                        aria-hidden="true"
                        className="h-14 rounded-[9px] border border-dashed border-[var(--border-strong)] bg-[var(--surface)]/55"
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Right Slide-Over Task Detail inside Kanban */}
          {selectedTask && (
            <div
              role="region"
              aria-label="任务详情"
              className="w-80 overflow-y-auto border-l border-[var(--border)] bg-[var(--bg-drawer)] p-3.5 @max-[520px]:w-full @max-[520px]:border-l-0"
            >
              {renderTaskDetail(selectedTask, false)}
            </div>
          )}
        </div>

        {renderDragOverlay()}
      </div>
    );
  }

  /* =========================================================
     VARIANT B: RIGHT SIDEBAR — GROUPED BY STATUS
     ========================================================= */
  const visibleDrawerStatuses = getVisibleDrawerStatuses(rootTasks);
  const drawerDockStatuses = getDrawerDockStatuses();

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

      <div
        ref={scrollContainerRef}
        className="min-h-0 flex-1 overflow-y-auto p-2.5"
      >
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
            {visibleDrawerStatuses.map((status) => {
              const groupTasks = rootTasks.filter((t) => t.status === status);
              const meta = STATUS_META[status];
              const isCollapsed = Boolean(collapsedGroups[status]);
              const isDropTarget = dragOverStatus === status;
              const isTransferTarget =
                isDropTarget &&
                draggingTask !== null &&
                draggingTask.status !== status;

              return (
                <div
                  key={status}
                  ref={(el) =>
                    setDropZoneRef(`drawer-group:${status}`, status, true, el)
                  }
                  data-task-drop-status={status}
                  data-drop-active={isTransferTarget ? "true" : "false"}
                  className={`-mx-1 space-y-1.5 rounded-[9px] border p-1 transition ${
                    isTransferTarget
                      ? "border-[var(--fg-3)] bg-[var(--surface-2)] ring-1 ring-[var(--fg-3)]/20"
                      : isDragging
                        ? "border-dashed border-[var(--border)]"
                        : "border-transparent"
                  }`}
                >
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
                        const isDraggingThis = activeDrag?.taskId === task.id;

                        return (
                          <div
                            key={task.id}
                            data-task-card-id={task.id}
                            tabIndex={0}
                            onContextMenu={(event) => openTaskContextMenu(event, task)}
                            data-dragging={isDraggingThis ? "true" : "false"}
                            onDragStart={(e) => e.preventDefault()}
                            onPointerDown={(e) => handleCardPointerDown(e, task)}
                            onClick={() => handleCardClick(task.id)}
                            className={`group select-none rounded-[8px] border bg-[var(--surface)] p-2.5 shadow-[var(--shadow-card)] transition ${
                              isDraggingThis
                                ? "cursor-grabbing border-dashed border-[var(--border-strong)] opacity-35"
                                : "cursor-grab border-[var(--border)] hover:border-[var(--border-strong)]"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="inline-flex items-center gap-1">
                                <span
                                  data-task-drag-handle="true"
                                  aria-hidden="true"
                                  className="inline-flex touch-none items-center text-[var(--fg-4)] opacity-45 transition group-hover:opacity-90"
                                >
                                  <GripVertical className="h-3 w-3" />
                                </span>
                                <span className="font-mono-code text-[10.5px] text-[var(--fg-3)]">
                                  {task.key}
                                </span>
                              </span>
                              <span
                                className={`rounded-[4px] px-1.5 py-0.5 text-[10px] font-medium ${prio.cls}`}
                              >
                                {prio.label}
                              </span>
                            </div>

                            <div className="mt-1 text-[12.5px] font-medium leading-snug text-[var(--fg)]">
                              {parseTaskText(task.title).text}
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

      {isDragging && !selectedTask && (
        <div
          data-task-status-dock="true"
          className="grid shrink-0 grid-cols-3 gap-1.5 border-t border-[var(--border)] bg-[var(--bg-drawer)] p-2"
        >
          {drawerDockStatuses.map((status) => {
            const meta = STATUS_META[status];
            const isCurrentOrigin = draggingTask?.status === status;
            const isTransferTarget =
              dragOverStatus === status && !isCurrentOrigin;

            return (
              <div
                key={status}
                ref={(el) =>
                  setDropZoneRef(`drawer-dock:${status}`, status, false, el)
                }
                data-task-drop-status={status}
                data-drop-active={isTransferTarget ? "true" : "false"}
                className={`flex items-center justify-center gap-1.5 rounded-[7px] border px-2 py-2 text-[11.5px] font-medium transition ${
                  isTransferTarget
                    ? "border-[var(--fg-3)] bg-[var(--surface-2)] text-[var(--fg)] ring-1 ring-[var(--fg-3)]/20"
                    : isCurrentOrigin
                      ? "border-[var(--border)] bg-[var(--surface)]/40 text-[var(--fg-4)]"
                      : "border-[var(--border)] bg-[var(--surface)] text-[var(--fg-2)]"
                }`}
              >
                <span className={`h-2 w-2 shrink-0 rounded-full ${meta.dot}`} />
                <span className="truncate">{meta.label}</span>
              </div>
            );
          })}
        </div>
      )}

      {renderDragOverlay()}
    </div>
  );
};
