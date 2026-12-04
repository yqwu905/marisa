/* Adapted from @juicesharp/rpiv tools, version 2.16.0. See rpiv-LICENSE. */
import { Type, type Static, type TUnsafe } from "typebox";
import type { TodoAction as TaskAction, TodoItem as Task, TodoStatus as TaskStatus, SessionTodoState as TaskState } from "@marisa/shared";

function stringEnum<const T extends readonly string[]>(values: T): TUnsafe<T[number]> {
  return Type.Unsafe<T[number]>({ type: "string", enum: values });
}

export interface TaskDetails extends TaskState {
  action: TaskAction;
  params: Record<string, unknown>;
  error?: string;
}

const optionalText = Type.Optional(Type.String());
const ids = Type.Optional(Type.Array(Type.Integer({ minimum: 1 })));
const fields = {
  description: optionalText, activeForm: optionalText, owner: optionalText, blockedBy: ids,
  metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
};
const item = Type.Object({ subject: Type.String(), ...fields }, { additionalProperties: false });
export const TodoParamsSchema = Type.Object({
  action: stringEnum(["create", "update", "list", "get", "delete", "clear"]),
  id: Type.Optional(Type.Integer({ minimum: 1 })), subject: optionalText, ...fields,
  status: Type.Optional(stringEnum(["pending", "in_progress", "completed", "deleted"])),
  addBlockedBy: ids, removeBlockedBy: ids, includeDeleted: Type.Optional(Type.Boolean()),
  tasks: Type.Optional(Type.Array(item)),
}, { additionalProperties: false });

type TaskMutationParams = Omit<Static<typeof TodoParamsSchema>, "action">;

export const VALID_TRANSITIONS: Record<TaskStatus, ReadonlySet<TaskStatus>> = {
  pending: new Set(["in_progress", "completed", "deleted"]),
  in_progress: new Set(["pending", "completed", "deleted"]),
  completed: new Set(["deleted"]),
  deleted: new Set(),
};

export function isTransitionValid(from: TaskStatus, to: TaskStatus): boolean {
  if (from === to) return true;
  return VALID_TRANSITIONS[from].has(to);
}

export function detectCycle(taskList: readonly Task[], taskId: number, newBlockedBy: readonly number[]): boolean {
  const edges = new Map<number, number[]>();
  for (const t of taskList) {
    if (t.id === taskId) {
      edges.set(t.id, [...newBlockedBy]);
    } else {
      edges.set(t.id, t.blockedBy ? [...t.blockedBy] : []);
    }
  }

  const visiting = new Set<number>();
  const visited = new Set<number>();
  const hasCycleFrom = (node: number): boolean => {
    if (visiting.has(node)) return true;
    if (visited.has(node)) return false;
    visiting.add(node);
    for (const nb of edges.get(node) ?? []) {
      if (hasCycleFrom(nb)) return true;
    }
    visiting.delete(node);
    visited.add(node);
    return false;
  };

  for (const node of edges.keys()) {
    if (hasCycleFrom(node)) return true;
  }
  return false;
}

export function deriveBlocks(taskList: readonly Task[]): Map<number, number[]> {
  const blocks = new Map<number, number[]>();
  for (const t of taskList) {
    for (const dep of t.blockedBy ?? []) {
      const arr = blocks.get(dep) ?? [];
      arr.push(t.id);
      blocks.set(dep, arr);
    }
  }
  return blocks;
}

export type Op =
  | { kind: "create"; taskIds: number[] }
  | { kind: "update"; id: number; fromStatus: TaskStatus; toStatus: TaskStatus; changed: boolean }
  | { kind: "delete"; id: number; subject: string }
  | { kind: "list"; statusFilter?: TaskStatus; includeDeleted: boolean }
  | { kind: "get"; task: Task }
  | { kind: "clear"; count: number }
  | { kind: "error"; message: string };

export interface ApplyResult {
  state: TaskState;
  op: Op;
}

export function changesState(op: Op): boolean {
  switch (op.kind) {
    case "create":
    case "delete":
    case "clear":
      return true;
    case "update":
      return op.changed;
    case "list":
    case "get":
    case "error":
      return false;
  }
}

function errorResult(state: TaskState, message: string): ApplyResult {
  return { state, op: { kind: "error", message } };
}

const BATCH_ITEM_FIELDS = ["description", "activeForm", "blockedBy", "owner", "metadata"] as const;

function asCreateItem(value: unknown): TaskMutationParams | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as TaskMutationParams;
}

