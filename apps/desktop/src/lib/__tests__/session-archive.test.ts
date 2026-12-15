import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  AgentSessionRecord,
  ApprovalRequest,
  AskUserQuestionRequest,
  Project,
  ProjectFolder,
} from "@marisa/shared";
import {
  canArchiveSession,
  collectBusyRootSessionIds,
  collectSidebarArchivedSessions,
  findOwningStandardSessionId,
  isArchivedSession,
  sortArchivedSessions,
} from "../sessionArchive";
import {
  applyProjectSessionsSnapshot,
  beginSessionSnapshot,
  createInFlightEpochGuard,
  createSessionStatusTracker,
  endSessionSnapshot,
  preserveNewerArchiveState,
  reconcileSessionSnapshot,
  recordSessionArchiveEvent,
  shouldApplySessionArchiveResult,
} from "../../state/storeReconcile";
import { invokeCmd } from "../tauri";
import { sessionDisplayStatus, SessionDisplayStatus } from "../sessionActivity";
import { Sidebar } from "../../components/Sidebar";
import { ChatPane } from "../../components/ChatPane";

function makeProject(id: string, name: string): Project {
  return {
    id,
    name,
    description: "",
    defaultModel: null,
    defaultApprovalMode: "smart",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function makeFolder(
  id: string,
  projectId: string,
  alias: string,
  path = `/work/${alias}`
): ProjectFolder {
  return {
    id,
    projectId,
    alias,
    locationType: "local",
    sshServerId: null,
    path,
    description: "",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function makeSession(
  id: string,
  overrides: Partial<AgentSessionRecord> = {}
): AgentSessionRecord {
  return {
    id,
    projectId: "proj-1",
    scope: "project",
    folderId: null,
    parentSessionId: null,
    linkedTaskId: null,
    title: `会话 ${id}`,
    titleSource: "user",
    model: "anthropic/claude-sonnet-4-5",
    thinkingLevel: "medium",
    approvalMode: "smart",
    status: "idle",
    nodeHost: "local",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("session archive helpers", () => {
  it("checks archive eligibility across standard sessions, subtrees, and pending requests", () => {
    const idle = makeSession("s-idle");
    const running = makeSession("s-run", { status: "running" });
    const archived = makeSession("s-arch", {
      archivedAt: "2026-12-07T00:00:00.000Z",
      archiveRevision: 1,
    });
    const sideChat = makeSession("s-side", {
      sessionKind: "side_chat",
      parentSessionId: "s-idle",
    });
    const subagent = makeSession("s-sub", {
      scope: "subagent",
      folderId: "f-1",
      parentSessionId: "s-idle",
    });
    const nestedRunningSub = makeSession("s-sub-2", {
      scope: "subagent",
      folderId: "f-1",
      parentSessionId: "s-sub",
      status: "running",
    });

    expect(isArchivedSession(idle)).toBe(false);
    expect(isArchivedSession(archived)).toBe(true);

    expect(canArchiveSession(idle, [idle, sideChat, subagent])).toBe(true);
    expect(canArchiveSession(running, [running])).toBe(false);
    expect(canArchiveSession(archived, [archived])).toBe(false);
    expect(canArchiveSession(sideChat, [idle, sideChat])).toBe(false);
    expect(canArchiveSession(subagent, [idle, subagent])).toBe(false);

    // Nested active subagent blocks archiving root session
    expect(
      canArchiveSession(idle, [idle, subagent, nestedRunningSub])
    ).toBe(false);

    // Active side chat blocks archiving root session
    const activeSide = makeSession("s-side-run", {
      sessionKind: "side_chat",
      parentSessionId: "s-idle",
      status: "waiting_input",
    });
    expect(canArchiveSession(idle, [idle, activeSide])).toBe(false);

    // Pending approval or question blocks archiving root session
    const approval: Pick<ApprovalRequest, "sessionId" | "rootSessionId"> = {
      sessionId: "s-sub",
      rootSessionId: "s-idle",
    };
    expect(canArchiveSession(idle, [idle, subagent], [approval], [])).toBe(
      false
    );

    const question: Pick<AskUserQuestionRequest, "sessionId" | "rootSessionId"> = {
      sessionId: "s-idle",
      rootSessionId: "s-idle",
    };
    expect(canArchiveSession(idle, [idle], [], [question])).toBe(false);
  });

  it("precomputes busy root session IDs in linear time for sidebar rows", () => {
    const idleA = makeSession("s-a");
    const idleB = makeSession("s-b");
    const idleC = makeSession("s-c");
    const subB1 = makeSession("s-b-sub1", {
      scope: "subagent",
      folderId: "f-1",
      parentSessionId: "s-b",
    });
    const subB2 = makeSession("s-b-sub2", {
      scope: "subagent",
      folderId: "f-1",
      parentSessionId: "s-b-sub1",
      status: "running",
    });
    const sideC = makeSession("s-c-side", {
      sessionKind: "side_chat",
      parentSessionId: "s-c",
      status: "idle",
    });
    const list = [idleA, idleB, idleC, subB1, subB2, sideC];
    const approval = { sessionId: "s-c-side", rootSessionId: "s-c" };

    const busy = collectBusyRootSessionIds(list, [approval], []);
    expect(busy.has("s-a")).toBe(false);
    expect(busy.has("s-b")).toBe(true);
    expect(busy.has("s-c")).toBe(true);

    expect(canArchiveSession(idleA, list, [approval], [], busy)).toBe(true);
    expect(canArchiveSession(idleB, list, [approval], [], busy)).toBe(false);
    expect(canArchiveSession(idleC, list, [approval], [], busy)).toBe(false);
  });

  it("finds owning standard session for side chats and nested subagents", () => {
    const main = makeSession("s-main");
    const side = makeSession("s-side", {
      sessionKind: "side_chat",
      parentSessionId: "s-main",
    });
    const sub1 = makeSession("s-sub-1", {
      scope: "subagent",
      folderId: "f-1",
      parentSessionId: "s-main",
    });
    const sub2 = makeSession("s-sub-2", {
      scope: "subagent",
      folderId: "f-1",
      parentSessionId: "s-sub-1",
    });
    const list = [main, side, sub1, sub2];

    expect(findOwningStandardSessionId("s-main", list)).toBe("s-main");
    expect(findOwningStandardSessionId("s-side", list)).toBe("s-main");
    expect(findOwningStandardSessionId("s-sub-1", list)).toBe("s-main");
    expect(findOwningStandardSessionId("s-sub-2", list)).toBe("s-main");
  });

  it("collects and sorts archived sessions by sidebar mode and search query", () => {
    const p1 = makeProject("proj-1", "Marisa");
    const p2 = makeProject("proj-2", "Infra");
    const f1 = makeFolder("f-1", "proj-1", "desktop");
    const f2 = makeFolder("f-2", "proj-2", "cluster");

    const sActive = makeSession("s-active", { projectId: "proj-1" });
    const sArchOld = makeSession("s-arch-old", {
      projectId: "proj-1",
      scope: "folder",
      folderId: "f-1",
      title: "旧构建修复",
      archivedAt: "2026-12-05T10:00:00.000Z",
    });
    const sArchNew = makeSession("s-arch-new", {
      projectId: "proj-2",
      scope: "folder",
      folderId: "f-2",
      title: "K8s 扩容排查",
      archivedAt: "2026-12-07T12:00:00.000Z",
    });
    const sArchSide = makeSession("s-arch-side", {
      projectId: "proj-1",
      sessionKind: "side_chat",
      parentSessionId: "s-arch-old",
      archivedAt: "2026-12-07T13:00:00.000Z",
    });

    const allItems = collectSidebarArchivedSessions({
      projects: [p1, p2],
      activeProjectId: "proj-1",
      sidebarProjectMode: "all",
      folders: [f1],
      foldersByProject: { "proj-1": [f1], "proj-2": [f2] },
      sessions: [sActive, sArchOld, sArchSide],
      sessionsByProject: {
        "proj-1": [sActive, sArchOld, sArchSide],
        "proj-2": [sArchNew],
      },
    });
    expect(allItems.map((i) => i.session.id)).toEqual([
      "s-arch-new",
      "s-arch-old",
    ]);

    const singleItems = collectSidebarArchivedSessions({
      projects: [p1, p2],
      activeProjectId: "proj-1",
      sidebarProjectMode: "single",
      folders: [f1],
      foldersByProject: { "proj-1": [f1], "proj-2": [f2] },
      sessions: [sActive, sArchOld, sArchSide],
      sessionsByProject: {
        "proj-1": [sActive, sArchOld, sArchSide],
        "proj-2": [sArchNew],
      },
    });
    expect(singleItems.map((i) => i.session.id)).toEqual(["s-arch-old"]);

    const queried = collectSidebarArchivedSessions({
      projects: [p1, p2],
      activeProjectId: "proj-1",
      sidebarProjectMode: "all",
      folders: [f1],
      foldersByProject: { "proj-1": [f1], "proj-2": [f2] },
      sessions: [sActive, sArchOld],
      sessionsByProject: {
        "proj-1": [sActive, sArchOld],
        "proj-2": [sArchNew],
      },
      query: "cluster",
    });
    expect(queried.map((i) => i.session.id)).toEqual(["s-arch-new"]);

    expect(sortArchivedSessions([sArchOld, sArchNew]).map((s) => s.id)).toEqual(
      ["s-arch-new", "s-arch-old"]
    );
  });
});

describe("archive snapshot reconciliation with server archiveRevision", () => {
  it("preserves newer live archive revision over stale in-flight snapshots", () => {
    const tracker = createSessionStatusTracker();
    const snap = beginSessionSnapshot(tracker);

    const liveArchived = makeSession("sess-1", {
      archivedAt: "2026-12-08T01:00:00.000Z",
      archiveRevision: 1,
    });
    recordSessionArchiveEvent(tracker, "sess-1", 1, liveArchived.archivedAt);
    const staleUnarchived = [
      makeSession("sess-1", { archivedAt: null, archiveRevision: 0 }),
    ];

    const mergedArchive = reconcileSessionSnapshot(
      tracker,
      [liveArchived],
      staleUnarchived,
      "proj-1",
      snap.startSeq
    );
    endSessionSnapshot(tracker, snap.token);
    expect(mergedArchive[0]?.archivedAt).toBe("2026-12-08T01:00:00.000Z");
    expect(mergedArchive[0]?.archiveRevision).toBe(1);

    const snap2 = beginSessionSnapshot(tracker);
    const liveUnarchived = makeSession("sess-1", {
      archivedAt: null,
      archiveRevision: 2,
    });
    recordSessionArchiveEvent(tracker, "sess-1", 2, null);
    const staleArchived = [
      makeSession("sess-1", {
        archivedAt: "2026-12-08T01:00:00.000Z",
        archiveRevision: 1,
      }),
    ];

    const mergedUnarchive = reconcileSessionSnapshot(
      tracker,
      [liveUnarchived],
      staleArchived,
      "proj-1",
      snap2.startSeq
    );
    endSessionSnapshot(tracker, snap2.token);
    expect(mergedUnarchive[0]?.archivedAt).toBeNull();
    expect(mergedUnarchive[0]?.archiveRevision).toBe(2);
  });

  it("preserves newer tracked archive revision against stale snapshots before React commits and against late promote responses", () => {
    const tracker = createSessionStatusTracker();
    const guard = createInFlightEpochGuard();

    // Command records rev 2 (unarchived) before React commits currentSessions (still at rev 0)
    recordSessionArchiveEvent(tracker, "sess-1", 2, null);

    const epoch = guard.begin("proj-1", false);
    const snap = beginSessionSnapshot(tracker);
    const staleSnapshot = [
      makeSession("sess-1", {
        archivedAt: "2026-12-08T01:00:00.000Z",
        archiveRevision: 1,
      }),
    ];
    const applied = applyProjectSessionsSnapshot({
      guard,
      tracker,
      projectId: "proj-1",
      sessionEpoch: epoch,
      startSeq: snap.startSeq,
      incoming: staleSnapshot,
      currentSessions: [makeSession("sess-1")],
      activeProjectId: "proj-1",
      activeSessionId: "sess-1",
    });
    endSessionSnapshot(tracker, snap.token);
    guard.end("proj-1");

    expect(applied.applied).toBe(true);
    expect(applied.sessions[0]?.archivedAt).toBeNull();
    expect(applied.sessions[0]?.archiveRevision).toBe(2);

    // Late promote_side_chat response (rev 0) must not overwrite newer archived state (rev 3)
    const archivedRev3 = makeSession("sess-promoted", {
      archivedAt: "2026-12-08T03:00:00.000Z",
      archiveRevision: 3,
    });
    recordSessionArchiveEvent(
      tracker,
      archivedRev3.id,
      archivedRev3.archiveRevision,
      archivedRev3.archivedAt
    );
    const latePromoteResponse = makeSession("sess-promoted", {
      sessionKind: "standard",
      parentSessionId: null,
    });
    const preservedWithLive = preserveNewerArchiveState(
      tracker,
      latePromoteResponse,
      archivedRev3
    );
    expect(preservedWithLive.archivedAt).toBe("2026-12-08T03:00:00.000Z");
    expect(preservedWithLive.archiveRevision).toBe(3);

    const preservedFromTrackerOnly = preserveNewerArchiveState(
      tracker,
      latePromoteResponse
    );
    expect(preservedFromTrackerOnly.archivedAt).toBe(
      "2026-12-08T03:00:00.000Z"
    );
    expect(preservedFromTrackerOnly.archiveRevision).toBe(3);
  });

  it("rejects a late archive command response after a newer snapshot has already arrived", () => {
    const tracker = createSessionStatusTracker();
    const guard = createInFlightEpochGuard();

    // Client B unarchived to rev 2; Client A receives snapshot first via STATE_CHANGED
    const epoch = guard.begin("proj-1", false);
    const snap = beginSessionSnapshot(tracker);
    const newerSnapshotRecord = makeSession("sess-1", {
      archivedAt: null,
      archiveRevision: 2,
    });
    const applied = applyProjectSessionsSnapshot({
      guard,
      tracker,
      projectId: "proj-1",
      sessionEpoch: epoch,
      startSeq: snap.startSeq,
      incoming: [newerSnapshotRecord],
      currentSessions: [makeSession("sess-1")],
      activeProjectId: "proj-1",
      activeSessionId: "sess-1",
    });
    endSessionSnapshot(tracker, snap.token);
    guard.end("proj-1");
    expect(applied.applied).toBe(true);
    expect(applied.sessions[0]?.archiveRevision).toBe(2);

    // Now Client A's delayed rev 1 archive response arrives — must be rejected!
    const lateArchiveResponse = makeSession("sess-1", {
      archivedAt: "2026-12-08T01:00:00.000Z",
      archiveRevision: 1,
    });
    expect(
      shouldApplySessionArchiveResult(
        tracker,
        lateArchiveResponse,
        applied.sessions[0]
      )
    ).toBe(false);

    // Same-revision or newer response is accepted
    const sameRevResponse = makeSession("sess-1", {
      archivedAt: null,
      archiveRevision: 2,
    });
    expect(
      shouldApplySessionArchiveResult(
        tracker,
        sameRevResponse,
        applied.sessions[0]
      )
    ).toBe(true);

    const newerRevResponse = makeSession("sess-1", {
      archivedAt: "2026-12-08T02:00:00.000Z",
      archiveRevision: 3,
    });
    expect(
      shouldApplySessionArchiveResult(
        tracker,
        newerRevResponse,
        applied.sessions[0]
      )
    ).toBe(true);
  });
});

describe("session archive mock IPC contract", () => {
  it("supports archive, unarchive, revision monotonicity, validation guards, fork, and auto-unarchive", async () => {
    const projects = await invokeCmd("list_projects", {});
    const projectId = projects[0]!.id;

    const created = await invokeCmd("create_session", {
      input: { projectId, scope: "project", title: "归档测试会话" },
    });
    expect(isArchivedSession(created)).toBe(false);
    expect(created.archiveRevision).toBeUndefined();

    const archived = await invokeCmd("set_session_archived", {
      sessionId: created.id,
      archived: true,
    });
    expect(archived.archivedAt).toBeTruthy();
    expect(archived.archiveRevision).toBe(1);

    // Idempotent archive preserves timestamp and archiveRevision
    const archivedAgain = await invokeCmd("set_session_archived", {
      sessionId: created.id,
      archived: true,
    });
    expect(archivedAgain.archivedAt).toBe(archived.archivedAt);
    expect(archivedAgain.archiveRevision).toBe(1);

    // Invalid inputs on send_session_prompt must NOT unarchive
    await expect(
      invokeCmd("send_session_prompt", {
        sessionId: created.id,
        text: "   \n\t  ",
      })
    ).rejects.toThrow("prompt is empty");
    await expect(
      invokeCmd("send_session_prompt", {
        sessionId: created.id,
        text: "hello",
        streamingBehavior: "invalid" as unknown as "steer",
      })
    ).rejects.toThrow("invalid streaming behavior");

    const stillArchived = (
      await invokeCmd("list_sessions", { projectId })
    ).find((s) => s.id === created.id);
    expect(stillArchived?.archivedAt).toBe(archived.archivedAt);
    expect(stillArchived?.archiveRevision).toBe(1);

    // Non-subagent resume_subagent (with blank or valid prompt) must reject and NOT unarchive
    await expect(
      invokeCmd("resume_subagent", { sessionId: created.id, prompt: "   " })
    ).rejects.toThrow("session is not a subagent");
    await expect(
      invokeCmd("resume_subagent", {
        sessionId: created.id,
        prompt: "continue working",
      })
    ).rejects.toThrow("session is not a subagent");
    await expect(
      invokeCmd("pause_subagent", { sessionId: created.id })
    ).rejects.toThrow("session is not a subagent");
    const stillArchivedAfterResumeErr = (
      await invokeCmd("list_sessions", { projectId })
    ).find((s) => s.id === created.id);
    expect(stillArchivedAfterResumeErr?.archivedAt).toBe(archived.archivedAt);
    expect(stillArchivedAfterResumeErr?.archiveRevision).toBe(1);

    // Side chat cannot be archived directly
    const side = await invokeCmd("create_side_chat", {
      input: { parentSessionId: created.id, title: "Side" },
    });
    await expect(
      invokeCmd("set_session_archived", { sessionId: side.id, archived: true })
    ).rejects.toThrow("仅支持归档普通会话");

    // Sending valid prompt to side chat auto-unarchives parent main session and bumps revision
    await invokeCmd("send_session_prompt", {
      sessionId: side.id,
      text: "追问一下",
      expectedSessionKind: "side_chat",
      expectedParentSessionId: created.id,
    });
    const afterSidePrompt = (
      await invokeCmd("list_sessions", { projectId })
    ).find((s) => s.id === created.id);
    expect(isArchivedSession(afterSidePrompt)).toBe(false);
    expect(afterSidePrompt?.archiveRevision).toBe(2);

    // Send a main prompt, archive again, then fork from the archived session
    await invokeCmd("send_session_prompt", {
      sessionId: created.id,
      text: "记录一条对话",
    });
    const msgs = await invokeCmd("get_session_messages", {
      sessionId: created.id,
    });
    const assistantMsg = msgs.find((m) => m.role === "assistant")!;
    const reArchived = await invokeCmd("set_session_archived", {
      sessionId: created.id,
      archived: true,
    });
    expect(isArchivedSession(reArchived)).toBe(true);
    expect(reArchived.archiveRevision).toBe(3);

    const forked = await invokeCmd("fork_session", {
      input: { sourceSessionId: created.id, messageId: assistantMsg.id },
    });
    expect(isArchivedSession(forked)).toBe(false);
    expect(forked.archiveRevision).toBeUndefined();

    // Explicit unarchive increments revision to 4
    const restored = await invokeCmd("set_session_archived", {
      sessionId: created.id,
      archived: false,
    });
    expect(isArchivedSession(restored)).toBe(false);
    expect(restored.archiveRevision).toBe(4);

    await invokeCmd("delete_session", { sessionId: forked.id });
    await invokeCmd("delete_session", { sessionId: created.id });
  });
});

describe("session archive UI rendering", () => {
  const project = makeProject("proj-1", "Marisa");
  const otherProject = makeProject("proj-2", "Other");
  const folder = makeFolder("f-1", project.id, "desktop");
  const idle = makeSession("s-idle", { title: "已读空闲会话" });
  const running = makeSession("s-running", { title: "运行会话", status: "running" });
  const unread = makeSession("s-unread", {
    title: "未读回复会话",
    scope: "folder",
    folderId: folder.id,
  });
  const coordinating = makeSession("s-coordinating", { title: "协调子任务会话" });
  const child = makeSession("s-child", {
    title: "运行中的子任务会话",
    scope: "subagent",
    parentSessionId: coordinating.id,
    status: "running",
  });
  const archived = makeSession("s-archived", {
    title: "历史归档会话",
    archivedAt: "2026-12-08T00:00:00.000Z",
  });
  const otherArchived = makeSession("s-other-archived", {
    title: "其他项目历史会话",
    projectId: otherProject.id,
    archivedAt: "2026-12-08T00:00:00.000Z",
  });
  const sessions = [idle, running, unread, coordinating, child, archived];
  const props: Omit<React.ComponentProps<typeof Sidebar>, "sessionFilter"> = {
    onSearchResult: () => {},
    projects: [project, otherProject],
    activeProjectId: project.id,
    sidebarProjectMode: "single",
    resolvedTheme: "dark",
    onToggleSidebarProjectMode: () => {},
    onToggleTheme: () => {},
    onSelectProject: () => {},
    onOpenHome: () => {},
    onOpenNewProject: () => {},
    onOpenEditProject: () => {},
    onOpenTasksBoard: () => {},
    tasksBoardActive: false,
    activeProjectTaskCount: 0,
    onOpenTokenStats: () => {},
    tokenStatsActive: false,
    onOpenSettings: () => {},
    settingsActive: false,
    updateState: null,
    onOpenUpdates: () => {},
    servers: [],
    folders: [folder],
    foldersByProject: { [project.id]: [folder] },
    sessions,
    sessionsByProject: { [project.id]: sessions, [otherProject.id]: [otherArchived] },
    activeSessionId: idle.id,
    unreadSessionIds: new Set([unread.id, archived.id]),
    onSessionFilterChange: () => {},
    pendingQuestions: [],
    pendingApprovals: [],
    onSelectSession: () => {},
    onCreateProjectSession: () => {},
    onCreateFolderSession: () => {},
    onRenameSession: () => {},
    onSetSessionArchived: () => {},
    onDeleteSession: () => {},
    onOpenFilePreview: () => {},
    onOpenTerminal: () => {},
  };

  it("shows only the selected session group and respects the project scope", () => {
    const all = renderToStaticMarkup(React.createElement(Sidebar, {
      ...props, sessionFilter: "all",
    }));
    expect(all).toContain('aria-label="会话筛选"');
    expect(all).toMatch(/aria-pressed="true"[^>]*>所有<\/button>/);
    expect(all).toContain(idle.title);
    expect(all).toContain(running.title);
    expect(all).toContain(unread.title);
    expect(all).not.toContain(archived.title);
    expect(all).not.toContain(child.title);

    const active = renderToStaticMarkup(React.createElement(Sidebar, {
      ...props, sessionFilter: "active",
    }));
    expect(active).toMatch(/aria-pressed="true"[^>]*>活跃<\/button>/);
    expect(active).toContain(running.title);
    expect(active).toContain(unread.title);
    expect(active).toContain(coordinating.title);
    expect(active).toContain('aria-label="未读"');
    expect(active).not.toContain(idle.title);
    expect(active).not.toContain(archived.title);
    expect(active).not.toContain(child.title);

    const archive = renderToStaticMarkup(React.createElement(Sidebar, {
      ...props, sessionFilter: "archived",
    }));
    expect(archive).toMatch(/aria-pressed="true"[^>]*>归档<\/button>/);
    expect(archive).toContain(archived.title);
    expect(archive).toContain('aria-label="取消归档"');
    expect(archive).not.toContain(otherArchived.title);
    expect(archive).not.toContain(idle.title);
    expect(archive).not.toContain(running.title);
    expect(archive).not.toContain(unread.title);

    const allProjectArchives = renderToStaticMarkup(React.createElement(Sidebar, {
      ...props, sidebarProjectMode: "all", sessionFilter: "archived",
    }));
    expect(allProjectArchives).toContain(archived.title);
    expect(allProjectArchives).toContain(otherArchived.title);
  });

  it("restores project and folder disclosure independently in both project modes", () => {
    const getItem = vi.fn();
    vi.stubGlobal("localStorage", { getItem });
    try {
      for (const sidebarProjectMode of ["single", "all"] as const) {
        const render = () => renderToStaticMarkup(React.createElement(Sidebar, {
          ...props, sidebarProjectMode, sessionFilter: "all",
        }));
        getItem.mockReturnValue(JSON.stringify([`folder:${folder.id}`]));
        const folderCollapsed = render();
        expect(folderCollapsed).toContain('aria-expanded="false" aria-label="展开目录 desktop"');
        expect(folderCollapsed).not.toContain(unread.title);
        expect(folderCollapsed).toContain(idle.title);

        getItem.mockReturnValue(JSON.stringify([`project:${project.id}`]));
        const projectCollapsed = render();
        expect(projectCollapsed).toContain('aria-expanded="false" aria-label="展开项目 Marisa"');
        expect(projectCollapsed).not.toContain(folder.alias);
        expect(projectCollapsed).not.toContain(idle.title);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  const folderButton = (html: string, alias: string) =>
    html.split(`aria-label="折叠目录 ${alias}"`)[1].split("</button>")[0];
  const remote = { ...folder, locationType: "ssh" as const, sshServerId: "server-a" };
  const remoteSession = { ...unread, nodeHost: remote.sshServerId };

  it("only spins the executing folder when two folders share an SSH server", () => {
    const sibling = { ...remote, id: "f-2", alias: "other-dir" };
    const other = { ...remoteSession, id: "other", folderId: sibling.id };
    const main: AgentSessionRecord = { ...remoteSession, status: "running" };
    const side: AgentSessionRecord = {
      ...remoteSession, id: "side", sessionKind: "side_chat",
      parentSessionId: main.id, status: "starting",
    };
    const render = (current: AgentSessionRecord[]) => renderToStaticMarkup(React.createElement(Sidebar, {
      ...props, sessionFilter: "all", folders: [remote, sibling], sessions: [...current, other],
      sessionsByProject: {},
    }));
    for (const current of [[main], [remoteSession, side]]) {
      const html = render(current);
      expect(folderButton(html, remote.alias)).toContain('aria-label="Agent 运行中"');
      expect(folderButton(html, sibling.alias)).not.toContain("animate-spin");
      expect(html).toContain('aria-label="服务器上有运行中的 Agent"');
    }
    const waiting = render([
      { ...main, status: "waiting_input" }, { ...side, status: "waiting_approval" },
    ]);
    expect(waiting).not.toContain('aria-label="Agent 运行中"');
    expect(waiting).not.toContain('aria-label="服务器上有运行中的 Agent"');
    const archivedOnly = render([{ ...main, archivedAt: archived.archivedAt }]);
    expect(folderButton(archivedOnly, remote.alias)).not.toContain("animate-spin");
  });

  it("keeps activity in a different project on the same server in the SSH footer", () => {
    const worker = makeSession("worker", {
      projectId: otherProject.id, folderId: "f-2", scope: "subagent",
      status: "running", nodeHost: remote.sshServerId,
    });
    const html = renderToStaticMarkup(React.createElement(Sidebar, {
      ...props, sessionFilter: "all", folders: [remote], sessions: [remoteSession],
      sessionsByProject: { [otherProject.id]: [worker] },
    }));
    expect(folderButton(html, remote.alias)).not.toContain("animate-spin");
    expect(html).toContain('aria-label="服务器上有运行中的 Agent"');
  });

  it("attributes a delegated task to its execution folder even when its parent shows activity", () => {
    const target = makeFolder("f-2", project.id, "target");
    const worker = { ...child, folderId: target.id, parentSessionId: unread.id };
    const current = [unread, worker];
    const html = renderToStaticMarkup(React.createElement(
      SessionDisplayStatus.Provider, { value: sessionDisplayStatus(current) },
      React.createElement(Sidebar, {
        ...props, sessionFilter: "all", folders: [folder, target], sessions: current,
        sessionsByProject: {},
      })
    ));
    expect(folderButton(html, folder.alias)).not.toContain("animate-spin");
    expect(folderButton(html, target.alias)).toContain('aria-label="Agent 运行中"');
    expect(html).not.toContain('aria-label="服务器上有运行中的 Agent"');
  });

  it("renders 已归档 badge and disables the archive button specifically while running", () => {
    const archived = makeSession("s-archived", {
      title: "历史复盘",
      archivedAt: "2026-12-08T00:00:00.000Z",
      archiveRevision: 1,
    });
    const baseProps: React.ComponentProps<typeof ChatPane> = {
      session: archived,
      projectSessions: [archived],
      onChangeDraft: () => {},
      onRestoreDraft: () => {},
      recentSessions: [],
      messages: [],
      messagesBySession: {},
      todosBySession: {},
      todoCompletedHiddenBySession: {},
      sessionStats: null,
      sessionStatsBySession: {},
      sessionStatsLoading: false,
      sessionStatsError: null,
      liveSpeed: null,
      liveSpeedBySession: {},
      subagentRuns: [],
      selectedSubagentId: null,
      pendingQuestions: [],
      pendingApprovals: [],
      folders: [],
      servers: [],
      tasks: [],
      models: [],
      modelCatalog: new Map(),
      projectModel: null,
      onSendPrompt: async () => {},
      onAbort: async () => {},
      onUpdateConfig: async () => {},
      onRespondQuestion: async () => {},
      onRespondApproval: async () => {},
      onSelectSubagent: () => {},
      onRetrySessionStats: () => {},
      onCreateQuickProjectSession: () => {},
      onSelectSession: () => {},
      onFocusTask: () => {},
      onOpenTasksBoard: () => {},
      onOpenSettings: () => {},
      onOpenGlobalTokenStats: () => {},
      onSetSessionArchived: () => {},
    };

    const archivedHtml = renderToStaticMarkup(
      React.createElement(ChatPane, baseProps)
    );
    expect(archivedHtml).toContain("已归档");
    expect(archivedHtml).toContain("取消归档");

    const activeRunning = makeSession("s-run", {
      title: "运行中任务",
      status: "running",
    });
    const runningHtml = renderToStaticMarkup(
      React.createElement(ChatPane, {
        ...baseProps,
        session: activeRunning,
        projectSessions: [activeRunning],
      })
    );
    const archiveButtonTag = runningHtml.match(
      /<button[^>]*aria-label="归档会话"[^>]*>/
    )?.[0];
    expect(archiveButtonTag).toBeDefined();
    expect(archiveButtonTag).toMatch(/\sdisabled(?:=""|\s|>)/);

    const activeIdle = makeSession("s-idle", {
      title: "空闲任务",
      status: "idle",
    });
    const idleHtml = renderToStaticMarkup(
      React.createElement(ChatPane, {
        ...baseProps,
        session: activeIdle,
        projectSessions: [activeIdle],
      })
    );
    const idleArchiveButtonTag = idleHtml.match(
      /<button[^>]*aria-label="归档会话"[^>]*>/
    )?.[0];
    expect(idleArchiveButtonTag).toBeDefined();
    expect(idleArchiveButtonTag).not.toMatch(/\sdisabled(?:=""|\s|>)/);
  });
});
