import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  TAURI_EVENTS,
  type AgentSessionRecord,
  type AppSettings,
  type ApprovalDecision,
  type ApprovalMode,
  type ApprovalRequest,
  type AskUserQuestionRequest,
  type AskUserQuestionResponse,
  type ChatMessageView,
  type CreateSessionInput,
  type CreateSideChatInput,
  type CreateSkillInput,
  type CreateTaskInput,
  type ForkSessionInput,
  type GlobalTokenStatsQuery,
  type GlobalTokenStatsResponse,
  type ImportMcpJsonInput,
  type ImportSshServersResult,
  type InstallUpdateResult,
  type ManagedSkillItem,
  type McpConnectionTestResult,
  type McpSettingsOverview,
  type MemoryFileEntry,
  type ModelCatalogItem,
  type ModelSettings,
  type SaveMcpServerInput,
  type SaveModelSettingsInput,
  type SaveSkillPathsInput,
  type Project,
  type ProjectFolder,
  type ProjectFolderInput,
  type ProjectInput,
  type ProjectTask,
  type ProjectExperiment,
  type PromptReference,
  type PromptSkillInvocation,
  type SessionContextUsage,
  type SessionKind,
  type SessionStreamEvent,
  type SessionTodoState,
  type SessionTokenStats,
  type SetMcpServerEnabledInput,
  type SetSkillEnabledInput,
  type SkillCatalogItem,
  type SkillFileContent,
  type SkillsOverview,
  type SshConfigDiscoveryResult,
  type SshImportConflictStrategy,
  type SshPathCompletionResult,
  type SshServer,
  type SshServerInput,
  type StateChangeScope,
  type TestMcpServerInput,
  type UpdateSkillInput,
  type UpdateState,
  type UpdateTaskInput,
  type UpdateWebHostConfigInput,
  type WebHostStatus,
  type WorkspacePathSearchKind,
  type WorkspacePathSearchResult,
} from "@marisa/shared";
import {
  hasLiveBackend,
  invokeCmd,
  isTauriRuntime,
  isWebHostRuntime,
  listenEvent,
} from "../lib/tauri";
import { subscribeWebResync } from "../lib/webClient";
import { buildModelOptions, EMPTY_MODEL_SETTINGS, type ModelOption } from "../lib/modelOptions";
import { deriveSideChatTitle, isSideChatSession } from "../lib/rightPanel";
import {
  findOwningStandardSessionId,
  isArchivedSession,
} from "../lib/sessionArchive";
import {
  clearUnreadSessionIds,
  isUnreadSessionEvent,
  readUnreadSessionIds,
  writeUnreadSessionIds,
} from "../lib/sessionUnread";
import { parseCompactCommand, stripMessageDecorationsForTitle } from "../lib/composer";
import { createSerializedSettingsUpdater } from "../lib/settingsDraft";
import { pickNewerContextUsage } from "../lib/contextStatus";
import { estimateTokensFromText } from "../lib/tokenFormat";
import {
  bindMessageEntryId,
  evaluateHistoryLoadGuard,
  isNewerProjectSessionSnapshot,
  isOptimisticUserMessage,
  normalizeSessionHistory,
  resolvePersistedForkTarget,
  selectStaleTurnSessionsAfterResync,
  sessionErrorMessage,
  type ForkFallbackHint,
} from "../lib/messageActions";
import {
  collectAncestorSessionIds,
  collectDescendantSubagents,
} from "../lib/subagents";
import {
  applyProjectSessionsSnapshot,
  beginPendingSnapshot,
  beginSessionSnapshot,
  captureStatusSeq,
  collectFolderSeedSessionIds,
  collectProjectSeedSessionIds,
  createCommitBoundReleaseQueue,
  createInFlightEpochGuard,
  createKeyedSerialQueue,
  createPendingReconcileTracker,
  createSessionStatusTracker,
  createSettingsSyncTracker,
  endPendingSnapshot,
  endSessionSnapshot,
  isSessionDeleted,
  isSessionRecordDeleted,
  observeSessionArchiveRevisions,
  preserveNewerArchiveState,
  pruneSessionList,
  resolveDeletedSessionIds,
  pruneSubagentsByParent,
  reconcileFolderSnapshot,
  reconcilePendingSnapshot,
  reconcileProjectSnapshot,
  reconcileSessionSnapshot,
  reconcileSubagentsByParentSnapshot,
  recordPendingArrived,
  recordPendingResolved,
  recordPendingSessionsEvicted,
  recordSessionArchiveEvent,
  recordSessionConfigEvent,
  recordSessionsDeleted,
  recordSessionStatusEvent,
  recordSessionTitleEvent,
  sessionArchiveRevision,
  shouldApplySessionArchiveResult,
  shouldApplySessionCommandResult,
  shouldApplySessionConfigResult,
} from "./storeReconcile";

export interface ForkSessionRequest {
  sourceSessionId: string;
  messageId?: string | null;
  title?: string;
  fallback?: ForkFallbackHint | null;
  /** Optional guard checked right before auto-navigating after async loads finish. */
  shouldAutoNavigate?: () => boolean;
}

export interface ForkSessionOutcome {
  session: AgentSessionRecord;
  navigated: boolean;
}

export interface LiveStreamingSpeed {
  messageId: string;
  outputTokens: number;
  elapsedMs: number;
  outputTokensPerSec: number | null;
  estimated: boolean;
}

export interface SessionStatsLoadState {
  loading: boolean;
  error: string | null;
}

interface StreamSpeedTracker {
  messageId: string;
  startedAt: number;
  firstDeltaAt: number | null;
  lastUpdatedAt: number;
  streamedText: string;
  hasExactProgress: boolean;
}

export interface SubagentRunSummary {
  subSession: AgentSessionRecord;
  folderAlias: string;
  prompt: string;
  summary?: string;
  isError?: boolean;
  completed: boolean;
  steers?: Array<{ text: string; timestamp: string }>;
}

const isSessionActiveStatus = (status: AgentSessionRecord["status"]) =>
  status === "running" ||
  status === "starting" ||
  status === "waiting_approval" ||
  status === "waiting_input";

export interface MarisaStore {
  loading: boolean;
  projectDataLoading: boolean;
  projectDataError: string | null;
  error: string | null;
  clearError: () => void;
  settings: AppSettings | null;
  models: ModelOption[];
  modelCatalog: Map<string, ModelOption>;
  builtinModels: ModelCatalogItem[];
  modelSettings: ModelSettings;
  servers: SshServer[];
  projects: Project[];
  activeProjectId: string | null;
  setActiveProjectId: (id: string | null) => void;
  selectProjectSession: (projectId: string, sessionId: string | null) => void;
  folders: ProjectFolder[];
  foldersByProject: Record<string, ProjectFolder[]>;
  tasks: ProjectTask[];
  experiments: ProjectExperiment[] | null;
  refreshExperiments: (projectId: string) => Promise<void>;
  memoryFiles: MemoryFileEntry[] | null;
  sessions: AgentSessionRecord[];
  sessionsByProject: Record<string, AgentSessionRecord[]>;
  activeSessionId: string | null;
  setActiveSessionId: (id: string | null) => void;
  unreadSessionIds: ReadonlySet<string>;
  markSessionRead: (sessionId: string) => void;
  messagesBySession: Record<string, ChatMessageView[]>;
  todosBySession: Record<string, SessionTodoState>;
  todoCompletedHiddenBySession: Record<string, number[]>;
  sessionStatsBySession: Record<string, SessionTokenStats>;
  contextUsageBySession: Record<string, SessionContextUsage>;
  sessionStatsStateBySession: Record<string, SessionStatsLoadState>;
  liveSpeedBySession: Record<string, LiveStreamingSpeed>;
  streamingMessageIdBySession: Record<string, string>;
  recappingTitleBySession: Record<string, boolean>;
  tokenUsageRevision: number;
  workspaceTurnRevision: number;
  skillsRevision: number;
  mcpRevision: number;
  subagentsByParent: Record<string, SubagentRunSummary[]>;
  pendingQuestions: AskUserQuestionRequest[];
  pendingApprovals: ApprovalRequest[];
  updateState: UpdateState | null;
  webHostStatus: WebHostStatus | null;

  // Actions
  refreshAll: () => Promise<void>;
  refreshProjectData: (projectId: string) => Promise<void>;
  fetchProjectSessions: (projectId: string) => Promise<AgentSessionRecord[]>;
  refreshModels: () => Promise<void>;
  saveModelSettings: (input: SaveModelSettingsInput) => Promise<ModelSettings>;
  getSkillsOverview: () => Promise<SkillsOverview>;
  readSkillContent: (
    id: string,
    relativePath?: string | null
  ) => Promise<SkillFileContent>;
  createSkill: (input: CreateSkillInput) => Promise<ManagedSkillItem>;
  updateSkill: (input: UpdateSkillInput) => Promise<ManagedSkillItem>;
  deleteSkill: (id: string) => Promise<boolean>;
  setSkillEnabled: (input: SetSkillEnabledInput) => Promise<SkillsOverview>;
  saveSkillExtraPaths: (input: SaveSkillPathsInput) => Promise<SkillsOverview>;
  getMcpSettings: () => Promise<McpSettingsOverview>;
  saveMcpServer: (input: SaveMcpServerInput) => Promise<McpSettingsOverview>;
  deleteMcpServer: (name: string) => Promise<McpSettingsOverview>;
  setMcpServerEnabled: (
    input: SetMcpServerEnabledInput
  ) => Promise<McpSettingsOverview>;
  importMcpJson: (input: ImportMcpJsonInput) => Promise<McpSettingsOverview>;
  testMcpServer: (input: TestMcpServerInput) => Promise<McpConnectionTestResult>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>;
  saveWebHostConfig: (input: UpdateWebHostConfigInput) => Promise<WebHostStatus>;
  checkForUpdates: (silent?: boolean) => Promise<UpdateState | null>;
  downloadUpdate: () => Promise<UpdateState | null>;
  cancelUpdateDownload: () => Promise<UpdateState | null>;
  installUpdate: (options?: {
    expectedTag?: string;
    expectedSha256?: string;
  }) => Promise<InstallUpdateResult>;
  openUpdateReleasePage: () => Promise<boolean>;

  createServer: (input: SshServerInput) => Promise<SshServer>;
  updateServer: (id: string, input: Partial<SshServerInput>) => Promise<SshServer>;
  deleteServer: (id: string) => Promise<void>;
  connectServer: (id: string) => Promise<SshServer>;
  disconnectServer: (id: string) => Promise<SshServer>;
  deployServerAgent: (id: string, force?: boolean) => Promise<SshServer>;
  discoverSshConfigHosts: () => Promise<SshConfigDiscoveryResult>;
  completeSshDirectory: (
    serverId: string,
    pathInput?: string,
    limit?: number
  ) => Promise<SshPathCompletionResult>;
  importSshConfigHosts: (
    inputs: SshServerInput[],
    conflictStrategy?: SshImportConflictStrategy,
    overwritePolicy?: boolean
  ) => Promise<ImportSshServersResult>;

  createProject: (input: ProjectInput) => Promise<Project>;
  updateProject: (id: string, input: Partial<ProjectInput>) => Promise<Project>;
  deleteProject: (id: string) => Promise<void>;
  addFolder: (input: ProjectFolderInput) => Promise<ProjectFolder>;
  updateFolder: (
    id: string,
    input: Partial<Omit<ProjectFolderInput, "projectId">>
  ) => Promise<ProjectFolder>;
  removeFolder: (id: string) => Promise<void>;

  createTask: (input: CreateTaskInput) => Promise<ProjectTask>;
  updateTask: (taskId: string, patch: UpdateTaskInput) => Promise<ProjectTask>;
  deleteTask: (taskId: string) => Promise<void>;

  readMemoryFile: (projectId: string, path: string) => Promise<string>;
  writeMemoryFile: (projectId: string, path: string, content: string) => Promise<void>;
  deleteMemoryFile: (projectId: string, path: string) => Promise<void>;

  createSession: (input: CreateSessionInput) => Promise<AgentSessionRecord>;
  forkSession: (request: ForkSessionRequest) => Promise<ForkSessionOutcome>;
  createSideChat: (input: CreateSideChatInput) => Promise<AgentSessionRecord>;
  promoteSideChat: (
    sessionId: string,
    title?: string
  ) => Promise<AgentSessionRecord>;
  deleteSession: (
    sessionId: string,
    options?: {
      expectedSessionKind?: SessionKind;
      expectedParentSessionId?: string | null;
    }
  ) => Promise<void>;
  loadSessionMessages: (sessionId: string) => Promise<void>;
  loadSessionTodos: (sessionId: string) => Promise<void>;
  loadSessionTokenStats: (sessionId: string) => Promise<SessionTokenStats | null>;
  getGlobalTokenStats: (
    query?: GlobalTokenStatsQuery
  ) => Promise<GlobalTokenStatsResponse>;
  sendPrompt: (
    sessionId: string,
    text: string,
    streamingBehavior?: "steer" | "followUp",
    options?: {
      expectedSessionKind?: SessionKind;
      expectedParentSessionId?: string | null;
      images?: import("@marisa/shared").PromptImage[];
      references?: PromptReference[];
      skill?: PromptSkillInvocation | null;
    }
  ) => Promise<void>;
  searchProjectPaths: (args: {
    projectId: string;
    folderId?: string | null;
    query?: string;
    kind?: WorkspacePathSearchKind;
    limit?: number;
  }) => Promise<WorkspacePathSearchResult>;
  listSkills: (args: {
    projectId?: string | null;
    folderId?: string | null;
  }) => Promise<SkillCatalogItem[]>;
  abortSession: (sessionId: string) => Promise<void>;
  renameSession: (sessionId: string, title: string) => Promise<AgentSessionRecord>;
  recapSessionTitle: (
    sessionId: string,
    hint?: string | null
  ) => Promise<AgentSessionRecord>;
  setSessionArchived: (
    sessionId: string,
    archived: boolean
  ) => Promise<AgentSessionRecord>;
  updateSessionConfig: (
    sessionId: string,
    patch: {
      model?: string | null;
      thinkingLevel?: string | null;
      approvalMode?: ApprovalMode;
    }
  ) => Promise<void>;
  respondQuestion: (response: AskUserQuestionResponse) => Promise<void>;
  respondApproval: (decision: ApprovalDecision) => Promise<void>;
  pauseSubagent: (sessionId: string) => Promise<AgentSessionRecord>;
  resumeSubagent: (
    sessionId: string,
    opts?: {
      prompt?: string | null;
      model?: string | null;
      thinkingLevel?: string | null;
    }
  ) => Promise<AgentSessionRecord>;
  steerSubagent: (sessionId: string, text: string) => Promise<boolean>;
}

const DESKTOP_SELECTION = "marisa.desktop.selection";

function readDesktopSelection() {
  if (!isTauriRuntime()) return null;
  try {
    const saved = JSON.parse(localStorage.getItem(DESKTOP_SELECTION) ?? "null");
    if (typeof saved?.projectId === "string" && typeof saved.sessionId === "string") {
      return { projectId: saved.projectId as string, sessionId: saved.sessionId as string };
    }
  } catch {
    // Storage can be unavailable in a WebView.
  }
  return null;
}

