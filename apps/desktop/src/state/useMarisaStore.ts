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
  type CreateTaskInput,
  type GlobalTokenStatsQuery,
  type GlobalTokenStatsResponse,
  type ImportSshServersResult,
  type InstallUpdateResult,
  type MemoryFileEntry,
  type ModelCatalogItem,
  type ModelSettings,
  type SaveModelSettingsInput,
  type Project,
  type ProjectFolder,
  type ProjectFolderInput,
  type ProjectInput,
  type ProjectTask,
  type PromptReference,
  type PromptSkillInvocation,
  type SessionKind,
  type SessionStreamEvent,
  type SessionTodoState,
  type SessionTokenStats,
  type SkillCatalogItem,
  type SshConfigDiscoveryResult,
  type SshImportConflictStrategy,
  type SshPathCompletionResult,
  type SshServer,
  type SshServerInput,
  type UpdateState,
  type UpdateTaskInput,
  type WorkspacePathSearchKind,
  type WorkspacePathSearchResult,
} from "@marisa/shared";
import { invokeCmd, isTauriRuntime, listenEvent } from "../lib/tauri";
import { buildModelOptions, EMPTY_MODEL_SETTINGS, type ModelOption } from "../lib/modelOptions";
import { deriveSideChatTitle, isSideChatSession } from "../lib/rightPanel";
import { stripMessageDecorationsForTitle } from "../lib/composer";
import { createSerializedSettingsUpdater } from "../lib/settingsDraft";
import { estimateTokensFromText } from "../lib/tokenFormat";
import {
  collectAncestorSessionIds,
  collectDescendantSubagents,
} from "../lib/subagents";
import {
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
  recordSessionConfigEvent,
  recordSessionsDeleted,
  recordSessionStatusEvent,
  recordSessionTitleEvent,
  shouldApplySessionCommandResult,
  shouldApplySessionConfigResult,
} from "./storeReconcile";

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
  memoryFiles: MemoryFileEntry[];
  sessions: AgentSessionRecord[];
  sessionsByProject: Record<string, AgentSessionRecord[]>;
  activeSessionId: string | null;
  setActiveSessionId: (id: string | null) => void;
  messagesBySession: Record<string, ChatMessageView[]>;
  todosBySession: Record<string, SessionTodoState>;
  todoCompletedHiddenBySession: Record<string, number[]>;
  sessionStatsBySession: Record<string, SessionTokenStats>;
  sessionStatsStateBySession: Record<string, SessionStatsLoadState>;
  liveSpeedBySession: Record<string, LiveStreamingSpeed>;
  recappingTitleBySession: Record<string, boolean>;
  tokenUsageRevision: number;
  workspaceTurnRevision: number;
  subagentsByParent: Record<string, SubagentRunSummary[]>;
  pendingQuestions: AskUserQuestionRequest[];
  pendingApprovals: ApprovalRequest[];
  updateState: UpdateState | null;

  // Actions
  refreshAll: () => Promise<void>;
  refreshProjectData: (projectId: string) => Promise<void>;
  fetchProjectSessions: (projectId: string) => Promise<AgentSessionRecord[]>;
  refreshModels: () => Promise<void>;
  saveModelSettings: (input: SaveModelSettingsInput) => Promise<ModelSettings>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>;
  checkForUpdates: (silent?: boolean) => Promise<UpdateState | null>;
  downloadUpdate: () => Promise<UpdateState | null>;
  cancelUpdateDownload: () => Promise<UpdateState | null>;
  installUpdate: (options?: {
    force?: boolean;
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

export function useMarisaStore(): MarisaStore {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [builtinModels, setBuiltinModels] = useState<ModelCatalogItem[]>([]);
  const [modelSettings, setModelSettings] = useState(EMPTY_MODEL_SETTINGS);
  const modelOptions = useMemo(() => buildModelOptions(builtinModels, modelSettings), [builtinModels, modelSettings]);
  const [servers, setServers] = useState<SshServer[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  const [projectDataError, setProjectDataError] = useState<string | null>(null);
  const [folders, setFolders] = useState<ProjectFolder[]>([]);
  const [foldersByProject, setFoldersByProject] = useState<Record<string, ProjectFolder[]>>({});
  const [tasks, setTasks] = useState<ProjectTask[]>([]);
  const [memoryFiles, setMemoryFiles] = useState<MemoryFileEntry[]>([]);
  const [sessions, setSessions] = useState<AgentSessionRecord[]>([]);
  const [sessionsByProject, setSessionsByProject] = useState<Record<string, AgentSessionRecord[]>>({});
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messagesBySession, setMessagesBySession] = useState<
    Record<string, ChatMessageView[]>
  >({});
  const [todosBySession, setTodosBySession] = useState<
    Record<string, SessionTodoState>
  >({});
  const [todoCompletedHiddenBySession, setTodoCompletedHiddenBySession] = useState<
    Record<string, number[]>
  >({});
  const [sessionStatsBySession, setSessionStatsBySession] = useState<
    Record<string, SessionTokenStats>
  >({});
  const [sessionStatsStateBySession, setSessionStatsStateBySession] = useState<
    Record<string, SessionStatsLoadState>
  >({});
  const [liveSpeedBySession, setLiveSpeedBySession] = useState<
    Record<string, LiveStreamingSpeed>
  >({});
  const [recappingTitleBySession, setRecappingTitleBySession] = useState<
    Record<string, boolean>
  >({});
  const [tokenUsageRevision, setTokenUsageRevision] = useState(0);
  const [workspaceTurnRevision, setWorkspaceTurnRevision] = useState(0);
  const [subagentsByParent, setSubagentsByParent] = useState<
    Record<string, SubagentRunSummary[]>
  >({});
  const [pendingQuestions, setPendingQuestions] = useState<AskUserQuestionRequest[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);

  const activeProjectRef = useRef<string | null>(null);
  activeProjectRef.current = activeProjectId;
  const projectRefreshSeqRef = useRef(0);
  const pendingSessionSwitchRef = useRef<{ projectId: string; sessionId: string | null } | null>(null);
  const foldersByProjectRef = useRef<Record<string, ProjectFolder[]>>(foldersByProject);
  foldersByProjectRef.current = foldersByProject;
  const sessionsByProjectRef = useRef<Record<string, AgentSessionRecord[]>>(sessionsByProject);
  sessionsByProjectRef.current = sessionsByProject;
  const activeSessionRef = useRef<string | null>(null);
  activeSessionRef.current = activeSessionId;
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
  const configQueueRef = useRef(createKeyedSerialQueue());
  const settingsSyncTrackerRef = useRef(createSettingsSyncTracker());
  const refreshAllSeqRef = useRef(0);
  const questionTrackerRef = useRef(createPendingReconcileTracker());
  const approvalTrackerRef = useRef(createPendingReconcileTracker());
  const statusTrackerRef = useRef(createSessionStatusTracker());
  const commitBoundReleasesRef = useRef(createCommitBoundReleaseQueue());
  const speedTrackersRef = useRef<Record<string, StreamSpeedTracker>>({});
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

  const refreshProjectData = useCallback(async (projectId: string) => {
    if (activeProjectRef.current !== projectId) {
      return;
    }
    const seq = ++projectRefreshSeqRef.current;
    const sessionEpoch = sessionSnapshotEpochRef.current.begin(projectId, true);
    const statusSnap = beginSessionSnapshot(statusTrackerRef.current);
    let releaseDeferred = false;
    setProjectDataError(null);
    try {
      const [fldsRes, tksRes, memsRes, sessRes] = await Promise.allSettled([
        invokeCmd("list_folders", { projectId }),
        invokeCmd("list_tasks", { projectId }),
        invokeCmd("list_memory_files", { projectId }),
        invokeCmd("list_sessions", { projectId }),
      ]);
      if (
        activeProjectRef.current !== projectId ||
        seq !== projectRefreshSeqRef.current
      ) {
        return;
      }

      const errors: string[] = [];
      const flds = fldsRes.status === "fulfilled" ? fldsRes.value : [];
      if (fldsRes.status === "fulfilled") {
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
      } else {
        errors.push(
          fldsRes.reason instanceof Error
            ? fldsRes.reason.message
            : String(fldsRes.reason)
        );
      }

      if (tksRes.status === "fulfilled") {
        setTasks(tksRes.value);
      } else {
        errors.push(
          tksRes.reason instanceof Error ? tksRes.reason.message : String(tksRes.reason)
        );
      }

      if (memsRes.status === "fulfilled") {
        setMemoryFiles(memsRes.value);
      } else {
        errors.push(
          memsRes.reason instanceof Error
            ? memsRes.reason.message
            : String(memsRes.reason)
        );
      }

      const sess = sessRes.status === "fulfilled" ? sessRes.value : [];
      const applySessionsSnapshot =
        sessRes.status === "fulfilled" &&
        sessionSnapshotEpochRef.current.isCurrent(projectId, sessionEpoch);
      if (applySessionsSnapshot) {
        setSessions((prev) =>
          reconcileSessionSnapshot(
            statusTrackerRef.current,
            prev,
            sess,
            projectId,
            statusSnap.startSeq
          )
        );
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
      } else if (sessRes.status === "rejected") {
        errors.push(
          sessRes.reason instanceof Error
            ? sessRes.reason.message
            : String(sessRes.reason)
        );
      }

      setLoadedProjectId(projectId);
      if (errors.length > 0) {
        const msg = errors.join("；");
        setProjectDataError(msg);
        setError(msg);
      } else {
        setProjectDataError(null);
        setError(null);
      }

      // Reconstruct subagent index from persisted child sessions (supports arbitrary nesting depth)
      if (applySessionsSnapshot) {
        const folderAliasById = new Map(
          reconcileFolderSnapshot(statusTrackerRef.current, flds).map((f) => [
            f.id,
            f.alias,
          ])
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
      }

      releaseDeferred = true;
      scheduleCommitBoundRelease(() => {
        endSessionSnapshot(statusTrackerRef.current, statusSnap.token);
      });
    } finally {
      sessionSnapshotEpochRef.current.end(projectId);
      if (!releaseDeferred) {
        endSessionSnapshot(statusTrackerRef.current, statusSnap.token);
      }
    }
  }, [scheduleCommitBoundRelease]);

  const refreshAllProjectsTree = useCallback(
    async (projs: Project[]) => {
      if (projs.length === 0) {
        setFoldersByProject({});
        setSessionsByProject({});
        return;
      }
      const statusSnap = beginSessionSnapshot(statusTrackerRef.current);
      const epochs = new Map(
        projs.map((p) => [p.id, sessionSnapshotEpochRef.current.begin(p.id, false)])
      );
      let releaseDeferred = false;
      try {
        const entries = await Promise.all(
          projs.map(async (p) => {
            const [fRes, sRes] = await Promise.allSettled([
              invokeCmd("list_folders", { projectId: p.id }),
              invokeCmd("list_sessions", { projectId: p.id }),
            ]);
            return {
              projectId: p.id,
              folders: fRes.status === "fulfilled" ? fRes.value : null,
              sessions: sRes.status === "fulfilled" ? sRes.value : null,
            };
          })
        );
        setFoldersByProject((prev) => {
          const next: Record<string, ProjectFolder[]> = {};
          for (const e of entries) {
            if (statusTrackerRef.current.deletedSeqByProject.has(e.projectId)) {
              continue;
            }
            next[e.projectId] = e.folders
              ? reconcileFolderSnapshot(statusTrackerRef.current, e.folders)
              : reconcileFolderSnapshot(
                  statusTrackerRef.current,
                  prev[e.projectId] ?? []
                );
          }
          return next;
        });
        const applySessionsByProject = new Map(
          entries.map((e) => [
            e.projectId,
            e.sessions !== null &&
              sessionSnapshotEpochRef.current.isCurrent(
                e.projectId,
                epochs.get(e.projectId)!
              ),
          ])
        );
        setSessionsByProject((prev) => {
          const next: Record<string, AgentSessionRecord[]> = {};
          for (const e of entries) {
            if (statusTrackerRef.current.deletedSeqByProject.has(e.projectId)) {
              continue;
            }
            if (applySessionsByProject.get(e.projectId)) {
              next[e.projectId] = reconcileSessionSnapshot(
                statusTrackerRef.current,
                prev[e.projectId] ?? [],
                e.sessions!,
                e.projectId,
                statusSnap.startSeq
              );
            } else if (prev[e.projectId] !== undefined) {
              next[e.projectId] = prev[e.projectId];
            }
          }
          return next;
        });
        releaseDeferred = true;
        scheduleCommitBoundRelease(() => {
          endSessionSnapshot(statusTrackerRef.current, statusSnap.token);
        });
      } finally {
        for (const pid of epochs.keys()) {
          sessionSnapshotEpochRef.current.end(pid);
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
      const sessionEpoch = sessionSnapshotEpochRef.current.begin(projectId, false);
      const statusSnap = beginSessionSnapshot(statusTrackerRef.current);
      let releaseDeferred = false;
      try {
        const sess = await invokeCmd("list_sessions", { projectId });
        if (statusTrackerRef.current.deletedSeqByProject.has(projectId)) {
          return [];
        }
        const reconciled = reconcileSessionSnapshot(
          statusTrackerRef.current,
          sessionsByProjectRef.current[projectId] ?? [],
          sess,
          projectId,
          statusSnap.startSeq
        );
        if (sessionSnapshotEpochRef.current.isCurrent(projectId, sessionEpoch)) {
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
            setSessions((prev) =>
              reconcileSessionSnapshot(
                statusTrackerRef.current,
                prev,
                sess,
                projectId,
                statusSnap.startSeq
              )
            );
          }
          releaseDeferred = true;
          scheduleCommitBoundRelease(() => {
            endSessionSnapshot(statusTrackerRef.current, statusSnap.token);
          });
        }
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

  const refreshAll = useCallback(async () => {
    const refreshSeq = ++refreshAllSeqRef.current;
    const settingsRead = settingsSyncTrackerRef.current.beginRead();
    const statusSnap = beginSessionSnapshot(statusTrackerRef.current);
    const approvalSnap = beginPendingSnapshot(approvalTrackerRef.current);
    const questionSnap = beginPendingSnapshot(questionTrackerRef.current);
    let pendingReleasesDeferred = false;
    setLoading(true);
    try {
      const [cfg, mdls, modelCfg, srvs, projs, approvals, questions, upd] = await Promise.all([
        invokeCmd("get_settings", {}),
        invokeCmd("list_models", {}).catch(() => [] as ModelCatalogItem[]),
        invokeCmd("get_model_settings", {}),
        invokeCmd("list_servers", {}),
        invokeCmd("list_projects", {}),
        invokeCmd("list_pending_approvals", {}).catch(() => null),
        invokeCmd("list_pending_questions", {}).catch(() => null),
        invokeCmd("get_update_state", {}).catch(() => null),
      ]);
      if (refreshSeq !== refreshAllSeqRef.current) {
        return;
      }
      const liveProjects = reconcileProjectSnapshot(statusTrackerRef.current, projs);
      if (settingsSyncTrackerRef.current.canApplyRead(settingsRead)) {
        setSettings(cfg);
      }
      setBuiltinModels(mdls);
      setModelSettings(modelCfg);
      setServers(srvs);
      setProjects(() => reconcileProjectSnapshot(statusTrackerRef.current, projs));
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

      const nextProjId =
        activeProjectRef.current &&
        liveProjects.some((p) => p.id === activeProjectRef.current)
          ? activeProjectRef.current
          : liveProjects[0]?.id ?? null;

      setActiveProjectId(nextProjId);
      if (nextProjId) {
        activeProjectRef.current = nextProjId;
        await Promise.all([
          refreshProjectData(nextProjId),
          refreshAllProjectsTree(liveProjects),
        ]);
      } else {
        setFolders([]);
        setFoldersByProject({});
        setTasks([]);
        setMemoryFiles([]);
        setSessions([]);
        setSessionsByProject({});
      }
    } catch (e) {
      if (refreshSeq === refreshAllSeqRef.current) {
        setError(e instanceof Error ? e.message : String(e));
      }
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
      setMemoryFiles([]);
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
    setMemoryFiles([]);
    setSessions(sessionsByProjectRef.current[activeProjectId] ?? []);
    setSubagentsByParent({});
    if (preserveSession) {
      setActiveSessionId(pending.sessionId);
    } else {
      setActiveSessionId(null);
    }
    void refreshProjectData(activeProjectId);
  }, [activeProjectId, refreshProjectData]);

  const loadSessionMessages = useCallback(async (sessionId: string) => {
    const guard = streamEpochGuardRef.current;
    const startEpoch = guard.begin(sessionId);
    try {
      const msgs = await invokeCmd("get_session_messages", { sessionId });
      // Avoid overwriting newer live streaming events received while snapshot was in flight
      if (!guard.isCurrent(sessionId, startEpoch)) {
        return;
      }
      setMessagesBySession((prev) => ({ ...prev, [sessionId]: msgs }));
    } finally {
      guard.end(sessionId);
    }
  }, []);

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
      if (deletedIds.size > 0) {
        recordPendingSessionsEvicted(questionTrackerRef.current, deletedIds);
        recordPendingSessionsEvicted(approvalTrackerRef.current, deletedIds);
      }

      if (deletedIds.size === 0) return;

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
      setActiveSessionId((curr) => (curr && deletedIds.has(curr) ? null : curr));
    },
    [evictSessionStats]
  );

  const loadSessionTokenStats = useCallback(async (sessionId: string) => {
    const guard = statsEpochGuardRef.current;
    const seq = guard.begin(sessionId, true);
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
      setSessionStatsBySession((prev) => ({ ...prev, [sessionId]: stats }));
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

    const clearLiveSpeed = (sid: string) => {
      delete speedTrackersRef.current[sid];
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
      setLiveSpeedBySession((prev) => ({
        ...prev,
        [sid]: {
          messageId,
          outputTokens: estTokens,
          elapsedMs,
          outputTokensPerSec: speed,
          estimated: true,
        },
      }));
    };

    const applyStreamEvent = (evt: SessionStreamEvent) => {
      const { sessionId, rootSessionId, timestamp, payload } = evt;
      const statusTracker = statusTrackerRef.current;
      if (isSessionDeleted(statusTracker, sessionId)) {
        return;
      }
      if (payload.kind !== "title_updated") {
        streamEpochGuardRef.current.invalidate(sessionId);
      }

      switch (payload.kind) {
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
          recordSessionStatusEvent(statusTracker, sessionId);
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
          if (
            payload.status === "idle" ||
            payload.status === "paused" ||
            payload.status === "error" ||
            payload.status === "closed"
          ) {
            clearLiveSpeed(sessionId);
          }
          break;
        }
        case "message_start": {
          if (payload.role === "user") {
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
          setLiveSpeedBySession((prev) => ({
            ...prev,
            [sessionId]: {
              messageId: payload.messageId,
              outputTokens: payload.outputTokens,
              elapsedMs: payload.elapsedMs,
              outputTokensPerSec: payload.outputTokensPerSec,
              estimated: payload.estimated,
            },
          }));
          break;
        }
        case "message_end": {
          clearLiveSpeed(sessionId);
          setMessagesBySession((prev) => {
            const list = [...(prev[sessionId] ?? [])];
            const idx = list.findIndex((m) => m.id === payload.messageId);
            if (idx >= 0) {
              list[idx] = {
                ...list[idx],
                content: payload.text || list[idx].content,
                thinking: payload.thinking ?? list[idx].thinking,
                usage: payload.usage ?? list[idx].usage,
              };
            }
            return { ...prev, [sessionId]: list };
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
              {
                id: `err-${timestamp}`,
                role: "system",
                content: `错误：${payload.message}`,
                timestamp,
              },
            ],
          }));
          break;
        }
        case "turn_end": {
          setWorkspaceTurnRevision((r) => r + 1);
          break;
        }
        case "agent_end": {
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
          const targetProjectId = evt.projectId;
          if (targetProjectId !== activeProjectRef.current) return;
          void invokeCmd("list_memory_files", { projectId: targetProjectId }).then(
            (files) => {
              if (activeProjectRef.current === targetProjectId) {
                setMemoryFiles(files);
              }
            }
          );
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
    ]);

    return () => {
      disposed = true;
      while (unlisteners.length > 0) {
        const fn = unlisteners.pop();
        fn?.();
      }
    };
  }, [applyUpdateState, loadSessionTokenStats]);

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

  const refreshModels = useCallback(async () => {
    setBuiltinModels(await invokeCmd("list_models", {}));
  }, []);

  const saveModelSettings = useCallback(async (input: SaveModelSettingsInput) => {
    const next = await invokeCmd("save_model_settings", { input });
    setModelSettings(next);
    return next;
  }, []);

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
      force?: boolean;
      expectedTag?: string;
      expectedSha256?: string;
    }) =>
      wrapErr(async () => {
        try {
          return await invokeCmd("install_update", {
            force: options?.force ?? false,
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
        setProjects((prev) => [...prev, proj]);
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
        setProjects((prev) => prev.map((p) => (p.id === id ? proj : p)));
        return proj;
      }),
    [wrapErr]
  );

  const deleteProject = useCallback(
    (id: string) =>
      wrapErr(async () => {
        const res = await invokeCmd("delete_project", { id });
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
        setFoldersByProject((prev) => {
          const existing = prev[fld.projectId] ?? [];
          return {
            ...prev,
            [fld.projectId]: existing.some((f) => f.id === fld.id) ? existing : [...existing, fld],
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
        setFoldersByProject((prev) => ({
          ...prev,
          [fld.projectId]: (prev[fld.projectId] ?? []).map((f) => (f.id === id ? fld : f)),
        }));
        if (activeProjectRef.current === fld.projectId) {
          setFolders((prev) => prev.map((f) => (f.id === id ? fld : f)));
        }
        return fld;
      }),
    [wrapErr]
  );

  const removeFolder = useCallback(
    (id: string) =>
      wrapErr(async () => {
        const res = await invokeCmd("remove_folder", { id });
        const seedIds = collectFolderSeedSessionIds(id, {
          sessions: sessionsRef.current,
          sessionsByProject: sessionsByProjectRef.current,
          subagentsByParent: subagentsByParentRef.current,
        });
        for (const sid of res.deletedSessionIds) {
          seedIds.add(sid);
        }
        evictSessionsCascade(seedIds, { folderId: id });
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
        const files = await invokeCmd("list_memory_files", { projectId });
        if (activeProjectRef.current === projectId) {
          setMemoryFiles(files);
        }
      }),
    [wrapErr]
  );

  const deleteMemoryFile = useCallback(
    (projectId: string, path: string) =>
      wrapErr(async () => {
        await invokeCmd("delete_memory_file", { projectId, path });
        const files = await invokeCmd("list_memory_files", { projectId });
        if (activeProjectRef.current === projectId) {
          setMemoryFiles(files);
        }
      }),
    [wrapErr]
  );

  const createSession = useCallback(
    (input: CreateSessionInput) =>
      wrapErr(async () => {
        const rec = await invokeCmd("create_session", { input });
        recordSessionStatusEvent(statusTrackerRef.current, rec.id, true);
        setSessionsByProject((prev) => {
          const existing = prev[rec.projectId] ?? [];
          return {
            ...prev,
            [rec.projectId]: existing.some((s) => s.id === rec.id) ? existing : [rec, ...existing],
          };
        });
        setMessagesBySession((prev) => ({ ...prev, [rec.id]: [] }));
        if (activeProjectRef.current === rec.projectId) {
          setSessions((prev) =>
            prev.some((s) => s.id === rec.id) ? prev : [rec, ...prev]
          );
          setActiveSessionId(rec.id);
        } else {
          selectProjectSession(rec.projectId, rec.id);
        }
        return rec;
      }),
    [selectProjectSession, wrapErr]
  );

  const createSideChat = useCallback(
    (input: CreateSideChatInput) =>
      wrapErr(async () => {
        const rec = await invokeCmd("create_side_chat", { input });
        recordSessionStatusEvent(statusTrackerRef.current, rec.id, true);
        setSessionsByProject((prev) => {
          const existing = prev[rec.projectId] ?? [];
          return {
            ...prev,
            [rec.projectId]: existing.some((s) => s.id === rec.id)
              ? existing
              : [rec, ...existing],
          };
        });
        setMessagesBySession((prev) => ({ ...prev, [rec.id]: [] }));
        if (activeProjectRef.current === rec.projectId) {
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
          setSessions((prev) =>
            prev.some((s) => s.id === updated.id)
              ? prev.map((s) => (s.id === updated.id ? updated : s))
              : [updated, ...prev]
          );
          setSessionsByProject((prev) => {
            const list = prev[updated.projectId] ?? [];
            return {
              ...prev,
              [updated.projectId]: list.some((s) => s.id === updated.id)
                ? list.map((s) => (s.id === updated.id ? updated : s))
                : [updated, ...list],
            };
          });
          if (activeProjectRef.current === updated.projectId) {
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

  const sendPrompt = useCallback(
    (
      sessionId: string,
      text: string,
      streamingBehavior?: "steer" | "followUp",
      options?: {
        expectedSessionKind?: SessionKind;
        expectedParentSessionId?: string | null;
        references?: PromptReference[];
        skill?: PromptSkillInvocation | null;
      }
    ) =>
      wrapErr(async () => {
        const optimisticId = `optimistic-user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        if (isTauriRuntime()) {
          // Optimistically append user message; reconciled in-place when runtime emits message_start(user)
          setMessagesBySession((prev) => ({
            ...prev,
            [sessionId]: [
              ...(prev[sessionId] ?? []),
              {
                id: optimisticId,
                role: "user",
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
            ...(options?.references && options.references.length > 0
              ? { references: options.references }
              : {}),
            ...(options?.skill ? { skill: options.skill } : {}),
          });
          if (accepted === false) {
            throw new Error("当前轮次已结束，请重试");
          }
        } catch (err) {
          if (isTauriRuntime()) {
            setMessagesBySession((prev) => ({
              ...prev,
              [sessionId]: (prev[sessionId] ?? []).filter((m) => m.id !== optimisticId),
            }));
          }
          throw err;
        }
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
        if (!isTauriRuntime()) {
          await loadSessionMessages(sessionId);
          await loadSessionTokenStats(sessionId);
          setTokenUsageRevision((r) => r + 1);
        }
      }),
    [loadSessionMessages, loadSessionTokenStats, wrapErr]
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

      setSessions((prev) => {
        if (prev.some((s) => s.id === updated.id)) {
          return prev.map((s) => (s.id === updated.id ? mergeRecord(s) : s));
        }
        return insertIfMissing ? [updated, ...prev] : prev;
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
          [updated.projectId]: [updated, ...list],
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
              const sessionEpoch = sessionSnapshotEpochRef.current.begin(targetProjectId, true);
              const statusSnap = beginSessionSnapshot(statusTrackerRef.current);
              let releaseDeferred = false;
              try {
                const sess = await invokeCmd("list_sessions", { projectId: targetProjectId });
                if (sessionSnapshotEpochRef.current.isCurrent(targetProjectId, sessionEpoch)) {
                  if (activeProjectRef.current === targetProjectId) {
                    setSessions((prev) =>
                      reconcileSessionSnapshot(
                        statusTrackerRef.current,
                        prev,
                        sess,
                        targetProjectId,
                        statusSnap.startSeq
                      )
                    );
                    const folderAliasById = new Map(
                      (foldersByProjectRef.current[targetProjectId] ?? []).map((f) => [
                        f.id,
                        f.alias,
                      ])
                    );
                    setSubagentsByParent((prev) =>
                      reconcileSubagentsByParentSnapshot(
                        statusTrackerRef.current,
                        prev,
                        sess,
                        folderAliasById,
                        targetProjectId,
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
                  }
                  setSessionsByProject((prev) => {
                    if (statusTrackerRef.current.deletedSeqByProject.has(targetProjectId)) {
                      return prev;
                    }
                    return {
                      ...prev,
                      [targetProjectId]: reconcileSessionSnapshot(
                        statusTrackerRef.current,
                        prev[targetProjectId] ?? [],
                        sess,
                        targetProjectId,
                        statusSnap.startSeq
                      ),
                    };
                  });
                  releaseDeferred = true;
                  scheduleCommitBoundRelease(() => {
                    endSessionSnapshot(statusTrackerRef.current, statusSnap.token);
                  });
                }
              } catch {
                // Keep the original config error as the surfaced failure.
              } finally {
                sessionSnapshotEpochRef.current.end(targetProjectId);
                if (!releaseDeferred) {
                  endSessionSnapshot(statusTrackerRef.current, statusSnap.token);
                }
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
        })
      ),
    [scheduleCommitBoundRelease, syncSessionProjection, wrapErr]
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
        return updated;
      }),
    [syncSessionProjection, wrapErr]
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
    memoryFiles,
    sessions,
    sessionsByProject,
    activeSessionId,
    setActiveSessionId,
    messagesBySession,
    todosBySession,
    todoCompletedHiddenBySession,
    sessionStatsBySession,
    sessionStatsStateBySession,
    liveSpeedBySession,
    recappingTitleBySession,
    tokenUsageRevision,
    workspaceTurnRevision,
    subagentsByParent,
    pendingQuestions,
    pendingApprovals,
    updateState,
    refreshAll,
    refreshProjectData,
    fetchProjectSessions,
    updateSettings,
    refreshModels,
    saveModelSettings,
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
    updateSessionConfig,
    respondQuestion,
    respondApproval,
    pauseSubagent,
    resumeSubagent,
    steerSubagent,
  };
}