function buildCreatedTask(id: number, spec: TaskMutationParams, subject: string): Task {
  const newTask: Task = {
    id,
    subject,
    status: "pending",
  };
  if (spec.description) newTask.description = spec.description;
  if (spec.activeForm) newTask.activeForm = spec.activeForm;
  if (spec.blockedBy?.length) newTask.blockedBy = [...spec.blockedBy];
  if (spec.owner) newTask.owner = spec.owner;
  if (spec.metadata) newTask.metadata = { ...spec.metadata };
  return newTask;
}

function validateCreateBlockedBy(
  state: TaskState,
  blockedBy: number[] | undefined,
  siblingIds: ReadonlySet<number>,
): string | undefined {
  if (!blockedBy?.length) return undefined;
  for (const dep of blockedBy) {
    if (siblingIds.has(dep)) {
      return `blockedBy: #${dep} is another item in this batch; create the prerequisite first, then the dependent with blockedBy`;
    }
    const depTask = state.tasks.find((t) => t.id === dep);
    if (!depTask) return `blockedBy: #${dep} not found`;
    if (depTask.status === "deleted") return `blockedBy: #${dep} is deleted`;
  }
  return undefined;
}

function sameNumberList(a: number[] | undefined, b: number[] | undefined): boolean {
  const x = a ?? [];
  const y = b ?? [];
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

function sameRecord(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function taskChanged(before: Task, after: Task): boolean {
  return (
    before.subject !== after.subject ||
    before.status !== after.status ||
    before.description !== after.description ||
    before.activeForm !== after.activeForm ||
    before.owner !== after.owner ||
    !sameNumberList(before.blockedBy, after.blockedBy) ||
    !sameRecord(before.metadata, after.metadata)
  );
}

export function applyTaskMutation(state: TaskState, action: TaskAction, params: TaskMutationParams): ApplyResult {
  switch (action) {
    case "create": {
      const batch = params.tasks;

      if (Array.isArray(batch) && params.subject !== undefined) {
        return errorResult(state, "create requires subject or tasks[], not both");
      }

      if (Array.isArray(batch)) {

        const topLevel = BATCH_ITEM_FIELDS.filter((field) => params[field] !== undefined);
        if (topLevel.length) {
          return errorResult(
            state,
            `create with tasks[] takes ${topLevel.join(", ")} on each item, not at the top level`,
          );
        }
        if (batch.length === 0) {
          return errorResult(state, "tasks[] must be non-empty");
        }
        const items: Array<{ spec: TaskMutationParams; subject: string }> = [];
        for (let i = 0; i < batch.length; i++) {
          const spec = asCreateItem(batch[i]);
          const subject = spec?.subject;
          if (!spec || !subject?.trim()) {
            return errorResult(state, `tasks[${i}]: subject required for create`);
          }
          items.push({ spec, subject });
        }
        const siblingIds = new Set(items.map((_, i) => state.nextId + i));
        for (const item of items) {
          const blockedError = validateCreateBlockedBy(state, item.spec.blockedBy, siblingIds);
          if (blockedError) return errorResult(state, blockedError);
        }
        const created = items.map((item, i) => buildCreatedTask(state.nextId + i, item.spec, item.subject));
        return {
          state: { tasks: [...state.tasks, ...created], nextId: state.nextId + created.length },
          op: { kind: "create", taskIds: created.map((t) => t.id) },
        };
      }

      if (!params.subject?.trim()) {
        return errorResult(state, "subject required for create");
      }
      const blockedError = validateCreateBlockedBy(state, params.blockedBy, new Set());
      if (blockedError) return errorResult(state, blockedError);
      const newTask = buildCreatedTask(state.nextId, params, params.subject);
      return {
        state: { tasks: [...state.tasks, newTask], nextId: state.nextId + 1 },
        op: { kind: "create", taskIds: [newTask.id] },
      };
    }

    case "update": {
      if (params.id === undefined) return errorResult(state, "id required for update");
      const idx = state.tasks.findIndex((t) => t.id === params.id);
      if (idx === -1) return errorResult(state, `#${params.id} not found`);
      const current = state.tasks[idx];

      const hasMutation =
        params.subject !== undefined ||
        params.description !== undefined ||
        params.activeForm !== undefined ||
        params.status !== undefined ||
        params.owner !== undefined ||
        params.metadata !== undefined ||
        (params.addBlockedBy && params.addBlockedBy.length > 0) ||
        (params.removeBlockedBy && params.removeBlockedBy.length > 0);
      if (!hasMutation)
        return errorResult(
          state,
          "update requires at least one mutable field: subject, description, activeForm, status, owner, metadata, addBlockedBy, or removeBlockedBy",
        );

      let newStatus = current.status;
      if (params.status !== undefined) {
        if (!isTransitionValid(current.status, params.status)) {
          return errorResult(state, `illegal transition ${current.status} → ${params.status}`);
        }
        newStatus = params.status;
      }

      let newBlockedBy = current.blockedBy ? [...current.blockedBy] : [];
      if (params.removeBlockedBy?.length) {
        const toRemove = new Set(params.removeBlockedBy);
        newBlockedBy = newBlockedBy.filter((dep) => !toRemove.has(dep));
      }
      if (params.addBlockedBy?.length) {
        for (const dep of params.addBlockedBy) {
          if (dep === current.id) return errorResult(state, `cannot block #${current.id} on itself`);
          const depTask = state.tasks.find((t) => t.id === dep);
          if (!depTask) return errorResult(state, `addBlockedBy: #${dep} not found`);
          if (depTask.status === "deleted") return errorResult(state, `addBlockedBy: #${dep} is deleted`);
          if (!newBlockedBy.includes(dep)) newBlockedBy.push(dep);
        }
        if (detectCycle(state.tasks, current.id, newBlockedBy)) {
          return errorResult(state, "addBlockedBy would create a cycle in the blockedBy graph");
        }
      }

      let newMetadata = current.metadata;
      if (params.metadata !== undefined) {
        const merged: Record<string, unknown> = Object.assign(Object.create(null), current.metadata);
        for (const [k, v] of Object.entries(params.metadata)) {
          if (v === null) delete merged[k];
          else merged[k] = v;
        }
        newMetadata = Object.keys(merged).length ? merged : undefined;
      }

      const updated: Task = { ...current, status: newStatus };
      if (params.subject !== undefined) updated.subject = params.subject;
      if (params.description !== undefined) updated.description = params.description;
      if (params.activeForm !== undefined) updated.activeForm = params.activeForm;
      if (params.owner !== undefined) updated.owner = params.owner;
      if (newBlockedBy.length) updated.blockedBy = newBlockedBy;
      else delete updated.blockedBy;
      if (newMetadata === undefined) delete updated.metadata;
      else updated.metadata = newMetadata;

      const newTasks = [...state.tasks];
      newTasks[idx] = updated;
      return {
        state: { tasks: newTasks, nextId: state.nextId },
        op: {
          kind: "update",
          id: updated.id,
          fromStatus: current.status,
          toStatus: newStatus,
          changed: taskChanged(current, updated),
        },
      };
    }

    case "list": {
      return {
        state,
        op: {
          kind: "list",
          includeDeleted: params.includeDeleted === true,
          ...(params.status !== undefined ? { statusFilter: params.status } : {}),
        },
      };
    }

    case "get": {
      if (params.id === undefined) return errorResult(state, "id required for get");
      const task = state.tasks.find((t) => t.id === params.id);
      if (!task) return errorResult(state, `#${params.id} not found`);
      return { state, op: { kind: "get", task } };
    }

    case "delete": {
      if (params.id === undefined) return errorResult(state, "id required for delete");
      const idx = state.tasks.findIndex((t) => t.id === params.id);
      if (idx === -1) return errorResult(state, `#${params.id} not found`);
      const current = state.tasks[idx];
      if (current.status === "deleted") return errorResult(state, `#${current.id} is already deleted`);
      const updated: Task = { ...current, status: "deleted" };
      const newTasks = [...state.tasks];
      newTasks[idx] = updated;
      return {
        state: { tasks: newTasks, nextId: state.nextId },
        op: { kind: "delete", id: updated.id, subject: updated.subject },
      };
    }

    case "clear": {
      const count = state.tasks.length;
      return {
        state: { tasks: [], nextId: 1 },
        op: { kind: "clear", count },
      };
    }
  }
}

export function sanitizeTerminalText(value: string): string {
  return (
    value

      .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")

      .replace(/(?:\u001b\]|\u009d)[^\u0007\u009c\u001b]*(?:\u0007|\u009c|\u001b\\)?/g, "")

      .replace(/\u001b./g, "")

      .replace(/[\u2028\u2029]/g, " ")
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, (character) =>
        character === "\n" || character === "\r" || character === "\t" ? " " : "",
      )

      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
  );
}