export function useMarisaStore(): MarisaStore {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [builtinModels, setBuiltinModels] = useState<ModelCatalogItem[]>([]);
  const [modelSettings, setModelSettings] = useState(EMPTY_MODEL_SETTINGS);
  const modelOptions = useMemo(() => buildModelOptions(builtinModels, modelSettings), [builtinModels, modelSettings]);
  const [servers, setServers] = useState<SshServer[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectIdState] = useState<string | null>(null);
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  const [projectDataError, setProjectDataError] = useState<string | null>(null);
  const [folders, setFolders] = useState<ProjectFolder[]>([]);
  const [foldersByProject, setFoldersByProject] = useState<Record<string, ProjectFolder[]>>({});
  const [experiments, setExperiments] = useState<ProjectExperiment[] | null>(null);
  const [tasks, setTasks] = useState<ProjectTask[]>([]);
  const [memoryFiles, setMemoryFiles] = useState<MemoryFileEntry[] | null>(null);
  const [sessions, setSessions] = useState<AgentSessionRecord[]>([]);
  const [sessionsByProject, setSessionsByProject] = useState<Record<string, AgentSessionRecord[]>>({});
  const [activeSessionId, setActiveSessionIdState] = useState<string | null>(null);
  const [unreadSessionIds, setUnreadSessionIds] = useState(readUnreadSessionIds);
  const markSessionRead = useCallback((sessionId: string) => {
    setUnreadSessionIds((current) => clearUnreadSessionIds(current, new Set([sessionId])));
  }, []);
  useEffect(() => writeUnreadSessionIds(unreadSessionIds), [unreadSessionIds]);

  const onDaemonResync = useRef<(() => void) | null>(null);
  const [messagesBySession, setMessagesBySession] = useState<
    Record<string, ChatMessageView[]>
  >({});
  const messagesBySessionRef = useRef<Record<string, ChatMessageView[]>>(
    messagesBySession
  );
  messagesBySessionRef.current = messagesBySession;
  const [todosBySession, setTodosBySession] = useState<
    Record<string, SessionTodoState>
  >({});
  const [todoCompletedHiddenBySession, setTodoCompletedHiddenBySession] = useState<
    Record<string, number[]>
  >({});
  const [sessionStatsBySession, setSessionStatsBySession] = useState<
    Record<string, SessionTokenStats>
  >({});
  const [contextUsageBySession, setContextUsageBySession] = useState<
    Record<string, SessionContextUsage>
  >({});
  const [sessionStatsStateBySession, setSessionStatsStateBySession] = useState<
    Record<string, SessionStatsLoadState>
  >({});
  const [liveSpeedBySession, setLiveSpeedBySession] = useState<
    Record<string, LiveStreamingSpeed>
  >({});
  const liveSpeedBySessionRef = useRef<Record<string, LiveStreamingSpeed>>(
    liveSpeedBySession
  );
  liveSpeedBySessionRef.current = liveSpeedBySession;
  const [streamingMessageIdBySession, setStreamingMessageIdBySession] = useState<
    Record<string, string>
  >({});
  const streamingMessageIdBySessionRef = useRef<Record<string, string>>(
    streamingMessageIdBySession
  );
  streamingMessageIdBySessionRef.current = streamingMessageIdBySession;
  const activeTurnAssistantIdsRef = useRef<Record<string, string[]>>({});
  const historyLoadedBySessionRef = useRef<Set<string>>(new Set());
  const liveSessionStatusRef = useRef<
    Record<string, AgentSessionRecord["status"]>
  >({});
  const liveTurnSeqCounterRef = useRef(0);
  const liveTurnTouchSeqRef = useRef<Record<string, number>>({});
  const sessionFetchBatchSeqRef = useRef(0);
  const sessionFetchSeqRef = useRef(0);
  const latestConfirmedSessionsByProjectRef = useRef<
    Record<
      string,
      {
        sessions: AgentSessionRecord[];
        batchSeq: number;
        resolvedSeq: number;
      }
    >
  >({});
  const sessionProjectByIdRef = useRef<Record<string, string>>({});
  const onProjectSessionsAppliedRef = useRef<
    | ((
        projectId: string,
        reconciled: AgentSessionRecord[],
        fetchStartLiveSeq: number
      ) => void)
    | null
  >(null);
  const [recappingTitleBySession, setRecappingTitleBySession] = useState<
    Record<string, boolean>
  >({});
  const [tokenUsageRevision, setTokenUsageRevision] = useState(0);
  const [workspaceTurnRevision, setWorkspaceTurnRevision] = useState(0);
  const [skillsRevision, setSkillsRevision] = useState(0);
  const [mcpRevision, setMcpRevision] = useState(0);
  const [subagentsByParent, setSubagentsByParent] = useState<
    Record<string, SubagentRunSummary[]>
  >({});
  const [pendingQuestions, setPendingQuestions] = useState<AskUserQuestionRequest[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);
  const [webHostStatus, setWebHostStatus] = useState<WebHostStatus | null>(null);

  const didRestoreSelection = useRef(false);
  useEffect(() => {
    if (!isTauriRuntime() || !activeProjectId || loadedProjectId !== activeProjectId) return;
    try {
      if (activeSessionId) {
        localStorage.setItem(DESKTOP_SELECTION, JSON.stringify({
          projectId: activeProjectId, sessionId: activeSessionId,
        }));
      } else {
        localStorage.removeItem(DESKTOP_SELECTION);
      }
    } catch {
      // Selection persistence is optional.
    }
  }, [activeProjectId, activeSessionId, loadedProjectId]);

  const activeProjectRef = useRef<string | null>(null);
  activeProjectRef.current = activeProjectId;
  const navigationGenRef = useRef(0);
  const projectRefreshSeqRef = useRef(0);
  const projectTreeRefreshSeqRef = useRef(0);
  const pendingSessionSwitchRef = useRef<{ projectId: string; sessionId: string | null } | null>(null);
  const foldersByProjectRef = useRef<Record<string, ProjectFolder[]>>(foldersByProject);
  foldersByProjectRef.current = foldersByProject;
  const sessionsByProjectRef = useRef<Record<string, AgentSessionRecord[]>>(sessionsByProject);
  sessionsByProjectRef.current = sessionsByProject;
  const activeSessionRef = useRef<string | null>(null);
  activeSessionRef.current = activeSessionId;

  const setActiveProjectId = useCallback((id: string | null) => {
    if (activeProjectRef.current !== id) {
      navigationGenRef.current += 1;
    }
    activeProjectRef.current = id;
    setActiveProjectIdState(id);
  }, []);

  const setActiveSessionId = useCallback((id: string | null) => {
    if (activeSessionRef.current !== id) {
      navigationGenRef.current += 1;
    }
    activeSessionRef.current = id;
    setActiveSessionIdState(id);
  }, []);
  const sessionsRef = useRef<AgentSessionRecord[]>(sessions);
  sessionsRef.current = sessions;
  const subagentsByParentRef = useRef<Record<string, SubagentRunSummary[]>>(subagentsByParent);
  subagentsByParentRef.current = subagentsByParent;
  const todosBySessionRef = useRef<Record<string, SessionTodoState>>(todosBySession);
  todosBySessionRef.current = todosBySession;
  const [snapshotCommitGen, setSnapshotCommitGen] = useState(0);
  const snapshotCommitGenRef = useRef(0);
  const streamEpochGuardRef = useRef(createInFlightEpochGuard());
  const todoEpochGuardRef = useRef(createInFlightEpochGuard());
  const statsEpochGuardRef = useRef(createInFlightEpochGuard());
  const sessionSnapshotEpochRef = useRef(createInFlightEpochGuard());
  const folderSnapshotEpochRef = useRef(createInFlightEpochGuard());
  const configQueueRef = useRef(createKeyedSerialQueue());
  const archiveQueueRef = useRef(createKeyedSerialQueue());
  const settingsSyncTrackerRef = useRef(createSettingsSyncTracker());
  const refreshAllSeqRef = useRef(0);
  const projectRevisionRef = useRef(0);
  const questionTrackerRef = useRef(createPendingReconcileTracker());
  const approvalTrackerRef = useRef(createPendingReconcileTracker());
  const statusTrackerRef = useRef(createSessionStatusTracker());
  const commitBoundReleasesRef = useRef(createCommitBoundReleaseQueue());
  const speedTrackersRef = useRef<Record<string, StreamSpeedTracker>>({});
  const contextEventSeqRef = useRef<Record<string, number>>({});
  const sessionStatsLoadedRef = useRef<Set<string>>(new Set());
  const sessionStatsAttemptedRef = useRef<Set<string>>(new Set());

  const scheduleCommitBoundRelease = useCallback((release: () => void) => {
    const targetGen = ++snapshotCommitGenRef.current;
    commitBoundReleasesRef.current.schedule(targetGen, release);
    setSnapshotCommitGen(targetGen);
  }, []);

  useEffect(() => {
    commitBoundReleasesRef.current.drainCommitted(snapshotCommitGen);
  }, [snapshotCommitGen]);

  useEffect(() => {
    return () => {
      commitBoundReleasesRef.current.drainAll();
    };
  }, []);

  const clearError = useCallback(() => setError(null), []);
  const latestUpdateRevisionRef = useRef<number>(-1);

  const applyUpdateState = useCallback((next: UpdateState | null): boolean => {
    if (!next) return false;
    if (next.revision < latestUpdateRevisionRef.current) {
      return false;
    }
    latestUpdateRevisionRef.current = next.revision;
    setUpdateState((prev) =>
      prev && next.revision < prev.revision ? prev : next
    );
    return true;
  }, []);

  const wrapErr = useCallback(async <T,>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      throw e;
    }
  }, []);

  const experimentsRefreshSeq = useRef(0);
  const refreshExperiments = useCallback(async (projectId: string) => {
    if (activeProjectRef.current !== projectId) return;
    const seq = ++experimentsRefreshSeq.current;
    const rows = await invokeCmd("list_experiments", { projectId });
    if (activeProjectRef.current === projectId && experimentsRefreshSeq.current === seq) {
      setExperiments(rows);
    }
  }, []);

  const memoryRefreshSeq = useRef(0);
  const refreshMemoryFiles = useCallback(async (projectId: string) => {
    if (activeProjectRef.current !== projectId) return;
    const seq = ++memoryRefreshSeq.current;
    const files = await invokeCmd("list_memory_files", { projectId });
    if (activeProjectRef.current === projectId && memoryRefreshSeq.current === seq) {
      setMemoryFiles(files);
    }
  }, []);

  const refreshProjectData = useCallback(
    async (projectId: string, sharedBatchSeq?: number) => {
      if (activeProjectRef.current !== projectId) {
        return;
      }
      const seq = ++projectRefreshSeqRef.current;
      const batchSeq = sharedBatchSeq ?? ++sessionFetchBatchSeqRef.current;
      const fetchStartLiveSeq = liveTurnSeqCounterRef.current;
      const sessionEpoch = sessionSnapshotEpochRef.current.begin(projectId, false);
      const folderEpoch = folderSnapshotEpochRef.current.begin(projectId, true);
      const statusSnap = beginSessionSnapshot(statusTrackerRef.current);
      let releaseDeferred = false;
      setProjectDataError(null);
      try {
        const [fldsRes, tksRes, experimentsRes, memsRes, sessRes] = await Promise.allSettled([
          invokeCmd("list_folders", { projectId }),
          invokeCmd("list_tasks", { projectId }),
          refreshExperiments(projectId),
          refreshMemoryFiles(projectId),
          invokeCmd("list_sessions", { projectId }).then((sessions) => ({
            sessions,
            resolvedSeq: ++sessionFetchSeqRef.current,
          })),
        ]);
      if (activeProjectRef.current !== projectId) {
        return;
      }
      const isLatestProjectRefresh = seq === projectRefreshSeqRef.current;

      const errors: string[] = [];
      const flds = fldsRes.status === "fulfilled" ? fldsRes.value : [];
      const applyFoldersSnapshot =
        isLatestProjectRefresh &&
        fldsRes.status === "fulfilled" &&
        folderSnapshotEpochRef.current.isCurrent(projectId, folderEpoch);
      const reconciledFolders = applyFoldersSnapshot
        ? reconcileFolderSnapshot(statusTrackerRef.current, flds)
        : reconcileFolderSnapshot(
            statusTrackerRef.current,
            foldersByProjectRef.current[projectId] ?? []
          );
      if (applyFoldersSnapshot) {
        if (!statusTrackerRef.current.deletedSeqByProject.has(projectId)) {
          foldersByProjectRef.current = {
            ...foldersByProjectRef.current,
            [projectId]: reconciledFolders,
          };
        }
        setFolders(() => reconcileFolderSnapshot(statusTrackerRef.current, flds));
        setFoldersByProject((prev) => {
          if (statusTrackerRef.current.deletedSeqByProject.has(projectId)) {
            if (!(projectId in prev)) return prev;
            const next = { ...prev };
            delete next[projectId];
            return next;
          }
          return {
            ...prev,
            [projectId]: reconcileFolderSnapshot(statusTrackerRef.current, flds),
          };
        });
      } else if (isLatestProjectRefresh && fldsRes.status === "rejected") {
        errors.push(
          fldsRes.reason instanceof Error
            ? fldsRes.reason.message
            : String(fldsRes.reason)
        );
      }

      if (isLatestProjectRefresh) {
        if (tksRes.status === "fulfilled") {
          setTasks(tksRes.value);
        } else {
          errors.push(
            tksRes.reason instanceof Error ? tksRes.reason.message : String(tksRes.reason)
          );
        }

        if (experimentsRes.status === "rejected") {
          errors.push(String(experimentsRes.reason));
        }
        if (memsRes.status === "rejected") {
          errors.push(
            memsRes.reason instanceof Error
              ? memsRes.reason.message
              : String(memsRes.reason)
          );
        }
      }

      const sessPayload = sessRes.status === "fulfilled" ? sessRes.value : null;
      const sess = sessPayload?.sessions ?? [];
      const sessIsLatest =
        sessPayload !== null &&
        isNewerProjectSessionSnapshot(
          { batchSeq, resolvedSeq: sessPayload.resolvedSeq },
          latestConfirmedSessionsByProjectRef.current[projectId]
        );
      const sessionSnapshot =
        sessPayload !== null && sessIsLatest
          ? applyProjectSessionsSnapshot({
              guard: sessionSnapshotEpochRef.current,
              tracker: statusTrackerRef.current,
              projectId,
              sessionEpoch,
              startSeq: statusSnap.startSeq,
              incoming: sess,
              currentSessions: sessionsRef.current,
              activeProjectId: activeProjectRef.current,
              activeSessionId: activeSessionRef.current,
            })
          : null;
      if (sessionSnapshot?.applied && sessPayload !== null) {
        const reconciledSessions = sessionSnapshot.sessions;
        latestConfirmedSessionsByProjectRef.current[projectId] = {
          sessions: reconciledSessions,
          batchSeq,
          resolvedSeq: sessPayload.resolvedSeq,
        };
        sessionsRef.current = reconciledSessions;
        sessionsByProjectRef.current = {
          ...sessionsByProjectRef.current,
          [projectId]: reconciledSessions,
        };
        setSessions(reconciledSessions);
        if (sessionSnapshot.clearActiveSession) {
          activeSessionRef.current = null;
          setActiveSessionId(null);
        }
        setSessionsByProject((prev) => {
          if (statusTrackerRef.current.deletedSeqByProject.has(projectId)) {
            if (!(projectId in prev)) return prev;
            const next = { ...prev };
            delete next[projectId];
            return next;
          }
          return {
            ...prev,
            [projectId]: reconcileSessionSnapshot(
              statusTrackerRef.current,
              prev[projectId] ?? [],
              sess,
              projectId,
              statusSnap.startSeq
            ),
          };
        });
      } else if (isLatestProjectRefresh && sessRes.status === "rejected") {
        errors.push(
          sessRes.reason instanceof Error
            ? sessRes.reason.message
            : String(sessRes.reason)
        );
      }

      if (isLatestProjectRefresh) {
        setLoadedProjectId(projectId);
        if (errors.length > 0) {
          const msg = errors.join("；");
          setProjectDataError(msg);
          setError(msg);
        } else {
          setProjectDataError(null);
          setError(null);
        }
      }

      // Reconstruct subagent index from persisted child sessions (supports arbitrary nesting depth)
      if (sessionSnapshot?.applied) {
        const folderAliasById = new Map(
          reconciledFolders.map((f) => [f.id, f.alias])
        );
        setSubagentsByParent((prev) =>
          reconcileSubagentsByParentSnapshot(
            statusTrackerRef.current,
            prev,
            sess,
            folderAliasById,
            projectId,
            statusSnap.startSeq,
            isSessionActiveStatus,
            (subSession, folderAlias, completed) => ({
              subSession,
              folderAlias,
              prompt: subSession.title,
              completed,
            })
          )
        );
      } else if (applyFoldersSnapshot) {
        const folderAliasById = new Map(
          reconciledFolders.map((f) => [f.id, f.alias])
        );
        if (folderAliasById.size > 0) {
          setSubagentsByParent((prev) => {
            let changed = false;
            const next: Record<string, SubagentRunSummary[]> = {};
            for (const [parentId, items] of Object.entries(prev)) {
              next[parentId] = items.map((item) => {
                const alias = item.subSession.folderId
                  ? folderAliasById.get(item.subSession.folderId)
                  : undefined;
                if (alias && alias !== item.folderAlias) {
                  changed = true;
                  return { ...item, folderAlias: alias };
                }
                return item;
              });
            }
            return changed ? next : prev;
          });
        }
      }

      releaseDeferred = true;
      scheduleCommitBoundRelease(() => {
        endSessionSnapshot(statusTrackerRef.current, statusSnap.token);
      });
      if (sessionSnapshot?.applied && sessPayload !== null) {
        onProjectSessionsAppliedRef.current?.(
          projectId,
          sessionSnapshot.sessions,
          fetchStartLiveSeq
        );
      }
    } finally {
      sessionSnapshotEpochRef.current.end(projectId);
      folderSnapshotEpochRef.current.end(projectId);
      if (!releaseDeferred) {
        endSessionSnapshot(statusTrackerRef.current, statusSnap.token);
      }
    }
  }, [refreshExperiments, refreshMemoryFiles, scheduleCommitBoundRelease]);

  const refreshAllProjectsTree = useCallback(
    async (projs: Project[], sharedBatchSeq?: number) => {
      const treeSeq = ++projectTreeRefreshSeqRef.current;
      const batchSeq = sharedBatchSeq ?? ++sessionFetchBatchSeqRef.current;
      const fetchStartLiveSeq = liveTurnSeqCounterRef.current;
      if (projs.length === 0) {
        foldersByProjectRef.current = {};
        sessionsByProjectRef.current = {};
        latestConfirmedSessionsByProjectRef.current = {};
        setFoldersByProject({});
        setSessionsByProject({});
        return;
      }
      const statusSnap = beginSessionSnapshot(statusTrackerRef.current);
      const epochs = new Map(
        projs.map((p) => [p.id, sessionSnapshotEpochRef.current.begin(p.id, false)])
      );
      const folderEpochs = new Map(
        projs.map((p) => [p.id, folderSnapshotEpochRef.current.begin(p.id, false)])
      );
      let releaseDeferred = false;
      try {
        const entries = await Promise.all(
          projs.map(async (p) => {
            const [fRes, sRes] = await Promise.allSettled([
              invokeCmd("list_folders", { projectId: p.id }),
              invokeCmd("list_sessions", { projectId: p.id }).then(
                (sessions) => ({
                  sessions,
                  resolvedSeq: ++sessionFetchSeqRef.current,
                })
              ),
            ]);
            return {
              projectId: p.id,
              folders: fRes.status === "fulfilled" ? fRes.value : null,
              sessions: sRes.status === "fulfilled" ? sRes.value : null,
            };
          })
        );
        if (treeSeq !== projectTreeRefreshSeqRef.current) {
          return;
        }
        const applyFoldersByProject = new Map(
          entries.map((e) => [
            e.projectId,
            e.folders !== null &&
              folderSnapshotEpochRef.current.isCurrent(
                e.projectId,
                folderEpochs.get(e.projectId)!
              ),
          ])
        );
        const nextFoldersRef: Record<string, ProjectFolder[]> = {};
        for (const e of entries) {
          if (statusTrackerRef.current.deletedSeqByProject.has(e.projectId)) {
            continue;
          }
          if (applyFoldersByProject.get(e.projectId)) {
            nextFoldersRef[e.projectId] = reconcileFolderSnapshot(
              statusTrackerRef.current,
              e.folders!
            );
          } else {
            nextFoldersRef[e.projectId] = reconcileFolderSnapshot(
              statusTrackerRef.current,
              foldersByProjectRef.current[e.projectId] ?? []
            );
          }
        }
        foldersByProjectRef.current = nextFoldersRef;
        setFoldersByProject((prev) => {
          const next: Record<string, ProjectFolder[]> = {};
          for (const e of entries) {
            if (statusTrackerRef.current.deletedSeqByProject.has(e.projectId)) {
              continue;
            }
            if (applyFoldersByProject.get(e.projectId)) {
              next[e.projectId] = reconcileFolderSnapshot(
                statusTrackerRef.current,
                e.folders!
              );
            } else {
              next[e.projectId] = reconcileFolderSnapshot(
                statusTrackerRef.current,
                prev[e.projectId] ?? []
              );
            }
          }
          return next;
        });
        const applySessionsByProject = new Map(
          entries.map((e) => [
            e.projectId,
            e.sessions !== null &&
              isNewerProjectSessionSnapshot(
                { batchSeq, resolvedSeq: e.sessions.resolvedSeq },
                latestConfirmedSessionsByProjectRef.current[e.projectId]
              ) &&
              sessionSnapshotEpochRef.current.isCurrent(
                e.projectId,
                epochs.get(e.projectId)!
              ),
          ])
        );
        const nextSessionsRef: Record<string, AgentSessionRecord[]> = {};
        const appliedProjects: Array<{
          projectId: string;
          reconciled: AgentSessionRecord[];
        }> = [];
        let updatedActiveSessions: {
          projectId: string;
          reconciled: AgentSessionRecord[];
          raw: AgentSessionRecord[];
        } | null = null;
        for (const e of entries) {
          if (statusTrackerRef.current.deletedSeqByProject.has(e.projectId)) {
            delete latestConfirmedSessionsByProjectRef.current[e.projectId];
            continue;
          }
          if (applySessionsByProject.get(e.projectId) && e.sessions !== null) {
            const currentSessions =
              activeProjectRef.current === e.projectId
                ? sessionsRef.current
                : sessionsByProjectRef.current[e.projectId] ?? [];
            const reconciled = reconcileSessionSnapshot(
              statusTrackerRef.current,
              currentSessions,
              e.sessions.sessions,
              e.projectId,
              statusSnap.startSeq
            );
            observeSessionArchiveRevisions(
              statusTrackerRef.current,
              reconciled
            );
            latestConfirmedSessionsByProjectRef.current[e.projectId] = {
              sessions: reconciled,
              batchSeq,
              resolvedSeq: e.sessions.resolvedSeq,
            };
            nextSessionsRef[e.projectId] = reconciled;
            appliedProjects.push({
              projectId: e.projectId,
              reconciled,
            });
            if (activeProjectRef.current === e.projectId) {
              updatedActiveSessions = {
                projectId: e.projectId,
                reconciled,
                raw: e.sessions.sessions,
              };
            }
          } else if (sessionsByProjectRef.current[e.projectId] !== undefined) {
            nextSessionsRef[e.projectId] = sessionsByProjectRef.current[e.projectId];
          }
        }
        sessionsByProjectRef.current = nextSessionsRef;
        setSessionsByProject((prev) => {
          const next: Record<string, AgentSessionRecord[]> = {};
          for (const e of entries) {
            if (statusTrackerRef.current.deletedSeqByProject.has(e.projectId)) {
              continue;
            }
            if (applySessionsByProject.get(e.projectId) && e.sessions !== null) {
              next[e.projectId] = reconcileSessionSnapshot(
                statusTrackerRef.current,
                prev[e.projectId] ?? [],
                e.sessions.sessions,
                e.projectId,
                statusSnap.startSeq
              );
            } else if (prev[e.projectId] !== undefined) {
              next[e.projectId] = prev[e.projectId];
            }
          }
          return next;
        });
        if (
          updatedActiveSessions &&
          activeProjectRef.current === updatedActiveSessions.projectId
        ) {
          const { projectId, reconciled, raw } = updatedActiveSessions;
          sessionsRef.current = reconciled;
          setSessions((prev) =>
            reconcileSessionSnapshot(
              statusTrackerRef.current,
              prev,
              raw,
              projectId,
              statusSnap.startSeq
            )
          );
          const folderAliasById = new Map(
            reconcileFolderSnapshot(
              statusTrackerRef.current,
              foldersByProjectRef.current[projectId] ?? []
            ).map((f) => [f.id, f.alias])
          );
          setSubagentsByParent((prev) =>
            reconcileSubagentsByParentSnapshot(
              statusTrackerRef.current,
              prev,
              raw,
              folderAliasById,
              projectId,
              statusSnap.startSeq,
              isSessionActiveStatus,
              (subSession, folderAlias, completed) => ({
                subSession,
                folderAlias,
                prompt: subSession.title,
                completed,
              })
            )
          );
          if (
            activeSessionRef.current !== null &&
            !reconciled.some((s) => s.id === activeSessionRef.current)
          ) {
            activeSessionRef.current = null;
            setActiveSessionId(null);
          }
        }
        releaseDeferred = true;
        scheduleCommitBoundRelease(() => {
          endSessionSnapshot(statusTrackerRef.current, statusSnap.token);
        });
        for (const item of appliedProjects) {
          onProjectSessionsAppliedRef.current?.(
            item.projectId,
            item.reconciled,
            fetchStartLiveSeq
          );
        }
      } finally {
        for (const pid of epochs.keys()) {
          sessionSnapshotEpochRef.current.end(pid);
        }
        for (const pid of folderEpochs.keys()) {
          folderSnapshotEpochRef.current.end(pid);
        }
        if (!releaseDeferred) {
          endSessionSnapshot(statusTrackerRef.current, statusSnap.token);
        }
      }
    },
    [scheduleCommitBoundRelease]
  );

  const selectProjectSession = useCallback(
    (projectId: string, sessionId: string | null) => {
      if (activeProjectRef.current === projectId) {
        setActiveSessionId(sessionId);
        return;
      }
      pendingSessionSwitchRef.current = { projectId, sessionId };
      setActiveProjectId(projectId);
      setActiveSessionId(sessionId);
    },
    []
  );

  const fetchProjectSessions = useCallback(
    async (projectId: string): Promise<AgentSessionRecord[]> => {
      const batchSeq = ++sessionFetchBatchSeqRef.current;
      const fetchStartLiveSeq = liveTurnSeqCounterRef.current;
      const sessionEpoch = sessionSnapshotEpochRef.current.begin(projectId, false);
      const statusSnap = beginSessionSnapshot(statusTrackerRef.current);
      let releaseDeferred = false;
      try {
        const sess = await invokeCmd("list_sessions", { projectId });
        const resolvedSeq = ++sessionFetchSeqRef.current;
        if (
          !isNewerProjectSessionSnapshot(
            { batchSeq, resolvedSeq },
            latestConfirmedSessionsByProjectRef.current[projectId]
          )
        ) {
          return sessionsByProjectRef.current[projectId] ?? [];
        }
        const currentSessions =
          activeProjectRef.current === projectId
            ? sessionsRef.current
            : sessionsByProjectRef.current[projectId] ?? [];
        const snapshot = applyProjectSessionsSnapshot({
          guard: sessionSnapshotEpochRef.current,
          tracker: statusTrackerRef.current,
          projectId,
          sessionEpoch,
          startSeq: statusSnap.startSeq,
          incoming: sess,
          currentSessions,
          activeProjectId: activeProjectRef.current,
          activeSessionId: activeSessionRef.current,
        });
        if (!snapshot.applied) {
          return snapshot.sessions;
        }
        const reconciled = snapshot.sessions;
        latestConfirmedSessionsByProjectRef.current[projectId] = {
          sessions: reconciled,
          batchSeq,
          resolvedSeq,
        };
        sessionsByProjectRef.current = {
          ...sessionsByProjectRef.current,
          [projectId]: reconciled,
        };
        setSessionsByProject((prev) => {
          if (statusTrackerRef.current.deletedSeqByProject.has(projectId)) {
            if (!(projectId in prev)) return prev;
            const next = { ...prev };
            delete next[projectId];
            return next;
          }
          return {
            ...prev,
            [projectId]: reconcileSessionSnapshot(
              statusTrackerRef.current,
              prev[projectId] ?? [],
              sess,
              projectId,
              statusSnap.startSeq
            ),
          };
        });
        if (activeProjectRef.current === projectId) {
          sessionsRef.current = reconciled;
          setSessions((prev) =>
            reconcileSessionSnapshot(
              statusTrackerRef.current,
              prev,
              sess,
              projectId,
              statusSnap.startSeq
            )
          );
          const folderAliasById = new Map(
            reconcileFolderSnapshot(
              statusTrackerRef.current,
              foldersByProjectRef.current[projectId] ?? []
            ).map((f) => [f.id, f.alias])
          );
          setSubagentsByParent((prev) =>
            reconcileSubagentsByParentSnapshot(
              statusTrackerRef.current,
              prev,
              sess,
              folderAliasById,
              projectId,
              statusSnap.startSeq,
              isSessionActiveStatus,
              (subSession, folderAlias, completed) => ({
                subSession,
                folderAlias,
                prompt: subSession.title,
                completed,
              })
            )
          );
          if (snapshot.clearActiveSession) {
            activeSessionRef.current = null;
            setActiveSessionId(null);
          }
        }
        releaseDeferred = true;
        scheduleCommitBoundRelease(() => {
          endSessionSnapshot(statusTrackerRef.current, statusSnap.token);
        });
        onProjectSessionsAppliedRef.current?.(
          projectId,
          reconciled,
          fetchStartLiveSeq
        );
        return reconciled;
      } finally {
        sessionSnapshotEpochRef.current.end(projectId);
        if (!releaseDeferred) {
          endSessionSnapshot(statusTrackerRef.current, statusSnap.token);
        }
      }
    },
    [scheduleCommitBoundRelease]
  );

  const refreshAllInternal = useCallback(async (): Promise<{
    ok: boolean;
    projectIds: string[];
    confirmedDeletedAll: boolean;
  }> => {
    const failedResult = {
      ok: false,
      projectIds: [] as string[],
      confirmedDeletedAll: false,
    };
    const refreshSeq = ++refreshAllSeqRef.current;
    const settingsRead = settingsSyncTrackerRef.current.beginRead();
    const statusSnap = beginSessionSnapshot(statusTrackerRef.current);
    const approvalSnap = beginPendingSnapshot(approvalTrackerRef.current);
    const questionSnap = beginPendingSnapshot(questionTrackerRef.current);
    let pendingReleasesDeferred = false;
    setLoading(true);
    try {
      let projectRevision = projectRevisionRef.current;
      const [cfg, mdls, modelCfg, srvs, initialProjects, approvals, questions, upd, webHost] = await Promise.all([
        invokeCmd("get_settings", {}),
        invokeCmd("list_models", {}).catch(() => [] as ModelCatalogItem[]),
        invokeCmd("get_model_settings", {}),
        invokeCmd("list_servers", {}),
        invokeCmd("list_projects", {}),
        invokeCmd("list_pending_approvals", {}).catch(() => null),
        invokeCmd("list_pending_questions", {}).catch(() => null),
        invokeCmd("get_update_state", {}).catch(() => null),
        isWebHostRuntime()
          ? Promise.resolve(null)
          : invokeCmd("get_web_host_status", {}).catch(() => null),
      ]);
      // Model discovery can still be in flight when the user creates a project.
      // Only refresh the stale list, keeping the rest of this startup snapshot.
      let projs = initialProjects;
      while (projectRevision !== projectRevisionRef.current && refreshSeq === refreshAllSeqRef.current) {
        projectRevision = projectRevisionRef.current;
        projs = await invokeCmd("list_projects", {});
      }
      if (refreshSeq !== refreshAllSeqRef.current) {
        return failedResult;
      }
      const liveProjects = reconcileProjectSnapshot(statusTrackerRef.current, projs);
      if (settingsSyncTrackerRef.current.canApplyRead(settingsRead)) {
        setSettings(cfg);
      }
      setBuiltinModels(mdls);
      setModelSettings(modelCfg);
      setServers(srvs);
      setProjects(() => reconcileProjectSnapshot(statusTrackerRef.current, projs));
      if (webHost !== null) {
        setWebHostStatus(webHost);
      }
      if (approvals !== null) {
        setPendingApprovals((prev) =>
          reconcilePendingSnapshot(
            approvalTrackerRef.current,
            prev,
            approvals,
            approvalSnap.startSeq
          )
        );
      }
      if (questions !== null) {
        setPendingQuestions((prev) =>
          reconcilePendingSnapshot(
            questionTrackerRef.current,
            prev,
            questions,
            questionSnap.startSeq
          )
        );
      }
      pendingReleasesDeferred = true;
      scheduleCommitBoundRelease(() => {
        endSessionSnapshot(statusTrackerRef.current, statusSnap.token);
        endPendingSnapshot(approvalTrackerRef.current, approvalSnap.token);
        endPendingSnapshot(questionTrackerRef.current, questionSnap.token);
      });
      applyUpdateState(upd);

      const saved = !didRestoreSelection.current && !activeProjectRef.current
        ? readDesktopSelection()
        : null;
      didRestoreSelection.current = true;
      const preferred = activeProjectRef.current ?? saved?.projectId;
      const nextProjId = liveProjects.find((p) => p.id === preferred)?.id
        ?? liveProjects[0]?.id ?? null;
      if (saved && nextProjId === saved.projectId) {
        pendingSessionSwitchRef.current = saved;
      }
      activeProjectRef.current = nextProjId;
      setActiveProjectId(nextProjId);
      if (nextProjId) {
        const batchSeq = ++sessionFetchBatchSeqRef.current;
        await Promise.all([
          refreshProjectData(nextProjId, batchSeq),
          refreshAllProjectsTree(liveProjects, batchSeq),
        ]);
        if (refreshSeq !== refreshAllSeqRef.current) {
          return failedResult;
        }
        return {
          ok: true,
          projectIds: liveProjects.map((p) => p.id),
          confirmedDeletedAll: false,
        };
      } else {
        projectRefreshSeqRef.current += 1;
        projectTreeRefreshSeqRef.current += 1;
        foldersByProjectRef.current = {};
        sessionsByProjectRef.current = {};
        latestConfirmedSessionsByProjectRef.current = {};
        setFolders([]);
        setFoldersByProject({});
        setTasks([]);
        setExperiments(null);
        setMemoryFiles(null);
        sessionsRef.current = [];
        setSessions([]);
        setSessionsByProject({});
        setSubagentsByParent({});
        activeSessionRef.current = null;
        setActiveSessionId(null);
        return {
          ok: true,
          projectIds: [],
          confirmedDeletedAll: true,
        };
      }
    } catch (e) {
      if (refreshSeq === refreshAllSeqRef.current) {
        setError(e instanceof Error ? e.message : String(e));
      }
      return failedResult;
    } finally {
      if (!pendingReleasesDeferred) {
        endSessionSnapshot(statusTrackerRef.current, statusSnap.token);
        endPendingSnapshot(approvalTrackerRef.current, approvalSnap.token);
        endPendingSnapshot(questionTrackerRef.current, questionSnap.token);
      }
      if (refreshSeq === refreshAllSeqRef.current) {
        setLoading(false);
      }
    }
  }, [
    applyUpdateState,
    refreshAllProjectsTree,
    refreshProjectData,
    scheduleCommitBoundRelease,
  ]);

  const refreshAll = useCallback(async () => {
    await refreshAllInternal();
  }, [refreshAllInternal]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (!activeProjectId) {
      projectRefreshSeqRef.current += 1;
      pendingSessionSwitchRef.current = null;
      setLoadedProjectId(null);
      setProjectDataError(null);
      setFolders([]);
      setTasks([]);
      setExperiments(null);
      setMemoryFiles(null);
      setSessions([]);
      setSubagentsByParent({});
      setActiveSessionId(null);
      return;
    }
    const pending = pendingSessionSwitchRef.current;
    const preserveSession = pending && pending.projectId === activeProjectId;
    if (preserveSession) {
      pendingSessionSwitchRef.current = null;
    }
    setLoadedProjectId(null);
    setProjectDataError(null);
    setFolders(foldersByProjectRef.current[activeProjectId] ?? []);
    setTasks([]);
    setExperiments(null);
    setMemoryFiles(null);
    setSessions(sessionsByProjectRef.current[activeProjectId] ?? []);
    setSubagentsByParent({});
    if (preserveSession) {
      setActiveSessionId(pending.sessionId);
    } else {
      setActiveSessionId(null);
    }
    void refreshProjectData(activeProjectId);
  }, [activeProjectId, refreshProjectData]);

  const isSessionCurrentlyActive = useCallback((sessionId: string): boolean => {
    const liveStatus = liveSessionStatusRef.current[sessionId];
    if (liveStatus !== undefined) {
      return isSessionActiveStatus(liveStatus);
    }
    const fromActive = sessionsRef.current.find((s) => s.id === sessionId);
    if (fromActive) {
      return isSessionActiveStatus(fromActive.status);
    }
    for (const list of Object.values(sessionsByProjectRef.current)) {
      const found = list.find((s) => s.id === sessionId);
      if (found) {
        return isSessionActiveStatus(found.status);
      }
    }
    for (const list of Object.values(subagentsByParentRef.current)) {
      const found = list.find((x) => x.subSession.id === sessionId);
      if (found) {
        return isSessionActiveStatus(found.subSession.status);
      }
    }
    return false;
  }, []);

  const getHistoryLoadGuard = useCallback(
    (sessionId: string) =>
      evaluateHistoryLoadGuard({
        hasStreamingMessage: Boolean(
          streamingMessageIdBySessionRef.current[sessionId]
        ),
        hasActiveTurnAssistants:
          (activeTurnAssistantIdsRef.current[sessionId]?.length ?? 0) > 0,
        isSessionActive: isSessionCurrentlyActive(sessionId),
        hasLocalMessages: messagesBySessionRef.current[sessionId] !== undefined,
      }),
    [isSessionCurrentlyActive]
  );

  const loadSessionMessages = useCallback(async (sessionId: string) => {
    if (getHistoryLoadGuard(sessionId).skipLoad) {
      return;
    }
    const guard = streamEpochGuardRef.current;
    const startEpoch = guard.begin(sessionId);
    try {
      const msgs = await invokeCmd("get_session_messages", { sessionId });
      // Avoid overwriting newer live streaming events or an active turn
      const postGuard = getHistoryLoadGuard(sessionId);
      if (!guard.isCurrent(sessionId, startEpoch) || postGuard.skipLoad) {
        return;
      }
      const normalized = normalizeSessionHistory(msgs);
      messagesBySessionRef.current = {
        ...messagesBySessionRef.current,
        [sessionId]: normalized,
      };
      if (postGuard.markHistoryComplete) {
        historyLoadedBySessionRef.current.add(sessionId);
      }
      setMessagesBySession((prev) => ({ ...prev, [sessionId]: normalized }));
      delete activeTurnAssistantIdsRef.current[sessionId];
      if (sessionId in streamingMessageIdBySessionRef.current) {
        const nextMap = { ...streamingMessageIdBySessionRef.current };
        delete nextMap[sessionId];
        streamingMessageIdBySessionRef.current = nextMap;
        setStreamingMessageIdBySession((prev) => {
          if (!(sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[sessionId];
          return next;
        });
      }
    } finally {
      guard.end(sessionId);
    }
  }, [getHistoryLoadGuard]);

  const clearStaleTurnStateForSessions = useCallback((staleTurnIds: string[]) => {
    if (staleTurnIds.length === 0) return;
    const staleSet = new Set(staleTurnIds);
    for (const sid of staleTurnIds) {
      delete activeTurnAssistantIdsRef.current[sid];
      delete speedTrackersRef.current[sid];
    }
    const nextStreaming = { ...streamingMessageIdBySessionRef.current };
    let streamingChanged = false;
    for (const sid of staleTurnIds) {
      if (sid in nextStreaming) {
        delete nextStreaming[sid];
        streamingChanged = true;
      }
    }
    if (streamingChanged) {
      streamingMessageIdBySessionRef.current = nextStreaming;
      setStreamingMessageIdBySession((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const sid of staleSet) {
          if (sid in next) {
            delete next[sid];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
    const nextLiveSpeed = { ...liveSpeedBySessionRef.current };
    let speedChanged = false;
    for (const sid of staleTurnIds) {
      if (sid in nextLiveSpeed) {
        delete nextLiveSpeed[sid];
        speedChanged = true;
      }
    }
    if (speedChanged) {
      liveSpeedBySessionRef.current = nextLiveSpeed;
      setLiveSpeedBySession((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const sid of staleSet) {
          if (sid in next) {
            delete next[sid];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, []);

  const findProjectIdForSession = useCallback((sid: string): string | null => {
    const cached = sessionProjectByIdRef.current[sid];
    if (cached) return cached;
    const fromActive = sessionsRef.current.find((s) => s.id === sid);
    if (fromActive?.projectId) return fromActive.projectId;
    for (const [pid, list] of Object.entries(sessionsByProjectRef.current)) {
      const found = list.find((s) => s.id === sid);
      if (found) return found.projectId || pid;
    }
    for (const list of Object.values(subagentsByParentRef.current)) {
      const found = list.find((x) => x.subSession.id === sid);
      if (found?.subSession.projectId) return found.subSession.projectId;
    }
    return null;
  }, []);

  const sweepDeletedProjectsTurnState = useCallback(
    (survivingProjectIds: readonly string[], cutoffLiveSeq: number) => {
      const surviving = new Set(survivingProjectIds);
      const isInDeletedProject = (sid: string): boolean => {
        if (surviving.size === 0) return true;
        const pid = findProjectIdForSession(sid);
        return Boolean(pid && !surviving.has(pid));
      };
      for (const sid of Object.keys(liveSessionStatusRef.current)) {
        if ((liveTurnTouchSeqRef.current[sid] ?? 0) > cutoffLiveSeq) continue;
        if (isInDeletedProject(sid)) {
          delete liveSessionStatusRef.current[sid];
        }
      }
      const candidates = new Set<string>([
        ...Object.keys(streamingMessageIdBySessionRef.current),
        ...Object.keys(activeTurnAssistantIdsRef.current),
        ...Object.keys(speedTrackersRef.current),
        ...Object.keys(liveSpeedBySessionRef.current),
      ]);
      const staleIds = selectStaleTurnSessionsAfterResync({
        candidateSessionIds: candidates,
        resyncSeq: cutoffLiveSeq,
        touchSeqBySession: liveTurnTouchSeqRef.current,
        isConfirmedInactive: isInDeletedProject,
      });
      clearStaleTurnStateForSessions(staleIds);
      for (const sid of staleIds) {
        delete sessionProjectByIdRef.current[sid];
      }
    },
    [clearStaleTurnStateForSessions, findProjectIdForSession]
  );

  const reconcileAppliedProjectSessions = useCallback(
    (
      projectId: string,
      reconciled: AgentSessionRecord[],
      fetchStartLiveSeq: number
    ) => {
      const freshStatuses = new Map<string, AgentSessionRecord["status"]>();
      for (const s of reconciled) {
        freshStatuses.set(s.id, s.status);
        sessionProjectByIdRef.current[s.id] = s.projectId || projectId;
      }

      // Clear live status overrides predating this list_sessions fetch for sessions in this project.
      for (const sid of Object.keys(liveSessionStatusRef.current)) {
        if ((liveTurnTouchSeqRef.current[sid] ?? 0) > fetchStartLiveSeq) {
          continue;
        }
        if (
          freshStatuses.has(sid) ||
          findProjectIdForSession(sid) === projectId
        ) {
          delete liveSessionStatusRef.current[sid];
        }
      }

      const candidateSessionIds = new Set<string>([
        ...Object.keys(streamingMessageIdBySessionRef.current),
        ...Object.keys(activeTurnAssistantIdsRef.current),
        ...Object.keys(speedTrackersRef.current),
        ...Object.keys(liveSpeedBySessionRef.current),
      ]);
      const staleTurnIds = selectStaleTurnSessionsAfterResync({
        candidateSessionIds,
        resyncSeq: fetchStartLiveSeq,
        touchSeqBySession: liveTurnTouchSeqRef.current,
        isConfirmedInactive: (sid) => {
          const freshStatus = freshStatuses.get(sid);
          if (freshStatus !== undefined) {
            return !isSessionActiveStatus(freshStatus);
          }
          return findProjectIdForSession(sid) === projectId;
        },
      });
      clearStaleTurnStateForSessions(staleTurnIds);
      for (const sid of staleTurnIds) {
        if (!freshStatuses.has(sid)) {
          delete sessionProjectByIdRef.current[sid];
        }
      }

      const reloadIds = new Set<string>();
      const activeSid = activeSessionRef.current;
      if (activeSid && freshStatuses.has(activeSid)) {
        if (!historyLoadedBySessionRef.current.has(activeSid)) {
          reloadIds.add(activeSid);
        }
        for (const s of reconciled) {
          if (
            s.parentSessionId === activeSid &&
            isSideChatSession(s) &&
            messagesBySessionRef.current[s.id] !== undefined &&
            !historyLoadedBySessionRef.current.has(s.id)
          ) {
            reloadIds.add(s.id);
          }
        }
      }
      for (const sid of staleTurnIds) {
        if (
          freshStatuses.has(sid) &&
          (sid === activeSid || messagesBySessionRef.current[sid] !== undefined)
        ) {
          reloadIds.add(sid);
        }
      }
      for (const sid of reloadIds) {
        void loadSessionMessages(sid).catch(() => {});
      }
    },
    [clearStaleTurnStateForSessions, findProjectIdForSession, loadSessionMessages]
  );
  onProjectSessionsAppliedRef.current = reconcileAppliedProjectSessions;

  const loadSessionTodos = useCallback(async (sessionId: string) => {
    const guard = todoEpochGuardRef.current;
    const startEpoch = guard.begin(sessionId);
    try {
      const state = await invokeCmd("get_session_todos", { sessionId });
      if (!guard.isCurrent(sessionId, startEpoch)) {
        return;
      }
      setTodosBySession((prev) => ({ ...prev, [sessionId]: state }));
    } finally {
      guard.end(sessionId);
    }
  }, []);

  const evictSessionStats = useCallback((sessionIds: Iterable<string>) => {
    const removed = new Set(sessionIds);
    if (removed.size === 0) return;
    // Invalidate only currently in-flight loads so bulk evictions retain no idle entries
    statsEpochGuardRef.current.invalidateMany(removed);
    for (const sid of removed) {
      sessionStatsLoadedRef.current.delete(sid);
      sessionStatsAttemptedRef.current.delete(sid);
      delete speedTrackersRef.current[sid];
      delete activeTurnAssistantIdsRef.current[sid];
      historyLoadedBySessionRef.current.delete(sid);
      delete liveSessionStatusRef.current[sid];
      delete liveTurnTouchSeqRef.current[sid];
      delete sessionProjectByIdRef.current[sid];
      delete contextEventSeqRef.current[sid];
    }
    setSessionStatsBySession((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const sid of removed) {
        if (sid in next) {
          delete next[sid];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setContextUsageBySession((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const sid of removed) {
        if (sid in next) {
          delete next[sid];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setSessionStatsStateBySession((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const sid of removed) {
        if (sid in next) {
          delete next[sid];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setLiveSpeedBySession((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const sid of removed) {
        if (sid in next) {
          delete next[sid];
          changed = true;
        }
      }
      if (changed) {
        liveSpeedBySessionRef.current = next;
      }
      return changed ? next : prev;
    });
    setStreamingMessageIdBySession((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const sid of removed) {
        if (sid in next) {
          delete next[sid];
          changed = true;
        }
      }
      if (changed) {
        streamingMessageIdBySessionRef.current = next;
      }
      return changed ? next : prev;
    });
  }, []);

  const evictSessionsCascade = useCallback(
    (
      seedIds: Iterable<string>,
      options?: { folderId?: string; projectId?: string; exactIds?: boolean }
    ) => {
      const deletedIds = resolveDeletedSessionIds(
        seedIds,
        {
          sessions: sessionsRef.current,
          sessionsByProject: sessionsByProjectRef.current,
          subagentsByParent: subagentsByParentRef.current,
        },
        Boolean(options?.exactIds)
      );
      if (deletedIds.size === 0 && !options?.folderId && !options?.projectId) {
        return;
      }

      streamEpochGuardRef.current.invalidateMany(deletedIds);
      todoEpochGuardRef.current.invalidateMany(deletedIds);
      recordSessionsDeleted(statusTrackerRef.current, deletedIds, options);
      if (options?.projectId) {
        delete latestConfirmedSessionsByProjectRef.current[options.projectId];
      }
      if (deletedIds.size > 0) {
        recordPendingSessionsEvicted(questionTrackerRef.current, deletedIds);
        recordPendingSessionsEvicted(approvalTrackerRef.current, deletedIds);
      }

      if (deletedIds.size === 0) return;

      setUnreadSessionIds((current) => clearUnreadSessionIds(current, deletedIds));
      const exact = Boolean(options?.exactIds);
      setSessions((prev) => pruneSessionList(prev, deletedIds, exact));
      setSessionsByProject((prev) => {
        let changed = false;
        const next: Record<string, AgentSessionRecord[]> = {};
        for (const [pid, list] of Object.entries(prev)) {
          const pruned = pruneSessionList(list, deletedIds, exact);
          if (pruned !== list) changed = true;
          next[pid] = pruned;
        }
        return changed ? next : prev;
      });
      setSubagentsByParent((prev) => pruneSubagentsByParent(prev, deletedIds));
      setMessagesBySession((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const id of deletedIds) {
          if (id in next) {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setTodosBySession((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const id of deletedIds) {
          if (id in next) {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setTodoCompletedHiddenBySession((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const id of deletedIds) {
          if (id in next) {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setPendingApprovals((prev) =>
        prev.filter((a) => !deletedIds.has(a.sessionId) && !deletedIds.has(a.rootSessionId))
      );
      setPendingQuestions((prev) =>
        prev.filter((q) => !deletedIds.has(q.sessionId) && !deletedIds.has(q.rootSessionId))
      );
      evictSessionStats(deletedIds);
      setActiveSessionIdState((curr) => {
        if (curr && deletedIds.has(curr)) {
          navigationGenRef.current += 1;
          activeSessionRef.current = null;
          return null;
        }
        return curr;
      });
    },
    [evictSessionStats]
  );

  const loadSessionTokenStats = useCallback(async (sessionId: string) => {
    const guard = statsEpochGuardRef.current;
    const seq = guard.begin(sessionId, true);
    const beforeContextSeq = contextEventSeqRef.current[sessionId] ?? 0;
    setSessionStatsStateBySession((prev) => ({
      ...prev,
      [sessionId]: { loading: true, error: null },
    }));
    try {
      const stats = await invokeCmd("get_session_token_stats", { sessionId });
      if (!guard.isCurrent(sessionId, seq)) {
        return null;
      }
      sessionStatsLoadedRef.current.add(sessionId);
      const streamArrivedDuringFetch =
        (contextEventSeqRef.current[sessionId] ?? 0) !== beforeContextSeq;
      const incomingContext =
        streamArrivedDuringFetch && stats.contextUsage?.revision == null
          ? null
          : stats.contextUsage;
      setSessionStatsBySession((prev) => {
        const existingContext = prev[sessionId]?.contextUsage ?? null;
        const mergedContext = pickNewerContextUsage(existingContext, incomingContext);
        return {
          ...prev,
          [sessionId]: { ...stats, contextUsage: mergedContext },
        };
      });
      if (incomingContext) {
        setContextUsageBySession((prev) => {
          const chosen = pickNewerContextUsage(prev[sessionId], incomingContext);
          if (!chosen || chosen === prev[sessionId]) return prev;
          return { ...prev, [sessionId]: chosen };
        });
      }
      setSessionStatsStateBySession((prev) => ({
        ...prev,
        [sessionId]: { loading: false, error: null },
      }));
      return stats;
    } catch (e) {
      if (!guard.isCurrent(sessionId, seq)) {
        return null;
      }
      const msg = e instanceof Error ? e.message : String(e);
      setSessionStatsStateBySession((prev) => ({
        ...prev,
        [sessionId]: { loading: false, error: msg },
      }));
      return null;
    } finally {
      guard.end(sessionId);
    }
  }, []);

  const getGlobalTokenStats = useCallback(
    (query?: GlobalTokenStatsQuery) =>
      wrapErr(async () => {
        return invokeCmd("get_global_token_stats", { query });
      }),
    [wrapErr]
  );

  useEffect(() => {
    if (activeSessionId) {
      void loadSessionMessages(activeSessionId);
      void loadSessionTodos(activeSessionId);
      void loadSessionTokenStats(activeSessionId);
    }
  }, [activeSessionId, loadSessionMessages, loadSessionTodos, loadSessionTokenStats]);

  useEffect(() => {
    if (!activeSessionId) return;
    const descendants = collectDescendantSubagents(activeSessionId, subagentsByParent);
    for (const { run } of descendants) {
      const subId = run.subSession.id;
      if (
        !sessionStatsLoadedRef.current.has(subId) &&
        !sessionStatsAttemptedRef.current.has(subId)
      ) {
        sessionStatsAttemptedRef.current.add(subId);
        void loadSessionTokenStats(subId);
      }
    }
  }, [activeSessionId, subagentsByParent, loadSessionTokenStats]);

  // Subscribe to real-time Tauri push events
  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    const setStreamingMessageId = (sid: string, messageId: string | null) => {
      if (messageId) {
        if (streamingMessageIdBySessionRef.current[sid] === messageId) return;
        streamingMessageIdBySessionRef.current = {
          ...streamingMessageIdBySessionRef.current,
          [sid]: messageId,
        };
        setStreamingMessageIdBySession((prev) =>
          prev[sid] === messageId ? prev : { ...prev, [sid]: messageId }
        );
      } else {
        if (!(sid in streamingMessageIdBySessionRef.current)) return;
        const nextMap = { ...streamingMessageIdBySessionRef.current };
        delete nextMap[sid];
        streamingMessageIdBySessionRef.current = nextMap;
        setStreamingMessageIdBySession((prev) => {
          if (!(sid in prev)) return prev;
          const next = { ...prev };
          delete next[sid];
          return next;
        });
      }
    };

    const clearLiveSpeed = (sid: string) => {
      delete speedTrackersRef.current[sid];
      if (sid in liveSpeedBySessionRef.current) {
        const nextMap = { ...liveSpeedBySessionRef.current };
        delete nextMap[sid];
        liveSpeedBySessionRef.current = nextMap;
      }
      setLiveSpeedBySession((prev) => {
        if (!(sid in prev)) return prev;
        const next = { ...prev };
        delete next[sid];
        return next;
      });
    };

    const recordEstimatedDelta = (sid: string, messageId: string, delta: string) => {
      if (!delta) return;
      const now = performance.now();
      let tracker = speedTrackersRef.current[sid];
      if (!tracker || tracker.messageId !== messageId) {
        tracker = {
          messageId,
          startedAt: now,
          firstDeltaAt: now,
          lastUpdatedAt: 0,
          streamedText: "",
          hasExactProgress: false,
        };
        speedTrackersRef.current[sid] = tracker;
      }
      if (tracker.firstDeltaAt === null) {
        tracker.firstDeltaAt = now;
      }
      tracker.streamedText += delta;
      if (tracker.hasExactProgress) return;
      if (now - tracker.lastUpdatedAt < 250) return;
      tracker.lastUpdatedAt = now;
      const elapsedMs = Math.max(0, Math.round(now - tracker.firstDeltaAt));
      const estTokens = estimateTokensFromText(tracker.streamedText);
      const speed =
        elapsedMs >= 150 && estTokens > 0
          ? Math.round((estTokens / (elapsedMs / 1000)) * 10) / 10
          : null;
      const nextEntry: LiveStreamingSpeed = {
        messageId,
        outputTokens: estTokens,
        elapsedMs,
        outputTokensPerSec: speed,
        estimated: true,
      };
      liveSpeedBySessionRef.current = {
        ...liveSpeedBySessionRef.current,
        [sid]: nextEntry,
      };
      setLiveSpeedBySession((prev) => ({
        ...prev,
        [sid]: nextEntry,
      }));
    };

    const applyStreamEvent = (evt: SessionStreamEvent) => {
      const { sessionId, rootSessionId, timestamp, payload } = evt;
      const statusTracker = statusTrackerRef.current;
      if (isSessionDeleted(statusTracker, sessionId)) {
        return;
      }
      if (payload.kind !== "title_updated" && payload.kind !== "context_updated") {
        streamEpochGuardRef.current.invalidate(sessionId);
        liveTurnTouchSeqRef.current[sessionId] = ++liveTurnSeqCounterRef.current;
      }

      if (isUnreadSessionEvent(evt, activeTurnAssistantIdsRef.current[sessionId])) {
        setUnreadSessionIds((current) =>
          current.has(sessionId) ? current : new Set(current).add(sessionId)
        );
      }

      switch (payload.kind) {
        case "context_updated": {
          contextEventSeqRef.current[sessionId] =
            (contextEventSeqRef.current[sessionId] ?? 0) + 1;
          setContextUsageBySession((prev) => {
            const chosen = pickNewerContextUsage(
              prev[sessionId],
              payload.contextUsage
            );
            if (!chosen || chosen === prev[sessionId]) return prev;
            return { ...prev, [sessionId]: chosen };
          });
          setSessionStatsBySession((prev) => {
            const existing = prev[sessionId];
            if (!existing) return prev;
            const chosen = pickNewerContextUsage(
              existing.contextUsage,
              payload.contextUsage
            );
            if (chosen === existing.contextUsage) return prev;
            return {
              ...prev,
              [sessionId]: { ...existing, contextUsage: chosen },
            };
          });
          break;
        }
        case "title_updated": {
          recordSessionTitleEvent(statusTracker, sessionId);
          const patchTitle = (s: AgentSessionRecord): AgentSessionRecord =>
            s.id === sessionId
              ? {
                  ...s,
                  title: payload.title,
                  ...(payload.titleSource !== undefined
                    ? { titleSource: payload.titleSource }
                    : {}),
                }
              : s;
          setSessions((prev) => prev.map(patchTitle));
          setSessionsByProject((prev) => {
            let changed = false;
            const next: Record<string, AgentSessionRecord[]> = {};
            for (const [pid, list] of Object.entries(prev)) {
              const idx = list.findIndex((s) => s.id === sessionId);
              if (idx >= 0) {
                changed = true;
                const copy = [...list];
                copy[idx] = patchTitle(copy[idx]);
                next[pid] = copy;
              } else {
                next[pid] = list;
              }
            }
            return changed ? next : prev;
          });
          setSubagentsByParent((prev) => {
            let changed = false;
            const next: Record<string, SubagentRunSummary[]> = {};
            for (const [parentId, list] of Object.entries(prev)) {
              const idx = list.findIndex((x) => x.subSession.id === sessionId);
              if (idx >= 0) {
                changed = true;
                const copy = [...list];
                copy[idx] = {
                  ...copy[idx],
                  subSession: patchTitle(copy[idx].subSession),
                };
                next[parentId] = copy;
              } else {
                next[parentId] = list;
              }
            }
            return changed ? next : prev;
          });
          break;
        }
        case "status_changed": {
          // Session operations can finish without an assistant turn or a persisted message.
          const detail = payload.detail;
          if (payload.status === "idle" && payload.turnId == null && detail &&
              (payload.outcome === "completed" || payload.outcome === "aborted")) {
            setMessagesBySession((prev) => ({
              ...prev,
              [sessionId]: [
                ...(prev[sessionId] ?? []),
                { id: `notice-${timestamp}`, role: "system", isNotice: true, content: detail, timestamp },
              ],
            }));
          }
          recordSessionStatusEvent(statusTracker, sessionId);
          liveSessionStatusRef.current[sessionId] = payload.status;
          setSessions((prev) =>
            prev.map((s) =>
              s.id === sessionId ? { ...s, status: payload.status } : s
            )
          );
          setSessionsByProject((prev) => {
            let changed = false;
            const next: Record<string, AgentSessionRecord[]> = {};
            for (const [pid, list] of Object.entries(prev)) {
              const idx = list.findIndex((s) => s.id === sessionId);
              if (idx >= 0) {
                changed = true;
                const copy = [...list];
                copy[idx] = { ...copy[idx], status: payload.status };
                next[pid] = copy;
              } else {
                next[pid] = list;
              }
            }
            return changed ? next : prev;
          });
          setSubagentsByParent((prev) => {
            let changed = false;
            const next: Record<string, SubagentRunSummary[]> = {};
            for (const [parentId, list] of Object.entries(prev)) {
              const idx = list.findIndex((x) => x.subSession.id === sessionId);
              if (idx >= 0) {
                changed = true;
                const copy = [...list];
                copy[idx] = {
                  ...copy[idx],
                  subSession: { ...copy[idx].subSession, status: payload.status },
                  completed: !isSessionActiveStatus(payload.status),
                };
                next[parentId] = copy;
              } else {
                next[parentId] = list;
              }
            }
            return changed ? next : prev;
          });
          if (payload.status === "running") {
            if (!streamingMessageIdBySessionRef.current[sessionId]) {
              delete activeTurnAssistantIdsRef.current[sessionId];
            }
          }
          if (
            payload.status === "idle" ||
            payload.status === "paused" ||
            payload.status === "error" ||
            payload.status === "closed"
          ) {
            const turnAssistantIds = new Set<string>(
              activeTurnAssistantIdsRef.current[sessionId] ?? []
            );
            const activeStreamId = streamingMessageIdBySessionRef.current[sessionId];
            if (activeStreamId) {
              turnAssistantIds.add(activeStreamId);
            }
            delete activeTurnAssistantIdsRef.current[sessionId];
            if (
              turnAssistantIds.size > 0 &&
              (payload.outcome === "aborted" || payload.outcome === "failed")
            ) {
              const fallbackStopReason =
                payload.outcome === "aborted" ? "aborted" : "error";
              setMessagesBySession((prev) => {
                const list = prev[sessionId];
                if (!list) return prev;
                let changed = false;
                const next = list.map((m) => {
                  if (!turnAssistantIds.has(m.id) || m.stopReason) return m;
                  changed = true;
                  return { ...m, stopReason: fallbackStopReason };
                });
                return changed ? { ...prev, [sessionId]: next } : prev;
              });
            }
            setStreamingMessageId(sessionId, null);
            clearLiveSpeed(sessionId);
            if (
              payload.status !== "closed" &&
              !historyLoadedBySessionRef.current.has(sessionId) &&
              (sessionId === activeSessionRef.current ||
                messagesBySessionRef.current[sessionId] !== undefined ||
                turnAssistantIds.size > 0)
            ) {
              void loadSessionMessages(sessionId).catch(() => {});
            }
          }
          break;
        }
        case "message_start": {
          if (payload.role === "user") {
            delete activeTurnAssistantIdsRef.current[sessionId];
            const currentTodos = todosBySessionRef.current[sessionId];
            if (currentTodos && currentTodos.tasks.length > 0) {
              const completedIds = currentTodos.tasks
                .filter((t) => t.status === "completed")
                .map((t) => t.id);
              if (completedIds.length > 0) {
                setTodoCompletedHiddenBySession((prev) => {
                  const merged = new Set([...(prev[sessionId] ?? []), ...completedIds]);
                  return { ...prev, [sessionId]: [...merged] };
                });
              }
            }
          }
          if (payload.role === "assistant") {
            const prevIds = activeTurnAssistantIdsRef.current[sessionId] ?? [];
            if (!prevIds.includes(payload.messageId)) {
              activeTurnAssistantIdsRef.current[sessionId] = [
                ...prevIds,
                payload.messageId,
              ];
            }
            setStreamingMessageId(sessionId, payload.messageId);
            speedTrackersRef.current[sessionId] = {
              messageId: payload.messageId,
              startedAt: performance.now(),
              firstDeltaAt: null,
              lastUpdatedAt: 0,
              streamedText: "",
              hasExactProgress: false,
            };
          }
          setMessagesBySession((prev) => {
            const list = [...(prev[sessionId] ?? [])];
            if (payload.role === "user") {
              const optIdx = list.findIndex(
                (m) => m.role === "user" && m.id.startsWith("optimistic-user-")
              );
              if (optIdx >= 0) {
                list[optIdx] = {
                  ...list[optIdx],
                  id: payload.messageId,
                  timestamp,
                };
                return { ...prev, [sessionId]: list };
              }
            }
            if (!list.some((m) => m.id === payload.messageId)) {
              list.push({
                id: payload.messageId,
                ...(payload.role === "assistant" ? { entryId: null } : {}),
                role: payload.role,
                content: "",
                thinking: "",
                toolCalls: [],
                timestamp,
              });
            }
            return { ...prev, [sessionId]: list };
          });
          break;
        }
        case "text_delta": {
          const prevIds = activeTurnAssistantIdsRef.current[sessionId] ?? [];
          if (!prevIds.includes(payload.messageId)) {
            activeTurnAssistantIdsRef.current[sessionId] = [
              ...prevIds,
              payload.messageId,
            ];
          }
          setStreamingMessageId(sessionId, payload.messageId);
          recordEstimatedDelta(sessionId, payload.messageId, payload.delta);
          setMessagesBySession((prev) => {
            const list = [...(prev[sessionId] ?? [])];
            const idx = list.findIndex((m) => m.id === payload.messageId);
            if (idx >= 0) {
              list[idx] = {
                ...list[idx],
                content: list[idx].content + payload.delta,
              };
            } else {
              list.push({
                id: payload.messageId,
                entryId: null,
                role: "assistant",
                content: payload.delta,
                thinking: "",
                toolCalls: [],
                timestamp,
              });
            }
            return { ...prev, [sessionId]: list };
          });
          break;
        }
        case "thinking_delta": {
          const prevIds = activeTurnAssistantIdsRef.current[sessionId] ?? [];
          if (!prevIds.includes(payload.messageId)) {
            activeTurnAssistantIdsRef.current[sessionId] = [
              ...prevIds,
              payload.messageId,
            ];
          }
          setStreamingMessageId(sessionId, payload.messageId);
          recordEstimatedDelta(sessionId, payload.messageId, payload.delta);
          setMessagesBySession((prev) => {
            const list = [...(prev[sessionId] ?? [])];
            const idx = list.findIndex((m) => m.id === payload.messageId);
            if (idx >= 0) {
              list[idx] = {
                ...list[idx],
                thinking: (list[idx].thinking ?? "") + payload.delta,
              };
            } else {
              list.push({
                id: payload.messageId,
                entryId: null,
                role: "assistant",
                content: "",
                thinking: payload.delta,
                toolCalls: [],
                timestamp,
              });
            }
            return { ...prev, [sessionId]: list };
          });
          break;
        }
        case "usage_progress": {
          const tracker = speedTrackersRef.current[sessionId];
          if (tracker && tracker.messageId === payload.messageId) {
            tracker.hasExactProgress = true;
          }
          const nextEntry: LiveStreamingSpeed = {
            messageId: payload.messageId,
            outputTokens: payload.outputTokens,
            elapsedMs: payload.elapsedMs,
            outputTokensPerSec: payload.outputTokensPerSec,
            estimated: payload.estimated,
          };
          liveSpeedBySessionRef.current = {
            ...liveSpeedBySessionRef.current,
            [sessionId]: nextEntry,
          };
          setLiveSpeedBySession((prev) => ({
            ...prev,
            [sessionId]: nextEntry,
          }));
          break;
        }
        case "message_end": {
          if (streamingMessageIdBySessionRef.current[sessionId] === payload.messageId) {
            setStreamingMessageId(sessionId, null);
          }
          clearLiveSpeed(sessionId);
          const hasMatchingLocalRow =
            Boolean(
              messagesBySessionRef.current[sessionId]?.some(
                (m) => m.id === payload.messageId
              )
            ) ||
            Boolean(
              activeTurnAssistantIdsRef.current[sessionId]?.includes(
                payload.messageId
              )
            );
          if (
            !hasMatchingLocalRow &&
            (payload.usage !== undefined ||
              payload.entryId !== undefined ||
              payload.stopReason !== undefined ||
              Boolean(payload.thinking))
          ) {
            historyLoadedBySessionRef.current.delete(sessionId);
          }
          setMessagesBySession((prev) => {
            const list = [...(prev[sessionId] ?? [])];
            const idx = list.findIndex((m) => m.id === payload.messageId);
            if (idx >= 0) {
              list[idx] = {
                ...list[idx],
                images: payload.images ?? list[idx].images,
                content: payload.text || list[idx].content,
                thinking: payload.thinking ?? list[idx].thinking,
                usage: payload.usage ?? list[idx].usage,
                ...(payload.stopReason !== undefined
                  ? { stopReason: payload.stopReason }
                  : {}),
              };
              const bound = payload.entryId
                ? bindMessageEntryId(list, payload.messageId, payload.entryId)
                : null;
              return { ...prev, [sessionId]: bound ?? list };
            }
            return { ...prev, [sessionId]: list };
          });
          break;
        }
        case "message_persisted": {
          setMessagesBySession((prev) => {
            const current = prev[sessionId];
            if (!current) return prev;
            const next = bindMessageEntryId(
              current,
              payload.messageId,
              payload.entryId
            );
            if (!next) return prev;
            return { ...prev, [sessionId]: next };
          });
          break;
        }
        case "tool_start": {
          setMessagesBySession((prev) => {
            const list = [...(prev[sessionId] ?? [])];
            let target = list[list.length - 1];
            if (!target || target.role !== "assistant") {
              target = {
                id: `assist-${timestamp}`,
                entryId: null,
                role: "assistant",
                content: "",
                toolCalls: [],
                timestamp,
              };
              list.push(target);
            } else {
              target = { ...target, toolCalls: [...(target.toolCalls ?? [])] };
              list[list.length - 1] = target;
            }
            target.toolCalls!.push({
              toolCallId: payload.toolCallId,
              toolName: payload.toolName,
              intent: payload.intent,
              args: payload.args,
              status: "running",
              output: "",
            });
            return { ...prev, [sessionId]: list };
          });
          break;
        }
        case "tool_update": {
          setMessagesBySession((prev) => {
            const list = [...(prev[sessionId] ?? [])];
            for (let i = list.length - 1; i >= 0; i--) {
              const calls = list[i].toolCalls;
              if (!calls) continue;
              const cIdx = calls.findIndex((c) => c.toolCallId === payload.toolCallId);
              if (cIdx >= 0) {
                const updatedCalls = [...calls];
                updatedCalls[cIdx] = {
                  ...updatedCalls[cIdx],
                  output: updatedCalls[cIdx].output + payload.outputDelta,
                };
                list[i] = { ...list[i], toolCalls: updatedCalls };
                break;
              }
            }
            return { ...prev, [sessionId]: list };
          });
          break;
        }
        case "tool_end": {
          setMessagesBySession((prev) => {
            const list = [...(prev[sessionId] ?? [])];
            for (let i = list.length - 1; i >= 0; i--) {
              const calls = list[i].toolCalls;
              if (!calls) continue;
              const cIdx = calls.findIndex((c) => c.toolCallId === payload.toolCallId);
              if (cIdx >= 0) {
                const updatedCalls = [...calls];
                updatedCalls[cIdx] = {
                  ...updatedCalls[cIdx],
                  status: payload.isError ? "error" : "done",
                  output: payload.output,
                  isError: payload.isError,
                  diff: payload.diff ?? null,
                  patch: payload.patch ?? null,
                  details: payload.details ?? null,
                };
                list[i] = { ...list[i], toolCalls: updatedCalls };
                break;
              }
            }
            return { ...prev, [sessionId]: list };
          });
          break;
        }
        case "subagent_spawned": {
          const parentKey = payload.subSession.parentSessionId ?? rootSessionId;
          if (
            isSessionRecordDeleted(statusTracker, payload.subSession) ||
            isSessionDeleted(statusTracker, parentKey)
          ) {
            break;
          }
          if (payload.subSession.id !== sessionId) {
            streamEpochGuardRef.current.invalidate(payload.subSession.id);
          }
          recordSessionStatusEvent(statusTracker, payload.subSession.id, true);
          setSessions((prev) => {
            if (prev.some((s) => s.id === payload.subSession.id)) {
              return prev.map((s) =>
                s.id === payload.subSession.id ? payload.subSession : s
              );
            }
            return [payload.subSession, ...prev];
          });
          setSessionsByProject((prev) => {
            const pid = payload.subSession.projectId;
            const list = prev[pid] ?? [];
            const exists = list.some((s) => s.id === payload.subSession.id);
            return {
              ...prev,
              [pid]: exists
                ? list.map((s) =>
                    s.id === payload.subSession.id ? payload.subSession : s
                  )
                : [payload.subSession, ...list],
            };
          });
          setSubagentsByParent((prev) => {
            const existing = [...(prev[parentKey] ?? [])];
            const idx = existing.findIndex(
              (x) => x.subSession.id === payload.subSession.id
            );
            const entry: SubagentRunSummary = {
              ...(idx >= 0 ? existing[idx] : {}),
              subSession: payload.subSession,
              folderAlias: payload.folderAlias,
              prompt: payload.prompt,
              completed: !isSessionActiveStatus(payload.subSession.status),
            };
            if (idx >= 0) existing[idx] = entry;
            else existing.push(entry);
            return { ...prev, [parentKey]: existing };
          });
          break;
        }
        case "subagent_updated": {
          const parentKey = payload.subSession.parentSessionId ?? rootSessionId;
          if (
            isSessionRecordDeleted(statusTracker, payload.subSession) ||
            isSessionDeleted(statusTracker, parentKey)
          ) {
            break;
          }
          if (payload.subSession.id !== sessionId) {
            streamEpochGuardRef.current.invalidate(payload.subSession.id);
          }
          recordSessionStatusEvent(statusTracker, payload.subSession.id, true);
          setSessions((prev) => {
            if (prev.some((s) => s.id === payload.subSession.id)) {
              return prev.map((s) =>
                s.id === payload.subSession.id ? payload.subSession : s
              );
            }
            return [payload.subSession, ...prev];
          });
          setSessionsByProject((prev) => {
            const pid = payload.subSession.projectId;
            const list = prev[pid] ?? [];
            const exists = list.some((s) => s.id === payload.subSession.id);
            return {
              ...prev,
              [pid]: exists
                ? list.map((s) =>
                    s.id === payload.subSession.id ? payload.subSession : s
                  )
                : [payload.subSession, ...list],
            };
          });
          setSubagentsByParent((prev) => {
            const existing = [...(prev[parentKey] ?? [])];
            const idx = existing.findIndex(
              (x) => x.subSession.id === payload.subSession.id
            );
            const prior = idx >= 0 ? existing[idx] : undefined;
            const nextSteers = payload.steerText
              ? [
                  ...(prior?.steers ?? []),
                  { text: payload.steerText, timestamp },
                ]
              : prior?.steers;
            const entry: SubagentRunSummary = {
              subSession: payload.subSession,
              folderAlias: payload.folderAlias || prior?.folderAlias || "folder",
              prompt: prior?.prompt || payload.subSession.title,
              summary:
                payload.summary !== undefined
                  ? payload.summary ?? undefined
                  : prior?.summary,
              isError:
                payload.isError !== undefined ? payload.isError : prior?.isError,
              completed: !isSessionActiveStatus(payload.subSession.status),
              ...(nextSteers ? { steers: nextSteers } : {}),
            };
            if (idx >= 0) existing[idx] = entry;
            else existing.push(entry);
            return { ...prev, [parentKey]: existing };
          });
          break;
        }
        case "subagent_completed": {
          if (isSessionDeleted(statusTracker, payload.subSessionId)) {
            break;
          }
          if (payload.subSessionId !== sessionId) {
            streamEpochGuardRef.current.invalidate(payload.subSessionId);
          }
          recordSessionStatusEvent(statusTracker, payload.subSessionId);
          const nextStatus: AgentSessionRecord["status"] = payload.paused
            ? "paused"
            : payload.isError
            ? "error"
            : "idle";
          setSessions((prev) =>
            prev.map((s) =>
              s.id === payload.subSessionId ? { ...s, status: nextStatus } : s
            )
          );
          setSessionsByProject((prev) => {
            let changed = false;
            const next: Record<string, AgentSessionRecord[]> = {};
            for (const [pid, list] of Object.entries(prev)) {
              const idx = list.findIndex((s) => s.id === payload.subSessionId);
              if (idx >= 0) {
                changed = true;
                const copy = [...list];
                copy[idx] = { ...copy[idx], status: nextStatus };
                next[pid] = copy;
              } else {
                next[pid] = list;
              }
            }
            return changed ? next : prev;
          });
          setSubagentsByParent((prev) => {
            let changed = false;
            const next: Record<string, SubagentRunSummary[]> = {};
            for (const [parentId, list] of Object.entries(prev)) {
              const idx = list.findIndex(
                (x) => x.subSession.id === payload.subSessionId
              );
              if (idx >= 0) {
                changed = true;
                const copy = [...list];
                copy[idx] = {
                  ...copy[idx],
                  summary: payload.summary,
                  isError: payload.isError,
                  completed: true,
                  subSession: {
                    ...copy[idx].subSession,
                    status: nextStatus,
                  },
                };
                next[parentId] = copy;
              } else {
                next[parentId] = list;
              }
            }
            return changed ? next : prev;
          });
          break;
        }
        case "todo_updated": {
          todoEpochGuardRef.current.invalidate(sessionId);
          setTodosBySession((prev) => ({
            ...prev,
            [sessionId]: { tasks: payload.tasks, nextId: payload.nextId },
          }));
          if (payload.action === "clear") {
            setTodoCompletedHiddenBySession((prev) => {
              if (!(sessionId in prev)) return prev;
              const next = { ...prev };
              delete next[sessionId];
              return next;
            });
          }
          break;
        }
        case "question_required": {
          if (recordPendingArrived(questionTrackerRef.current, payload.request)) {
            setPendingQuestions((prev) =>
              prev.some((q) => q.id === payload.request.id)
                ? prev
                : [...prev, payload.request]
            );
          }
          break;
        }
        case "question_resolved": {
          recordPendingResolved(questionTrackerRef.current, payload.requestId);
          setPendingQuestions((prev) =>
            prev.filter((q) => q.id !== payload.requestId)
          );
          break;
        }
        case "approval_required": {
          if (recordPendingArrived(approvalTrackerRef.current, payload.request)) {
            setPendingApprovals((prev) =>
              prev.some((a) => a.id === payload.request.id)
                ? prev
                : [...prev, payload.request]
            );
          }
          break;
        }
        case "approval_resolved": {
          recordPendingResolved(approvalTrackerRef.current, payload.requestId);
          setPendingApprovals((prev) =>
            prev.filter((a) => a.id !== payload.requestId)
          );
          break;
        }
        case "error": {
          setMessagesBySession((prev) => ({
            ...prev,
            [sessionId]: [
              ...(prev[sessionId] ?? []),
              sessionErrorMessage(payload.message, timestamp),
            ],
          }));
          break;
        }
        case "turn_end": {
          setWorkspaceTurnRevision((r) => r + 1);
          break;
        }
        case "agent_end": {
          setStreamingMessageId(sessionId, null);
          clearLiveSpeed(sessionId);
          setWorkspaceTurnRevision((r) => r + 1);
          break;
        }
        default:
          break;
      }
    };

    const register = (promise: Promise<() => void>) =>
      promise
        .then((fn) => {
          if (disposed) {
            fn();
          } else {
            unlisteners.push(fn);
          }
        })
        .catch(() => {});

    void Promise.allSettled([
      register(listenEvent(TAURI_EVENTS.SESSION_STREAM, applyStreamEvent)),
      register(listenEvent(TAURI_EVENTS.DAEMON_SYNC, ({ messages }) => {
        if (disposed) return;
        onDaemonResync.current?.();
        for (const [sid, partial] of Object.entries(messages)) {
          if (isSessionDeleted(statusTrackerRef.current, sid)) continue;
          const id = partial.messageId;
          streamEpochGuardRef.current.invalidate(sid);
          setStreamingMessageId(sid, id);
          activeTurnAssistantIdsRef.current[sid] = [id];
          setMessagesBySession((prev) => {
            const list = prev[sid] ?? [];
            const existing = list.find((m) => m.id === id);
            const message: ChatMessageView = {
              ...existing, id, role: "assistant", entryId: null, timestamp: partial.timestamp,
              content: partial.content, thinking: partial.thinking,
            };
            return { ...prev, [sid]: [...list.filter((m) => m.id !== id), message] };
          });
          // Deltas keep arriving while persisted history is fetched. Merge
          // the live tail at commit time and ignore replies for a later turn.
          void invokeCmd("get_session_messages", { sessionId: sid }).then((history) => {
            if (disposed || streamingMessageIdBySessionRef.current[sid] !== id) return;
            setMessagesBySession((prev) => {
              const tail = prev[sid]?.find((m) => m.id === id);
              if (!tail || history.some((m) => m.id === id)) return prev;
              return { ...prev, [sid]: [...normalizeSessionHistory(history), tail] };
            });
          }).catch(() => {});
        }
      })),
      register(
        listenEvent(TAURI_EVENTS.SERVER_STATUS, (evt) => {
          setServers((prev) =>
            prev.map((s) =>
              s.id === evt.serverId
                ? {
                    ...s,
                    status: evt.status,
                    deployedAgentVersion:
                      evt.deployedAgentVersion ?? s.deployedAgentVersion,
                    lastError: evt.lastError ?? null,
                  }
                : s
            )
          );
        })
      ),
      register(
        listenEvent(TAURI_EVENTS.TASK_UPDATED, (evt) => {
          if (evt.projectId !== activeProjectRef.current) return;
          setTasks((prev) => {
            const idx = prev.findIndex((t) => t.id === evt.task.id);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = evt.task;
              return next;
            }
            return [...prev, evt.task];
          });
        })
      ),
      register(
        listenEvent(TAURI_EVENTS.MEMORY_UPDATED, (evt) => {
          void refreshMemoryFiles(evt.projectId).catch(() => {});
        })
      ),
      register(
        listenEvent(TAURI_EVENTS.QUESTION_REQUIRED, (req) => {
          if (recordPendingArrived(questionTrackerRef.current, req)) {
            setPendingQuestions((prev) =>
              prev.some((q) => q.id === req.id) ? prev : [...prev, req]
            );
          }
        })
      ),
      register(
        listenEvent(TAURI_EVENTS.APPROVAL_REQUIRED, (req) => {
          if (recordPendingArrived(approvalTrackerRef.current, req)) {
            setPendingApprovals((prev) =>
              prev.some((a) => a.id === req.id) ? prev : [...prev, req]
            );
          }
        })
      ),
      register(
        listenEvent(TAURI_EVENTS.UPDATE_STATUS, (next) => {
          applyUpdateState(next);
        })
      ),
      register(
        listenEvent(TAURI_EVENTS.TOKEN_USAGE_UPDATED, (evt) => {
          setTokenUsageRevision((r) => r + 1);
          const activeId = activeSessionRef.current;
          const targets = new Set<string>();
          if (activeId && (evt.sessionId === activeId || evt.rootSessionId === activeId)) {
            targets.add(activeId);
            targets.add(evt.sessionId);
          }
          if (sessionStatsLoadedRef.current.has(evt.sessionId)) {
            targets.add(evt.sessionId);
          }
          if (sessionStatsLoadedRef.current.has(evt.rootSessionId)) {
            targets.add(evt.rootSessionId);
          }
          for (const ancestorId of collectAncestorSessionIds(
            evt.sessionId,
            sessionsRef.current,
            subagentsByParentRef.current
          )) {
            if (sessionStatsLoadedRef.current.has(ancestorId)) {
              targets.add(ancestorId);
            }
          }
          for (const targetId of targets) {
            void loadSessionTokenStats(targetId);
          }
        })
      ),
      register(
        listenEvent(TAURI_EVENTS.WEB_HOST_STATUS, (next) => {
          setWebHostStatus(next);
        })
      ),
      register(
        listenEvent(TAURI_EVENTS.STATE_CHANGED, (evt) => {
          queueStateSyncRef.current?.(evt.scope, evt.projectId ?? null);
        })
      ),
    ]).then(() => {
      if (!disposed && isTauriRuntime()) {
        void invokeCmd("desktop_connect", {}).catch((error) => setError(String(error)));
      }
    });

    return () => {
      disposed = true;
      while (unlisteners.length > 0) {
        const fn = unlisteners.pop();
        fn?.();
      }
    };
  }, [applyUpdateState, loadSessionMessages, loadSessionTokenStats, refreshMemoryFiles]);

  // Debounced multi-client state synchronization (Desktop <-> Web clients)
  const queueStateSyncRef = useRef<
    ((scope: StateChangeScope, projectId: string | null) => void) | null
  >(null);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pendingScopes = new Set<StateChangeScope>();
    const pendingFolderProjects = new Set<string>();
    const pendingSessionProjects = new Set<string>();
    const pendingTaskProjects = new Set<string>();
    let allFoldersDirty = false;
    let allSessionsDirty = false;
    let allTasksDirty = false;
    let experimentsToggled = false;

    const flush = async () => {
      if (disposed) return;
      const scopes = new Set(pendingScopes);
      const folderPids = new Set(pendingFolderProjects);
      const sessionPids = new Set(pendingSessionProjects);
      const taskPids = new Set(pendingTaskProjects);
      const foldersAll = allFoldersDirty;
      const sessionsAll = allSessionsDirty;
      const tasksAll = allTasksDirty;
      const pluginsChanged = experimentsToggled;
      experimentsToggled = false;
      pendingScopes.clear();
      pendingFolderProjects.clear();
      pendingSessionProjects.clear();
      pendingTaskProjects.clear();
      allFoldersDirty = false;
      allSessionsDirty = false;
      allTasksDirty = false;

      if (scopes.has("projects")) {
        try {
          let revision: number;
          let projs: Project[];
          do {
            revision = projectRevisionRef.current;
            projs = await invokeCmd("list_projects", {});
            if (disposed) return;
          } while (revision !== projectRevisionRef.current);
          const liveProjects = reconcileProjectSnapshot(
            statusTrackerRef.current,
            projs
          );
          setProjects(liveProjects);
          const curActive = activeProjectRef.current;
          const nextActive =
            curActive && liveProjects.some((p) => p.id === curActive)
              ? curActive
              : liveProjects[0]?.id ?? null;
          if (nextActive !== curActive) {
            activeProjectRef.current = nextActive;
            setActiveProjectId(nextActive);
          }
          if (nextActive) {
            const batchSeq = ++sessionFetchBatchSeqRef.current;
            await Promise.all([
              refreshProjectData(nextActive, batchSeq),
              refreshAllProjectsTree(liveProjects, batchSeq),
            ]);
          } else {
            projectRefreshSeqRef.current += 1;
            projectTreeRefreshSeqRef.current += 1;
            foldersByProjectRef.current = {};
            sessionsByProjectRef.current = {};
            latestConfirmedSessionsByProjectRef.current = {};
            setFolders([]);
            setFoldersByProject({});
            setTasks([]);
            setExperiments(null);
            setMemoryFiles(null);
            sessionsRef.current = [];
            setSessions([]);
            setSessionsByProject({});
            setSubagentsByParent({});
            activeSessionRef.current = null;
            setActiveSessionId(null);
          }
        } catch {
          // Ignore transient multi-client sync failures
        }
      }

      if (scopes.has("folders") && !scopes.has("projects")) {
        const targets = foldersAll
          ? activeProjectRef.current
            ? [activeProjectRef.current]
            : []
          : [...folderPids];
        for (const pid of targets) {
          const folderEpoch = folderSnapshotEpochRef.current.begin(pid, true);
          try {
            const list = await invokeCmd("list_folders", { projectId: pid });
            if (disposed) return;
            if (!folderSnapshotEpochRef.current.isCurrent(pid, folderEpoch)) {
              continue;
            }
            const reconciled = reconcileFolderSnapshot(
              statusTrackerRef.current,
              list
            );
            if (!statusTrackerRef.current.deletedSeqByProject.has(pid)) {
              foldersByProjectRef.current = {
                ...foldersByProjectRef.current,
                [pid]: reconciled,
              };
            }
            setFoldersByProject((prev) => ({ ...prev, [pid]: reconciled }));
            if (activeProjectRef.current === pid) {
              setFolders(reconciled);
              const folderAliasById = new Map(
                reconciled.map((f) => [f.id, f.alias])
              );
              if (folderAliasById.size > 0) {
                setSubagentsByParent((prev) => {
                  let changed = false;
                  const next: Record<string, SubagentRunSummary[]> = {};
                  for (const [parentId, items] of Object.entries(prev)) {
                    next[parentId] = items.map((item) => {
                      const alias = item.subSession.folderId
                        ? folderAliasById.get(item.subSession.folderId)
                        : undefined;
                      if (alias && alias !== item.folderAlias) {
                        changed = true;
                        return { ...item, folderAlias: alias };
                      }
                      return item;
                    });
                  }
                  return changed ? next : prev;
                });
              }
            }
          } catch {
            // Ignore transient sync errors
          } finally {
            folderSnapshotEpochRef.current.end(pid);
          }
        }
      }

      if (scopes.has("sessions") && !scopes.has("projects")) {
        const targets = sessionsAll
          ? activeProjectRef.current
            ? [activeProjectRef.current]
            : []
          : [...sessionPids];
        for (const pid of targets) {
          try {
            await fetchProjectSessions(pid);
            if (disposed) return;
          } catch {
            // Ignore transient sync errors
          }
        }
      }

      if (scopes.has("servers")) {
        try {
          const srvs = await invokeCmd("list_servers", {});
          if (!disposed) setServers(srvs);
        } catch {
          // Ignore transient sync errors
        }
      }

      if (scopes.has("tasks") && !scopes.has("projects")) {
        const curProj = activeProjectRef.current;
        if (curProj && (tasksAll || taskPids.has(curProj))) {
          try {
            const nextTasks = await invokeCmd("list_tasks", {
              projectId: curProj,
            });
            if (!disposed && activeProjectRef.current === curProj) {
              setTasks(nextTasks);
            }
          } catch {
            // Ignore transient sync errors
          }
        }
      }

      if (scopes.has("settings")) {
        const readSnap = settingsSyncTrackerRef.current.beginRead();
        try {
          const cfg = await invokeCmd("get_settings", {});
          if (
            !disposed &&
            settingsSyncTrackerRef.current.canApplyRead(readSnap)
          ) {
            setSettings((prev) =>
              prev && JSON.stringify(prev) === JSON.stringify(cfg) ? prev : cfg
            );
          }
        } catch {
          // Ignore transient sync errors
        }
      }

      if (scopes.has("models")) {
        try {
          const [mdls, modelCfg] = await Promise.all([
            invokeCmd("list_models", {}).catch(() => null),
            invokeCmd("get_model_settings", {}).catch(() => null),
          ]);
          if (disposed) return;
          if (mdls) setBuiltinModels(mdls);
          if (modelCfg) setModelSettings(modelCfg);
        } catch {
          // Ignore transient sync errors
        }
      }

      if (scopes.has("skills")) {
        setSkillsRevision((r) => r + 1);
      }

      if (scopes.has("memory") && activeProjectRef.current) {
        void refreshMemoryFiles(activeProjectRef.current).catch(() => {});
      }

      if (scopes.has("experiments") && activeProjectRef.current) {
        void refreshExperiments(activeProjectRef.current).catch(e => setError(String(e)));
      }

      // The plugin panel shares the MCP revision for cross-client updates.
      if (scopes.has("mcp") || scopes.has("memory") || pluginsChanged) {
        setMcpRevision((r) => r + 1);
      }
    };

    queueStateSyncRef.current = (scope, projectId) => {
      if (disposed) return;
      if (scope === "experiments") {
        if (projectId && projectId !== activeProjectRef.current) return;
        if (!projectId) experimentsToggled = true;
      }
      pendingScopes.add(scope);
      if (scope === "folders") {
        if (projectId) pendingFolderProjects.add(projectId);
        else allFoldersDirty = true;
      } else if (scope === "sessions") {
        if (projectId) pendingSessionProjects.add(projectId);
        else allSessionsDirty = true;
      } else if (scope === "tasks") {
        if (projectId) pendingTaskProjects.add(projectId);
        else allTasksDirty = true;
      }
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void flush();
      }, 150);
    };

    const resync = () => {
      if (disposed) return;
      const resyncSeq = liveTurnSeqCounterRef.current;
      const knownProjectIds = new Set<string>();
      if (activeProjectRef.current) {
        knownProjectIds.add(activeProjectRef.current);
      }
      for (const s of sessionsRef.current) {
        if (s.projectId) {
          sessionProjectByIdRef.current[s.id] = s.projectId;
          knownProjectIds.add(s.projectId);
        }
      }
      for (const [pid, list] of Object.entries(sessionsByProjectRef.current)) {
        knownProjectIds.add(pid);
        for (const s of list) {
          sessionProjectByIdRef.current[s.id] = s.projectId || pid;
        }
      }
      for (const list of Object.values(subagentsByParentRef.current)) {
        for (const item of list) {
          if (item.subSession.projectId) {
            sessionProjectByIdRef.current[item.subSession.id] =
              item.subSession.projectId;
            knownProjectIds.add(item.subSession.projectId);
          }
        }
      }
      // Invalidate pre-reconnect in-flight list_sessions requests so none can apply post-resync.
      sessionSnapshotEpochRef.current.invalidateMany(knownProjectIds);
      setSkillsRevision((r) => r + 1);
      setMcpRevision((r) => r + 1);
      historyLoadedBySessionRef.current.clear();
      void refreshAllInternal().then((resyncResult) => {
        if (disposed || !resyncResult.ok) return;
        sweepDeletedProjectsTurnState(
          resyncResult.confirmedDeletedAll ? [] : resyncResult.projectIds,
          resyncSeq
        );
      });
    };
    onDaemonResync.current = resync;
    const unsubResync = isWebHostRuntime() ? subscribeWebResync(resync) : () => {};

    return () => {
      disposed = true;
      onDaemonResync.current = null;
      queueStateSyncRef.current = null;
      if (timer !== null) clearTimeout(timer);
      unsubResync();
    };
  }, [
    fetchProjectSessions,
    refreshAllInternal,
    refreshAllProjectsTree,
    refreshProjectData,
    refreshExperiments,
    refreshMemoryFiles,
    sweepDeletedProjectsTurnState,
  ]);

  // Mutation wrappers
  const serializedUpdateSettingsRef = useRef<
    ((patch: Partial<AppSettings>) => Promise<AppSettings>) | null
  >(null);
  if (serializedUpdateSettingsRef.current === null) {
    serializedUpdateSettingsRef.current = createSerializedSettingsUpdater(
      async (patch) => {
        const tracker = settingsSyncTrackerRef.current;
        const seq = tracker.beginWrite();
        let writeEnded = false;
        const finishWrite = (failed: boolean) => {
          if (!writeEnded) {
            writeEnded = true;
            if (failed) {
              tracker.failWrite(seq);
            } else {
              tracker.endWrite();
            }
          }
        };
        try {
          const updated = await invokeCmd("update_settings", { settings: patch });
          finishWrite(false);
          if (tracker.tryApplyWrite(seq)) {
            setSettings(updated);
            return updated;
          }
          // Concurrent or out-of-order completion: reconcile from authoritative persisted settings.
          const readSnap = tracker.beginRead();
          const latest = await invokeCmd("get_settings", {}).catch(() => null);
          if (latest && tracker.canApplyRead(readSnap)) {
            setSettings((prev) =>
              prev && JSON.stringify(prev) === JSON.stringify(latest) ? prev : latest
            );
            return latest;
          }
          return updated;
        } catch (err) {
          finishWrite(true);
          // Reconcile persisted settings (e.g., saved to disk before live agent sync failed)
          // without replacing state when nothing changed on disk.
          const readSnap = tracker.beginRead();
          const latest = await invokeCmd("get_settings", {}).catch(() => null);
          if (latest && tracker.canApplyRead(readSnap)) {
            setSettings((prev) =>
              prev && JSON.stringify(prev) === JSON.stringify(latest) ? prev : latest
            );
          }
          throw err;
        } finally {
          finishWrite(true);
        }
      },
      () => {}
    );
  }

  const updateSettings = useCallback(
    (patch: Partial<AppSettings>) =>
      wrapErr(async () => {
        await serializedUpdateSettingsRef.current!(patch);
      }),
    [wrapErr]
  );

  const webHostMutationTailRef = useRef<Promise<void>>(Promise.resolve());
  const saveWebHostConfig = useCallback(
    (input: UpdateWebHostConfigInput) => {
      const run = webHostMutationTailRef.current.then(() =>
        wrapErr(async () => {
          try {
            const next = await invokeCmd("save_web_host_config", { input });
            setWebHostStatus(next);
            return next;
          } catch (err) {
            const latest = await invokeCmd("get_web_host_status", {}).catch(
              () => null
            );
            if (latest) {
              setWebHostStatus(latest);
            }
            throw err;
          }
        })
      );
      webHostMutationTailRef.current = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
    [wrapErr]
  );

  const refreshModels = useCallback(async () => {
    setBuiltinModels(await invokeCmd("list_models", {}));
  }, []);

  const saveModelSettings = useCallback(async (input: SaveModelSettingsInput) => {
    const next = await invokeCmd("save_model_settings", { input });
    setModelSettings(next);
    return next;
  }, []);

  const getSkillsOverview = useCallback(
    () => invokeCmd("get_skills_overview", {}),
    []
  );

  const readSkillContent = useCallback(
    (id: string, relativePath?: string | null) =>
      invokeCmd("read_skill_content", { id, relativePath: relativePath ?? null }),
    []
  );

  const createSkill = useCallback(
    (input: CreateSkillInput) => invokeCmd("create_skill", { input }),
    []
  );

  const updateSkill = useCallback(
    (input: UpdateSkillInput) => invokeCmd("update_skill", { input }),
    []
  );

  const deleteSkill = useCallback(
    (id: string) => invokeCmd("delete_skill", { id }),
    []
  );

  const setSkillEnabled = useCallback(
    (input: SetSkillEnabledInput) => invokeCmd("set_skill_enabled", { input }),
    []
  );

  const saveSkillExtraPaths = useCallback(
    (input: SaveSkillPathsInput) =>
      invokeCmd("save_skill_extra_paths", { input }),
    []
  );

  const getMcpSettings = useCallback(
    () => invokeCmd("get_mcp_settings", {}),
    []
  );

  const saveMcpServer = useCallback(
    (input: SaveMcpServerInput) => invokeCmd("save_mcp_server", { input }),
    []
  );

  const deleteMcpServer = useCallback(
    (name: string) => invokeCmd("delete_mcp_server", { name }),
    []
  );

  const setMcpServerEnabled = useCallback(
    (input: SetMcpServerEnabledInput) =>
      invokeCmd("set_mcp_server_enabled", { input }),
    []
  );

  const importMcpJson = useCallback(
    (input: ImportMcpJsonInput) => invokeCmd("import_mcp_json", { input }),
    []
  );

  const testMcpServer = useCallback(
    (input: TestMcpServerInput) => invokeCmd("test_mcp_server", { input }),
    []
  );

  const checkForUpdates = useCallback(
    async (silent = false) => {
      try {
        const next = await invokeCmd("check_for_updates", { silent });
        applyUpdateState(next);
        return next;
      } catch (e) {
        const latest = await invokeCmd("get_update_state", {}).catch(() => null);
        applyUpdateState(latest);
        if (!silent) {
          const msg = e instanceof Error ? e.message : String(e);
          setError(msg);
        }
        return latest;
      }
    },
    [applyUpdateState]
  );

  const downloadUpdate = useCallback(async () => {
    try {
      const next = await invokeCmd("download_update", {});
      return applyUpdateState(next) ? next : null;
    } catch (e) {
      const latest = await invokeCmd("get_update_state", {}).catch(() => null);
      applyUpdateState(latest);
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      return null;
    }
  }, [applyUpdateState]);

  const cancelUpdateDownload = useCallback(
    () =>
      wrapErr(async () => {
        const next = await invokeCmd("cancel_update_download", {});
        return applyUpdateState(next) ? next : null;
      }),
    [applyUpdateState, wrapErr]
  );

  const installUpdate = useCallback(
    (options?: {
      expectedTag?: string;
      expectedSha256?: string;
    }) =>
      wrapErr(async () => {
        try {
          return await invokeCmd("install_update", {
            expectedTag: options?.expectedTag,
            expectedSha256: options?.expectedSha256,
          });
        } catch (e) {
          const latest = await invokeCmd("get_update_state", {}).catch(() => null);
          applyUpdateState(latest);
          throw e;
        }
      }),
    [applyUpdateState, wrapErr]
  );

  const openUpdateReleasePage = useCallback(
    () =>
      wrapErr(async () => {
        return invokeCmd("open_update_release_page", {});
      }),
    [wrapErr]
  );

  const createServer = useCallback(
    (input: SshServerInput) =>
      wrapErr(async () => {
        const srv = await invokeCmd("create_server", { input });
        setServers((prev) => [...prev, srv]);
        return srv;
      }),
    [wrapErr]
  );

  const updateServer = useCallback(
    (id: string, input: Partial<SshServerInput>) =>
      wrapErr(async () => {
        const srv = await invokeCmd("update_server", { id, input });
        setServers((prev) => prev.map((s) => (s.id === id ? srv : s)));
        return srv;
      }),
    [wrapErr]
  );

  const deleteServer = useCallback(
    (id: string) =>
      wrapErr(async () => {
        await invokeCmd("delete_server", { id });
        setServers((prev) => prev.filter((s) => s.id !== id));
      }),
    [wrapErr]
  );

  const connectServer = useCallback(
    (id: string) =>
      wrapErr(async () => {
        const srv = await invokeCmd("connect_server", { id });
        setServers((prev) => prev.map((s) => (s.id === id ? srv : s)));
        return srv;
      }),
    [wrapErr]
  );

  const disconnectServer = useCallback(
    (id: string) =>
      wrapErr(async () => {
        const srv = await invokeCmd("disconnect_server", { id });
        setServers((prev) => prev.map((s) => (s.id === id ? srv : s)));
        return srv;
      }),
    [wrapErr]
  );

  const deployServerAgent = useCallback(
    (id: string, force = false) =>
      wrapErr(async () => {
        const srv = await invokeCmd("deploy_server_agent", { id, force });
        setServers((prev) => prev.map((s) => (s.id === id ? srv : s)));
        return srv;
      }),
    [wrapErr]
  );

  const discoverSshConfigHosts = useCallback(
    () =>
      wrapErr(async () => {
        return invokeCmd("discover_ssh_config_hosts", {});
      }),
    [wrapErr]
  );

  const completeSshDirectory = useCallback(
    async (serverId: string, pathInput?: string, limit?: number) => {
      return invokeCmd("complete_ssh_directory", { serverId, pathInput, limit });
    },
    []
  );

  const importSshConfigHosts = useCallback(
    (
      inputs: SshServerInput[],
      conflictStrategy?: SshImportConflictStrategy,
      overwritePolicy?: boolean
    ) =>
      wrapErr(async () => {
        const res = await invokeCmd("import_ssh_config_hosts", {
          inputs,
          conflictStrategy,
          overwritePolicy,
        });
        if (res.created.length > 0 || res.updated.length > 0) {
          setServers((prev) => {
            const byId = new Map<string, SshServer>();
            const order: string[] = [];
            for (const srv of prev) {
              byId.set(srv.id, srv);
              order.push(srv.id);
            }
            for (const srv of res.created) {
              if (!byId.has(srv.id)) {
                order.push(srv.id);
              }
              byId.set(srv.id, srv);
            }
            for (const srv of res.updated) {
              if (!byId.has(srv.id)) {
                order.push(srv.id);
              }
              byId.set(srv.id, srv);
            }
            return order.map((id) => byId.get(id)!);
          });
        }
        return res;
      }),
    [wrapErr]
  );

  const createProject = useCallback(
    (input: ProjectInput) =>
      wrapErr(async () => {
        const proj = await invokeCmd("create_project", { input });
        projectRevisionRef.current += 1;
        projectTreeRefreshSeqRef.current += 1;
        setProjects((prev) => [...prev.filter((p) => p.id !== proj.id), proj]);
        setFoldersByProject((prev) => ({ ...prev, [proj.id]: [] }));
        setSessionsByProject((prev) => ({ ...prev, [proj.id]: [] }));
        setActiveProjectId(proj.id);
        return proj;
      }),
    [wrapErr]
  );

  const updateProject = useCallback(
    (id: string, input: Partial<ProjectInput>) =>
      wrapErr(async () => {
        const proj = await invokeCmd("update_project", { id, input });
        projectRevisionRef.current += 1;
        setProjects((prev) => prev.map((p) => (p.id === id ? proj : p)));
        return proj;
      }),
    [wrapErr]
  );

  const deleteProject = useCallback(
    (id: string) =>
      wrapErr(async () => {
        const res = await invokeCmd("delete_project", { id });
        projectRevisionRef.current += 1;
        const seedIds = collectProjectSeedSessionIds(id, {
          sessions: sessionsRef.current,
          sessionsByProject: sessionsByProjectRef.current,
          subagentsByParent: subagentsByParentRef.current,
        });
        for (const sid of res.deletedSessionIds) {
          seedIds.add(sid);
        }
        evictSessionsCascade(seedIds, { projectId: id });
        setFoldersByProject((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        setSessionsByProject((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        setProjects((prev) => {
          const next = prev.filter((p) => p.id !== id);
          if (activeProjectRef.current === id) {
            setActiveProjectId(next[0]?.id ?? null);
          }
          return next;
        });
      }),
    [evictSessionsCascade, wrapErr]
  );

  const addFolder = useCallback(
    (input: ProjectFolderInput) =>
      wrapErr(async () => {
        const fld = await invokeCmd("add_folder", { input });
        folderSnapshotEpochRef.current.invalidate(fld.projectId);
        const existing = foldersByProjectRef.current[fld.projectId] ?? [];
        foldersByProjectRef.current = {
          ...foldersByProjectRef.current,
          [fld.projectId]: existing.some((f) => f.id === fld.id)
            ? existing
            : [...existing, fld],
        };
        setFoldersByProject((prev) => {
          const prevExisting = prev[fld.projectId] ?? [];
          return {
            ...prev,
            [fld.projectId]: prevExisting.some((f) => f.id === fld.id) ? prevExisting : [...prevExisting, fld],
          };
        });
        if (activeProjectRef.current === fld.projectId) {
          setFolders((prev) => (prev.some((f) => f.id === fld.id) ? prev : [...prev, fld]));
        }
        return fld;
      }),
    [wrapErr]
  );

  const updateFolder = useCallback(
    (id: string, input: Partial<Omit<ProjectFolderInput, "projectId">>) =>
      wrapErr(async () => {
        const fld = await invokeCmd("update_folder", { id, input });
        folderSnapshotEpochRef.current.invalidate(fld.projectId);
        foldersByProjectRef.current = {
          ...foldersByProjectRef.current,
          [fld.projectId]: (foldersByProjectRef.current[fld.projectId] ?? []).map((f) =>
            f.id === id ? fld : f
          ),
        };
        setFoldersByProject((prev) => ({
          ...prev,
          [fld.projectId]: (prev[fld.projectId] ?? []).map((f) => (f.id === id ? fld : f)),
        }));
        if (activeProjectRef.current === fld.projectId) {
          setFolders((prev) => prev.map((f) => (f.id === id ? fld : f)));
          setSubagentsByParent((prev) => {
            let changed = false;
            const next: Record<string, SubagentRunSummary[]> = {};
            for (const [parentId, items] of Object.entries(prev)) {
              next[parentId] = items.map((item) => {
                if (item.subSession.folderId === id && item.folderAlias !== fld.alias) {
                  changed = true;
                  return { ...item, folderAlias: fld.alias };
                }
                return item;
              });
            }
            return changed ? next : prev;
          });
        }
        return fld;
      }),
    [wrapErr]
  );

  const removeFolder = useCallback(
    (id: string) =>
      wrapErr(async () => {
        const res = await invokeCmd("remove_folder", { id });
        const affectedProjects = Object.entries(foldersByProjectRef.current)
          .filter(([, list]) => list.some((f) => f.id === id))
          .map(([pid]) => pid);
        if (activeProjectRef.current && !affectedProjects.includes(activeProjectRef.current)) {
          affectedProjects.push(activeProjectRef.current);
        }
        folderSnapshotEpochRef.current.invalidateMany(affectedProjects);
        const seedIds = collectFolderSeedSessionIds(id, {
          sessions: sessionsRef.current,
          sessionsByProject: sessionsByProjectRef.current,
          subagentsByParent: subagentsByParentRef.current,
        });
        for (const sid of res.deletedSessionIds) {
          seedIds.add(sid);
        }
        evictSessionsCascade(seedIds, { folderId: id });
        const nextFoldersByProject: Record<string, ProjectFolder[]> = {};
        for (const [pid, list] of Object.entries(foldersByProjectRef.current)) {
          nextFoldersByProject[pid] = list.filter((f) => f.id !== id);
        }
        foldersByProjectRef.current = nextFoldersByProject;
        setFolders((prev) => prev.filter((f) => f.id !== id));
        setFoldersByProject((prev) => {
          const next: Record<string, ProjectFolder[]> = {};
          for (const [pid, list] of Object.entries(prev)) {
            next[pid] = list.filter((f) => f.id !== id);
          }
          return next;
        });
      }),
    [evictSessionsCascade, wrapErr]
  );

  const createTask = useCallback(
    (input: CreateTaskInput) =>
      wrapErr(async () => {
        const t = await invokeCmd("create_task", { input });
        setTasks((prev) => (prev.some((x) => x.id === t.id) ? prev : [...prev, t]));
        return t;
      }),
    [wrapErr]
  );

  const updateTask = useCallback(
    (taskId: string, patch: UpdateTaskInput) =>
      wrapErr(async () => {
        const t = await invokeCmd("update_task", { taskId, patch });
        setTasks((prev) => prev.map((x) => (x.id === taskId ? t : x)));
        return t;
      }),
    [wrapErr]
  );

  const deleteTask = useCallback(
    (taskId: string) =>
      wrapErr(async () => {
        await invokeCmd("delete_task", { taskId });
        setTasks((prev) =>
          prev.filter((t) => t.id !== taskId && t.parentTaskId !== taskId)
        );
      }),
    [wrapErr]
  );

  const readMemoryFile = useCallback(
    (projectId: string, path: string) =>
      wrapErr(async () => {
        return invokeCmd("read_memory_file", {
          projectId,
          path,
        });
      }),
    [wrapErr]
  );

  const writeMemoryFile = useCallback(
    (projectId: string, path: string, content: string) =>
      wrapErr(async () => {
        await invokeCmd("write_memory_file", { projectId, path, content });
        await refreshMemoryFiles(projectId);
      }),
    [refreshMemoryFiles, wrapErr]
  );

  const deleteMemoryFile = useCallback(
    (projectId: string, path: string) =>
      wrapErr(async () => {
        await invokeCmd("delete_memory_file", { projectId, path });
        await refreshMemoryFiles(projectId);
      }),
    [refreshMemoryFiles, wrapErr]
  );

  const createSession = useCallback(
    (input: CreateSessionInput) =>
      wrapErr(async () => {
        const rec = await invokeCmd("create_session", { input });
        recordSessionStatusEvent(statusTrackerRef.current, rec.id, true);
        sessionSnapshotEpochRef.current.invalidate(rec.projectId);
        const existingProjectSessions =
          sessionsByProjectRef.current[rec.projectId] ?? [];
        const nextProjectSessions = existingProjectSessions.some(
          (s) => s.id === rec.id
        )
          ? existingProjectSessions
          : [rec, ...existingProjectSessions];
        sessionsByProjectRef.current = {
          ...sessionsByProjectRef.current,
          [rec.projectId]: nextProjectSessions,
        };
        setSessionsByProject((prev) => {
          const existing = prev[rec.projectId] ?? [];
          return {
            ...prev,
            [rec.projectId]: existing.some((s) => s.id === rec.id) ? existing : [rec, ...existing],
          };
        });
        historyLoadedBySessionRef.current.add(rec.id);
        setMessagesBySession((prev) => ({ ...prev, [rec.id]: [] }));
        if (activeProjectRef.current === rec.projectId) {
          sessionsRef.current = sessionsRef.current.some((s) => s.id === rec.id)
            ? sessionsRef.current
            : [rec, ...sessionsRef.current];
          setSessions((prev) =>
            prev.some((s) => s.id === rec.id) ? prev : [rec, ...prev]
          );
          activeSessionRef.current = rec.id;
          setActiveSessionId(rec.id);
        } else {
          selectProjectSession(rec.projectId, rec.id);
        }
        return rec;
      }),
    [selectProjectSession, wrapErr]
  );

  const forkSession = useCallback(
    (request: ForkSessionRequest): Promise<ForkSessionOutcome> =>
      wrapErr(async () => {
        const startNavGen = navigationGenRef.current;
        let resolvedMessageId = request.messageId?.trim() || "";
        if (!resolvedMessageId) {
          // Live-streamed reply without a persistence mapping (e.g. older remote runtime):
          // recover the authoritative persisted JSONL entry ID before calling fork_session.
          const guard = streamEpochGuardRef.current;
          const startEpoch = guard.begin(request.sourceSessionId);
          let persisted: ChatMessageView[];
          let snapshotStillFresh = false;
          try {
            persisted = await invokeCmd("get_session_messages", {
              sessionId: request.sourceSessionId,
            });
            snapshotStillFresh = guard.isCurrent(
              request.sourceSessionId,
              startEpoch
            );
          } finally {
            guard.end(request.sourceSessionId);
          }
          const uiMessageId = request.fallback?.uiMessageId ?? null;
          const currentMessages =
            messagesBySessionRef.current[request.sourceSessionId] ?? [];
          const existingBound = uiMessageId
            ? currentMessages.find((m) => m.id === uiMessageId)?.entryId
            : null;
          if (typeof existingBound === "string" && existingBound.trim()) {
            resolvedMessageId = existingBound.trim();
          } else {
            const claimedEntryIds = new Set<string>();
            for (const m of currentMessages) {
              if (uiMessageId && m.id === uiMessageId) continue;
              if (typeof m.entryId === "string" && m.entryId.trim()) {
                claimedEntryIds.add(m.entryId.trim());
              } else if (m.entryId === undefined && m.id.trim()) {
                claimedEntryIds.add(m.id.trim());
              }
            }
            const historyComplete = historyLoadedBySessionRef.current.has(
              request.sourceSessionId
            );
            const recovered = resolvePersistedForkTarget(
              persisted,
              request.fallback
                ? {
                    ...request.fallback,
                    historyComplete,
                  }
                : null,
              claimedEntryIds
            );
            if (!recovered || claimedEntryIds.has(recovered)) {
              if (
                !historyComplete &&
                snapshotStillFresh &&
                !streamingMessageIdBySessionRef.current[request.sourceSessionId]
              ) {
                const liveConversational = currentMessages.filter(
                  (m) =>
                    (m.role === "user" && !isOptimisticUserMessage(m)) ||
                    m.role === "assistant"
                );
                const persistedConversational = persisted.filter(
                  (m) => m.role === "user" || m.role === "assistant"
                );
                const lastLiveUser = [...liveConversational]
                  .reverse()
                  .find((m) => m.role === "user");
                const lastPersistedUser = [...persistedConversational]
                  .reverse()
                  .find((m) => m.role === "user");
                const lastLiveAssistant = [...liveConversational]
                  .reverse()
                  .find((m) => m.role === "assistant");
                const lastPersistedAssistant = [...persistedConversational]
                  .reverse()
                  .find((m) => m.role === "assistant");
                if (
                  persistedConversational.length >= liveConversational.length &&
                  (!lastLiveUser ||
                    lastPersistedUser?.content === lastLiveUser.content) &&
                  (!lastLiveAssistant ||
                    lastPersistedAssistant?.content ===
                      lastLiveAssistant.content)
                ) {
                  const normalized = normalizeSessionHistory(persisted);
                  messagesBySessionRef.current = {
                    ...messagesBySessionRef.current,
                    [request.sourceSessionId]: normalized,
                  };
                  historyLoadedBySessionRef.current.add(request.sourceSessionId);
                  setMessagesBySession((prev) => ({
                    ...prev,
                    [request.sourceSessionId]: normalized,
                  }));
                }
              }
              throw new Error("当前回复尚未持久化，请稍后重试");
            }
            if (uiMessageId && currentMessages.length > 0) {
              const bound = bindMessageEntryId(
                currentMessages,
                uiMessageId,
                recovered
              );
              if (!bound) {
                throw new Error("当前回复尚未持久化，请稍后重试");
              }
              messagesBySessionRef.current = {
                ...messagesBySessionRef.current,
                [request.sourceSessionId]: bound,
              };
              setMessagesBySession((prev) => {
                const latest = prev[request.sourceSessionId];
                if (!latest) return prev;
                const next = bindMessageEntryId(latest, uiMessageId, recovered);
                return next ? { ...prev, [request.sourceSessionId]: next } : prev;
              });
            }
            resolvedMessageId = recovered;
          }
        }

        const input: ForkSessionInput = {
          sourceSessionId: request.sourceSessionId,
          messageId: resolvedMessageId,
          ...(request.title ? { title: request.title } : {}),
        };
        const rec = await invokeCmd("fork_session", { input });
        if (isSessionRecordDeleted(statusTrackerRef.current, rec)) {
          return { session: rec, navigated: false };
        }

        recordSessionStatusEvent(statusTrackerRef.current, rec.id, true);
        sessionSnapshotEpochRef.current.invalidate(rec.projectId);
        const existingProjectSessions =
          sessionsByProjectRef.current[rec.projectId] ?? [];
        const nextProjectSessions = existingProjectSessions.some(
          (s) => s.id === rec.id
        )
          ? existingProjectSessions
          : [rec, ...existingProjectSessions];
        sessionsByProjectRef.current = {
          ...sessionsByProjectRef.current,
          [rec.projectId]: nextProjectSessions,
        };
        setSessionsByProject((prev) => {
          if (isSessionRecordDeleted(statusTrackerRef.current, rec)) {
            return prev;
          }
          const existing = prev[rec.projectId] ?? [];
          return {
            ...prev,
            [rec.projectId]: existing.some((s) => s.id === rec.id)
              ? existing
              : [rec, ...existing],
          };
        });
        if (activeProjectRef.current === rec.projectId) {
          sessionsRef.current = sessionsRef.current.some((s) => s.id === rec.id)
            ? sessionsRef.current
            : [rec, ...sessionsRef.current];
          setSessions((prev) => {
            if (isSessionRecordDeleted(statusTrackerRef.current, rec)) {
              return prev;
            }
            return prev.some((s) => s.id === rec.id) ? prev : [rec, ...prev];
          });
        }

        const [messagesRes] = await Promise.allSettled([
          loadSessionMessages(rec.id),
          loadSessionTodos(rec.id),
        ]);
        if (
          messagesRes.status === "rejected" &&
          /not found/i.test(String(messagesRes.reason))
        ) {
          evictSessionsCascade([rec.id], { exactIds: true });
          return { session: rec, navigated: false };
        }

        // Only auto-navigate if the user did not navigate elsewhere while loading,
        // and the newly created fork was not deleted by another client in the meantime.
        const stillExists =
          !isSessionRecordDeleted(statusTrackerRef.current, rec) &&
          (sessionsByProjectRef.current[rec.projectId] ?? []).some(
            (s) => s.id === rec.id
          );
        if (
          !stillExists ||
          navigationGenRef.current !== startNavGen ||
          (request.shouldAutoNavigate && !request.shouldAutoNavigate())
        ) {
          return { session: rec, navigated: false };
        }

        if (activeProjectRef.current === rec.projectId) {
          setActiveSessionId(rec.id);
        } else {
          selectProjectSession(rec.projectId, rec.id);
        }
        return { session: rec, navigated: true };
      }),
    [
      evictSessionsCascade,
      loadSessionMessages,
      loadSessionTodos,
      selectProjectSession,
      setActiveSessionId,
      wrapErr,
    ]
  );

  const createSideChat = useCallback(
    (input: CreateSideChatInput) =>
      wrapErr(async () => {
        const rec = await invokeCmd("create_side_chat", { input });
        recordSessionStatusEvent(statusTrackerRef.current, rec.id, true);
        sessionSnapshotEpochRef.current.invalidate(rec.projectId);
        const existingProjectSessions =
          sessionsByProjectRef.current[rec.projectId] ?? [];
        const nextProjectSessions = existingProjectSessions.some(
          (s) => s.id === rec.id
        )
          ? existingProjectSessions
          : [rec, ...existingProjectSessions];
        sessionsByProjectRef.current = {
          ...sessionsByProjectRef.current,
          [rec.projectId]: nextProjectSessions,
        };
        setSessionsByProject((prev) => {
          const existing = prev[rec.projectId] ?? [];
          return {
            ...prev,
            [rec.projectId]: existing.some((s) => s.id === rec.id)
              ? existing
              : [rec, ...existing],
          };
        });
        historyLoadedBySessionRef.current.add(rec.id);
        setMessagesBySession((prev) => ({ ...prev, [rec.id]: [] }));
        if (activeProjectRef.current === rec.projectId) {
          sessionsRef.current = sessionsRef.current.some((s) => s.id === rec.id)
            ? sessionsRef.current
            : [rec, ...sessionsRef.current];
          setSessions((prev) =>
            prev.some((s) => s.id === rec.id) ? prev : [rec, ...prev]
          );
        }
        return rec;
      }),
    [wrapErr]
  );

  const promoteSideChat = useCallback(
    (sessionId: string, title?: string) =>
      wrapErr(async () => {
        const updated = await invokeCmd("promote_side_chat", {
          sessionId,
          title,
        });
        if (!isSessionRecordDeleted(statusTrackerRef.current, updated)) {
          recordSessionStatusEvent(statusTrackerRef.current, updated.id, true);
          const mergedForInsert = preserveNewerArchiveState(
            statusTrackerRef.current,
            updated
          );
          sessionSnapshotEpochRef.current.invalidate(updated.projectId);
          const upsert = (sessions: AgentSessionRecord[]) =>
            sessions.some((s) => s.id === updated.id)
              ? sessions.map((s) =>
                  s.id === updated.id
                    ? preserveNewerArchiveState(statusTrackerRef.current, updated, s)
                    : s
                )
              : [mergedForInsert, ...sessions];
          sessionsByProjectRef.current = {
            ...sessionsByProjectRef.current,
            [updated.projectId]: upsert(sessionsByProjectRef.current[updated.projectId] ?? []),
          };
          setSessionsByProject((prev) => ({
            ...prev,
            [updated.projectId]: upsert(prev[updated.projectId] ?? []),
          }));
          if (activeProjectRef.current === updated.projectId) {
            sessionsRef.current = upsert(sessionsRef.current);
            setSessions(upsert);
            setActiveSessionId(updated.id);
          } else {
            selectProjectSession(updated.projectId, updated.id);
          }
        }
        return updated;
      }),
    [selectProjectSession, wrapErr]
  );

  const deleteSession = useCallback(
    (
      sessionId: string,
      options?: {
        expectedSessionKind?: SessionKind;
        expectedParentSessionId?: string | null;
      }
    ) =>
      wrapErr(async () => {
        const res = await invokeCmd("delete_session", {
          sessionId,
          ...(options?.expectedSessionKind !== undefined
            ? { expectedSessionKind: options.expectedSessionKind }
            : {}),
          ...(options?.expectedParentSessionId !== undefined
            ? { expectedParentSessionId: options.expectedParentSessionId }
            : {}),
        });
        // SQLite returns the exact authoritative set of deleted sessions; do not expand
        // through stale client-side parentSessionId links or a concurrently promoted Side Chat
        // could be tombstoned as deleted.
        const exactDeleted = new Set<string>([
          sessionId,
          ...res.deletedSessionIds,
        ]);
        const survivingProjects = new Set<string>();
        const recordSurviving = (list: readonly AgentSessionRecord[]) => {
          for (const s of list) {
            if (
              s.parentSessionId &&
              exactDeleted.has(s.parentSessionId) &&
              !exactDeleted.has(s.id)
            ) {
              survivingProjects.add(s.projectId);
            }
          }
        };
        recordSurviving(sessionsRef.current);
        for (const list of Object.values(sessionsByProjectRef.current)) {
          recordSurviving(list);
        }
        evictSessionsCascade(exactDeleted, { exactIds: true });
        if (
          activeProjectRef.current &&
          survivingProjects.has(activeProjectRef.current)
        ) {
          void refreshProjectData(activeProjectRef.current);
        }
      }),
    [evictSessionsCascade, refreshProjectData, wrapErr]
  );

  const applyUpdatedSessionArchive = useCallback(
    (
      updated: AgentSessionRecord,
      options?: { clearIfActive?: boolean }
    ) => {
      const currentLive =
        sessionsRef.current.find((s) => s.id === updated.id) ??
        sessionsByProjectRef.current[updated.projectId]?.find(
          (s) => s.id === updated.id
        ) ??
        null;
      if (
        !shouldApplySessionArchiveResult(
          statusTrackerRef.current,
          updated,
          currentLive
        )
      ) {
        return;
      }
      const incomingRev = sessionArchiveRevision(updated);
      const nextArchivedAt = updated.archivedAt ?? null;
      recordSessionArchiveEvent(
        statusTrackerRef.current,
        updated.id,
        updated.archiveRevision,
        nextArchivedAt
      );
      const patch = (s: AgentSessionRecord): AgentSessionRecord => {
        if (s.id !== updated.id) return s;
        if (incomingRev < sessionArchiveRevision(s)) return s;
        return {
          ...s,
          archivedAt: nextArchivedAt,
          ...(updated.archiveRevision !== undefined
            ? { archiveRevision: updated.archiveRevision }
            : {}),
          updatedAt: updated.updatedAt,
        };
      };
      if (sessionsRef.current.some((s) => s.id === updated.id)) {
        sessionsRef.current = sessionsRef.current.map(patch);
      }
      const projList = sessionsByProjectRef.current[updated.projectId];
      if (projList && projList.some((s) => s.id === updated.id)) {
        sessionsByProjectRef.current = {
          ...sessionsByProjectRef.current,
          [updated.projectId]: projList.map(patch),
        };
      }
      setSessions((prev) =>
        prev.some((s) => s.id === updated.id) ? prev.map(patch) : prev
      );
      setSessionsByProject((prev) => {
        const list = prev[updated.projectId];
        if (!list || !list.some((s) => s.id === updated.id)) return prev;
        return {
          ...prev,
          [updated.projectId]: list.map(patch),
        };
      });
      if (
        options?.clearIfActive &&
        isArchivedSession(updated) &&
        activeSessionRef.current === updated.id
      ) {
        setActiveSessionId(null);
      }
    },
    [setActiveSessionId]
  );

  const refreshArchivedOwnerIfNeeded = useCallback(
    (sessionId: string) => {
      const allKnown: AgentSessionRecord[] = [
        ...sessionsRef.current,
        ...Object.values(sessionsByProjectRef.current).flat(),
      ];
      const byId = new Map<string, AgentSessionRecord>();
      for (const s of allKnown) {
        if (!byId.has(s.id)) byId.set(s.id, s);
      }
      const ownerId = findOwningStandardSessionId(
        sessionId,
        Array.from(byId.values())
      );
      if (!ownerId) return;
      const owner = byId.get(ownerId);
      if (!owner || !isArchivedSession(owner)) return;
      if (statusTrackerRef.current.deletedSeqByProject.has(owner.projectId)) {
        return;
      }
      void fetchProjectSessions(owner.projectId).catch(() => {});
    },
    [fetchProjectSessions]
  );

  const setSessionArchived = useCallback(
    (sessionId: string, archived: boolean) =>
      wrapErr(() =>
        archiveQueueRef.current.enqueue(sessionId, async () => {
          const updated = await invokeCmd("set_session_archived", {
            sessionId,
            archived,
          });
          applyUpdatedSessionArchive(updated, { clearIfActive: archived });
          return updated;
        })
      ),
    [applyUpdatedSessionArchive, wrapErr]
  );

  const sendPrompt = useCallback(
    (
      sessionId: string,
      text: string,
      streamingBehavior?: "steer" | "followUp",
      options?: {
        expectedSessionKind?: SessionKind;
        expectedParentSessionId?: string | null;
        images?: import("@marisa/shared").PromptImage[];
        references?: PromptReference[];
        skill?: PromptSkillInvocation | null;
      }
    ) =>
      wrapErr(async () => {
        const instructions = options?.skill ? null : parseCompactCommand(text);
        if (instructions !== null) {
          if (streamingBehavior) throw new Error("会话运行中，暂时无法压缩");
          if (options?.images?.length || options?.references?.length) {
            throw new Error("/compact 仅支持文本");
          }
          const accepted = await invokeCmd("compact_session", {
            sessionId,
            customInstructions: instructions || undefined,
            expectedSessionKind: options?.expectedSessionKind ?? "standard",
            expectedParentSessionId: options?.expectedParentSessionId,
          });
          if (!accepted) throw new Error("无法开始压缩");
          return;
        }
        const optimisticId = `optimistic-user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        if (hasLiveBackend()) {
          // Optimistically append user message; reconciled in-place when runtime emits message_start(user)
          setMessagesBySession((prev) => ({
            ...prev,
            [sessionId]: [
              ...(prev[sessionId] ?? []),
              {
                id: optimisticId,
                role: "user",
                images: options?.images,
                content: text,
                timestamp: new Date().toISOString(),
              },
            ],
          }));
        }
        try {
          const accepted = await invokeCmd("send_session_prompt", {
            sessionId,
            text,
            streamingBehavior,
            ...(options?.expectedSessionKind !== undefined
              ? { expectedSessionKind: options.expectedSessionKind }
              : {}),
            ...(options?.expectedParentSessionId !== undefined
              ? { expectedParentSessionId: options.expectedParentSessionId }
              : {}),
            ...(options?.images?.length ? { images: options.images } : {}),
            ...(options?.references && options.references.length > 0
              ? { references: options.references }
              : {}),
            ...(options?.skill ? { skill: options.skill } : {}),
          });
          if (accepted === false) {
            throw new Error("当前轮次已结束，请重试");
          }
        } catch (err) {
          if (hasLiveBackend()) {
            setMessagesBySession((prev) => ({
              ...prev,
              [sessionId]: (prev[sessionId] ?? []).filter((m) => m.id !== optimisticId),
            }));
          }
          throw err;
        }
        refreshArchivedOwnerIfNeeded(sessionId);
        const targetSession =
          sessionsRef.current.find((s) => s.id === sessionId) ??
          Object.values(sessionsByProjectRef.current)
            .flat()
            .find((s) => s.id === sessionId);
        if (
          targetSession &&
          isSideChatSession(targetSession) &&
          (!targetSession.title.trim() || targetSession.title === "Side Chat")
        ) {
          const nextTitle = deriveSideChatTitle(stripMessageDecorationsForTitle(text));
          const now = new Date().toISOString();
          setSessions((prev) =>
            prev.map((s) =>
              s.id === sessionId ? { ...s, title: nextTitle, updatedAt: now } : s
            )
          );
          setSessionsByProject((prev) => {
            const list = prev[targetSession.projectId];
            if (!list) return prev;
            return {
              ...prev,
              [targetSession.projectId]: list.map((s) =>
                s.id === sessionId ? { ...s, title: nextTitle, updatedAt: now } : s
              ),
            };
          });
        }
        if (!hasLiveBackend()) {
          await loadSessionMessages(sessionId);
          await loadSessionTokenStats(sessionId);
          setTokenUsageRevision((r) => r + 1);
        }
      }),
    [loadSessionMessages, loadSessionTokenStats, refreshArchivedOwnerIfNeeded, wrapErr]
  );

  const searchProjectPaths = useCallback(
    (args: {
      projectId: string;
      folderId?: string | null;
      query?: string;
      kind?: WorkspacePathSearchKind;
      limit?: number;
    }) => invokeCmd("search_project_paths", args),
    []
  );

  const listSkills = useCallback(
    (args: { projectId?: string | null; folderId?: string | null }) =>
      invokeCmd("list_skills", args),
    []
  );

  const abortSession = useCallback(
    (sessionId: string) =>
      wrapErr(async () => {
        await invokeCmd("abort_session", { sessionId });
      }),
    [wrapErr]
  );

  const syncSessionProjection = useCallback(
    (
      updated: AgentSessionRecord,
      options: { applyStatus: boolean; applyConfig: boolean; insertIfMissing?: boolean }
    ) => {
      if (isSessionRecordDeleted(statusTrackerRef.current, updated)) {
        return;
      }
      const { applyStatus, applyConfig, insertIfMissing = false } = options;
      if (!applyStatus && !applyConfig) return;

      const mergeRecord = (curr: AgentSessionRecord): AgentSessionRecord => ({
        ...curr,
        ...(applyStatus ? { status: updated.status, title: updated.title } : {}),
        ...(applyConfig
          ? {
              model: updated.model,
              thinkingLevel: updated.thinkingLevel,
              approvalMode: updated.approvalMode,
              requestedApprovalMode: updated.requestedApprovalMode,
            }
          : {}),
        updatedAt: updated.updatedAt,
      });

      const insertedRecord = insertIfMissing
        ? preserveNewerArchiveState(statusTrackerRef.current, updated)
        : updated;

      setSessions((prev) => {
        if (prev.some((s) => s.id === updated.id)) {
          return prev.map((s) => (s.id === updated.id ? mergeRecord(s) : s));
        }
        return insertIfMissing ? [insertedRecord, ...prev] : prev;
      });
      setSessionsByProject((prev) => {
        const list = prev[updated.projectId] ?? [];
        if (list.some((s) => s.id === updated.id)) {
          return {
            ...prev,
            [updated.projectId]: list.map((s) =>
              s.id === updated.id ? mergeRecord(s) : s
            ),
          };
        }
        if (!insertIfMissing) return prev;
        return {
          ...prev,
          [updated.projectId]: [insertedRecord, ...list],
        };
      });
      if (updated.scope === "subagent" && updated.parentSessionId) {
        const parentKey = updated.parentSessionId;
        setSubagentsByParent((prev) => {
          const list = [...(prev[parentKey] ?? [])];
          const idx = list.findIndex((item) => item.subSession.id === updated.id);
          if (idx >= 0) {
            const nextSub = mergeRecord(list[idx].subSession);
            list[idx] = {
              ...list[idx],
              subSession: nextSub,
              completed: applyStatus
                ? !isSessionActiveStatus(nextSub.status)
                : list[idx].completed,
            };
            return { ...prev, [parentKey]: list };
          }
          return prev;
        });
      }
    },
    []
  );

  const applyUpdatedSessionTitle = useCallback((updated: AgentSessionRecord) => {
    if (isSessionRecordDeleted(statusTrackerRef.current, updated)) {
      return;
    }
    recordSessionTitleEvent(statusTrackerRef.current, updated.id);
    const patch = (s: AgentSessionRecord): AgentSessionRecord =>
      s.id === updated.id
        ? {
            ...s,
            title: updated.title,
            titleSource: updated.titleSource,
            updatedAt: updated.updatedAt,
          }
        : s;
    setSessions((prev) => prev.map(patch));
    setSessionsByProject((prev) => {
      const list = prev[updated.projectId];
      if (!list || !list.some((s) => s.id === updated.id)) return prev;
      return {
        ...prev,
        [updated.projectId]: list.map(patch),
      };
    });
    setSubagentsByParent((prev) => {
      let changed = false;
      const next: Record<string, SubagentRunSummary[]> = {};
      for (const [parentId, list] of Object.entries(prev)) {
        const idx = list.findIndex((x) => x.subSession.id === updated.id);
        if (idx >= 0) {
          changed = true;
          const copy = [...list];
          copy[idx] = {
            ...copy[idx],
            subSession: patch(copy[idx].subSession),
          };
          next[parentId] = copy;
        } else {
          next[parentId] = list;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const renameSession = useCallback(
    (sessionId: string, title: string) =>
      wrapErr(async () => {
        const updated = await invokeCmd("rename_session", { sessionId, title });
        applyUpdatedSessionTitle(updated);
        return updated;
      }),
    [applyUpdatedSessionTitle, wrapErr]
  );

  const recapSessionTitle = useCallback(
    (sessionId: string, hint?: string | null) =>
      wrapErr(async () => {
        setRecappingTitleBySession((prev) => ({ ...prev, [sessionId]: true }));
        try {
          const updated = await invokeCmd("recap_session_title", {
            sessionId,
            ...(hint ? { hint } : {}),
          });
          applyUpdatedSessionTitle(updated);
          return updated;
        } finally {
          setRecappingTitleBySession((prev) => {
            if (!prev[sessionId]) return prev;
            const copy = { ...prev };
            delete copy[sessionId];
            return copy;
          });
        }
      }),
    [applyUpdatedSessionTitle, wrapErr]
  );

  const updateSessionConfig = useCallback(
    (
      sessionId: string,
      patch: {
        model?: string | null;
        thinkingLevel?: string | null;
        approvalMode?: ApprovalMode;
      }
    ) =>
      wrapErr(() =>
        configQueueRef.current.enqueue(sessionId, async () => {
          const startSeq = captureStatusSeq(statusTrackerRef.current);
          let updated: AgentSessionRecord;
          try {
            updated = await invokeCmd("update_session_config", {
              sessionId,
              ...patch,
            });
          } catch (err) {
            const targetProjectId =
              sessionsRef.current.find((s) => s.id === sessionId)?.projectId ??
              Object.entries(sessionsByProjectRef.current).find(([, list]) =>
                list.some((s) => s.id === sessionId)
              )?.[0] ??
              activeProjectRef.current;
            if (targetProjectId && !statusTrackerRef.current.deletedSeqByProject.has(targetProjectId)) {
              try {
                await fetchProjectSessions(targetProjectId);
              } catch {
                // Keep the original config error as the surfaced failure.
              }
            }
            throw err;
          }
          if (isSessionRecordDeleted(statusTrackerRef.current, updated)) {
            return;
          }
          const applyStatus = shouldApplySessionCommandResult(
            statusTrackerRef.current,
            sessionId,
            startSeq
          );
          const applyConfig = shouldApplySessionConfigResult(
            statusTrackerRef.current,
            sessionId,
            startSeq
          );
          if (applyConfig) {
            recordSessionConfigEvent(statusTrackerRef.current, sessionId);
          }
          syncSessionProjection(updated, {
            applyStatus,
            applyConfig,
            insertIfMissing: false,
          });
          if (applyConfig && patch.model !== undefined) {
            void loadSessionTokenStats(sessionId);
          }
        })
      ),
    [fetchProjectSessions, loadSessionTokenStats, syncSessionProjection, wrapErr]
  );

  const respondQuestion = useCallback(
    (response: AskUserQuestionResponse) =>
      wrapErr(async () => {
        await invokeCmd("respond_question", { response });
        recordPendingResolved(questionTrackerRef.current, response.requestId);
        setPendingQuestions((prev) => prev.filter((q) => q.id !== response.requestId));
      }),
    [wrapErr]
  );

  const respondApproval = useCallback(
    (decision: ApprovalDecision) =>
      wrapErr(async () => {
        await invokeCmd("respond_approval", { decision });
        recordPendingResolved(approvalTrackerRef.current, decision.requestId);
        setPendingApprovals((prev) => prev.filter((a) => a.id !== decision.requestId));
      }),
    [wrapErr]
  );

  const pauseSubagent = useCallback(
    (sessionId: string) =>
      wrapErr(async () => {
        const startSeq = captureStatusSeq(statusTrackerRef.current);
        const updated = await invokeCmd("pause_subagent", { sessionId });
        if (isSessionRecordDeleted(statusTrackerRef.current, updated)) {
          return updated;
        }
        const applyStatus = shouldApplySessionCommandResult(
          statusTrackerRef.current,
          sessionId,
          startSeq
        );
        const applyConfig = shouldApplySessionConfigResult(
          statusTrackerRef.current,
          sessionId,
          startSeq
        );
        if (applyStatus) {
          recordSessionStatusEvent(statusTrackerRef.current, sessionId, applyConfig);
        } else if (applyConfig) {
          recordSessionConfigEvent(statusTrackerRef.current, sessionId);
        }
        syncSessionProjection(updated, {
          applyStatus,
          applyConfig,
          insertIfMissing: applyStatus,
        });
        return updated;
      }),
    [syncSessionProjection, wrapErr]
  );

  const resumeSubagent = useCallback(
    (
      sessionId: string,
      opts?: {
        prompt?: string | null;
        model?: string | null;
        thinkingLevel?: string | null;
      }
    ) =>
      wrapErr(async () => {
        const startSeq = captureStatusSeq(statusTrackerRef.current);
        const updated = await invokeCmd("resume_subagent", {
          sessionId,
          prompt: opts?.prompt,
          model: opts?.model,
          thinkingLevel: opts?.thinkingLevel,
        });
        if (isSessionRecordDeleted(statusTrackerRef.current, updated)) {
          return updated;
        }
        const applyStatus = shouldApplySessionCommandResult(
          statusTrackerRef.current,
          sessionId,
          startSeq
        );
        const applyConfig = shouldApplySessionConfigResult(
          statusTrackerRef.current,
          sessionId,
          startSeq
        );
        if (applyStatus) {
          recordSessionStatusEvent(statusTrackerRef.current, sessionId, applyConfig);
        } else if (applyConfig) {
          recordSessionConfigEvent(statusTrackerRef.current, sessionId);
        }
        syncSessionProjection(updated, {
          applyStatus,
          applyConfig,
          insertIfMissing: applyStatus,
        });
        refreshArchivedOwnerIfNeeded(updated.id);
        return updated;
      }),
    [syncSessionProjection, refreshArchivedOwnerIfNeeded, wrapErr]
  );

  const steerSubagent = useCallback(
    (sessionId: string, text: string) =>
      wrapErr(async () => {
        return invokeCmd("steer_subagent", { sessionId, text });
      }),
    [wrapErr]
  );

  const projectDataLoading =
    Boolean(activeProjectId) && loadedProjectId !== activeProjectId;

  return {
    loading,
    projectDataLoading,
    projectDataError,
    error,
    clearError,
    settings,
    models: modelOptions.enabled,
    modelCatalog: modelOptions.catalog,
    builtinModels,
    modelSettings,
    servers,
    projects,
    activeProjectId,
    setActiveProjectId,
    selectProjectSession,
    folders,
    foldersByProject,
    tasks,
    experiments,
    refreshExperiments,
    memoryFiles,
    sessions,
    sessionsByProject,
    activeSessionId,
    setActiveSessionId,
    unreadSessionIds,
    markSessionRead,
    messagesBySession,
    todosBySession,
    todoCompletedHiddenBySession,
    sessionStatsBySession,
    contextUsageBySession,
    sessionStatsStateBySession,
    liveSpeedBySession,
    streamingMessageIdBySession,
    recappingTitleBySession,
    tokenUsageRevision,
    workspaceTurnRevision,
    skillsRevision,
    mcpRevision,
    subagentsByParent,
    pendingQuestions,
    pendingApprovals,
    updateState,
    webHostStatus,
    refreshAll,
    refreshProjectData,
    fetchProjectSessions,
    updateSettings,
    saveWebHostConfig,
    refreshModels,
    saveModelSettings,
    getSkillsOverview,
    readSkillContent,
    createSkill,
    updateSkill,
    deleteSkill,
    setSkillEnabled,
    saveSkillExtraPaths,
    getMcpSettings,
    saveMcpServer,
    deleteMcpServer,
    setMcpServerEnabled,
    importMcpJson,
    testMcpServer,
    checkForUpdates,
    downloadUpdate,
    cancelUpdateDownload,
    installUpdate,
    openUpdateReleasePage,
    createServer,
    updateServer,
    deleteServer,
    connectServer,
    disconnectServer,
    deployServerAgent,
    discoverSshConfigHosts,
    completeSshDirectory,
    importSshConfigHosts,
    createProject,
    updateProject,
    deleteProject,
    addFolder,
    updateFolder,
    removeFolder,
    createTask,
    updateTask,
    deleteTask,
    readMemoryFile,
    writeMemoryFile,
    deleteMemoryFile,
    createSession,
    forkSession,
    createSideChat,
    promoteSideChat,
    deleteSession,
    loadSessionMessages,
    loadSessionTodos,
    loadSessionTokenStats,
    getGlobalTokenStats,
    sendPrompt,
    searchProjectPaths,
    listSkills,
    abortSession,
    renameSession,
    recapSessionTitle,
    setSessionArchived,
    updateSessionConfig,
    respondQuestion,
    respondApproval,
    pauseSubagent,
    resumeSubagent,
    steerSubagent,
  };
}
