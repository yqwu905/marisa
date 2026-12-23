import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  TAURI_EVENTS,
  type AgentSessionRecord,
  type ProjectFolder,
  type ProjectTask,
  type TaskStatus,
} from "@marisa/shared";
import { TaskBoardPanel } from "../../components/TaskBoardPanel";
import { invokeCmd, listenEvent } from "../tauri";
import {
  DRAG_ACTIVATION_DISTANCE,
  applyOptimisticTaskStatuses,
  clipRectToBounds,
  computeAutoScrollDelta,
  computeContainerAutoScroll,
  createTaskStatusCommitController,
  getDrawerDockStatuses,
  getKanbanColumns,
  getPointerDragActivationMode,
  getVisibleDrawerStatuses,
  isDragActivationExceeded,
  resolveDropTargetStatus,
  resolveStatusTransition,
  shouldIgnoreDragStartTarget,
  type DropZoneRect,
  type OptimisticStatusOverride,
} from "../taskBoardDrag";

function makeTask(
  id: string,
  status: TaskStatus,
  overrides: Partial<ProjectTask> = {}
): ProjectTask {
  return {
    id,
    key: `TASK-${id}`,
    projectId: "proj-1",
    parentTaskId: null,
    title: `任务 ${id}`,
    description: "",
    status,
    priority: "medium",
    blockedBy: [],
    folderIds: [],
    sessionIds: [],
    mentionedSessionIds: [],
    updatedSessionIds: [],
    notes: [],
    createdAt: "2026-12-07T00:00:00Z",
    updatedAt: "2026-12-07T00:00:00Z",
    ...overrides,
  };
}

function makeFolder(id: string, alias: string): ProjectFolder {
  return {
    id,
    projectId: "proj-1",
    alias,
    locationType: "local",
    sshServerId: null,
    path: `/tmp/${alias}`,
    description: "",
    createdAt: "2026-12-07T00:00:00Z",
    updatedAt: "2026-12-07T00:00:00Z",
  };
}

function mockTarget(matchedSelectors: string[]) {
  return {
    closest: (selector: string) =>
      matchedSelectors.some((item) => selector.includes(item)) ? {} : null,
  };
}