function formatListLine(t: Task): string {
  const block = t.blockedBy?.length ? ` ⛓ ${t.blockedBy.map((id) => `#${id}`).join(",")}` : "";
  const form = t.status === "in_progress" && t.activeForm ? ` (${sanitizeTerminalText(t.activeForm)})` : "";
  return `[${t.status}] #${t.id} ${sanitizeTerminalText(t.subject)}${form}${block}`;
}

function formatGetLines(task: Task, state: TaskState): string {
  const blocks = deriveBlocks(state.tasks).get(task.id) ?? [];
  const lines = [`#${task.id} [${task.status}] ${sanitizeTerminalText(task.subject)}`];
  if (task.description) lines.push(`  description: ${sanitizeTerminalText(task.description)}`);
  if (task.activeForm) lines.push(`  activeForm: ${sanitizeTerminalText(task.activeForm)}`);
  if (task.blockedBy?.length) {
    lines.push(`  blockedBy: ${task.blockedBy.map((id) => `#${id}`).join(", ")}`);
  }
  if (blocks.length) {
    lines.push(`  blocks: ${blocks.map((id) => `#${id}`).join(", ")}`);
  }
  if (task.owner) lines.push(`  owner: ${sanitizeTerminalText(task.owner)}`);
  return lines.join("\n");
}

export function formatContent(op: Op, state: TaskState): string {
  switch (op.kind) {
    case "create": {

      return op.taskIds
        .map((id) => {
          const created = state.tasks.find((x) => x.id === id);
          if (!created) return `Created #${id}`;
          return `Created #${created.id}: ${sanitizeTerminalText(created.subject)} (pending)`;
        })
        .join("\n");
    }
    case "update": {
      if (!op.changed) {
        return `No change: #${op.id} already matches the requested values (status: ${op.toStatus})`;
      }
      const transition = op.fromStatus !== op.toStatus ? ` (${op.fromStatus} → ${op.toStatus})` : "";
      return `Updated #${op.id}${transition}`;
    }
    case "delete":
      return `Deleted #${op.id}: ${sanitizeTerminalText(op.subject)}`;
    case "clear":
      return `Cleared ${op.count} tasks`;
    case "list": {
      let view = state.tasks;
      if (!op.includeDeleted) view = view.filter((t) => t.status !== "deleted");
      if (op.statusFilter) view = view.filter((t) => t.status === op.statusFilter);
      return view.length === 0 ? "No tasks" : view.map(formatListLine).join("\n");
    }
    case "get":
      return formatGetLines(op.task, state);
    case "error":
      return `Error: ${op.message}`;
  }
}

export function buildToolResult(
  action: TaskAction,
  params: TaskMutationParams,
  state: TaskState,
  op: Op,
): { content: Array<{ type: "text"; text: string }>; details: TaskDetails } {
  const text = formatContent(op, state);
  const details: TaskDetails = {
    action,
    params: params as Record<string, unknown>,
    tasks: state.tasks,
    nextId: state.nextId,
    ...(op.kind === "error" ? { error: op.message } : {}),
  };
  return { content: [{ type: "text", text }], details };
}

const TASK_STATUSES: ReadonlySet<unknown> = new Set<TaskStatus>(["pending", "in_progress", "completed", "deleted"]);

const optional = (value: unknown, valid: (v: unknown) => boolean): boolean => value === undefined || valid(value);
const isString = (v: unknown): boolean => typeof v === "string";

function isTask(value: unknown): value is Task {
  if (!value || typeof value !== "object") return false;
  const t = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(t.id) &&
    typeof t.subject === "string" &&
    TASK_STATUSES.has(t.status) &&
    optional(t.description, isString) &&
    optional(t.activeForm, isString) &&
    optional(t.owner, isString) &&
    optional(t.blockedBy, (v) => Array.isArray(v) && v.every((id) => Number.isSafeInteger(id))) &&
    optional(t.metadata, (v) => typeof v === "object" && v !== null && !Array.isArray(v))
  );
}

export function isTaskDetails(value: unknown): value is TaskState {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return Array.isArray(v.tasks) && v.tasks.every(isTask) && Number.isSafeInteger(v.nextId);
}

function stateOf(details: TaskState): TaskState {
  return { tasks: details.tasks.map((t) => ({ ...t })), nextId: details.nextId };
}

export function replayFromBranch(entries: Iterable<unknown>): TaskState {
  let fromEntries: TaskState | undefined;
  let fromToolResults: TaskState | undefined;
  for (const entry of entries) {
    const e = entry as {
      type?: string;
      customType?: string;
      data?: unknown;
      message?: { role?: string; toolName?: string; details?: unknown };
    };
    if (e.type === "custom") {
      if (e.customType === "rpiv-todo-state" && isTaskDetails(e.data)) fromEntries = stateOf(e.data);
      continue;
    }
    if (e.type !== "message") continue;
    const msg = e.message;
    if (msg?.role !== "toolResult" || msg.toolName !== "todo") continue;
    if (!isTaskDetails(msg.details)) continue;
    fromToolResults = stateOf(msg.details);
  }
  return fromEntries ?? fromToolResults ?? { tasks: [], nextId: 1 };
}
