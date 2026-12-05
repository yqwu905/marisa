import React, { Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BarChart3,
  Columns3,
  Eye,
  Loader2,
  MessageSquare,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Settings,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import {
  TAURI_EVENTS,
  type NotificationClickedEvent,
  type ProjectFolder,
  type ProjectTask,
  type SidebarProjectMode,
  type ThemeMode,
  type UpdateState,
} from "@marisa/shared";
import { invokeCmd, listenEvent } from "./lib/tauri";
import {
  evaluateNotificationNavigation,
  executeVerifiedNotificationNavigation,
  getNotificationModalBlockCount,
  isNewerNotificationClick,
  shouldRetryFailedNotificationClick,
  subscribeNotificationModalBlock,
} from "./lib/notifications";
import { useMarisaStore } from "./state/useMarisaStore";
import { Sidebar } from "./components/Sidebar";
import { SidebarResizeHandle } from "./components/SidebarResizeHandle";
import { ChatPane } from "./components/ChatPane";
import { TaskBoardPanel } from "./components/TaskBoardPanel";
import { MemoryPanel } from "./components/MemoryPanel";
import { SubagentDetailPanel } from "./components/SubagentDetailPanel";
import { ProjectModal } from "./components/ProjectModal";
import { SettingsView, type SettingsTabId } from "./components/SettingsView";
import { TokenStatsPanel } from "./components/TokenStatsPanel";
import { UpdateBanner } from "./components/UpdateBanner";
import { UpdateModal, type BlockedActiveWorkState } from "./components/UpdateModal";
import { useSidebarWidths } from "./lib/sidebarLayout";
import { collectDescendantSubagents } from "./lib/subagents";
import { readStoredThemeMode, useResolvedTheme } from "./lib/theme";

const LazyFilePreviewTab = React.lazy(() => import("./components/FilePreviewTab"));
const LazyTerminalTab = React.lazy(() => import("./components/TerminalTab"));

type AuxTab =
  | { id: string; kind: "preview"; folder: ProjectFolder }
  | { id: string; kind: "terminal"; folder: ProjectFolder };

type CenterTabId = "chat" | "tasks" | "settings" | "token-stats" | string;

export const App: React.FC = () => {
  const store = useMarisaStore();
  const [rightDrawerOpen, setRightDrawerOpen] = useState(true);
  const [rightTab, setRightTab] = useState<"tasks" | "memory" | "subagent">("tasks");
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const [selectedSubagentId, setSelectedSubagentId] = useState<string | null>(null);

  const [auxTabs, setAuxTabs] = useState<AuxTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<CenterTabId>("chat");
  const [tokenStatsTabOpen, setTokenStatsTabOpen] = useState(false);
  const [settingsTabOpen, setSettingsTabOpen] = useState(false);
  const [settingsSubTab, setSettingsSubTab] = useState<SettingsTabId>("general");
  const [tokenStatsFilterSeed, setTokenStatsFilterSeed] = useState<{
    projectId: string | null;
    nonce: number;
  } | null>(null);

  const [projectModalState, setProjectModalState] = useState<{
    mode: "create" | "edit";
    projectId?: string;
  } | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [dismissedUpdateTag, setDismissedUpdateTag] = useState<string | null>(null);
  const [blockedActiveWork, setBlockedActiveWork] =
    useState<BlockedActiveWorkState | null>(null);
  const [blockedByOtherInstance, setBlockedByOtherInstance] = useState(false);

  const themeMode: ThemeMode = store.settings?.themeMode ?? readStoredThemeMode();
  const sidebarProjectMode: SidebarProjectMode =
    store.settings?.sidebarProjectMode ?? "all";
  const resolvedTheme = useResolvedTheme(themeMode);

  const activeSessionCount = store.sessions.filter(
    (s) =>
      s.status === "running" ||
      s.status === "starting" ||
      s.status === "waiting_approval" ||
      s.status === "waiting_input"
  ).length;
  const activeSessionCountRef = useRef(activeSessionCount);
  activeSessionCountRef.current = activeSessionCount;
  const latestUpdateStateRef = useRef(store.updateState);
  latestUpdateStateRef.current = store.updateState;
  const lastBlockedArtifactRef = useRef<string | null>(null);
  const downloadInstallIntentRef = useRef(0);
  const [pendingNotificationClick, setPendingNotificationClick] =
    useState<NotificationClickedEvent | null>(null);
  const [notificationRetryNonce, setNotificationRetryNonce] = useState(0);
  const [externalModalBlocks, setExternalModalBlocks] = useState(() =>
    getNotificationModalBlockCount()
  );
  const handledNotificationClickIdRef = useRef<number | null>(null);
  const pausedFailedClickRef = useRef<NotificationClickedEvent | null>(null);
  const verifyingNotificationClickRef = useRef<NotificationClickedEvent | null>(
    null
  );
  const sessionRevisionRef = useRef(0);
  const notificationVerifySeqRef = useRef(0);
  const modalBlockingNotification =
    projectModalState !== null || updateModalOpen || externalModalBlocks > 0;
  const notificationNavContextRef = useRef({
    loading: store.loading,
    modalBlocking: modalBlockingNotification,
    projects: store.projects,
    activeProjectId: store.activeProjectId,
    projectDataLoading: store.projectDataLoading,
    sessions: store.sessions,
    sessionsByProject: store.sessionsByProject,
    selectProjectSession: store.selectProjectSession,
    fetchProjectSessions: store.fetchProjectSessions,
  });
  notificationNavContextRef.current = {
    loading: store.loading,
    modalBlocking: modalBlockingNotification,
    projects: store.projects,
    activeProjectId: store.activeProjectId,
    projectDataLoading: store.projectDataLoading,
    sessions: store.sessions,
    sessionsByProject: store.sessionsByProject,
    selectProjectSession: store.selectProjectSession,
    fetchProjectSessions: store.fetchProjectSessions,
  };

  useEffect(() => subscribeNotificationModalBlock(setExternalModalBlocks), []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    const enqueueClick = (evt: NotificationClickedEvent | null) => {
      if (disposed || !evt) return;
      setPendingNotificationClick((prev) => {
        if (
          !isNewerNotificationClick(
            evt,
            handledNotificationClickIdRef.current,
            prev
          )
        ) {
          return prev;
        }
        // Supersede any in-flight verification for an older click immediately so
        // it can never jump after a newer click is deferred or ignored.
        notificationVerifySeqRef.current += 1;
        verifyingNotificationClickRef.current = null;
        pausedFailedClickRef.current = null;
        return evt;
      });
    };

    void listenEvent(TAURI_EVENTS.NOTIFICATION_CLICKED, enqueueClick)
      .then((fn) => {
        if (disposed) {
          fn();
          return;
        }
        unlisten = fn;
        return invokeCmd("get_pending_notification_click", {})
          .then(enqueueClick)
          .catch(() => {});
      })
      .catch(() => {});

    return () => {
      disposed = true;
      verifyingNotificationClickRef.current = null;
      notificationVerifySeqRef.current += 1;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    sessionRevisionRef.current += 1;
    if (pausedFailedClickRef.current) {
      pausedFailedClickRef.current = null;
      setNotificationRetryNonce((n) => n + 1);
    }
  }, [store.sessions, store.sessionsByProject]);

  useEffect(() => {
    if (!pendingNotificationClick) return;
    const click = pendingNotificationClick;
    if (
      verifyingNotificationClickRef.current === click ||
      pausedFailedClickRef.current === click
    ) {
      return;
    }

    const ctx = notificationNavContextRef.current;
    const decision = evaluateNotificationNavigation(click, ctx);
    if (decision.kind === "defer") {
      return;
    }

    const finalizeClick = () => {
      if (click.id !== undefined) {
        handledNotificationClickIdRef.current = Math.max(
          handledNotificationClickIdRef.current ?? 0,
          click.id
        );
        void invokeCmd("ack_notification_click", { id: click.id }).catch(
          () => {}
        );
      }
      setPendingNotificationClick((prev) => (prev === click ? null : prev));
    };

    if (decision.kind === "ignore") {
      notificationVerifySeqRef.current += 1;
      finalizeClick();
      return;
    }

    verifyingNotificationClickRef.current = click;
    const seq = ++notificationVerifySeqRef.current;
    const startSessionRevision = sessionRevisionRef.current;
    void executeVerifiedNotificationNavigation(decision, {
      fetchProjectSessions: (projectId) =>
        notificationNavContextRef.current.fetchProjectSessions(projectId),
      selectProjectSession: (projectId, sessionId) =>
        notificationNavContextRef.current.selectProjectSession(
          projectId,
          sessionId
        ),
      openChatTab: () => setActiveTabId("chat"),
      isCurrentRequest: () => notificationVerifySeqRef.current === seq,
      isModalBlocking: () =>
        notificationNavContextRef.current.modalBlocking ||
        getNotificationModalBlockCount() > 0,
    }).then((outcome) => {
      if (verifyingNotificationClickRef.current === click) {
        verifyingNotificationClickRef.current = null;
      }
      if (outcome === "navigated" || outcome === "ignored") {
        finalizeClick();
      } else if (outcome === "failed") {
        if (
          shouldRetryFailedNotificationClick(
            startSessionRevision,
            sessionRevisionRef.current
          )
        ) {
          setNotificationRetryNonce((n) => n + 1);
        } else {
          // Keep the pending click in both memory and backend (unacked) until
          // session data recovers or the WebView reloads.
          pausedFailedClickRef.current = click;
        }
      } else if (
        outcome === "deferred" &&
        !notificationNavContextRef.current.modalBlocking &&
        getNotificationModalBlockCount() === 0
      ) {
        setNotificationRetryNonce((n) => n + 1);
      }
    });
  }, [
    pendingNotificationClick,
    notificationRetryNonce,
    store.loading,
    modalBlockingNotification,
    store.projects,
  ]);

  useEffect(() => {
    const status = store.updateState?.status;
    const artifactKey = store.updateState?.release
      ? `${store.updateState.release.tagName}:${(
          store.updateState.release.asset?.sha256 ?? ""
        ).toLowerCase()}`
      : null;
    const artifactChanged = artifactKey !== lastBlockedArtifactRef.current;
    lastBlockedArtifactRef.current = artifactKey;
    if (artifactChanged || (status !== "ready" && status !== "verifying")) {
      setBlockedActiveWork(null);
      setBlockedByOtherInstance(false);
    }
  }, [
    store.updateState?.status,
    store.updateState?.release?.tagName,
    store.updateState?.release?.asset?.sha256,
  ]);

  const handleInstallUpdate = async (options?: {
    force?: boolean;
    expectedTag?: string;
    expectedSha256?: string;
  }) => {
    const reqTag = options?.expectedTag ?? store.updateState?.release?.tagName;
    const reqSha256 =
      options?.expectedSha256 ?? store.updateState?.release?.asset?.sha256 ?? null;
    const result = await store.installUpdate({
      force: options?.force ?? false,
      expectedTag: reqTag,
      expectedSha256: reqSha256 ?? undefined,
    });
    const current = latestUpdateStateRef.current;
    const matchesCurrentArtifact =
      Boolean(reqTag) &&
      (current?.status === "ready" || current?.status === "verifying") &&
      current.release?.tagName === reqTag &&
      (current.release?.asset?.sha256 ?? "").toLowerCase() ===
        (reqSha256 ?? "").toLowerCase();
    if (
      !matchesCurrentArtifact &&
      (result.blockedByOtherInstance || result.blockedByActiveWork)
    ) {
      return;
    }
    if (result.blockedByOtherInstance) {
      setBlockedByOtherInstance(true);
      setBlockedActiveWork(null);
      setUpdateModalOpen(true);
      return;
    }
    if (result.blockedByActiveWork && reqTag) {
      setBlockedByOtherInstance(false);
      setBlockedActiveWork({
        count: result.activeWorkCount,
        tagName: reqTag,
        sha256: reqSha256,
      });
      setUpdateModalOpen(true);
      return;
    }
    if (result.started) {
      setBlockedByOtherInstance(false);
      setBlockedActiveWork(null);
    }
  };

  const handleDownloadOnlyUpdate = async () => {
    downloadInstallIntentRef.current += 1;
    setBlockedActiveWork(null);
    setBlockedByOtherInstance(false);
    await store.downloadUpdate();
  };

  const handleCancelUpdateDownload = async () => {
    downloadInstallIntentRef.current += 1;
    setBlockedActiveWork(null);
    setBlockedByOtherInstance(false);
    await store.cancelUpdateDownload();
  };

  const handleDownloadAndInstallUpdate = async () => {
    const targetTag = store.updateState?.release?.tagName;
    const targetSha256 = store.updateState?.release?.asset?.sha256 ?? undefined;
    if (!targetTag || activeSessionCountRef.current > 0) {
      await handleDownloadOnlyUpdate();
      setUpdateModalOpen(true);
      return;
    }
    const intentId = ++downloadInstallIntentRef.current;
    setBlockedActiveWork(null);
    setBlockedByOtherInstance(false);
    const next = await store.downloadUpdate();
    if (
      downloadInstallIntentRef.current === intentId &&
      next &&
      next.status === "ready" &&
      next.sha256Verified &&
      next.release?.tagName === targetTag &&
      (!targetSha256 ||
        next.release?.asset?.sha256?.toLowerCase() === targetSha256.toLowerCase()) &&
      activeSessionCountRef.current === 0
    ) {
      await handleInstallUpdate({
        force: false,
        expectedTag: targetTag,
        expectedSha256: targetSha256,
      });
    }
  };

  const activeProject =
    store.projects.find((p) => p.id === store.activeProjectId) ?? null;
  const activeProjectFolders = useMemo(
    () =>
      activeProject
        ? store.folders.filter((f) => f.projectId === activeProject.id)
        : [],
    [activeProject, store.folders]
  );
  const activeProjectSessions = activeProject
    ? store.sessions.filter((s) => s.projectId === activeProject.id)
    : [];
  const activeProjectTasks = activeProject
    ? store.tasks.filter((t) => t.projectId === activeProject.id)
    : [];
  const activeSession =
    activeProjectSessions.find((s) => s.id === store.activeSessionId) ?? null;
  const activeSessionSubagents = useMemo(
    () => collectDescendantSubagents(activeSession?.id ?? null, store.subagentsByParent),
    [activeSession?.id, store.subagentsByParent]
  );
  const activeFolderMap = useMemo(
    () => new Map(activeProjectFolders.map((f) => [f.id, f])),
    [activeProjectFolders]
  );
  const serverMap = useMemo(
    () => new Map(store.servers.map((s) => [s.id, s])),
    [store.servers]
  );
  const selectedSubagentRun = useMemo(() => {
    if (activeSessionSubagents.length === 0) return null;
    if (selectedSubagentId) {
      const matched = activeSessionSubagents.find(
        (item) => item.run.subSession.id === selectedSubagentId
      );
      if (matched) return matched;
    }
    return activeSessionSubagents[0] ?? null;
  }, [activeSessionSubagents, selectedSubagentId]);

  useEffect(() => {
    setSelectedSubagentId(null);
    setRightTab((curr) => (curr === "subagent" ? "tasks" : curr));
  }, [activeSession?.id]);

  useEffect(() => {
    if (activeSessionSubagents.length === 0) {
      if (rightTab === "subagent") setRightTab("tasks");
      if (selectedSubagentId !== null) setSelectedSubagentId(null);
      return;
    }
    if (
      selectedSubagentId &&
      !activeSessionSubagents.some(
        (item) => item.run.subSession.id === selectedSubagentId
      )
    ) {
      setSelectedSubagentId(activeSessionSubagents[0].run.subSession.id);
    }
  }, [activeSessionSubagents, rightTab, selectedSubagentId]);

  const handleSelectSubagent = (subSessionId: string) => {
    setSelectedSubagentId(subSessionId);
    setRightTab("subagent");
    setRightDrawerOpen(true);
  };

  const recentSessions = useMemo(() => {
    const all = Object.values(store.sessionsByProject).flat();
    const list = (all.length > 0 ? all : store.sessions).filter(
      (s) => s.scope !== "subagent"
    );
    return [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [store.sessions, store.sessionsByProject]);

  const openFilePreview = (folder: ProjectFolder) => {
    const id = `preview-${folder.id}`;
    setAuxTabs((prev) =>
      prev.some((t) => t.id === id) ? prev : [...prev, { id, kind: "preview", folder }]
    );
    setActiveTabId(id);
  };

  const openTerminal = (folder: ProjectFolder) => {
    const id = `term-${folder.id}-${Date.now()}`;
    setAuxTabs((prev) => [...prev, { id, kind: "terminal", folder }]);
    setActiveTabId(id);
  };

  const openTokenStats = (projectId?: string | null) => {
    setTokenStatsFilterSeed((prev) => ({
      projectId: projectId ?? null,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
    setTokenStatsTabOpen(true);
    setActiveTabId("token-stats");
  };

  const closeTokenStatsTab = () => {
    setTokenStatsTabOpen(false);
    if (activeTabId === "token-stats") {
      setActiveTabId("chat");
    }
  };

  const openSettings = (subTab: SettingsTabId = "general") => {
    setSettingsSubTab(subTab);
    setSettingsTabOpen(true);
    setActiveTabId("settings");
  };

  const closeSettingsTab = () => {
    setSettingsTabOpen(false);
    if (activeTabId === "settings") {
      setActiveTabId("chat");
    }
  };

  const closeAuxTab = (tabId: string) => {
    setAuxTabs((prev) => prev.filter((t) => t.id !== tabId));
    if (activeTabId === tabId) {
      setActiveTabId("chat");
    }
  };

  // Sync open file preview / terminal tab metadata when folders are edited
  useEffect(() => {
    const allFolders = Object.values(store.foldersByProject).flat();
    const source = allFolders.length > 0 ? allFolders : store.folders;
    if (source.length === 0) return;
    const byId = new Map(source.map((f) => [f.id, f]));
    setAuxTabs((prev) => {
      let changed = false;
      const next = prev.map((tab) => {
        const latest = byId.get(tab.folder.id);
        if (
          latest &&
          (latest.alias !== tab.folder.alias ||
            latest.path !== tab.folder.path ||
            latest.locationType !== tab.folder.locationType ||
            latest.sshServerId !== tab.folder.sshServerId ||
            latest.updatedAt !== tab.folder.updatedAt)
        ) {
          changed = true;
          return { ...tab, folder: latest };
        }
        return tab;
      });
      return changed ? next : prev;
    });
  }, [store.folders, store.foldersByProject]);

  const handleCreateProjectSession = async (projectId?: string) => {
    const target =
      (projectId ? store.projects.find((p) => p.id === projectId) : activeProject) ??
      null;
    if (!target) return;
    await store.createSession({
      projectId: target.id,
      scope: "project",
      title: `项目协调 · ${new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      })}`,
      model: target.defaultModel,
      approvalMode: target.defaultApprovalMode,
    });
    setActiveTabId("chat");
  };

  const handleCreateFolderSession = async (
    projectId: string,
    folder: ProjectFolder
  ) => {
    const target = store.projects.find((p) => p.id === projectId) ?? activeProject;
    if (!target) return;
    const srv = folder.sshServerId
      ? store.servers.find((s) => s.id === folder.sshServerId)
      : undefined;
    await store.createSession({
      projectId: target.id,
      scope: "folder",
      folderId: folder.id,
      title: `${folder.alias} · ${new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      })}`,
      model: target.defaultModel,
      approvalMode: srv?.defaultApprovalMode ?? target.defaultApprovalMode,
    });
    setActiveTabId("chat");
  };

  const handleLaunchTaskSession = async (
    task: ProjectTask,
    folderId?: string | null
  ) => {
    if (!activeProject) return;
    const folder = folderId ? store.folders.find((f) => f.id === folderId) : null;
    const srv = folder?.sshServerId
      ? store.servers.find((s) => s.id === folder.sshServerId)
      : undefined;
    await store.createSession({
      projectId: activeProject.id,
      scope: folder ? "folder" : "project",
      folderId: folder?.id ?? null,
      linkedTaskId: task.id,
      title: `${task.key}: ${task.title}`,
      model: activeProject.defaultModel,
      approvalMode: srv?.defaultApprovalMode ?? activeProject.defaultApprovalMode,
    });
    setActiveTabId("chat");
  };

  const handleToggleTheme = () => {
    const next: ThemeMode = resolvedTheme === "dark" ? "light" : "dark";
    void store.updateSettings({ themeMode: next });
  };

  const handleToggleSidebarMode = () => {
    const next: SidebarProjectMode =
      sidebarProjectMode === "all" ? "single" : "all";
    void store.updateSettings({ sidebarProjectMode: next });
  };

  const activeAuxTab =
    activeTabId === "chat" ||
    activeTabId === "tasks" ||
    activeTabId === "settings" ||
    activeTabId === "token-stats"
      ? null
      : auxTabs.find((t) => t.id === activeTabId) ?? null;
  const showTokenStats = tokenStatsTabOpen && activeTabId === "token-stats";
  const showSettings = settingsTabOpen && activeTabId === "settings";
  const showTasksBoard = activeTabId === "tasks";
  const showChat = !activeAuxTab && !showTokenStats && !showSettings && !showTasksBoard;
  const showRightDrawer = rightDrawerOpen && Boolean(activeProject) && showChat;
  const sidebarLayout = useSidebarWidths(showRightDrawer);

  const modalProject =
    projectModalState?.mode === "edit"
      ? store.projects.find(
          (p) => p.id === (projectModalState.projectId ?? store.activeProjectId)
        ) ?? activeProject
      : null;

  const activeSessionStats = activeSession
    ? store.sessionStatsBySession[activeSession.id] ?? null
    : null;

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg)] text-[var(--fg)]">
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Sidebar */}
        <Sidebar
          width={sidebarLayout.widths.left}
          projects={store.projects}
          activeProjectId={store.activeProjectId}
          sidebarProjectMode={sidebarProjectMode}
          resolvedTheme={resolvedTheme}
          onToggleSidebarProjectMode={handleToggleSidebarMode}
          onToggleTheme={handleToggleTheme}
          onSelectProject={(id) => {
            store.setActiveProjectId(id);
            setActiveTabId("chat");
            setFocusedTaskId(null);
          }}
          onOpenHome={() => {
            store.setActiveSessionId(null);
            setActiveTabId("chat");
          }}
          onOpenNewProject={() => setProjectModalState({ mode: "create" })}
          onOpenEditProject={(projectId) => {
            if (projectId && projectId !== store.activeProjectId) {
              store.setActiveProjectId(projectId);
            }
            setProjectModalState({ mode: "edit", projectId });
          }}
          onOpenTasksBoard={() => setActiveTabId("tasks")}
          tasksBoardActive={showTasksBoard}
          activeProjectTaskCount={activeProjectTasks.length}
          onOpenTokenStats={() => openTokenStats(null)}
          tokenStatsActive={showTokenStats}
          onOpenSettings={(tab) => openSettings(tab ?? "general")}
          settingsActive={showSettings}
          updateState={store.updateState}
          onOpenUpdates={() => setUpdateModalOpen(true)}
          servers={store.servers}
          folders={activeProjectFolders}
          foldersByProject={store.foldersByProject}
          sessions={activeProjectSessions}
          sessionsByProject={store.sessionsByProject}
          activeSessionId={store.activeSessionId}
          pendingQuestions={store.pendingQuestions}
          pendingApprovals={store.pendingApprovals}
          onSelectSession={(projectId, sessionId) => {
            store.selectProjectSession(projectId, sessionId);
            setActiveTabId("chat");
          }}
          onCreateProjectSession={(projectId) =>
            void handleCreateProjectSession(projectId)
          }
          onCreateFolderSession={(projectId, f) =>
            void handleCreateFolderSession(projectId, f)
          }
          onDeleteSession={(id) => void store.deleteSession(id)}
          onOpenFilePreview={openFilePreview}
          onOpenTerminal={openTerminal}
        />

        <SidebarResizeHandle
          side="left"
          width={sidebarLayout.widths.left}
          minWidth={sidebarLayout.bounds.left.min}
          maxWidth={sidebarLayout.bounds.left.max}
          onResizeStart={sidebarLayout.startResize}
          onResizeDrag={sidebarLayout.dragResize}
          onResizeEnd={sidebarLayout.endResize}
          onStep={sidebarLayout.stepSidebarWidth}
          onSetWidth={sidebarLayout.setSidebarWidth}
          onReset={sidebarLayout.resetSidebarWidth}
        />

        {/* Center Main Column */}
        <main className="flex min-w-0 flex-1 flex-col bg-[var(--bg)]">
          {/* Global Error Toast Banner */}
          {store.error && (
            <div className="flex items-center justify-between gap-2 border-b border-[var(--danger)]/35 bg-[var(--danger-bg)] px-4 py-2 text-[12.5px] text-[var(--danger)]">
              <span className="inline-flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                {store.error}
              </span>
              <button
                type="button"
                onClick={store.clearError}
                className="rounded p-1 hover:bg-black/10"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {/* GitHub Update Notification Banner */}
          {store.updateState && (
            <UpdateBanner
              updateState={store.updateState}
              dismissedTag={dismissedUpdateTag}
              onDismiss={setDismissedUpdateTag}
              onOpenModal={() => setUpdateModalOpen(true)}
              onDownloadAndInstall={() => void handleDownloadAndInstallUpdate()}
              onInstall={() =>
                void handleInstallUpdate({
                  force: false,
                  expectedTag: store.updateState?.release?.tagName,
                  expectedSha256:
                    store.updateState?.release?.asset?.sha256 ?? undefined,
                })
              }
              onCancelDownload={() => void handleCancelUpdateDownload()}
              onOpenReleasePage={() => void store.openUpdateReleasePage()}
            />
          )}

          {/* Orca Flat Top Tab Bar */}
          <div className="flex h-10 shrink-0 items-stretch justify-between border-b border-[var(--border)] bg-[var(--bg-tabbar)]">
            <div className="flex min-w-0 items-stretch overflow-x-auto">
              <button
                type="button"
                onClick={() => setActiveTabId("chat")}
                className={`relative inline-flex max-w-[200px] items-center gap-2 border-r border-[var(--border)] px-3.5 text-[12.5px] transition ${
                  showChat
                    ? "bg-[var(--bg)] font-medium text-[var(--fg)]"
                    : "text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg-2)]"
                }`}
              >
                <MessageSquare className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                <span className="truncate">
                  {activeSession ? activeSession.title : "主界面"}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTabId("tasks")}
                className={`relative inline-flex items-center gap-2 border-r border-[var(--border)] px-3.5 text-[12.5px] transition ${
                  showTasksBoard
                    ? "bg-[var(--bg)] font-medium text-[var(--fg)]"
                    : "text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg-2)]"
                }`}
              >
                <Columns3 className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                <span>任务看板</span>
              </button>

              {settingsTabOpen && (
                <div
                  onClick={() => setActiveTabId("settings")}
                  className={`inline-flex cursor-pointer items-center gap-2 border-r border-[var(--border)] px-3.5 text-[12.5px] transition ${
                    showSettings
                      ? "bg-[var(--bg)] font-medium text-[var(--fg)]"
                      : "text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg-2)]"
                  }`}
                >
                  <Settings className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                  <span>设置</span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeSettingsTab();
                    }}
                    className="rounded p-0.5 text-[var(--fg-4)] hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )}

              {tokenStatsTabOpen && (
                <div
                  onClick={() => setActiveTabId("token-stats")}
                  className={`inline-flex cursor-pointer items-center gap-2 border-r border-[var(--border)] px-3.5 text-[12.5px] transition ${
                    showTokenStats
                      ? "bg-[var(--bg)] font-medium text-[var(--fg)]"
                      : "text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg-2)]"
                  }`}
                >
                  <BarChart3 className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                  <span>Token 统计</span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTokenStatsTab();
                    }}
                    className="rounded p-0.5 text-[var(--fg-4)] hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )}

              {auxTabs.map((tab) => {
                const active = activeTabId === tab.id;
                return (
                  <div
                    key={tab.id}
                    onClick={() => setActiveTabId(tab.id)}
                    className={`inline-flex cursor-pointer items-center gap-2 border-r border-[var(--border)] px-3.5 text-[12.5px] transition ${
                      active
                        ? "bg-[var(--bg)] font-medium text-[var(--fg)]"
                        : "text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg-2)]"
                    }`}
                  >
                    {tab.kind === "preview" ? (
                      <Eye className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                    ) : (
                      <TerminalIcon className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                    )}
                    <span className="font-mono-code text-[12px]">
                      {tab.folder.alias}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        closeAuxTab(tab.id);
                      }}
                      className="rounded p-0.5 text-[var(--fg-4)] hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}

              <button
                type="button"
                onClick={() => {
                  store.setActiveSessionId(null);
                  setActiveTabId("chat");
                }}
                title="新建会话"
                className="inline-flex w-9 shrink-0 items-center justify-center text-[var(--fg-3)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
              >
                <Plus className="h-4 w-4" />
              </button>
            </div>

            <div className="flex shrink-0 items-center gap-1 px-2">
              <button
                type="button"
                onClick={() => {
                  if (!showChat) {
                    setActiveTabId("chat");
                    setRightDrawerOpen(true);
                  } else {
                    setRightDrawerOpen((v) => !v);
                  }
                }}
                data-active={showRightDrawer ? "true" : undefined}
                title="右侧边栏"
                className="orca-icon-btn h-7 w-7"
              >
                {showRightDrawer ? (
                  <PanelRightClose className="h-4 w-4" />
                ) : (
                  <PanelRightOpen className="h-4 w-4" />
                )}
              </button>
            </div>
          </div>

          {/* Active Workspace Body + Optional Right Drawer */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <div className="flex min-h-0 min-w-0 flex-1">
              {/* Chat / Home View */}
              <div className={showChat ? "flex min-h-0 min-w-0 flex-1" : "hidden"}>
                <ChatPane
                  session={activeSession}
                  recentSessions={recentSessions}
                  messages={
                    activeSession
                      ? store.messagesBySession[activeSession.id] ?? []
                      : []
                  }
                  messagesBySession={store.messagesBySession}
                  todosBySession={store.todosBySession}
                  todoCompletedHiddenBySession={store.todoCompletedHiddenBySession}
                  sessionStats={activeSessionStats}
                  sessionStatsBySession={store.sessionStatsBySession}
                  sessionStatsLoading={
                    activeSession
                      ? store.sessionStatsStateBySession[activeSession.id]
                          ?.loading ?? false
                      : false
                  }
                  sessionStatsError={
                    activeSession
                      ? store.sessionStatsStateBySession[activeSession.id]
                          ?.error ?? null
                      : null
                  }
                  liveSpeed={
                    activeSession
                      ? store.liveSpeedBySession[activeSession.id] ?? null
                      : null
                  }
                  liveSpeedBySession={store.liveSpeedBySession}
                  subagentRuns={activeSessionSubagents}
                  selectedSubagentId={
                    showRightDrawer && rightTab === "subagent"
                      ? selectedSubagentRun?.run.subSession.id ?? null
                      : null
                  }
                  pendingQuestions={store.pendingQuestions}
                  pendingApprovals={store.pendingApprovals}
                  folders={activeProjectFolders}
                  servers={store.servers}
                  tasks={activeProjectTasks}
                  models={store.models}
                  modelCatalog={store.modelCatalog}
                  projectModel={activeProject?.defaultModel ?? null}
                  onSendPrompt={store.sendPrompt}
                  onAbort={store.abortSession}
                  onUpdateConfig={store.updateSessionConfig}
                  onRespondQuestion={store.respondQuestion}
                  onRespondApproval={store.respondApproval}
                  onSelectSubagent={handleSelectSubagent}
                  onRetrySessionStats={(sid) =>
                    void store.loadSessionTokenStats(sid)
                  }
                  onCreateQuickProjectSession={() =>
                    void handleCreateProjectSession()
                  }
                  onSelectSession={(projectId, sessionId) => {
                    store.selectProjectSession(projectId, sessionId);
                    setActiveTabId("chat");
                  }}
                  onFocusTask={(taskId) => {
                    setFocusedTaskId(taskId);
                    setRightTab("tasks");
                    setRightDrawerOpen(true);
                  }}
                  onOpenTasksBoard={() => setActiveTabId("tasks")}
                  onOpenSettings={() => openSettings("general")}
                  onOpenGlobalTokenStats={(pid) => openTokenStats(pid)}
                />
              </div>

              {/* Dedicated Full-Page Kanban Tasks View */}
              {showTasksBoard && (
                <div className="flex min-h-0 min-w-0 flex-1">
                  {activeProject ? (
                    <TaskBoardPanel
                      variant="kanban"
                      projectId={activeProject.id}
                      tasks={activeProjectTasks}
                      folders={activeProjectFolders}
                      focusedTaskId={focusedTaskId}
                      onSelectTask={setFocusedTaskId}
                      onCreateTask={store.createTask}
                      onUpdateTask={store.updateTask}
                      onDeleteTask={store.deleteTask}
                      onLaunchTaskSession={(t, fid) =>
                        void handleLaunchTaskSession(t, fid)
                      }
                    />
                  ) : (
                    <div className="flex flex-1 items-center justify-center text-[13px] text-[var(--fg-3)]">
                      请先创建项目
                    </div>
                  )}
                </div>
              )}

              {/* Unified Full-Page Settings View */}
              {showSettings && store.settings && (
                <div className="flex min-h-0 min-w-0 flex-1">
                  <SettingsView
                    activeTab={settingsSubTab}
                    onChangeTab={setSettingsSubTab}
                    settings={store.settings}
                    models={store.models}
                    modelCatalog={store.modelCatalog}
                    builtinModels={store.builtinModels}
                    modelSettings={store.modelSettings}
                    onSaveModels={store.saveModelSettings}
                    onRefreshModels={store.refreshModels}
                    updateState={store.updateState}
                    onSaveSettings={store.updateSettings}
                    onCheckForUpdates={async () => {
                      await store.checkForUpdates(false);
                    }}
                    onOpenUpdateModal={() => setUpdateModalOpen(true)}
                    servers={store.servers}
                    onCreateServer={store.createServer}
                    onUpdateServer={store.updateServer}
                    onDeleteServer={store.deleteServer}
                    onConnectServer={store.connectServer}
                    onDisconnectServer={store.disconnectServer}
                    onDeployServer={store.deployServerAgent}
                    onDiscoverSshConfig={store.discoverSshConfigHosts}
                    onImportSshConfig={store.importSshConfigHosts}
                  />
                </div>
              )}

              {/* Token Stats Tab */}
              {tokenStatsTabOpen && (
                <div className={showTokenStats ? "flex min-h-0 min-w-0 flex-1" : "hidden"}>
                  <TokenStatsPanel
                    visible={showTokenStats}
                    initialProjectFilter={tokenStatsFilterSeed}
                    tokenUsageRevision={store.tokenUsageRevision}
                    onFetchGlobalStats={store.getGlobalTokenStats}
                  />
                </div>
              )}

              {/* Aux File Preview & Terminal Tabs (kept mounted when hidden so PTYs persist) */}
              {auxTabs.map((tab) => {
                const visible = activeTabId === tab.id;
                return (
                  <div
                    key={tab.id}
                    className={visible ? "flex min-h-0 min-w-0 flex-1" : "hidden"}
                  >
                    <Suspense
                      fallback={
                        <div className="flex flex-1 items-center justify-center text-[var(--fg-3)]">
                          <Loader2 className="h-5 w-5 animate-spin" />
                        </div>
                      }
                    >
                      {tab.kind === "preview" ? (
                        <LazyFilePreviewTab folder={tab.folder} />
                      ) : (
                        <LazyTerminalTab folder={tab.folder} />
                      )}
                    </Suspense>
                  </div>
                );
              })}
            </div>

            {/* Right Collapsible Sidebar: Status-Grouped Tasks & Memory */}
            {showRightDrawer && activeProject && (
              <>
                <SidebarResizeHandle
                  side="right"
                  width={sidebarLayout.widths.right}
                  minWidth={sidebarLayout.bounds.right.min}
                  maxWidth={sidebarLayout.bounds.right.max}
                  onResizeStart={sidebarLayout.startResize}
                  onResizeDrag={sidebarLayout.dragResize}
                  onResizeEnd={sidebarLayout.endResize}
                  onStep={sidebarLayout.stepSidebarWidth}
                  onSetWidth={sidebarLayout.setSidebarWidth}
                  onReset={sidebarLayout.resetSidebarWidth}
                />
                <aside
                  style={{ width: sidebarLayout.widths.right }}
                  className="flex h-full min-w-0 shrink-0 flex-col border-l border-[var(--border)] bg-[var(--bg-drawer)]"
                >
                  <div className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--border)] px-2">
                    <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
                      <button
                        type="button"
                        onClick={() => setRightTab("tasks")}
                        className={`shrink-0 whitespace-nowrap rounded-[6px] px-2 py-1 text-[11.5px] font-medium transition ${
                          rightTab === "tasks"
                            ? "bg-[var(--surface-2)] text-[var(--fg)]"
                            : "text-[var(--fg-3)] hover:text-[var(--fg)]"
                        }`}
                      >
                        任务 ({activeProjectTasks.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setRightTab("memory")}
                        className={`shrink-0 whitespace-nowrap rounded-[6px] px-2 py-1 text-[11.5px] font-medium transition ${
                          rightTab === "memory"
                            ? "bg-[var(--surface-2)] text-[var(--fg)]"
                            : "text-[var(--fg-3)] hover:text-[var(--fg)]"
                        }`}
                      >
                        Memory ({store.memoryFiles.length})
                      </button>
                      {activeSessionSubagents.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setRightTab("subagent")}
                          className={`shrink-0 whitespace-nowrap rounded-[6px] px-2 py-1 text-[11.5px] font-medium transition ${
                            rightTab === "subagent"
                              ? "bg-[var(--surface-2)] text-[var(--fg)]"
                              : "text-[var(--fg-3)] hover:text-[var(--fg)]"
                          }`}
                        >
                          子 Agent ({activeSessionSubagents.length})
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="min-h-0 flex-1">
                    {rightTab === "subagent" && selectedSubagentRun ? (
                      <SubagentDetailPanel
                        runs={activeSessionSubagents}
                        selectedRun={selectedSubagentRun}
                        messagesBySession={store.messagesBySession}
                        todosBySession={store.todosBySession}
                        sessionStatsBySession={store.sessionStatsBySession}
                        liveSpeedBySession={store.liveSpeedBySession}
                        pendingQuestions={store.pendingQuestions}
                        pendingApprovals={store.pendingApprovals}
                        folderMap={activeFolderMap}
                        serverMap={serverMap}
                        onSelectSubagent={handleSelectSubagent}
                        onLoadMessages={store.loadSessionMessages}
                        onLoadTodos={store.loadSessionTodos}
                        onLoadTokenStats={store.loadSessionTokenStats}
                        onSendPrompt={store.sendPrompt}
                        onPauseSubagent={store.pauseSubagent}
                        onResumeSubagent={store.resumeSubagent}
                        onRespondQuestion={store.respondQuestion}
                        onRespondApproval={store.respondApproval}
                      />
                    ) : rightTab === "tasks" ? (
                      <TaskBoardPanel
                        variant="drawer"
                        projectId={activeProject.id}
                        tasks={activeProjectTasks}
                        folders={activeProjectFolders}
                        focusedTaskId={focusedTaskId}
                        onSelectTask={setFocusedTaskId}
                        onCreateTask={store.createTask}
                        onUpdateTask={store.updateTask}
                        onDeleteTask={store.deleteTask}
                        onLaunchTaskSession={(t, fid) =>
                          void handleLaunchTaskSession(t, fid)
                        }
                        onOpenFullBoard={() => setActiveTabId("tasks")}
                      />
                    ) : (
                      <MemoryPanel
                        key={activeProject.id}
                        projectId={activeProject.id}
                        files={store.memoryFiles}
                        onReadFile={store.readMemoryFile}
                        onWriteFile={store.writeMemoryFile}
                        onDeleteFile={store.deleteMemoryFile}
                      />
                    )}
                  </div>
                </aside>
              </>
            )}
          </div>
        </main>
      </div>

      {/* Orca Bottom Status Strip */}
      <footer className="font-mono-code flex h-6 shrink-0 items-center justify-between border-t border-[var(--border)] bg-[var(--bg-tabbar)] px-3 text-[11px] text-[var(--fg-3)] select-none">
        <div className="flex min-w-0 items-center gap-3">
          {activeSession ? (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    activeSession.status === "running" ||
                    activeSession.status === "starting"
                      ? "bg-[var(--working)]"
                      : activeSession.status === "error"
                      ? "bg-[var(--danger)]"
                      : "bg-[var(--success)]"
                  }`}
                />
                <span className="truncate">
                  {activeSession.model
                    ? store.modelCatalog.get(activeSession.model)?.name ??
                      activeSession.model.split("/").pop()
                    : "默认模型"}
                </span>
              </span>
              {activeSessionStats && (
                <span>{activeSessionStats.total.totalTokens.toLocaleString()} tok</span>
              )}
            </>
          ) : (
            <span>Marisa</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-3">
          {activeProject && <span>{activeProject.name}</span>}
          <button
            type="button"
            onClick={() => setUpdateModalOpen(true)}
            className="transition hover:text-[var(--fg)]"
          >
            v{store.updateState?.currentVersion ?? "0.2.1"}
          </button>
        </div>
      </footer>

      {/* Project Create / Edit Modal */}
      {projectModalState && (
        <ProjectModal
          key={
            projectModalState.mode === "edit"
              ? `edit-${modalProject?.id ?? "none"}`
              : "create"
          }
          mode={projectModalState.mode}
          project={modalProject}
          projectDataLoading={store.projectDataLoading}
          projectDataError={store.projectDataError}
          onRetryProjectData={
            modalProject
              ? () => store.refreshProjectData(modalProject.id)
              : undefined
          }
          folders={
            modalProject
              ? store.foldersByProject[modalProject.id] ?? activeProjectFolders
              : activeProjectFolders
          }
          sessions={
            modalProject
              ? store.sessionsByProject[modalProject.id] ?? activeProjectSessions
              : activeProjectSessions
          }
          servers={store.servers}
          models={store.models}
          modelCatalog={store.modelCatalog}
          onClose={() => setProjectModalState(null)}
          onCreateProject={store.createProject}
          onUpdateProject={store.updateProject}
          onDeleteProject={async (id) => {
            await store.deleteProject(id);
            setAuxTabs((prev) => {
              const removedIds = new Set(
                prev.filter((t) => t.folder.projectId === id).map((t) => t.id)
              );
              if (removedIds.size === 0) return prev;
              setActiveTabId((curr) => (removedIds.has(curr) ? "chat" : curr));
              return prev.filter((t) => t.folder.projectId !== id);
            });
          }}
          onAddFolder={store.addFolder}
          onUpdateFolder={store.updateFolder}
          onRemoveFolder={async (id) => {
            await store.removeFolder(id);
            setAuxTabs((prev) => {
              const removedIds = new Set(
                prev.filter((t) => t.folder.id === id).map((t) => t.id)
              );
              if (removedIds.size === 0) return prev;
              setActiveTabId((curr) => (removedIds.has(curr) ? "chat" : curr));
              return prev.filter((t) => t.folder.id !== id);
            });
          }}
          onDeleteSession={store.deleteSession}
          onCompleteSshDirectory={store.completeSshDirectory}
        />
      )}

      {/* Software Update Modal */}
      {updateModalOpen && (
        <UpdateModal
          updateState={
            store.updateState ??
            ({
              revision: 0,
              status: "idle",
              currentVersion: "0.2.1",
              repository: "yqwu905/marisa",
              lastCheckedAt: null,
              release: null,
              progress: null,
              downloadedPath: null,
              sha256Verified: false,
              canAutoInstall: false,
              error: null,
            } satisfies UpdateState)
          }
          activeSessionCount={activeSessionCount}
          blockedActiveWork={blockedActiveWork}
          blockedByOtherInstance={blockedByOtherInstance}
          onClose={() => setUpdateModalOpen(false)}
          onCheckForUpdates={async () => {
            await store.checkForUpdates(false);
          }}
          onDownloadOnly={handleDownloadOnlyUpdate}
          onDownloadAndInstall={handleDownloadAndInstallUpdate}
          onCancelDownload={handleCancelUpdateDownload}
          onInstall={handleInstallUpdate}
          onOpenReleasePage={async () => {
            await store.openUpdateReleasePage();
          }}
        />
      )}
    </div>
  );
};

export default App;