describe("taskBoardDrag helpers", () => {
  it("exposes all six task statuses for kanban columns and drawer dock", () => {
    const expected: TaskStatus[] = [
      "todo",
      "in_progress",
      "blocked",
      "in_review",
      "done",
      "cancelled",
    ];
    expect(getKanbanColumns()).toEqual(expected);
    expect(getDrawerDockStatuses()).toEqual(expected);
  });

  it("filters drawer status groups to statuses with tasks in priority order", () => {
    const tasks = [
      makeTask("1", "done"),
      makeTask("2", "todo"),
      makeTask("3", "in_progress"),
      makeTask("4", "todo"),
    ];
    expect(getVisibleDrawerStatuses(tasks)).toEqual([
      "in_progress",
      "todo",
      "done",
    ]);
  });

  it("filters interactive targets and picks proper activation mode by pointer type", () => {
    expect(shouldIgnoreDragStartTarget(null)).toBe(false);
    expect(shouldIgnoreDragStartTarget(mockTarget(["button"]))).toBe(true);
    expect(shouldIgnoreDragStartTarget(mockTarget(["data-no-drag"]))).toBe(true);
    expect(shouldIgnoreDragStartTarget(mockTarget([]))).toBe(false);

    expect(
      getPointerDragActivationMode({
        button: 0,
        pointerType: "mouse",
        target: mockTarget([]),
      })
    ).toBe("distance");
    expect(
      getPointerDragActivationMode({
        button: 2,
        pointerType: "mouse",
        target: mockTarget([]),
      })
    ).toBe("ignore");
    expect(
      getPointerDragActivationMode({
        button: 0,
        pointerType: "mouse",
        target: mockTarget(["button"]),
      })
    ).toBe("ignore");
    expect(
      getPointerDragActivationMode({
        button: 0,
        pointerType: "touch",
        target: mockTarget(["data-task-drag-handle"]),
      })
    ).toBe("distance");
    expect(
      getPointerDragActivationMode({
        button: 0,
        pointerType: "touch",
        target: mockTarget([]),
      })
    ).toBe("long_press");
  });

  it("checks pointer movement threshold before activating drag", () => {
    expect(isDragActivationExceeded({ x: 100, y: 100 }, { x: 103, y: 104 })).toBe(
      false
    );
    expect(
      isDragActivationExceeded(
        { x: 100, y: 100 },
        { x: 100 + DRAG_ACTIVATION_DISTANCE, y: 100 }
      )
    ).toBe(true);
    expect(isDragActivationExceeded({ x: 100, y: 100 }, { x: 105, y: 105 })).toBe(
      true
    );
  });

  it("clips drop zones to scroll container bounds and drops completely hidden columns", () => {
    const viewport = { left: 0, right: 600, top: 80, bottom: 700 };
    expect(
      clipRectToBounds({ left: -120, right: 100, top: 90, bottom: 680 }, viewport)
    ).toEqual({ left: 0, right: 100, top: 90, bottom: 680 });
    expect(
      clipRectToBounds({ left: 620, right: 860, top: 90, bottom: 680 }, viewport)
    ).toBeNull();
    expect(
      clipRectToBounds({ left: 10, right: 200, top: 20, bottom: 60 }, null)
    ).toEqual({ left: 10, right: 200, top: 20, bottom: 60 });
  });

  it("resolves exact drop hits, snaps cleanly across small column gaps, and ignores outside drops", () => {
    const zones: DropZoneRect[] = [
      { status: "todo", left: 16, right: 252, top: 100, bottom: 600 },
      { status: "in_progress", left: 264, right: 500, top: 100, bottom: 600 },
      { status: "blocked", left: 512, right: 748, top: 100, bottom: 600 },
    ];

    // Inside target column
    expect(resolveDropTargetStatus({ x: 350, y: 240 }, zones)).toBe("in_progress");
    // Inside 12px gap between todo and in_progress, closer to in_progress
    expect(resolveDropTargetStatus({ x: 260, y: 240 }, zones)).toBe("in_progress");
    // Inside 12px gap, closer to todo
    expect(resolveDropTargetStatus({ x: 255, y: 240 }, zones)).toBe("todo");
    // Far outside kanban area -> cancel drop
    expect(resolveDropTargetStatus({ x: 820, y: 240 }, zones)).toBeNull();
    expect(resolveDropTargetStatus({ x: 350, y: 40 }, zones)).toBeNull();
  });

  it("computes edge auto-scroll deltas for horizontal kanban and vertical drawer", () => {
    expect(computeAutoScrollDelta(10, 0, 500)).toBeLessThan(0);
    expect(computeAutoScrollDelta(490, 0, 500)).toBeGreaterThan(0);
    expect(computeAutoScrollDelta(250, 0, 500)).toBe(0);
    // Far outside the scroll container stops auto-scroll
    expect(computeAutoScrollDelta(650, 0, 500)).toBe(0);

    const boardBox = { left: 100, right: 900, top: 80, bottom: 720 };
    expect(computeContainerAutoScroll({ x: 880, y: 300 }, boardBox, "x")).toBeGreaterThan(0);
    expect(computeContainerAutoScroll({ x: 110, y: 300 }, boardBox, "x")).toBeLessThan(0);
    expect(computeContainerAutoScroll({ x: 880, y: 10 }, boardBox, "x")).toBe(0);

    const drawerBox = { left: 900, right: 1220, top: 80, bottom: 720 };
    expect(computeContainerAutoScroll({ x: 1050, y: 705 }, drawerBox, "y")).toBeGreaterThan(0);
    expect(computeContainerAutoScroll({ x: 1050, y: 92 }, drawerBox, "y")).toBeLessThan(0);
    expect(computeContainerAutoScroll({ x: 400, y: 705 }, drawerBox, "y")).toBe(0);
  });

  it("resolves transitions and applies optimistic status overrides without mutating unrelated tasks", () => {
    const t1 = makeTask("1", "todo");
    const t2 = makeTask("2", "in_progress");

    expect(resolveStatusTransition(t1, "todo")).toBeNull();
    expect(resolveStatusTransition(t1, null)).toBeNull();
    expect(resolveStatusTransition(undefined, "done")).toBeNull();
    expect(resolveStatusTransition(t1, "in_review")).toEqual({
      taskId: "1",
      fromStatus: "todo",
      toStatus: "in_review",
    });

    const original = [t1, t2];
    expect(applyOptimisticTaskStatuses(original, {})).toBe(original);

    const applied = applyOptimisticTaskStatuses(original, {
      "1": { status: "done", seq: 1 },
    });
    expect(applied[0].status).toBe("done");
    expect(applied[1]).toBe(t2);
  });
});

