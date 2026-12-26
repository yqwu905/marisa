import { parseTaskText } from "./lib/taskText";
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BarChart3,
  Columns3,
  FileText,
  FlaskConical,
  GitBranch,
  Loader2,
  LogOut,
  MessageSquare,
  Plus,
  Settings,
  X,
} from "lucide-react";
import {
  TAURI_EVENTS,
  type AgentSessionRecord,
  type GitDiffSummary,
  type NotificationClickedEvent,
  type ProjectFolder,
  type ProjectTask,
  type PromptReference,
  type PromptSkillInvocation,
  type SidebarProjectMode,
  type ThemeMode,
  type UpdateState,
} from "@marisa/shared";
import { invokeCmd, isTauriRuntime, isWebHostRuntime, listenEvent } from "./lib/tauri";
import {
  getWebAuthSnapshot,
  getWebConnectionSnapshot,
  logoutWebHost,
  subscribeWebAuth,
  subscribeWebConnection,
} from "./lib/webClient";
import {
  evaluateNotificationNavigation,
  executeVerifiedNotificationNavigation,
  getNotificationModalBlockCount,
  isNewerNotificationClick,
  shouldRetryFailedNotificationClick,
  subscribeNotificationModalBlock,
} from "./lib/notifications";
import { useMarisaStore, type ForkSessionRequest } from "./state/useMarisaStore";
import { PanelDrafts, type Context as PanelContext } from "./components/panels/shared";
import "./components/panels/panels.css";
import { Sidebar, type SidebarSessionFilter } from "./components/Sidebar";
import { SidebarResizeHandle } from "./components/SidebarResizeHandle";
import { ChatPane } from "./components/ChatPane";
import { ExperimentBoard } from "./components/ExperimentBoard";
import { ExperimentContext } from "./lib/experiments";
import { TaskBoardPanel } from "./components/TaskBoardPanel";
import { RightPanelTriggerBar } from "./components/RightPanelTriggerBar";
import { RightPanelShell } from "./components/RightPanelShell";
import { ProjectModal } from "./components/ProjectModal";
import { SettingsView, type SettingsTabId } from "./components/SettingsView";
import { TokenStatsPanel } from "./components/TokenStatsPanel";
import { UpdateBanner } from "./components/UpdateBanner";
import { UpdateModal } from "./components/UpdateModal";
import {
  folderCacheKey,
  isBlockedRightPanelCenterTab,
  isSideChatDetachedError,
  isSideChatSession,
  isStandardSession,
  makeDiffPopoutId,
  makeFilePopoutId,
  nextTerminalLabel,
  readStoredRightPanelState,
  resolveNotificationSessionTarget,
  resolveTargetFolder,
  shouldShowRightPanel,
  sideChatDraftKey,
  toggleRightPanelState,
  writeStoredRightPanelState,
  type CenterPopoutTab,
  type RightPanelId,
  type RightPanelVisibilityState,
  type TerminalInstance,
} from "./lib/rightPanel";
import {
  EMPTY_COMPOSER_DRAFT,
  isComposerDraftEmpty,
  mergeRestoredComposerDraft,
  transferComposerDraft,
  toPromptSkillInvocation,
  type ComposerDraft,
  type TrackedPromptReference,
  type TrackedSkillInvocation,
} from "./lib/composer";
import { useSidebarWidths } from "./lib/sidebarLayout";
import { canArchiveSession, isArchivedSession, isSessionActiveStatus } from "./lib/sessionArchive";
import { sessionDisplayStatus, SessionDisplayStatus } from "./lib/sessionActivity";
import { collectDescendantSubagents } from "./lib/subagents";
import { readStoredThemeMode, useResolvedTheme } from "./lib/theme";
import { copyMenuItem, offerContextMenu } from "./lib/contextMenu";

const LazyFileViewerTab = React.lazy(() => import("./components/FileViewerTab"));
const LazyGitDiffTab = React.lazy(() => import("./components/GitDiffTab"));

type CenterTabId = "chat" | "tasks" | "experiments" | "settings" | "token-stats" | string;

