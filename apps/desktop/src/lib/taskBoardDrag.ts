import type { ProjectTask, TaskStatus } from "@marisa/shared";

export const KANBAN_COLUMNS: readonly TaskStatus[] = [
  "todo",
  "in_progress",
  "blocked",
  "in_review",
  "done",
  "cancelled",
];

export const DRAWER_GROUP_ORDER: readonly TaskStatus[] = [
  "in_progress",
  "blocked",
  "in_review",
  "todo",
  "done",
  "cancelled",
];

export const DRAG_ACTIVATION_DISTANCE = 6;
export const TOUCH_LONG_PRESS_DELAY_MS = 260;
export const DROP_ZONE_SNAP_TOLERANCE = 16;
export const AUTO_SCROLL_EDGE_PX = 56;
export const AUTO_SCROLL_MAX_SPEED = 16;

export interface Point2D {
  x: number;
  y: number;
}

export interface RectBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface DropZoneRect extends RectBox {
  status: TaskStatus;
}

export interface ClosestCapableTarget {
  closest?: (selector: string) => unknown;
}

export interface OptimisticStatusOverride {
  status: TaskStatus;
  seq: number;
}

export type OptimisticStatusMap = Record<string, OptimisticStatusOverride>;

const NON_DRAG_INTERACTIVE_SELECTOR =
  'button, a[href], input, select, textarea, [contenteditable="true"], [data-no-drag="true"]';

export function shouldIgnoreDragStartTarget(
  target: ClosestCapableTarget | null | undefined
): boolean {
  if (!target || typeof target.closest !== "function") return false;
  return Boolean(target.closest(NON_DRAG_INTERACTIVE_SELECTOR));
}

export function isDragHandleTarget(
  target: ClosestCapableTarget | null | undefined
): boolean {
  if (!target || typeof target.closest !== "function") return false;
  return Boolean(target.closest('[data-task-drag-handle="true"]'));
}

export function getPointerDragActivationMode(params: {
  button: number;
  pointerType: string;
  target: ClosestCapableTarget | null | undefined;
}): "distance" | "long_press" | "ignore" {
  const { button, pointerType, target } = params;
  if (pointerType === "mouse" && button !== 0) return "ignore";
  if (shouldIgnoreDragStartTarget(target)) return "ignore";
  if (pointerType === "mouse" || isDragHandleTarget(target)) {
    return "distance";
  }
  return "long_press";
}

export function isDragActivationExceeded(
  start: Point2D,
  current: Point2D,
  threshold = DRAG_ACTIVATION_DISTANCE
): boolean {
  const dx = current.x - start.x;
  const dy = current.y - start.y;
  return Math.hypot(dx, dy) >= threshold;
}

export function clipRectToBounds(
  rect: RectBox,
  bounds: RectBox | null | undefined
): RectBox | null {
  if (!bounds) {
    return rect.right > rect.left && rect.bottom > rect.top ? rect : null;
  }
  const left = Math.max(rect.left, bounds.left);
  const right = Math.min(rect.right, bounds.right);
  const top = Math.max(rect.top, bounds.top);
  const bottom = Math.min(rect.bottom, bounds.bottom);
  if (right <= left || bottom <= top) return null;
  return { left, right, top, bottom };
}

export function resolveDropTargetStatus(
  point: Point2D,
  zones: readonly DropZoneRect[],
  snapTolerance = DROP_ZONE_SNAP_TOLERANCE
): TaskStatus | null {
  for (const zone of zones) {
    if (
      point.x >= zone.left &&
      point.x <= zone.right &&
      point.y >= zone.top &&
      point.y <= zone.bottom
    ) {
      return zone.status;
    }
  }

  let bestStatus: TaskStatus | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const zone of zones) {
    const dx =
      point.x < zone.left
        ? zone.left - point.x
        : point.x > zone.right
          ? point.x - zone.right
          : 0;
    const dy =
      point.y < zone.top
        ? zone.top - point.y
        : point.y > zone.bottom
          ? point.y - zone.bottom
          : 0;
    const distance = Math.hypot(dx, dy);
    if (distance <= snapTolerance && distance < bestDistance) {
      bestDistance = distance;
      bestStatus = zone.status;
    }
  }

  return bestStatus;
}

export function computeAutoScrollDelta(
  pointerCoord: number,
  containerStart: number,
  containerEnd: number,
  edgeSize = AUTO_SCROLL_EDGE_PX,
  maxSpeed = AUTO_SCROLL_MAX_SPEED
): number {
  const span = containerEnd - containerStart;
  if (span <= 0 || edgeSize <= 0 || maxSpeed <= 0) return 0;

  const effectiveEdge = Math.min(edgeSize, span / 3);
  if (effectiveEdge <= 0) return 0;

  if (
    pointerCoord < containerStart + effectiveEdge &&
    pointerCoord >= containerStart - effectiveEdge
  ) {
    const ratio = Math.min(
      1,
      Math.max(0, (containerStart + effectiveEdge - pointerCoord) / effectiveEdge)
    );
    return -Math.ceil(ratio * maxSpeed);
  }

  if (
    pointerCoord > containerEnd - effectiveEdge &&
    pointerCoord <= containerEnd + effectiveEdge
  ) {
    const ratio = Math.min(
      1,
      Math.max(0, (pointerCoord - (containerEnd - effectiveEdge)) / effectiveEdge)
    );
    return Math.ceil(ratio * maxSpeed);
  }

  return 0;
}