describe("createTaskStatusCommitController", () => {
  it("applies optimistic status immediately, coalesces rapid drags, and persists in order", async () => {
    const calls: Array<{ taskId: string; status: TaskStatus; resolve: () => void; reject: (err: Error) => void }> = [];
    const overrides = new Map<string, OptimisticStatusOverride>();

    const controller = createTaskStatusCommitController({
      persistStatus: (taskId, status) =>
        new Promise<void>((resolve, reject) => {
          calls.push({ taskId, status, resolve, reject });
        }),
      onOverrideChange: (taskId, override) => {
        if (override) overrides.set(taskId, override);
        else overrides.delete(taskId);
      },
    });

    const p1 = controller.commit("t1", "in_progress", "todo");
    expect(overrides.get("t1")?.status).toBe("in_progress");
    expect(calls).toHaveLength(1);
    expect(calls[0].status).toBe("in_progress");

    // Rapid follow-up drags before first persist settles: intermediate "in_review" should be coalesced.
    void controller.commit("t1", "in_review", "in_progress");
    void controller.commit("t1", "done", "in_review");
    expect(overrides.get("t1")?.status).toBe("done");
    expect(calls).toHaveLength(1);

    calls[0].resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toHaveLength(2);
    expect(calls[1].status).toBe("done");
    expect(overrides.get("t1")?.status).toBe("done");

    calls[1].resolve();
    await p1;
    expect(overrides.has("t1")).toBe(false);
  });

  it("persists reverting back to original status while an earlier status update is still in flight", async () => {
    const calls: Array<{ status: TaskStatus; resolve: () => void }> = [];
    const overrides = new Map<string, OptimisticStatusOverride>();

    const controller = createTaskStatusCommitController({
      persistStatus: (_taskId, status) =>
        new Promise<void>((resolve) => {
          calls.push({ status, resolve });
        }),
      onOverrideChange: (taskId, override) => {
        if (override) overrides.set(taskId, override);
        else overrides.delete(taskId);
      },
    });

    const first = controller.commit("t1", "in_progress", "todo");
    void controller.commit("t1", "todo", "in_progress");
    expect(overrides.get("t1")?.status).toBe("todo");

    calls[0].resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(calls.map((c) => c.status)).toEqual(["in_progress", "todo"]);
    calls[1].resolve();
    await first;
    expect(overrides.has("t1")).toBe(false);
  });

  it("rolls back optimistic status when persistence fails and allows retrying the same target", async () => {
    let attempt = 0;
    const overrides = new Map<string, OptimisticStatusOverride>();

    const controller = createTaskStatusCommitController({
      persistStatus: vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error("network error");
        }
      }),
      onOverrideChange: (taskId, override) => {
        if (override) overrides.set(taskId, override);
        else overrides.delete(taskId);
      },
    });

    await controller.commit("t1", "blocked", "todo");
    expect(overrides.has("t1")).toBe(false);

    await controller.commit("t1", "blocked", "todo");
    expect(attempt).toBe(2);
    expect(overrides.has("t1")).toBe(false);
  });
});