export const App: React.FC = () => {
  const webMode = isWebHostRuntime();
  const [webAuth, setWebAuth] = useState(() => getWebAuthSnapshot());
  const [webConnection, setWebConnection] = useState(() =>
    getWebConnectionSnapshot()
  );
  useEffect(() => {
    if (!webMode) return;
    const unsubAuth = subscribeWebAuth(setWebAuth);
    const unsubConn = subscribeWebConnection(setWebConnection);
    return () => {
      unsubAuth();
      unsubConn();
    };
  }, [webMode]);

  const [webLogoutError, setWebLogoutError] = useState<string | null>(null);
  const [webLoggingOut, setWebLoggingOut] = useState(false);
  const handleWebLogout = useCallback(async () => {
    if (webLoggingOut) return;
    setWebLoggingOut(true);
    setWebLogoutError(null);
    try {
      await logoutWebHost();
    } catch (err) {
      setWebLogoutError(err instanceof Error ? err.message : String(err));
    } finally {
      setWebLoggingOut(false);
    }
  }, [webLoggingOut]);

  const store = useMarisaStore();
  const [agentView, setAgentView] = useState<"list" | "topology">("list");
  const [writes, showWrites] = useState(false);
  const [jobTarget, setJobTarget] = useState<{ id?: string } | null>(null);
  const [artifactTarget, setArtifactTarget] = useState<{ projectId: string; id: string; version: number }>();
  const [jump, setJump] = useState<{ projectId: string; id: string; messageId?: string } | null>(null);
  useEffect(() => {
    const openJob = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (!id) return;
      setJobTarget({ id });
      setRightPanelState({ open: true, panel: "terminal" });
    };
    window.addEventListener("marisa:job", openJob);
    const openArtifact = (event: Event) => {
      const artifact = (event as CustomEvent<{ id: string; version: number }>).detail;
      if (!artifact?.id || !store.activeProjectId) return;
      setArtifactTarget({ ...artifact, projectId: store.activeProjectId });
      setRightPanelState({ open: true, panel: "artifacts" });
    };
    window.addEventListener("marisa:artifact", openArtifact);
    return () => {
      window.removeEventListener("marisa:job", openJob);
      window.removeEventListener("marisa:artifact", openArtifact);
    };
  }, [store.activeProjectId]);

  const [sidebarSessionFilter, setSidebarSessionFilter] = useState<SidebarSessionFilter>("all");
  const [rightPanelState, setRightPanelState] = useState<RightPanelVisibilityState>(
    () => readStoredRightPanelState()
  );
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const [selectedSubagentId, setSelectedSubagentId] = useState<string | null>(null);
  const [manualFolderId, setManualFolderId] = useState<string | null>(null);
  const [filesRefreshNonce, setFilesRefreshNonce] = useState(0);

  const [popoutTabs, setPopoutTabs] = useState<CenterPopoutTab[]>([]);
  const [terminals, setTerminals] = useState<TerminalInstance[]>([]);
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    void invokeCmd("list_desktop_terminals", {}).then((sessions) => {
      if (disposed) return;
      setTerminals((current) => {
        const next = [...current];
        for (const { info, folder } of sessions) {
          if (next.some((term) => term.restoredId === info.id)) continue;
          next.push({ id: info.id, restoredId: info.id, folder, label: nextTerminalLabel(next, folder) });
        }
        return next;
      });
    }).catch(() => {});
    return () => { disposed = true; };
  }, []);
  const [activeTerminalByFolder, setActiveTerminalByFolder] = useState<
    Record<string, string>
  >({});
  const [activeSideChatByMain, setActiveSideChatByMain] = useState<
    Record<string, string>
  >({});
  const [detachedSideChatIds, setDetachedSideChatIds] = useState<Set<string>>(
    () => new Set()
  );
  const [composerDrafts, setComposerDrafts] = useState<
    Map<string, ComposerDraft>
  >(() => new Map());

  const markSideChatDetached = useCallback(
    (mainId: string | null, sideChatId: string) => {
      if (!sideChatId) return;
      setDetachedSideChatIds((prev) => {
        if (prev.has(sideChatId)) return prev;
        const next = new Set(prev);
        next.add(sideChatId);
        return next;
      });
      if (mainId) {
        setActiveSideChatByMain((prev) => {
          if (prev[mainId] !== sideChatId) return prev;
          const next = { ...prev };
          delete next[mainId];
          return next;
        });
      }
    },
    []
  );

  const setComposerDraft = useCallback((key: string, value: ComposerDraft) => {
    if (!key) return;
    setComposerDrafts((prev) => {
      const next = new Map(prev);
      if (!isComposerDraftEmpty(value)) next.set(key, value);
      else next.delete(key);
      return next;
    });
  }, []);

  const moveComposerDraft = useCallback((fromKey: string, toKey: string) => {
    if (!fromKey || !toKey || fromKey === toKey) return;
    setComposerDrafts((prev) => transferComposerDraft(prev, fromKey, toKey));
  }, []);

  const restoreComposerDraft = useCallback(
    (key: string, failedDraft: ComposerDraft) => {
      if (!key || isComposerDraftEmpty(failedDraft)) return;
      setComposerDrafts((prev) => {
        const next = new Map(prev);
        next.set(key, mergeRestoredComposerDraft(prev.get(key), failedDraft));
        return next;
      });
    },
    []
  );

  const [gitState, setGitState] = useState<{
    folderKey: string;
    summary: GitDiffSummary | null;
    loading: boolean;
    error: string | null;
  }>({
    folderKey: "",
    summary: null,
    loading: false,
    error: null,
  });
  const [gitRefreshEpoch, setGitRefreshEpoch] = useState(0);
  const gitReqSeqRef = useRef(0);
  const skipNextManualResetRef = useRef(false);

  const [activeTabId, setActiveTabId] = useState<CenterTabId>("chat");
  const uiNavGenRef = useRef(0);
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
  const [blockedByOtherInstance, setBlockedByOtherInstance] = useState(false);

  const themeMode: ThemeMode = store.settings?.themeMode ?? readStoredThemeMode();
  const sidebarProjectMode: SidebarProjectMode =
    store.settings?.sidebarProjectMode ?? "all";
  const resolvedTheme = useResolvedTheme(themeMode);

  const displayStatus = useMemo(() => sessionDisplayStatus([
    ...Object.values(store.sessionsByProject).flat(),
    ...store.sessions,
  ]), [store.sessionsByProject, store.sessions]);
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
    let verifiedSessions: AgentSessionRecord[] | null = null;
    void executeVerifiedNotificationNavigation(decision, {
      fetchProjectSessions: async (projectId) => {
        const latest =
          await notificationNavContextRef.current.fetchProjectSessions(
            projectId
          );
        verifiedSessions = latest;
        return latest;
      },
      selectProjectSession: (projectId, sessionId) => {
        const navCtx = notificationNavContextRef.current;
        const candidates =
          verifiedSessions ??
          navCtx.sessionsByProject[projectId] ??
          navCtx.sessions;
        const resolved = resolveNotificationSessionTarget(
          candidates,
          sessionId
        );
        navCtx.selectProjectSession(projectId, resolved.mainSessionId);
        if (resolved.sideChatId) {
          setActiveSideChatByMain((prev) => ({
            ...prev,
            [resolved.mainSessionId]: resolved.sideChatId!,
          }));
          setRightPanelState({ open: true, panel: "sidechat" });
        }
      },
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
      setBlockedByOtherInstance(false);
    }
  }, [
    store.updateState?.status,
    store.updateState?.release?.tagName,
    store.updateState?.release?.asset?.sha256,
  ]);

  const handleInstallUpdate = async (options?: {
    expectedTag?: string;
    expectedSha256?: string;
  }) => {
    const reqTag = options?.expectedTag ?? store.updateState?.release?.tagName;
    const reqSha256 =
      options?.expectedSha256 ?? store.updateState?.release?.asset?.sha256 ?? null;
    const result = await store.installUpdate({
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
    if (result.blockedByOtherInstance) {
      if (!matchesCurrentArtifact) return;
      setBlockedByOtherInstance(true);
      setUpdateModalOpen(true);
      return;
    }
    if (result.started) {
      setBlockedByOtherInstance(false);
    }
  };

  const handleDownloadOnlyUpdate = async () => {
    downloadInstallIntentRef.current += 1;
    setBlockedByOtherInstance(false);
    await store.downloadUpdate();
  };

  const handleCancelUpdateDownload = async () => {
    downloadInstallIntentRef.current += 1;
    setBlockedByOtherInstance(false);
    await store.cancelUpdateDownload();
  };

  const handleDownloadAndInstallUpdate = async () => {
    const targetTag = store.updateState?.release?.tagName;
    const targetSha256 = store.updateState?.release?.asset?.sha256 ?? undefined;
    if (!targetTag) {
      await handleDownloadOnlyUpdate();
      setUpdateModalOpen(true);
      return;
    }
    const intentId = ++downloadInstallIntentRef.current;
    setBlockedByOtherInstance(false);
    const next = await store.downloadUpdate();
    if (
      downloadInstallIntentRef.current === intentId &&
      next &&
      next.status === "ready" &&
      next.sha256Verified &&
      next.release?.tagName === targetTag &&
      (!targetSha256 ||
        next.release?.asset?.sha256?.toLowerCase() === targetSha256.toLowerCase())
    ) {
      await handleInstallUpdate({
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
    activeProjectSessions.find(
      (s) => s.id === store.activeSessionId && isStandardSession(s)
    ) ?? null;

  useEffect(() => {
    setDetachedSideChatIds((prev) => {
      if (prev.size === 0) return prev;
      const presentSideChats = new Set(
        store.sessions.filter((s) => isSideChatSession(s)).map((s) => s.id)
      );
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (presentSideChats.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [store.sessions]);

  const activeSideChats = useMemo(() => {
    if (!activeSession) return [];
    return activeProjectSessions
      .filter(
        (s) =>
          isSideChatSession(s) &&
          s.parentSessionId === activeSession.id &&
          !detachedSideChatIds.has(s.id)
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [activeProjectSessions, activeSession, detachedSideChatIds]);

  const activeSideChatId = useMemo(() => {
    if (!activeSession) return null;
    const preferred = activeSideChatByMain[activeSession.id];
    if (preferred && activeSideChats.some((s) => s.id === preferred)) {
      return preferred;
    }
    return activeSideChats[0]?.id ?? null;
  }, [activeSession, activeSideChatByMain, activeSideChats]);

  const sideChatRunning = activeSideChats.some((s) => isSessionActiveStatus(displayStatus(s)));

  const activeSessionSubagents = useMemo(
    () =>
      collectDescendantSubagents(
        activeSession?.id ?? null,
        store.subagentsByParent
      ),
    [activeSession?.id, store.subagentsByParent]
  );
  const panelSubagents = useMemo(
    () => [
      ...activeSessionSubagents,
      ...activeSideChats.flatMap((chat) =>
        collectDescendantSubagents(chat.id, store.subagentsByParent)
      ),
    ],
    [activeSessionSubagents, activeSideChats, store.subagentsByParent]
  );
  const subagentRunning = panelSubagents.some(
    (item) =>
      item.run.subSession.status === "running" ||
      item.run.subSession.status === "starting" ||
      item.run.subSession.status === "waiting_approval" ||
      item.run.subSession.status === "waiting_input"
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
    if (panelSubagents.length === 0) return null;
    if (selectedSubagentId) {
      const matched = panelSubagents.find(
        (item) => item.run.subSession.id === selectedSubagentId
      );
      if (matched) return matched;
    }
    return panelSubagents[0] ?? null;
  }, [panelSubagents, selectedSubagentId]);

  const uiNavKey = `${activeTabId}|${
    rightPanelState.open ? rightPanelState.panel : "closed"
  }|${
    rightPanelState.open && rightPanelState.panel === "sidechat"
      ? activeSideChatId ?? ""
      : ""
  }|${
    rightPanelState.open && rightPanelState.panel === "subagent"
      ? selectedSubagentId ?? ""
      : ""
  }`;
  const prevUiNavKeyRef = useRef(uiNavKey);
  if (prevUiNavKeyRef.current !== uiNavKey) {
    prevUiNavKeyRef.current = uiNavKey;
    uiNavGenRef.current += 1;
  }

  useEffect(() => {
    setSelectedSubagentId(null);
  }, [activeSession?.id]);

  useEffect(() => {
    setArtifactTarget(undefined);
    showWrites(false);
    setJobTarget(null);
    setAgentView("list");
  }, [activeProject?.id]);

  useEffect(() => {
    if (!panelSubagents.length) {
      if (selectedSubagentId !== null) setSelectedSubagentId(null);
      return;
    }
    if (
      selectedSubagentId &&
      !panelSubagents.some(
        (item) => item.run.subSession.id === selectedSubagentId
      )
    ) {
      setSelectedSubagentId(panelSubagents[0].run.subSession.id);
    }
  }, [panelSubagents, selectedSubagentId]);

  const handleSelectSubagent = (subSessionId: string) => {
    uiNavGenRef.current += 1;
    setAgentView("list");
    setSelectedSubagentId(subSessionId);
    if (isBlockedRightPanelCenterTab(activeTabId)) {
      setActiveTabId("chat");
    }
    setRightPanelState({ open: true, panel: "subagent" });
  };

  useEffect(() => {
    if (!jump || jump.projectId !== store.activeProjectId) return;
    const all = activeProjectSessions;
    const target = all.find((s) => s.id === jump.id);
    if (!target) return;
    let root = target;
    while (root.parentSessionId) {
      const parent = all.find((s) => s.id === root.parentSessionId);
      if (!parent) return;
      root = parent;
    }
    if (activeSession?.id !== root.id) {
      store.selectProjectSession(jump.projectId, root.id);
      return;
    }
    if (isSideChatSession(target)) {
      setActiveSideChatByMain((prev) => ({ ...prev, [root.id]: target.id }));
      setRightPanelState({ open: true, panel: "sidechat" });
    } else if (target.scope === "subagent") {
      handleSelectSubagent(target.id);
    }
    setJump(null);
  }, [jump, activeSession?.id, store.activeProjectId, store.sessions]);
  const [locate, setLocate] = useState<{ id: string; messageId: string } | null>(null);
  useEffect(() => {
    if (!locate) return;
    let tries = 0;
    const timer = setInterval(() => {
      const node = Array.from(document.querySelectorAll<HTMLElement>("[data-chat-message]")).find(
        (el) => el.dataset.chatMessage === locate.messageId && el.dataset.chatSession === locate.id
      );
      if (node) {
        node.scrollIntoView({ block: "center" });
        node.animate([{ backgroundColor: "var(--warning-bg)" }, { backgroundColor: "transparent" }], {
          duration: 2400,
        });
      }
      if (node || ++tries > 50) {
        clearInterval(timer);
        setLocate(null);
      }
    }, 100);
    return () => clearInterval(timer);
  }, [locate]);
  const recentSessions = useMemo(() => {
    const all = Object.values(store.sessionsByProject).flat();
    const list = (all.length > 0 ? all : store.sessions).filter(
      (s) => isStandardSession(s) && !isArchivedSession(s)
    );
    return [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [store.sessions, store.sessionsByProject]);

  const targetFolder = useMemo(
    () =>
      resolveTargetFolder(activeProjectFolders, activeSession, manualFolderId),
    [activeProjectFolders, activeSession, manualFolderId]
  );

  useEffect(() => {
    writeStoredRightPanelState(rightPanelState);
  }, [rightPanelState]);

  // Reset manual folder override when switching project or active session
  useEffect(() => {
    if (skipNextManualResetRef.current) {
      skipNextManualResetRef.current = false;
      return;
    }
    setManualFolderId(null);
  }, [activeProject?.id, activeSession?.id]);

  const serverStatusById = useMemo(
    () => new Map(store.servers.map((s) => [s.id, s.status])),
    [store.servers]
  );

  const loadGitSummary = useCallback(async (folder: ProjectFolder) => {
    const reqKey = folderCacheKey(folder);
    const seq = ++gitReqSeqRef.current;
    setGitState((prev) =>
      prev.folderKey === reqKey
        ? { ...prev, loading: true, error: null }
        : { folderKey: reqKey, summary: null, loading: true, error: null }
    );
    try {
      const res = await invokeCmd("get_git_diff_summary", {
        folderId: folder.id,
      });
      if (seq !== gitReqSeqRef.current) return;
      setGitState({
        folderKey: reqKey,
        summary: res,
        loading: false,
        error: null,
      });
      setGitRefreshEpoch((n) => n + 1);
    } catch (e) {
      if (seq !== gitReqSeqRef.current) return;
      setGitState({
        folderKey: reqKey,
        summary: null,
        loading: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }, []);

  const targetFolderKey = folderCacheKey(targetFolder);
  const targetSshConnected =
    !targetFolder ||
    targetFolder.locationType === "local" ||
    (targetFolder.sshServerId != null &&
      serverStatusById.get(targetFolder.sshServerId) === "connected");

  const showRightDrawer = shouldShowRightPanel(
    rightPanelState.open && (rightPanelState.panel !== "memory" || store.memoryFiles !== null),
    Boolean(activeProject),
    activeTabId
  );

  const diffPanelVisible = showRightDrawer && rightPanelState.panel === "diff";
  const currentGitSummary =
    gitState.folderKey === targetFolderKey ? gitState.summary : null;
  const currentGitLoading =
    gitState.folderKey === targetFolderKey
      ? gitState.loading
      : Boolean(targetFolder && (targetSshConnected || diffPanelVisible));
  const currentGitError =
    gitState.folderKey === targetFolderKey ? gitState.error : null;

  // Refresh Git Diff summary when target folder changes, diff panel opens, or a session turn finishes
  useEffect(() => {
    if (!targetFolder) {
      gitReqSeqRef.current += 1;
      setGitState({ folderKey: "", summary: null, loading: false, error: null });
      return;
    }
    if (!targetSshConnected && !diffPanelVisible) {
      gitReqSeqRef.current += 1;
      setGitState({
        folderKey: targetFolderKey,
        summary: null,
        loading: false,
        error: null,
      });
      return;
    }
    void loadGitSummary(targetFolder);
  }, [
    targetFolderKey,
    targetSshConnected,
    diffPanelVisible,
    store.workspaceTurnRevision,
    loadGitSummary,
  ]);

  const activeTerminalId = targetFolder
    ? activeTerminalByFolder[targetFolder.id] ?? null
    : null;

  const handleSelectRightPanel = (panel: RightPanelId) => {
    uiNavGenRef.current += 1;
    if (panel === "artifacts") setArtifactTarget(undefined);
    const next = toggleRightPanelState(rightPanelState, panel, activeTabId);
    setRightPanelState({ open: next.open, panel: next.panel });
    if (next.switchToChat) {
      setActiveTabId("chat");
    }
    if (
      next.open &&
      next.panel === "terminal" && !jobTarget &&
      targetFolder &&
      !terminals.some((t) => t.folder.id === targetFolder.id)
    ) {
      createTerminalInstance(targetFolder);
    }
  };

  const openPopoutFile = (folder: ProjectFolder, path: string, edit = false) => {
    const id = makeFilePopoutId(folder.id, path);
    setPopoutTabs((prev) => {
      if (!prev.some((t) => t.id === id)) {
        return [...prev, { id, kind: "file", folder, path, editRequest: edit ? 1 : 0 }];
      }
      return edit
        ? prev.map((t) => t.id === id && t.kind === "file"
            ? { ...t, editRequest: (t.editRequest ?? 0) + 1 }
            : t)
        : prev;
    });
    setActiveTabId(id);
  };

  const openPopoutDiff = (
    folder: ProjectFolder,
    initialFilePath?: string | null
  ) => {
    const id = makeDiffPopoutId(folder.id);
    setPopoutTabs((prev) =>
      prev.some((t) => t.id === id)
        ? prev.map((t) =>
            t.id === id && t.kind === "diff"
              ? { ...t, folder, initialFilePath }
              : t
          )
        : [...prev, { id, kind: "diff", folder, initialFilePath }]
    );
    setActiveTabId(id);
  };

  const [dirtyFiles, setDirtyFiles] = useState<Set<string>>(new Set());
  const [confirmClose, setConfirmClose] = useState("");
  const closePopoutTab = (tabId: string) => {
    if (dirtyFiles.has(tabId) && confirmClose !== tabId) {
      setConfirmClose(tabId);
      return;
    }
    setConfirmClose("");
    setDirtyFiles((prev) => {
      const next = new Set(prev);
      next.delete(tabId);
      return next;
    });
    setPopoutTabs((prev) => prev.filter((t) => t.id !== tabId));
    if (activeTabId === tabId) {
      setActiveTabId("chat");
    }
  };

  const createTerminalInstance = (folder: ProjectFolder) => {
    const id = `term-${folder.id}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 6)}`;
    setTerminals((prev) => [
      ...prev,
      { id, folder, label: nextTerminalLabel(prev, folder) },
    ]);
    setActiveTerminalByFolder((prev) => ({ ...prev, [folder.id]: id }));
  };

  const closeTerminalInstance = (termId: string) => {
    setTerminals((prev) => {
      const closing = prev.find((t) => t.id === termId);
      const next = prev.filter((t) => t.id !== termId);
      if (closing) {
        const remainingInFolder = next.filter(
          (t) => t.folder.id === closing.folder.id
        );
        setActiveTerminalByFolder((curr) => {
          if (curr[closing.folder.id] !== termId) return curr;
          const copy = { ...curr };
          if (remainingInFolder.length > 0) {
            copy[closing.folder.id] =
              remainingInFolder[remainingInFolder.length - 1].id;
          } else {
            delete copy[closing.folder.id];
          }
          return copy;
        });
      }
      return next;
    });
  };

  const focusFolderInRightPanel = (
    folder: ProjectFolder,
    panel: "files" | "terminal"
  ) => {
    if (folder.projectId !== store.activeProjectId) {
      skipNextManualResetRef.current = true;
      store.setActiveProjectId(folder.projectId);
    }
    setManualFolderId(folder.id);
    if (isBlockedRightPanelCenterTab(activeTabId)) {
      setActiveTabId("chat");
    }
    if (panel === "terminal") setJobTarget(null);
    if (panel === "files") showWrites(false);
    setRightPanelState({ open: true, panel });
    if (panel === "terminal") {
      const existing = terminals.find((t) => t.folder.id === folder.id);
      if (existing) {
        setActiveTerminalByFolder((prev) => ({
          ...prev,
          [folder.id]: existing.id,
        }));
      } else {
        createTerminalInstance(folder);
      }
    }
  };

  const openFilePreview = (folder: ProjectFolder) => {
    focusFolderInRightPanel(folder, "files");
  };

  const openTerminal = (folder: ProjectFolder) => {
    focusFolderInRightPanel(folder, "terminal");
  };

  const handleCreateSideChat = async (
    title?: string
  ): Promise<AgentSessionRecord | null> => {
    if (!activeSession) return null;
    const rec = await store.createSideChat({
      parentSessionId: activeSession.id,
      title,
    });
    setActiveSideChatByMain((prev) => ({
      ...prev,
      [activeSession.id]: rec.id,
    }));
    setRightPanelState({ open: true, panel: "sidechat" });
    return rec;
  };

  const handleSendSidePrompt = async (
    text: string,
    targetSideChatId?: string | null,
    streamingBehavior?: "steer" | "followUp",
    options?: {
      images?: import("@marisa/shared").PromptImage[];
      references?: PromptReference[];
      skill?: PromptSkillInvocation | null;
    }
  ) => {
    if (!activeSession) return;
    let sid = targetSideChatId ?? null;
    if (!sid) {
      sid = activeSideChatId;
      if (!sid || !activeSideChats.some((s) => s.id === sid)) {
        const rec = await handleCreateSideChat();
        if (!rec) return;
        sid = rec.id;
      }
    }
    try {
      await store.sendPrompt(sid, text, streamingBehavior, {
        expectedSessionKind: "side_chat",
        expectedParentSessionId: activeSession.id,
        ...(options?.images?.length ? { images: options.images } : {}),
        ...(options?.references && options.references.length > 0
          ? { references: options.references }
          : {}),
        ...(options?.skill ? { skill: options.skill } : {}),
      });
    } catch (err) {
      if (isSideChatDetachedError(err)) {
        markSideChatDetached(activeSession.id, sid);
        if (activeProject) {
          await store.refreshProjectData(activeProject.id).catch(() => {});
        }
      }
      throw err;
    }
  };

  const handleSendBtwFromMainChat = async (
    promptText: string,
    trackedRefs?: TrackedPromptReference[],
    images?: import("@marisa/shared").PromptImage[],
    activeSkill: TrackedSkillInvocation | null = null
  ): Promise<boolean> => {
    if (!activeSession) return false;
    if (isBlockedRightPanelCenterTab(activeTabId)) {
      setActiveTabId("chat");
    }
    const mainId = activeSession.id;
    const rec = await handleCreateSideChat();
    if (!rec) return false;
    if (promptText) {
      const references = trackedRefs?.map((item) => item.reference);
      const skill = toPromptSkillInvocation(activeSkill);
      try {
        await store.sendPrompt(rec.id, promptText, undefined, {
          expectedSessionKind: "side_chat",
          expectedParentSessionId: mainId,
          ...(skill ? { skill } : {}),
          ...(images?.length ? { images } : {}),
          ...(references && references.length > 0 ? { references } : {}),
        });
      } catch (err) {
        if (isSideChatDetachedError(err)) {
          markSideChatDetached(mainId, rec.id);
          if (activeProject) {
            void store.refreshProjectData(activeProject.id);
          }
          return false;
        }
        restoreComposerDraft(sideChatDraftKey(mainId, rec.id), {
          text: promptText,
          images,
          references: trackedRefs ?? [],
          activeSkill,
        });
        return true;
      }
    }
    return true;
  };

  const handleDeleteSideChat = async (sideChatId: string) => {
    const mainId = activeSession?.id ?? null;
    try {
      await store.deleteSession(sideChatId, {
        expectedSessionKind: "side_chat",
        ...(mainId ? { expectedParentSessionId: mainId } : {}),
      });
    } catch (err) {
      if (isSideChatDetachedError(err)) {
        markSideChatDetached(mainId, sideChatId);
        if (activeProject) {
          void store.refreshProjectData(activeProject.id);
        }
      }
      throw err;
    }
    if (mainId) {
      setComposerDraft(sideChatDraftKey(mainId, sideChatId), EMPTY_COMPOSER_DRAFT);
      setActiveSideChatByMain((prev) => {
        if (prev[mainId] !== sideChatId) return prev;
        const remaining = activeSideChats.filter((s) => s.id !== sideChatId);
        const next = { ...prev };
        if (remaining[0]) next[mainId] = remaining[0].id;
        else delete next[mainId];
        return next;
      });
    }
  };

  const handlePromoteSideChat = async (sideChatId: string) => {
    const mainId = activeSession?.id ?? null;
    try {
      await store.promoteSideChat(sideChatId);
    } catch (err) {
      if (isSideChatDetachedError(err)) {
        markSideChatDetached(mainId, sideChatId);
        if (activeProject) {
          void store.refreshProjectData(activeProject.id);
        }
      }
      throw err;
    }
    if (mainId) {
      moveComposerDraft(sideChatDraftKey(mainId, sideChatId), sideChatId);
      setActiveSideChatByMain((prev) => {
        if (prev[mainId] !== sideChatId) return prev;
        const next = { ...prev };
        delete next[mainId];
        return next;
      });
    }
    setActiveTabId("chat");
    setRightPanelState((prev) => prev.panel === "sidechat" ? { ...prev, open: false } : prev);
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

  // Sync open popout tabs & right-panel terminal metadata when folders are edited
  useEffect(() => {
    const allFolders = Object.values(store.foldersByProject).flat();
    const source = allFolders.length > 0 ? allFolders : store.folders;
    if (source.length === 0) return;
    const byId = new Map(source.map((f) => [f.id, f]));
    const syncFolder = <T extends { folder: ProjectFolder }>(prev: T[]): T[] => {
      let changed = false;
      const next = prev.map((item) => {
        const latest = byId.get(item.folder.id);
        if (
          latest &&
          (latest.alias !== item.folder.alias ||
            latest.path !== item.folder.path ||
            latest.locationType !== item.folder.locationType ||
            latest.sshServerId !== item.folder.sshServerId ||
            latest.updatedAt !== item.folder.updatedAt)
        ) {
          changed = true;
          return { ...item, folder: latest };
        }
        return item;
      });
      return changed ? next : prev;
    };
    setPopoutTabs(syncFolder);
    setTerminals(syncFolder);
  }, [store.folders, store.foldersByProject]);

  const handleForkSession = useCallback(
    async (request: ForkSessionRequest) => {
      const startUiNavGen = uiNavGenRef.current;
      const outcome = await store.forkSession({
        ...request,
        shouldAutoNavigate: () => uiNavGenRef.current === startUiNavGen,
      });
      if (outcome.navigated && uiNavGenRef.current === startUiNavGen) {
        setActiveTabId("chat");
      }
      return outcome;
    },
    [store.forkSession]
  );

  const handleCreateProjectSession = async (projectId?: string) => {
    const target =
      (projectId ? store.projects.find((p) => p.id === projectId) : activeProject) ??
      null;
    if (!target) return;
    await store.createSession({
      projectId: target.id,
      scope: "project",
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
      title: `${task.key}: ${parseTaskText(task.title).text}`,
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

  const activePopoutTab =
    activeTabId === "chat" ||
    isBlockedRightPanelCenterTab(activeTabId)
      ? null
      : popoutTabs.find((t) => t.id === activeTabId) ?? null;
  const showTokenStats = tokenStatsTabOpen && activeTabId === "token-stats";
  const showSettings = settingsTabOpen && activeTabId === "settings";
  const showTasksBoard = activeTabId === "tasks";
  const [experimentTarget, setExperimentTarget] = useState<string | null>(null);
  const experimentContext = useMemo(() => ({
    experiments: activeProject && store.experiments?.every(e => e.projectId === activeProject.id)
      ? store.experiments : null,
    openExperiment: (id: string | null) => {
      setExperimentTarget(id);
      setActiveTabId("experiments");
    },
  }), [activeProject, store.experiments]);
  const { experiments, openExperiment } = experimentContext;
  const showExperiments = activeTabId === "experiments" && experiments !== null;
  useEffect(() => {
    if (activeTabId === "experiments" && experiments === null) setActiveTabId("chat");
  }, [activeTabId, experiments]);
  const showChat =
    !activePopoutTab && !showTokenStats && !showSettings && !showTasksBoard && !showExperiments;
  const { unreadSessionIds, markSessionRead } = store;
  const visibleSessionId = showChat && activeSession ? activeSession.id : null;
  const visibleSessionUnread = visibleSessionId !== null && unreadSessionIds.has(visibleSessionId);

  useEffect(() => {
    if (!visibleSessionId || !visibleSessionUnread) return;
    const markReadIfFocused = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) {
        markSessionRead(visibleSessionId);
      }
    };
    markReadIfFocused();
    window.addEventListener("focus", markReadIfFocused);
    document.addEventListener("visibilitychange", markReadIfFocused);
    return () => {
      window.removeEventListener("focus", markReadIfFocused);
      document.removeEventListener("visibilitychange", markReadIfFocused);
    };
  }, [markSessionRead, visibleSessionId, visibleSessionUnread]);

  const sidebarLayout = useSidebarWidths(showRightDrawer);

  const [panelDrafts] = useState(() => new PanelDrafts());
  const panelContext: PanelContext = {
    drafts: panelDrafts,
    createSession: store.createSession,
    project: activeProject,
    projects: store.projects,
    session: activeSession,
    sessions: activeProjectSessions,
    folders: activeProjectFolders,
    servers: store.servers,
    folder: targetFolder,
    refresh: async () => {
      if (activeProject) await store.refreshProjectData(activeProject.id);
      setFilesRefreshNonce((n) => n + 1);
    },
    openSession: (projectId, id, messageId) => {
      setActiveTabId("chat");
      if (projectId !== store.activeProjectId) store.setActiveProjectId(projectId);
      setJump({ projectId, id, messageId });
      setLocate(messageId ? { id, messageId } : null);
    },
  };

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
    <SessionDisplayStatus.Provider value={displayStatus}>
    <ExperimentContext.Provider value={experimentContext}>
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg)] text-[var(--fg)]">
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Sidebar */}
        <Sidebar
          onSearchResult={panelContext.openSession}
          width={sidebarLayout.widths.left}
          projects={store.projects}
          activeProjectId={store.activeProjectId}
          sidebarProjectMode={sidebarProjectMode}
          sessionFilter={sidebarSessionFilter}
          onSessionFilterChange={setSidebarSessionFilter}
          unreadSessionIds={unreadSessionIds}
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
          experimentBoard={experiments && {
            count: experiments.length, active: showExperiments, open: () => openExperiment(null),
          }}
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
          recappingTitleBySession={store.recappingTitleBySession}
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
          onRenameSession={async (id, title) => {
            await store.renameSession(id, title);
          }}
          onSetSessionArchived={async (id, archived) => {
            await store.setSessionArchived(id, archived);
          }}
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
                aria-label="关闭错误提示"
                className="rounded p-1 hover:bg-black/10"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {/* GitHub Update Notification Banner */}
          {!webMode && store.updateState && (
            <UpdateBanner
              updateState={store.updateState}
              dismissedTag={dismissedUpdateTag}
              onDismiss={setDismissedUpdateTag}
              onOpenModal={() => setUpdateModalOpen(true)}
              onDownloadAndInstall={() => void handleDownloadAndInstallUpdate()}
              onInstall={() =>
                void handleInstallUpdate({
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
            <div className="flex min-w-0 items-stretch overflow-x-auto whitespace-nowrap">
              <button
                type="button"
                onClick={() => setActiveTabId("chat")}
                onContextMenu={(event) => offerContextMenu(event, [
                  { label: "打开主界面", run: () => setActiveTabId("chat") },
                  ...(activeSession
                    ? [
                        isArchivedSession(activeSession)
                          ? {
                              label: "取消归档",
                              run: () =>
                                void store
                                  .setSessionArchived(activeSession.id, false)
                                  .catch(() => {}),
                            }
                          : {
                              label: "归档会话",
                              disabled: !canArchiveSession(
                                activeSession,
                                activeProjectSessions,
                                store.pendingApprovals,
                                store.pendingQuestions
                              ),
                              run: () =>
                                void store
                                  .setSessionArchived(activeSession.id, true)
                                  .catch(() => {}),
                            },
                        copyMenuItem("复制会话标题", activeSession.title),
                      ]
                    : []),
                ])}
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
                className={`relative inline-flex shrink-0 items-center gap-2 border-r border-[var(--border)] px-3.5 text-[12.5px] transition ${
                  showTasksBoard
                    ? "bg-[var(--bg)] font-medium text-[var(--fg)]"
                    : "text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg-2)]"
                }`}
              >
                <Columns3 className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                <span>任务看板</span>
              </button>

              {experiments && (
                <button
                  type="button"
                  onClick={() => openExperiment(null)}
                  className={`relative inline-flex shrink-0 items-center gap-2 border-r border-[var(--border)] px-3.5 text-[12.5px] transition ${
                    showExperiments
                      ? "bg-[var(--bg)] font-medium text-[var(--fg)]"
                      : "text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg-2)]"
                  }`}
                >
                  <FlaskConical className="h-3.5 w-3.5 text-[var(--fg-3)]" />
                  <span>实验白板</span>
                </button>
              )}

              {settingsTabOpen && (
                <div
                  onClick={() => setActiveTabId("settings")}
                  tabIndex={0}
                  onContextMenu={(event) => offerContextMenu(event, [
                    { label: "打开设置", run: () => setActiveTabId("settings") },
                    { label: "关闭标签页", run: closeSettingsTab },
                  ])}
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
                    aria-label="关闭设置标签页"
                    className="rounded p-0.5 text-[var(--fg-4)] hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )}

              {tokenStatsTabOpen && (
                <div
                  onClick={() => setActiveTabId("token-stats")}
                  tabIndex={0}
                  onContextMenu={(event) => offerContextMenu(event, [
                    { label: "打开 Token 统计", run: () => setActiveTabId("token-stats") },
                    { label: "关闭标签页", run: closeTokenStatsTab },
                  ])}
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
                    aria-label="关闭 Token 统计标签页"
                    className="rounded p-0.5 text-[var(--fg-4)] hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )}

              {popoutTabs.map((tab) => {
                const active = activeTabId === tab.id;
                const label =
                  tab.kind === "file"
                    ? tab.path.split("/").pop() ?? tab.path
                    : `Diff · ${tab.folder.alias}`;
                return (
                  <div
                    key={tab.id}
                    onClick={() => setActiveTabId(tab.id)}
                    tabIndex={0}
                    onContextMenu={(event) => offerContextMenu(event, [
                      { label: "切换到标签页", run: () => setActiveTabId(tab.id) },
                      { label: "关闭标签页", run: () => closePopoutTab(tab.id) },
                      ...(tab.kind === "file" ? [copyMenuItem("复制相对路径", tab.path)] : []),
                    ])}
                    title={
                      tab.kind === "file"
                        ? `${tab.folder.alias}/${tab.path}`
                        : `Git Diff · ${tab.folder.alias}`
                    }
                    className={`inline-flex max-w-[190px] cursor-pointer items-center gap-2 border-r border-[var(--border)] px-3.5 text-[12.5px] transition ${
                      active
                        ? "bg-[var(--bg)] font-medium text-[var(--fg)]"
                        : "text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg-2)]"
                    }`}
                  >
                    {tab.kind === "file" ? (
                      <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--info)]" />
                    ) : (
                      <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                    )}
                    <span className="font-mono-code truncate text-[12px]">
                      {dirtyFiles.has(tab.id) ? "● " : ""}{label}
                    </span>
                    {confirmClose === tab.id && (
                      <button
                        className="shrink-0 text-xs text-[var(--danger)]"
                        onClick={(e) => {
                          e.stopPropagation();
                          closePopoutTab(tab.id);
                        }}
                      >
                        放弃
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (confirmClose === tab.id) setConfirmClose("");
                        else closePopoutTab(tab.id);
                      }}
                      aria-label="关闭标签页"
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

            <RightPanelTriggerBar
              open={showRightDrawer}
              activePanel={rightPanelState.panel}
              disabled={!activeProject}
              taskCount={activeProjectTasks.length}
              terminalCount={terminals.length}
              gitDirtyCount={
                currentGitSummary?.isGitRepo ? currentGitSummary.dirtyCount : 0
              }
              sideChatCount={activeSideChats.length}
              sideChatRunning={sideChatRunning}
              memoryCount={store.memoryFiles?.length}
              subagentCount={panelSubagents.length}
              subagentRunning={subagentRunning}
              onSelectPanel={handleSelectRightPanel}
            />
          </div>

          {/* Active Workspace Body + Optional Right Drawer */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <div className="flex min-h-0 min-w-0 flex-1">
              {/* Chat / Home View */}
              <div className={showChat ? "flex min-h-0 min-w-0 flex-1" : "hidden"}>
                <ChatPane
                  session={activeSession}
                  draft={activeSession ? composerDrafts.get(activeSession.id) : undefined}
                  onChangeDraft={setComposerDraft}
                  onRestoreDraft={restoreComposerDraft}
                  projectSessions={activeProjectSessions}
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
                  contextUsage={
                    activeSession
                      ? store.contextUsageBySession[activeSession.id] ?? null
                      : null
                  }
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
                  streamingMessageId={
                    activeSession
                      ? store.streamingMessageIdBySession[activeSession.id] ?? null
                      : null
                  }
                  recappingTitle={
                    activeSession
                      ? Boolean(store.recappingTitleBySession[activeSession.id])
                      : false
                  }
                  subagentRuns={activeSessionSubagents}
                  selectedSubagentId={
                    showRightDrawer && rightPanelState.panel === "subagent"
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
                  onSendBtw={handleSendBtwFromMainChat}
                  onRenameSession={store.renameSession}
                  onRecapTitle={store.recapSessionTitle}
                  onSetSessionArchived={store.setSessionArchived}
                  onForkSession={handleForkSession}
                  onSearchPaths={store.searchProjectPaths}
                  onListSkills={store.listSkills}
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
                    setRightPanelState({ open: true, panel: "tasks" });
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
                      sessions={activeProjectSessions}
                      servers={store.servers}
                      onOpenSession={(id) => panelContext.openSession(activeProject.id, id)}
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

              {showExperiments && activeProject && (
                <ExperimentBoard
                  key={activeProject.id}
                  project={activeProject}
                  experiments={experiments}
                  focusId={experimentTarget}
                  refresh={store.refreshExperiments}
                />
              )}

              {/* Unified Full-Page Settings View */}
              {showSettings && store.settings && (
                <div className="flex min-h-0 min-w-0 flex-1">
                  <SettingsView
                    panelContext={panelContext}
                    sessionsByProject={store.sessionsByProject}
                    foldersByProject={store.foldersByProject}
                    activeTab={settingsSubTab}
                    onChangeTab={setSettingsSubTab}
                    settings={store.settings}
                    models={store.models}
                    modelCatalog={store.modelCatalog}
                    builtinModels={store.builtinModels}
                    modelSettings={store.modelSettings}
                    onSaveModels={store.saveModelSettings}
                    onRefreshModels={store.refreshModels}
                    skillsRevision={store.skillsRevision}
                    onGetSkillsOverview={store.getSkillsOverview}
                    onReadSkillContent={store.readSkillContent}
                    onCreateSkill={store.createSkill}
                    onUpdateSkill={store.updateSkill}
                    onDeleteSkill={store.deleteSkill}
                    onSetSkillEnabled={store.setSkillEnabled}
                    onSaveSkillExtraPaths={store.saveSkillExtraPaths}
                    mcpRevision={store.mcpRevision}
                    onGetMcpSettings={store.getMcpSettings}
                    onSaveMcpServer={store.saveMcpServer}
                    onDeleteMcpServer={store.deleteMcpServer}
                    onSetMcpServerEnabled={store.setMcpServerEnabled}
                    onImportMcpJson={store.importMcpJson}
                    onTestMcpServer={store.testMcpServer}
                    updateState={store.updateState}
                    webHostStatus={store.webHostStatus}
                    onSaveWebHostConfig={store.saveWebHostConfig}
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

              {/* Popped-out Widescreen File & Git Diff Tabs */}
              {popoutTabs.map((tab) => {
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
                      {tab.kind === "file" ? (
                        <LazyFileViewerTab
                          folder={tab.folder}
                          path={tab.path}
                          active={visible}
                          editRequest={tab.editRequest}
                          onDirty={(dirty) => {
                            setConfirmClose("");
                            setDirtyFiles((prev) => {
                              const next = new Set(prev);
                              if (dirty) next.add(tab.id);
                              else next.delete(tab.id);
                              return next;
                            });
                          }}
                          onSaved={() => {
                            if (targetFolder?.id === tab.folder.id) void loadGitSummary(targetFolder);
                          }}
                        />
                      ) : (
                        <LazyGitDiffTab
                          folder={tab.folder}
                          initialFilePath={tab.initialFilePath}
                          onOpenFile={openPopoutFile}
                        />
                      )}
                    </Suspense>
                  </div>
                );
              })}
            </div>

            {/* Keep the right panel mounted to preserve terminal sessions. */}
            {showRightDrawer && (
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
            )}
            <aside
              style={{ width: sidebarLayout.widths.right }}
              className={
                showRightDrawer
                  ? "flex h-full min-w-0 shrink-0 flex-col border-l border-[var(--border)] bg-[var(--bg-drawer)]"
                  : "hidden"
              }
              aria-label="右面板"
            >
              <RightPanelShell
                ctx={panelContext}
                agentView={agentView}
                onAgentView={setAgentView}
                onManageRoles={() => openSettings("roles")}
                jobTarget={jobTarget}
                onTerminalView={(background) => {
                  setJobTarget(background ? {} : null);
                  if (!background && targetFolder && !terminals.some((t) => t.folder.id === targetFolder.id)) {
                    createTerminalInstance(targetFolder);
                  }
                }}
                writes={writes}
                showWrites={showWrites}
                artifactTarget={artifactTarget?.projectId === activeProject?.id ? artifactTarget : undefined}
                visible={showRightDrawer}
                activePanel={rightPanelState.panel}
                project={activeProject}
                folders={activeProjectFolders}
                servers={store.servers}
                targetFolder={targetFolder}
                onSelectFolder={setManualFolderId}
                onClose={() => {
                  uiNavGenRef.current += 1;
                  setRightPanelState((prev) => ({ ...prev, open: false }));
                }}
                tasks={activeProjectTasks}
                focusedTaskId={focusedTaskId}
                onSelectTask={setFocusedTaskId}
                onCreateTask={store.createTask}
                onUpdateTask={store.updateTask}
                onDeleteTask={store.deleteTask}
                onLaunchTaskSession={(t, fid) =>
                  void handleLaunchTaskSession(t, fid)
                }
                onOpenTaskSession={(id) => {
                  if (activeProject) panelContext.openSession(activeProject.id, id);
                }}
                onOpenFullTasksBoard={() => setActiveTabId("tasks")}
                memoryFiles={store.memoryFiles}
                filesRefreshNonce={filesRefreshNonce}
                onRefreshFiles={() => setFilesRefreshNonce((n) => n + 1)}
                onPopoutFile={openPopoutFile}
                gitSummary={currentGitSummary}
                gitSummaryFolderKey={gitState.folderKey}
                gitLoading={currentGitLoading}
                gitError={currentGitError}
                gitRefreshEpoch={gitRefreshEpoch}
                onRefreshGit={() => {
                  if (targetFolder) {
                    void loadGitSummary(targetFolder);
                  }
                }}
                onPopoutDiff={(folder) => openPopoutDiff(folder)}
                terminals={terminals}
                activeTerminalId={activeTerminalId}
                onSelectTerminal={(termId) => {
                  const chosen = terminals.find((t) => t.id === termId);
                  if (chosen) {
                    setActiveTerminalByFolder((prev) => ({
                      ...prev,
                      [chosen.folder.id]: termId,
                    }));
                  }
                }}
                onCreateTerminal={createTerminalInstance}
                onCloseTerminal={closeTerminalInstance}
                mainSession={activeSession}
                projectSessions={activeProjectSessions}
                sideChats={activeSideChats}
                activeSideChatId={activeSideChatId}
                sideChatDraftsByKey={composerDrafts}
                onChangeSideChatDraft={setComposerDraft}
                onTransferSideChatDraft={moveComposerDraft}
                onRestoreSideChatDraft={restoreComposerDraft}
                messagesBySession={store.messagesBySession}
                liveSpeedBySession={store.liveSpeedBySession}
                streamingMessageIdBySession={store.streamingMessageIdBySession}
                models={store.models}
                modelCatalog={store.modelCatalog}
                onSelectSideChat={(sid) => {
                  if (!activeSession) return;
                  uiNavGenRef.current += 1;
                  setActiveSideChatByMain((prev) => ({
                    ...prev,
                    [activeSession.id]: sid,
                  }));
                }}
                onCreateSideChat={() => handleCreateSideChat()}
                onSendSidePrompt={handleSendSidePrompt}
                onSearchPaths={store.searchProjectPaths}
                onListSkills={store.listSkills}
                onAbortSideChat={store.abortSession}
                onUpdateSideChatConfig={store.updateSessionConfig}
                onDeleteSideChat={handleDeleteSideChat}
                onPromoteSideChat={handlePromoteSideChat}
                onLoadSessionMessages={store.loadSessionMessages}
                onForkSession={handleForkSession}
                subagentRuns={panelSubagents}
                selectedSubagentRun={selectedSubagentRun}
                todosBySession={store.todosBySession}
                sessionStatsBySession={store.sessionStatsBySession}
                contextUsageBySession={store.contextUsageBySession}
                pendingQuestions={store.pendingQuestions}
                pendingApprovals={store.pendingApprovals}
                folderMap={activeFolderMap}
                serverMap={serverMap}
                onSelectSubagent={handleSelectSubagent}
                onLoadSessionTodos={store.loadSessionTodos}
                onLoadSessionTokenStats={store.loadSessionTokenStats}
                onSendSubagentPrompt={store.sendPrompt}
                onPauseSubagent={store.pauseSubagent}
                onResumeSubagent={store.resumeSubagent}
                onRespondQuestion={store.respondQuestion}
                onRespondApproval={store.respondApproval}
              />
            </aside>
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
                    displayStatus(activeSession) === "running" ||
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
          {webMode && (
            <span className="inline-flex items-center gap-1.5">
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  webConnection === "connected"
                    ? "bg-[var(--success)]"
                    : webConnection === "connecting" ||
                        webConnection === "reconnecting"
                      ? "bg-[var(--working)]"
                      : "bg-[var(--danger)]"
                }`}
              />
              <span>
                {webConnection === "reconnecting"
                  ? "重连中…"
                  : webConnection === "disconnected"
                    ? "已断开"
                    : "Web"}
              </span>
            </span>
          )}
          {webMode && webAuth.passwordRequired && (
            <>
              {webLogoutError && (
                <span className="text-[var(--danger)]">{webLogoutError}</span>
              )}
              <button
                type="button"
                disabled={webLoggingOut}
                onClick={() => void handleWebLogout()}
                className="inline-flex items-center gap-1 transition hover:text-[var(--fg)] disabled:opacity-50"
              >
                <LogOut className="h-3 w-3" />
                退出
              </button>
            </>
          )}
          {webMode ? (
            <span>v{store.updateState?.currentVersion ?? webAuth.version ?? "0.8.1"}</span>
          ) : (
            <button
              type="button"
              onClick={() => setUpdateModalOpen(true)}
              className="transition hover:text-[var(--fg)]"
            >
              v{store.updateState?.currentVersion ?? "0.8.1"}
            </button>
          )}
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
            setPopoutTabs((prev) => {
              const removedIds = new Set(
                prev.filter((t) => t.folder.projectId === id).map((t) => t.id)
              );
              if (removedIds.size === 0) return prev;
              setActiveTabId((curr) => (removedIds.has(curr) ? "chat" : curr));
              return prev.filter((t) => t.folder.projectId !== id);
            });
            setTerminals((prev) => {
              const removedFolderIds = new Set(
                prev
                  .filter((t) => t.folder.projectId === id)
                  .map((t) => t.folder.id)
              );
              if (removedFolderIds.size > 0) {
                setActiveTerminalByFolder((curr) => {
                  const next = { ...curr };
                  for (const fid of removedFolderIds) delete next[fid];
                  return next;
                });
              }
              return prev.filter((t) => t.folder.projectId !== id);
            });
          }}
          onAddFolder={store.addFolder}
          onUpdateFolder={store.updateFolder}
          onRemoveFolder={async (id) => {
            await store.removeFolder(id);
            setPopoutTabs((prev) => {
              const removedIds = new Set(
                prev.filter((t) => t.folder.id === id).map((t) => t.id)
              );
              if (removedIds.size === 0) return prev;
              setActiveTabId((curr) => (removedIds.has(curr) ? "chat" : curr));
              return prev.filter((t) => t.folder.id !== id);
            });
            setTerminals((prev) => prev.filter((t) => t.folder.id !== id));
            setActiveTerminalByFolder((curr) => {
              if (!(id in curr)) return curr;
              const next = { ...curr };
              delete next[id];
              return next;
            });
          }}
          onDeleteSession={store.deleteSession}
          onCompleteSshDirectory={store.completeSshDirectory}
        />
      )}

      {/* Software Update Modal */}
      {!webMode && updateModalOpen && (
        <UpdateModal
          updateState={
            store.updateState ??
            ({
              revision: 0,
              status: "idle",
              currentVersion: "0.8.1",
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
    </ExperimentContext.Provider>
    </SessionDisplayStatus.Provider>
  );
};

export default App;