export function computeContainerAutoScroll(
  point: Point2D,
  container: RectBox,
  axis: "x" | "y",
  edgeSize = AUTO_SCROLL_EDGE_PX,
  maxSpeed = AUTO_SCROLL_MAX_SPEED
): number {
  const crossTolerance = edgeSize;
  if (axis === "x") {
    if (
      point.y < container.top - crossTolerance ||
      point.y > container.bottom + crossTolerance
    ) {
      return 0;
    }
    return computeAutoScrollDelta(
      point.x,
      container.left,
      container.right,
      edgeSize,
      maxSpeed
    );
  }

  if (
    point.x < container.left - crossTolerance ||
    point.x > container.right + crossTolerance
  ) {
    return 0;
  }
  return computeAutoScrollDelta(
    point.y,
    container.top,
    container.bottom,
    edgeSize,
    maxSpeed
  );
}

export function resolveStatusTransition(
  task: Pick<ProjectTask, "id" | "status"> | null | undefined,
  targetStatus: TaskStatus | null
): { taskId: string; fromStatus: TaskStatus; toStatus: TaskStatus } | null {
  if (!task || !targetStatus || task.status === targetStatus) return null;
  return {
    taskId: task.id,
    fromStatus: task.status,
    toStatus: targetStatus,
  };
}

export function applyOptimisticTaskStatuses(
  tasks: readonly ProjectTask[],
  overrides: Readonly<OptimisticStatusMap>
): ProjectTask[] {
  if (Object.keys(overrides).length === 0) return tasks as ProjectTask[];
  let changed = false;
  const next = tasks.map((task) => {
    const override = overrides[task.id];
    if (!override || override.status === task.status) return task;
    changed = true;
    return { ...task, status: override.status };
  });
  return changed ? next : (tasks as ProjectTask[]);
}

export function getKanbanColumns(): readonly TaskStatus[] {
  return KANBAN_COLUMNS;
}

export function getDrawerDockStatuses(): readonly TaskStatus[] {
  return KANBAN_COLUMNS;
}

export function getVisibleDrawerStatuses(
  rootTasks: readonly Pick<ProjectTask, "status">[]
): TaskStatus[] {
  const present = new Set(rootTasks.map((t) => t.status));
  return DRAWER_GROUP_ORDER.filter((status) => present.has(status));
}

export interface TaskStatusCommitController {
  commit: (
    taskId: string,
    targetStatus: TaskStatus,
    currentStatus: TaskStatus
  ) => Promise<void>;
  dispose: () => void;
}

interface TaskStatusQueueEntry {
  inFlight: boolean;
  queuedStatus: TaskStatus | null;
  lastSentStatus: TaskStatus | null;
  latestSeq: number;
}

/**
 * Serializes per-task status mutations while applying immediate optimistic
 * overrides, coalescing rapid drags, and rolling back on error.
 */
export function createTaskStatusCommitController(params: {
  persistStatus: (taskId: string, status: TaskStatus) => Promise<unknown>;
  onOverrideChange: (
    taskId: string,
    override: OptimisticStatusOverride | null
  ) => void;
}): TaskStatusCommitController {
  const { persistStatus, onOverrideChange } = params;
  const entries = new Map<string, TaskStatusQueueEntry>();
  let nextSeq = 0;
  let disposed = false;

  const flushTask = async (taskId: string, entry: TaskStatusQueueEntry) => {
    entry.inFlight = true;
    try {
      while (!disposed && entry.queuedStatus !== null) {
        const statusToPersist = entry.queuedStatus;
        entry.queuedStatus = null;
        if (entry.lastSentStatus === statusToPersist) {
          continue;
        }
        entry.lastSentStatus = statusToPersist;
        try {
          await persistStatus(taskId, statusToPersist);
        } catch {
          // Allow retrying the same target status if the previous persist failed.
          if (entry.lastSentStatus === statusToPersist) {
            entry.lastSentStatus = null;
          }
          // If no newer drag superseded this failed request, clear the optimistic
          // override so UI rolls back to authoritative task state.
          if (!disposed && entry.queuedStatus === null) {
            onOverrideChange(taskId, null);
          }
        }
      }
    } finally {
      entry.inFlight = false;
      if (!disposed && entry.queuedStatus === null) {
        entries.delete(taskId);
        onOverrideChange(taskId, null);
      } else if (!disposed && entry.queuedStatus !== null) {
        void flushTask(taskId, entry);
      }
    }
  };

  return {
    commit: async (taskId, targetStatus, currentStatus) => {
      if (disposed) return;
      if (currentStatus === targetStatus && !entries.has(taskId)) return;

      let entry = entries.get(taskId);
      if (!entry) {
        entry = {
          inFlight: false,
          queuedStatus: null,
          lastSentStatus: null,
          latestSeq: 0,
        };
        entries.set(taskId, entry);
      }

      const seq = ++nextSeq;
      entry.latestSeq = seq;
      entry.queuedStatus = targetStatus;
      onOverrideChange(taskId, { status: targetStatus, seq });

      if (!entry.inFlight) {
        await flushTask(taskId, entry);
      }
    },
    dispose: () => {
      disposed = true;
      entries.clear();
    },
  };
}