describe("TaskBoardPanel rendering", () => {
  it("links a preview conversation once when a task reference is sent and removes it on deletion", async () => {
    const [project] = await invokeCmd("list_projects", {});
    const projectId = project.id;
    const task = await invokeCmd("create_task", { input: { projectId, title: "关联测试" } });
    const { id: sessionId } = await invokeCmd("create_session", {
      input: { projectId, scope: "project", linkedTaskId: task.id },
    });
    const onUpdate = vi.fn();
    const stop = await listenEvent(TAURI_EVENTS.TASK_UPDATED, onUpdate);
    try {
      await invokeCmd("send_session_prompt", { sessionId, text: "@" + task.key });
      expect(onUpdate).not.toHaveBeenCalled();
      for (let i = 0; i < 2; i++) {
        await invokeCmd("send_session_prompt", {
          sessionId,
          text: "检查",
          references: [{ kind: "task", taskId: task.id, title: task.title, key: task.key }],
        });
      }
      expect(onUpdate).toHaveBeenCalledOnce();
      expect(onUpdate.mock.calls[0][0].task.mentionedSessionIds).toEqual([sessionId]);
      await invokeCmd("delete_session", { sessionId });
      const tasks = await invokeCmd("list_tasks", { projectId });
      expect(tasks.find((t) => t.id === task.id)?.mentionedSessionIds).toEqual([]);
    } finally {
      stop();
      await invokeCmd("delete_task", { taskId: task.id });
    }
  });

  it.each(["kanban", "drawer"] as const)(
    "shows each available conversation with all its reasons in the %s detail",
    (variant) => {
      const task = makeTask("t", "todo", {
        sessionIds: ["linked", "both", "edit", "mention"],
        mentionedSessionIds: ["both", "mention", "missing", "elsewhere"],
        updatedSessionIds: ["both", "edit"],
        notes: [
          { id: "n", taskId: "t", author: "agent", sessionId: "notes", content: "记录", createdAt: "2026-01-01" },
        ],
      });
      const session = (id: string, title: string, day = 1): AgentSessionRecord => ({
        id, title,
        projectId: task.projectId,
        scope: "project",
        folderId: null,
        parentSessionId: null,
        linkedTaskId: null,
        model: null,
        thinkingLevel: null,
        approvalMode: "auto",
        status: "idle",
        nodeHost: "local",
        createdAt: "2026-01-01",
        updatedAt: `2026-01-0${day}`,
      });
      const html = renderToStaticMarkup(
        React.createElement(TaskBoardPanel, {
          variant,
          projectId: task.projectId,
          tasks: [task],
          sessions: [
            { ...session("linked", "只绑定"), linkedTaskId: task.id },
            { ...session("elsewhere", "其他项目"), projectId: "other" },
            session("mention", "需求讨论"),
            session("notes", "进展记录"),
            session("edit", "调整优先级", 2),
            session("both", "综合评审", 3),
          ],
          folders: [],
          focusedTaskId: task.id,
          onOpenSession: vi.fn(),
          onSelectTask: vi.fn(),
          onCreateTask: vi.fn(),
          onUpdateTask: vi.fn(),
          onDeleteTask: vi.fn(),
          onLaunchTaskSession: vi.fn(),
        })
      );
      expect(html).toContain("关联对话 (4)");
      expect(html).not.toMatch(/只绑定|其他项目/);
      expect(html.match(/>综合评审</g)).toHaveLength(1);
      expect(html).toContain("进展记录");
      expect(html.indexOf("综合评审")).toBeLessThan(html.indexOf("调整优先级"));
      expect(html.indexOf("调整优先级")).toBeLessThan(html.indexOf("需求讨论"));
      expect(html.match(/>提及</g)).toHaveLength(2);
      expect(html.match(/>更新</g)).toHaveLength(3);
    }
  );

  it.each(["kanban", "drawer"] as const)(
    "offers editing in the %s task detail even without a description",
    (variant) => {
      const task = makeTask("1", "done");
      const html = renderToStaticMarkup(
        React.createElement(TaskBoardPanel, {
          variant,
          projectId: task.projectId,
          tasks: [task],
          folders: [],
          focusedTaskId: task.id,
          onSelectTask: () => {},
          onCreateTask: async () => task,
          onUpdateTask: async () => task,
          onDeleteTask: async () => {},
          onLaunchTaskSession: () => {},
        })
      );

      expect(html).toContain("编辑</button>");
      expect(html).not.toContain("关联对话");
    }
  );

  it("renders all six status drop columns in kanban mode even when no cancelled task exists", () => {
    const tasks = [makeTask("1", "todo"), makeTask("2", "in_progress")];
    const folders = [makeFolder("f1", "web")];

    const html = renderToStaticMarkup(
      React.createElement(TaskBoardPanel, {
        variant: "kanban",
        projectId: "proj-1",
        tasks,
        folders,
        focusedTaskId: null,
        onSelectTask: () => {},
        onCreateTask: async () => tasks[0],
        onUpdateTask: async () => tasks[0],
        onDeleteTask: async () => {},
        onLaunchTaskSession: () => {},
      })
    );

    for (const status of getKanbanColumns()) {
      expect(html).toContain(`data-task-drop-status="${status}"`);
    }
    expect(html).toContain("已取消");
    expect(html).toContain('data-task-card-id="1"');
    expect(html).toContain('data-task-drag-handle="true"');
    // Pointer-based drag avoids HTML5 draggable attribute conflicts in Tauri webviews.
    expect(html).not.toContain('draggable="true"');
  });

  it("renders pointer drag cards and status drop zones in drawer mode", () => {
    const tasks = [makeTask("1", "todo"), makeTask("2", "in_progress")];
    const folders = [makeFolder("f1", "web")];

    const html = renderToStaticMarkup(
      React.createElement(TaskBoardPanel, {
        variant: "drawer",
        projectId: "proj-1",
        tasks,
        folders,
        focusedTaskId: null,
        onSelectTask: () => {},
        onCreateTask: async () => tasks[0],
        onUpdateTask: async () => tasks[0],
        onDeleteTask: async () => {},
        onLaunchTaskSession: () => {},
      })
    );

    expect(html).toContain('data-task-drop-status="in_progress"');
    expect(html).toContain('data-task-drop-status="todo"');
    expect(html).toContain('data-task-card-id="1"');
    expect(html).toContain('data-task-drag-handle="true"');
    expect(html).not.toContain('data-task-status-dock="true"');
  });
});
