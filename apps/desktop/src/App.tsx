import React, { Suspense, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  BarChart3,
  BookOpen,
  CheckSquare,
  Eye,
  Loader2,
  MessageSquare,
  PanelRightClose,
  PanelRightOpen,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import type { ProjectFolder, ProjectTask, UpdateState } from "@marisa/shared";
import { useMarisaStore } from "./state/useMarisaStore";
import { Sidebar } from "./components/Sidebar";
import { ChatPane } from "./components/ChatPane";
import { TaskBoardPanel } from "./components/TaskBoardPanel";
import { MemoryPanel } from "./components/MemoryPanel";
import { ServerManagerModal } from "./components/ServerManagerModal";
import { ProjectModal } from "./components/ProjectModal";
import { SettingsModal } from "./components/SettingsModal";
import { TokenStatsPanel } from "./components/TokenStatsPanel";
import { UpdateBanner } from "./components/UpdateBanner";
import { UpdateModal, type BlockedActiveWorkState } from "./components/UpdateModal";

// Lazy-loaded auxiliary panels: 0 MB memory when closed
const LazyFilePreviewTab = React.lazy(() => import("./components/FilePreviewTab"));
const LazyTerminalTab = React.lazy(() => import("./components/TerminalTab"));

type AuxTab =
  | { id: string; kind: "preview"; folder: ProjectFolder }
  | { id: string; kind: "terminal"; folder: ProjectFolder };

export const App: React.FC = () => {
  const store = useMarisaStore();
  const [rightDrawerOpen, setRightDrawerOpen] = useState(true);
  const [rightTab, setRightTab] = useState<"tasks" | "memory">("tasks");
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);

  const [auxTabs, setAuxTabs] = useState<AuxTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<"chat" | "token-stats" | string>("chat");
  const [tokenStatsTabOpen, setTokenStatsTabOpen] = useState(false);
  const [tokenStatsFilterSeed, setTokenStatsFilterSeed] = useState<{
    projectId: string | null;
    nonce: number;
  } | null>(null);

  const [serverModalOpen, setServerModalOpen] = useState(false);
  const [projectModalMode, setProjectModalMode] = useState<"create" | "edit" | null>(
    null
  );
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [dismissedUpdateTag, setDismissedUpdateTag] = useState<string | null>(null);
  const [blockedActiveWork, setBlockedActiveWork] =
    useState<BlockedActiveWorkState | null>(null);
  const [blockedByOtherInstance, setBlockedByOtherInstance] = useState(false);

  const activeSessionCount = store.sessions.filter(
    (s) =>
      s.status === "running" ||
      s.status === "starting" ||
      s.status === "waiting_approval"
  ).length;
  const activeSessionCountRef = useRef(activeSessionCount);
  activeSessionCountRef.current = activeSessionCount;
  const latestUpdateStateRef = useRef(store.updateState);
  latestUpdateStateRef.current = store.updateState;
  const lastBlockedArtifactRef = useRef<string | null>(null);
  const downloadInstallIntentRef = useRef(0);

  useEffect(() => {
    const status = store.updateState?.status;
    const artifactKey = store.updateState?.release
      ? `${store.updateState.release.tagName}:${(store.updateState.release.asset?.sha256 ?? "").toLowerCase()}`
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
    if (!matchesCurrentArtifact && (result.blockedByOtherInstance || result.blockedByActiveWork)) {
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
  const activeProjectFolders = activeProject
    ? store.folders.filter((f) => f.projectId === activeProject.id)
    : [];
  const activeProjectSessions = activeProject
    ? store.sessions.filter((s) => s.projectId === activeProject.id)
    : [];
  const activeProjectTasks = activeProject
    ? store.tasks.filter((t) => t.projectId === activeProject.id)
    : [];
  const activeSession =
    activeProjectSessions.find((s) => s.id === store.activeSessionId) ?? null;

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

  const closeAuxTab = (tabId: string) => {
    setAuxTabs((prev) => prev.filter((t) => t.id !== tabId));
    if (activeTabId === tabId) {
      setActiveTabId("chat");
    }
  };

  // Keep open file preview / terminal tab metadata synced when folders are edited
  useEffect(() => {
    if (store.folders.length === 0) return;
    const byId = new Map(store.folders.map((f) => [f.id, f]));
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
  }, [store.folders]);

  const handleCreateProjectSession = async () => {
    if (!activeProject) return;
    await store.createSession({
      projectId: activeProject.id,
      scope: "project",
      title: `项目协调 · ${new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      })}`,
      model: activeProject.defaultModel,
      approvalMode: activeProject.defaultApprovalMode,
    });
    setActiveTabId("chat");
  };

  const handleCreateFolderSession = async (folder: ProjectFolder) => {
    if (!activeProject) return;
    const srv = folder.sshServerId
      ? store.servers.find((s) => s.id === folder.sshServerId)
      : undefined;
    await store.createSession({
      projectId: activeProject.id,
      scope: "folder",
      folderId: folder.id,
      title: `${folder.alias} · ${new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      })}`,
      model: activeProject.defaultModel,
      approvalMode: srv?.defaultApprovalMode ?? activeProject.defaultApprovalMode,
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

  const activeAuxTab =
    activeTabId === "chat" || activeTabId === "token-stats"
      ? null
      : auxTabs.find((t) => t.id === activeTabId) ?? null;
  const showTokenStats = tokenStatsTabOpen && activeTabId === "token-stats";

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-zinc-950 text-zinc-100">
      {/* Left Sidebar */}
      <Sidebar
        projects={store.projects}
        activeProjectId={store.activeProjectId}
        onSelectProject={(id) => {
          store.setActiveProjectId(id);
          setActiveTabId("chat");
          setFocusedTaskId(null);
        }}
        onOpenNewProject={() => setProjectModalMode("create")}
        onOpenEditProject={() => setProjectModalMode("edit")}
        onOpenServers={() => setServerModalOpen(true)}
        onOpenTokenStats={() => openTokenStats(null)}
        tokenStatsActive={showTokenStats}
        onOpenSettings={() => setSettingsModalOpen(true)}
        updateState={store.updateState}
        onOpenUpdates={() => setUpdateModalOpen(true)}
        servers={store.servers}
        folders={activeProjectFolders}
        sessions={activeProjectSessions}
        activeSessionId={store.activeSessionId}
        pendingApprovals={store.pendingApprovals}
        onSelectSession={(id) => {
          store.setActiveSessionId(id);
          setActiveTabId("chat");
        }}
        onCreateProjectSession={() => void handleCreateProjectSession()}
        onCreateFolderSession={(f) => void handleCreateFolderSession(f)}
        onDeleteSession={(id) => void store.deleteSession(id)}
        onOpenFilePreview={openFilePreview}
        onOpenTerminal={openTerminal}
      />

      {/* Center Main Area */}
      <main className="flex min-w-0 flex-1 flex-col">
        {/* Global Error Toast Banner */}
        {store.error && (
          <div className="flex items-center justify-between gap-2 border-b border-rose-500/40 bg-rose-950/50 px-4 py-2 text-[13px] text-rose-200">
            <span className="inline-flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
              {store.error}
            </span>
            <button
              type="button"
              onClick={store.clearError}
              className="rounded p-1 text-rose-300 hover:bg-rose-500/20"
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

        {/* Top Workbench Tab Bar */}
        <div className="flex items-center justify-between border-b border-zinc-800/80 bg-[#0b0b0e] px-2.5 pt-1.5">
          <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
            <button
              type="button"
              onClick={() => setActiveTabId("chat")}
              className={`inline-flex items-center gap-2 rounded-t-lg border-x border-t px-3.5 py-2 text-[13px] transition ${
                activeTabId === "chat"
                  ? "border-zinc-800 bg-zinc-950 font-medium text-zinc-100"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <MessageSquare className="h-4 w-4 text-indigo-400" />
              Agent 对话
            </button>

            {tokenStatsTabOpen && (
              <div
                onClick={() => setActiveTabId("token-stats")}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-t-lg border-x border-t px-2.5 py-1.5 text-[12px] transition ${
                  activeTabId === "token-stats"
                    ? "border-zinc-800 bg-zinc-950 font-medium text-zinc-100"
                    : "border-transparent text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <BarChart3 className="h-3.5 w-3.5 text-indigo-400" />
                <span>Token 统计</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTokenStatsTab();
                  }}
                  className="rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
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
                  className={`inline-flex cursor-pointer items-center gap-2 rounded-t-lg border-x border-t px-3 py-2 text-[13px] transition ${
                    active
                      ? "border-zinc-800 bg-zinc-950 font-medium text-zinc-100"
                      : "border-transparent text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {tab.kind === "preview" ? (
                    <Eye className="h-4 w-4 text-amber-400" />
                  ) : (
                    <TerminalIcon className="h-4 w-4 text-emerald-400" />
                  )}
                  <span className="font-mono-code text-[12.5px]">
                    {tab.folder.alias}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeAuxTab(tab.id);
                    }}
                    className="rounded p-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => setRightDrawerOpen((v) => !v)}
            title={rightDrawerOpen ? "收起右侧任务与 Memory 面板" : "展开右侧面板"}
            className="mb-1 rounded-md p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            {rightDrawerOpen ? (
              <PanelRightClose className="h-5 w-5" />
            ) : (
              <PanelRightOpen className="h-5 w-5" />
            )}
          </button>
        </div>

        {/* Active Center View (keep open auxTabs mounted hidden so switching tabs never kills active PTYs; closing a tab unmounts & frees PTY/memory) */}
        <div className="flex min-h-0 flex-1">
          <div className={activeAuxTab || showTokenStats ? "hidden" : "flex min-h-0 flex-1"}>
            <ChatPane
              session={activeSession}
              messages={
                activeSession ? store.messagesBySession[activeSession.id] ?? [] : []
              }
              messagesBySession={store.messagesBySession}
              sessionStats={
                activeSession
                  ? store.sessionStatsBySession[activeSession.id] ?? null
                  : null
              }
              sessionStatsLoading={
                activeSession
                  ? store.sessionStatsStateBySession[activeSession.id]?.loading ?? false
                  : false
              }
              sessionStatsError={
                activeSession
                  ? store.sessionStatsStateBySession[activeSession.id]?.error ?? null
                  : null
              }
              liveSpeed={
                activeSession
                  ? store.liveSpeedBySession[activeSession.id] ?? null
                  : null
              }
              subagentRuns={
                activeSession ? store.subagentsByParent[activeSession.id] ?? [] : []
              }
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
              onRespondApproval={store.respondApproval}
              onLoadSessionMessages={store.loadSessionMessages}
              onRetrySessionStats={(sid) => void store.loadSessionTokenStats(sid)}
              onCreateQuickProjectSession={() => void handleCreateProjectSession()}
              onFocusTask={(taskId) => {
                setFocusedTaskId(taskId);
                setRightTab("tasks");
                setRightDrawerOpen(true);
              }}
              onOpenGlobalTokenStats={(pid) => openTokenStats(pid)}
            />
          </div>

          {tokenStatsTabOpen && (
            <div className={showTokenStats ? "flex min-h-0 flex-1" : "hidden"}>
              <TokenStatsPanel
                visible={showTokenStats}
                initialProjectFilter={tokenStatsFilterSeed}
                tokenUsageRevision={store.tokenUsageRevision}
                onFetchGlobalStats={store.getGlobalTokenStats}
              />
            </div>
          )}

          {auxTabs.map((tab) => {
            const visible = activeTabId === tab.id;
            return (
              <div
                key={tab.id}
                className={visible ? "flex min-h-0 flex-1" : "hidden"}
              >
                <Suspense
                  fallback={
                    <div className="flex flex-1 items-center justify-center text-zinc-400">
                      <Loader2 className="h-6 w-6 animate-spin" />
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
      </main>

      {/* Right Collapsible Drawer: Tasks & Project Memory */}
      {rightDrawerOpen && activeProject && (
        <aside className="flex h-full w-80 shrink-0 flex-col border-l border-zinc-800/80 bg-[#0d0d10] xl:w-90">
          <div className="grid grid-cols-2 border-b border-zinc-800/80 p-1.5">
            <button
              type="button"
              onClick={() => setRightTab("tasks")}
              className={`inline-flex items-center justify-center gap-2 rounded-lg py-2 text-[13px] font-medium transition ${
                rightTab === "tasks"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <CheckSquare className="h-4 w-4 text-indigo-400" />
              任务 ({activeProjectTasks.length})
            </button>
            <button
              type="button"
              onClick={() => setRightTab("memory")}
              className={`inline-flex items-center justify-center gap-2 rounded-lg py-2 text-[13px] font-medium transition ${
                rightTab === "memory"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <BookOpen className="h-4 w-4 text-violet-400" />
              Memory ({store.memoryFiles.length})
            </button>
          </div>

          <div className="min-h-0 flex-1">
            {rightTab === "tasks" ? (
              <TaskBoardPanel
                projectId={activeProject.id}
                tasks={activeProjectTasks}
                folders={activeProjectFolders}
                focusedTaskId={focusedTaskId}
                onSelectTask={setFocusedTaskId}
                onCreateTask={store.createTask}
                onUpdateTask={store.updateTask}
                onDeleteTask={store.deleteTask}
                onLaunchTaskSession={(t, fid) => void handleLaunchTaskSession(t, fid)}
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
      )}

      {/* Modals */}
      {serverModalOpen && (
        <ServerManagerModal
          servers={store.servers}
          settings={store.settings}
          onClose={() => setServerModalOpen(false)}
          onCreate={store.createServer}
          onUpdate={store.updateServer}
          onDelete={store.deleteServer}
          onConnect={store.connectServer}
          onDisconnect={store.disconnectServer}
          onDeploy={store.deployServerAgent}
          onDiscoverSshConfig={store.discoverSshConfigHosts}
          onImportSshConfig={store.importSshConfigHosts}
        />
      )}

      {projectModalMode && (
        <ProjectModal
          key={
            projectModalMode === "edit"
              ? `edit-${activeProject?.id ?? "none"}`
              : "create"
          }
          mode={projectModalMode}
          project={activeProject}
          projectDataLoading={store.projectDataLoading}
          projectDataError={store.projectDataError}
          onRetryProjectData={
            activeProject
              ? () => store.refreshProjectData(activeProject.id)
              : undefined
          }
          folders={activeProjectFolders}
          sessions={activeProjectSessions}
          servers={store.servers}
          models={store.models}
          modelCatalog={store.modelCatalog}
          onClose={() => setProjectModalMode(null)}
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

      {settingsModalOpen && store.settings && (
        <SettingsModal
          settings={store.settings}
          models={store.models}
          modelCatalog={store.modelCatalog}
          builtinModels={store.builtinModels}
          modelSettings={store.modelSettings}
          onSaveModels={store.saveModelSettings}
          updateState={store.updateState}
          onClose={() => setSettingsModalOpen(false)}
          onSave={store.updateSettings}
          onCheckForUpdates={async () => {
            await store.checkForUpdates(false);
          }}
          onOpenUpdateModal={() => setUpdateModalOpen(true)}
        />
      )}

      {updateModalOpen && (
        <UpdateModal
          updateState={
            store.updateState ??
            ({
              revision: 0,
              status: "idle",
              currentVersion: "0.1.1",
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
