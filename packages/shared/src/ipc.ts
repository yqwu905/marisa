import type {
  ArtifactInput, ArtifactResult, ChannelInput, ChannelView, FileWrite, GitInput, GitResult,
  JobInput, JobRecord, MemoryHit, MemoryInput, RoleFile, ScheduleInput, SessionHit,
} from "./workbench.js";
import type { BrowserInput, BrowserFrame } from "./rpc.js";
import type { ScheduledTaskRecord } from "./models.js";
import type {
  AgentSessionRecord,
  AppSettings,
  ApprovalDecision,
  ApprovalMode,
  ApprovalRequest, AskUserQuestionRequest, AskUserQuestionResponse, SessionTodoState,
  ChatMessageView,
  CreateSessionInput, CreateSideChatInput, CreateSkillInput, ForkSessionInput, GitDiffSummary, GitFileDiff,
  DeleteCascadeResult,
  CreateTaskInput,
  CreateExperimentInput,
  FileContentPreview,
  FileEntry,
  GlobalAgentsFile,
  GlobalTokenStatsQuery,
  GlobalTokenStatsResponse,
  ImportMcpJsonInput,
  ImportSshServersResult,
  InstallUpdateResult,
  ManagedSkillItem,
  McpConnectionTestResult,
  McpSettingsOverview,
  MemoryFileEntry,
  ModelCatalogItem, CodexLoginRequest, CodexLoginStatus, SubscriptionCli,
  ModelSettings,
  OpenVikingInput,
  SaveMcpServerInput,
  SaveModelSettingsInput,
  SaveSkillPathsInput,
  DiscoverModelsInput,
  CustomModel,
  Project,
  ProjectFolder,
  ProjectFolderInput,
  ProjectInput,
  ProjectTask,
  ProjectExperiment,
  PromptReference,
  PromptSkillInvocation,
  SessionKind,
  SessionStreamEvent,
  SessionTokenStats,
  SetMcpServerEnabledInput,
  SetSkillEnabledInput,
  ServerStatus,
  SkillCatalogItem,
  SkillFileContent,
  SkillsOverview,
  PluginsOverview,
  SshConfigDiscoveryResult,
  SshImportConflictStrategy,
  SshPathCompletionResult,
  SshServer,
  SshServerInput,
  StateChangedEvent,
  TaskStatus,
  TerminalOutputEvent,
  TerminalSessionInfo,
  TestMcpServerInput,
  UpdateSkillInput,
  UpdateState,
  UpdateTaskInput,
  UpdateExperimentInput,
  UpdateWebHostConfigInput,
  WebHostStatus,
  WorkspacePathSearchKind,
  WorkspacePathSearchResult,
} from "./models.js";

/**
 * Tauri Event names emitted from Rust Core -> Desktop WebView
 */
export const TAURI_EVENTS = {
  DAEMON_SYNC: "marisa://daemon-sync",
  SESSION_STREAM: "marisa://session-stream",
  SERVER_STATUS: "marisa://server-status",
  TASK_UPDATED: "marisa://task-updated",
  MEMORY_UPDATED: "marisa://memory-updated",
  QUESTION_REQUIRED: "marisa://question-required",
  APPROVAL_REQUIRED: "marisa://approval-required",
  TERMINAL_OUTPUT: "marisa://terminal-output",
  TERMINAL_CLOSED: "marisa://terminal-closed",
  UPDATE_STATUS: "marisa://update-status",
  TOKEN_USAGE_UPDATED: "marisa://token-usage-updated",
  NOTIFICATION_CLICKED: "marisa://notification-clicked",
  WEB_HOST_STATUS: "marisa://web-host-status",
  STATE_CHANGED: "marisa://state-changed",
} as const;

export interface NotificationClickedEvent {
  id?: number;
  projectId: string;
  sessionId: string;
}

export interface TokenUsageUpdatedEvent {
  sessionId: string;
  rootSessionId: string;
  projectId: string;
  folderId: string | null;
}

export interface ServerStatusEvent {
  serverId: string;
  status: ServerStatus;
  deployedAgentVersion?: string | null;
  lastError?: string | null;
}

export interface TaskUpdatedEvent {
  projectId: string;
  task: ProjectTask;
}

export interface MemoryUpdatedEvent {
  projectId: string;
  path: string;
}

export interface TerminalClosedEvent {
  terminalId: string;
  exitCode: number | null;
}

/**
 * Canonical Tauri #[tauri::command] contract between Frontend and Rust Core.
 * Every command uses snake_case command name and camelCase argument/return JSON keys.
 */
export interface TauriCommandMap {
  manage_schedules: { args: { input: ScheduleInput }; result: ScheduledTaskRecord[] };
  search_sessions: {
    args: { input: { projectId?: string; query: string; offset?: number } };
    result: SessionHit[];
  };
  scoped_memory: {
    args: { input: MemoryInput };
    result: { hits?: MemoryHit[]; content?: string | null; deleted?: boolean };
  };
  git_operation: { args: { input: GitInput }; result: GitResult };
  save_text_file: {
    args: {
      input: {
        folderId: string;
        folderPath: string;
        serverId: string | null;
        path: string;
        expected: string;
        content: string;
      };
    };
    result: boolean;
  };
  watch_writes: {
    args: { input: { projectId: string; folderId?: string; enabled?: boolean } };
    result: { folderId: string; error: string | null }[];
  };
  write_activity: { args: { projectId: string }; result: FileWrite[] };
  manage_roles: {
    args: {
      input: { action: "list" | "save" | "delete"; name?: string; expected?: string; content?: string };
    };
    result: RoleFile[];
  };
  background_jobs: { args: { input: JobInput }; result: JobRecord[] | JobRecord | { id: string } };
  manage_artifacts: { args: { input: ArtifactInput }; result: ArtifactResult };
  im_channels: { args: { input: ChannelInput }; result: ChannelView[] };
  // Settings & Models
  get_settings: { args: Record<string, never>; result: AppSettings };
  update_settings: { args: { settings: Partial<AppSettings> }; result: AppSettings };
  get_web_host_status: { args: Record<string, never>; result: WebHostStatus };
  save_web_host_config: {
    args: { input: UpdateWebHostConfigInput };
    result: WebHostStatus;
  };
  get_pending_notification_click: {
    args: Record<string, never>;
    result: NotificationClickedEvent | null;
  };
  ack_notification_click: {
    args: { id: number };
    result: boolean;
  };
  get_model_settings: { args: Record<string, never>; result: ModelSettings };
  save_model_settings: { args: { input: SaveModelSettingsInput }; result: ModelSettings };
  discover_provider_models: { args: { input: DiscoverModelsInput }; result: CustomModel[] };
  list_models: { args: Record<string, never>; result: ModelCatalogItem[] };
  codex_login: { args: { request: CodexLoginRequest }; result: CodexLoginStatus };
  open_subscription_terminal: {
    args: { provider: SubscriptionCli; cols: number; rows: number };
    result: TerminalSessionInfo;
  };

  // SSH Servers
  list_servers: { args: Record<string, never>; result: SshServer[] };
  create_server: { args: { input: SshServerInput }; result: SshServer };
  update_server: { args: { id: string; input: Partial<SshServerInput> }; result: SshServer };
  delete_server: { args: { id: string }; result: boolean };
  complete_ssh_directory: {
    args: { serverId: string; pathInput?: string; limit?: number };
    result: SshPathCompletionResult;
  };
  connect_server: { args: { id: string }; result: SshServer };
  disconnect_server: { args: { id: string }; result: SshServer };
  deploy_server_agent: { args: { id: string; force?: boolean }; result: SshServer };
  discover_ssh_config_hosts: { args: Record<string, never>; result: SshConfigDiscoveryResult };
  import_ssh_config_hosts: {
    args: {
      inputs: SshServerInput[];
      conflictStrategy?: SshImportConflictStrategy;
      overwritePolicy?: boolean;
    };
    result: ImportSshServersResult;
  };

  // Projects & Folders
  list_projects: { args: Record<string, never>; result: Project[] };
  create_project: { args: { input: ProjectInput }; result: Project };
  update_project: { args: { id: string; input: Partial<ProjectInput> }; result: Project };
  delete_project: { args: { id: string }; result: DeleteCascadeResult };
  list_folders: { args: { projectId: string }; result: ProjectFolder[] };
  add_folder: { args: { input: ProjectFolderInput }; result: ProjectFolder };
  update_folder: {
    args: { id: string; input: Partial<Omit<ProjectFolderInput, "projectId">> };
    result: ProjectFolder;
  };
  remove_folder: { args: { id: string }; result: DeleteCascadeResult };

  // Tasks
  list_tasks: {
    args: { projectId: string; status?: TaskStatus; folderId?: string };
    result: ProjectTask[];
  };
  create_task: { args: { input: CreateTaskInput }; result: ProjectTask };
  update_task: { args: { taskId: string; patch: UpdateTaskInput }; result: ProjectTask };
  delete_task: { args: { taskId: string }; result: boolean };

  // Project experiments
  /** null while the built-in plugin is disabled. */
  list_experiments: { args: { projectId: string }; result: ProjectExperiment[] | null };
  create_experiment: { args: { input: CreateExperimentInput }; result: ProjectExperiment };
  update_experiment: {
    args: { projectId: string; experimentIdOrKey: string; patch: UpdateExperimentInput };
    result: ProjectExperiment;
  };
  delete_experiment: { args: { projectId: string; experimentIdOrKey: string }; result: boolean };

  // Project Memory
  /** null while Memory is disabled, [] for an enabled but empty project. */
  list_memory_files: { args: { projectId: string }; result: MemoryFileEntry[] | null };
  read_memory_file: { args: { projectId: string; path: string }; result: string };
  write_memory_file: {
    args: { projectId: string; path: string; content: string };
    result: MemoryFileEntry;
  };
  delete_memory_file: { args: { projectId: string; path: string }; result: boolean };

  get_git_diff_summary: { args: { folderId: string }; result: GitDiffSummary };
  get_git_file_diff: { args: { folderId: string; path: string; maxBytes?: number }; result: GitFileDiff };

  // Sessions & Approvals
  create_side_chat: { args: { input: CreateSideChatInput }; result: AgentSessionRecord };
  promote_side_chat: { args: { sessionId: string; title?: string }; result: AgentSessionRecord };
  set_session_archived: { args: { sessionId: string; archived: boolean }; result: AgentSessionRecord };
  list_sessions: { args: { projectId: string }; result: AgentSessionRecord[] };
  create_session: { args: { input: CreateSessionInput }; result: AgentSessionRecord };
  fork_session: { args: { input: ForkSessionInput }; result: AgentSessionRecord };
  delete_session: {
    args: {
      sessionId: string;
      expectedSessionKind?: SessionKind;
      expectedParentSessionId?: string | null;
    };
    result: DeleteCascadeResult;
  };
  get_session_messages: { args: { sessionId: string }; result: ChatMessageView[] };
  send_session_prompt: {
    args: {
      images?: import("./models.js").PromptImage[];
      sessionId: string;
      text: string;
      streamingBehavior?: "steer" | "followUp";
      expectedSessionKind?: SessionKind;
      expectedParentSessionId?: string | null;
      references?: PromptReference[];
      skill?: PromptSkillInvocation | null;
    };
    result: boolean;
  };
  compact_session: {
    args: {
      sessionId: string;
      customInstructions?: string;
      expectedSessionKind?: SessionKind;
      expectedParentSessionId?: string | null;
    };
    result: boolean;
  };
  browser_action: { args: { sessionId: string; input: BrowserInput }; result: BrowserFrame };
  abort_session: { args: { sessionId: string }; result: boolean };
  rename_session: {
    args: { sessionId: string; title: string };
    result: AgentSessionRecord;
  };
  recap_session_title: {
    args: { sessionId: string; hint?: string | null };
    result: AgentSessionRecord;
  };
  update_session_config: {
    args: {
      sessionId: string;
      model?: string | null;
      thinkingLevel?: string | null;
      approvalMode?: ApprovalMode;
    };
    result: AgentSessionRecord;
  };
  list_pending_questions: { args: Record<string, never>; result: AskUserQuestionRequest[] };
  respond_question: { args: { response: AskUserQuestionResponse }; result: boolean };
  get_session_todos: { args: { sessionId: string }; result: SessionTodoState };
  pause_subagent: { args: { sessionId: string }; result: AgentSessionRecord };
  resume_subagent: { args: { sessionId: string; prompt?: string | null; model?: string | null; thinkingLevel?: string | null }; result: AgentSessionRecord };
  steer_subagent: { args: { sessionId: string; text: string }; result: boolean };
  list_pending_approvals: { args: Record<string, never>; result: ApprovalRequest[] };
  respond_approval: { args: { decision: ApprovalDecision }; result: boolean };

  // On-demand Read-only File Preview & Composer Autocomplete
  list_directory: { args: { folderId: string; relativePath?: string }; result: FileEntry[] };
  read_media_chunk: {
    args: { folderId: string; relativePath: string; offset: number; sizeBytes: number };
    result: string;
  };
  read_file_preview: {
    args: { folderId: string; relativePath: string; maxBytes?: number };
    result: FileContentPreview;
  };
  search_project_paths: {
    args: {
      projectId: string;
      folderId?: string | null;
      query?: string;
      kind?: WorkspacePathSearchKind;
      limit?: number;
    };
    result: WorkspacePathSearchResult;
  };
  list_skills: {
    args: {
      projectId?: string | null;
      folderId?: string | null;
    };
    result: SkillCatalogItem[];
  };

  read_global_agents: { args: Record<string, never>; result: GlobalAgentsFile };
  save_global_agents: { args: { content: string; expectedContent: string }; result: null };

  // Skills Management
  get_plugins: { args: Record<string, never>; result: PluginsOverview };
  set_plugin_enabled: { args: { id: string; enabled: boolean }; result: PluginsOverview };
  save_openviking: { args: { input: OpenVikingInput }; result: PluginsOverview };
  test_openviking: { args: { input: OpenVikingInput }; result: number };
  get_skills_overview: { args: Record<string, never>; result: SkillsOverview };
  read_skill_content: {
    args: { id: string; relativePath?: string | null };
    result: SkillFileContent;
  };
  create_skill: { args: { input: CreateSkillInput }; result: ManagedSkillItem };
  update_skill: { args: { input: UpdateSkillInput }; result: ManagedSkillItem };
  delete_skill: { args: { id: string }; result: boolean };
  set_skill_enabled: { args: { input: SetSkillEnabledInput }; result: SkillsOverview };
  save_skill_extra_paths: { args: { input: SaveSkillPathsInput }; result: SkillsOverview };

  // MCP Management
  get_mcp_settings: { args: Record<string, never>; result: McpSettingsOverview };
  save_mcp_server: { args: { input: SaveMcpServerInput }; result: McpSettingsOverview };
  delete_mcp_server: { args: { name: string }; result: McpSettingsOverview };
  set_mcp_server_enabled: { args: { input: SetMcpServerEnabledInput }; result: McpSettingsOverview };
  import_mcp_json: { args: { input: ImportMcpJsonInput }; result: McpSettingsOverview };
  test_mcp_server: { args: { input: TestMcpServerInput }; result: McpConnectionTestResult };

  desktop_connect: { args: Record<string, never>; result: boolean };
  list_desktop_terminals: {
    args: Record<string, never>;
    result: { folder: ProjectFolder; info: TerminalSessionInfo }[];
  };
  attach_desktop_terminal: {
    args: { terminalId: string };
    result: { info: TerminalSessionInfo; output: string; sequence: number };
  };

  // On-demand Embedded Terminal (Local or SSH PTY)
  open_terminal: {
    args: { folderId: string; cols: number; rows: number };
    result: TerminalSessionInfo;
  };
  write_terminal: { args: { terminalId: string; data: string }; result: boolean };
  resize_terminal: {
    args: { terminalId: string; cols: number; rows: number };
    result: boolean;
  };
  close_terminal: { args: { terminalId: string }; result: boolean };

  // GitHub Release Auto-Updater
  get_update_state: { args: Record<string, never>; result: UpdateState };
  check_for_updates: { args: { silent?: boolean }; result: UpdateState };
  download_update: { args: Record<string, never>; result: UpdateState };
  cancel_update_download: { args: Record<string, never>; result: UpdateState };
  install_update: {
    args: {
      force?: boolean;
      expectedTag?: string;
      expectedSha256?: string;
    };
    result: InstallUpdateResult;
  };
  open_update_release_page: { args: Record<string, never>; result: boolean };
  open_external_url: { args: { url: string }; result: boolean };

  // Token Usage Statistics
  get_session_token_stats: {
    args: { sessionId: string };
    result: SessionTokenStats;
  };
  get_global_token_stats: {
    args: { query?: GlobalTokenStatsQuery };
    result: GlobalTokenStatsResponse;
  };
}

export type TauriEventPayloadMap = {
  [TAURI_EVENTS.DAEMON_SYNC]: {
    messages: Record<string, { messageId: string; timestamp: string; content: string; thinking: string }>;
    terminals: string[];
  };
  [TAURI_EVENTS.SESSION_STREAM]: SessionStreamEvent;
  [TAURI_EVENTS.SERVER_STATUS]: ServerStatusEvent;
  [TAURI_EVENTS.TASK_UPDATED]: TaskUpdatedEvent;
  [TAURI_EVENTS.MEMORY_UPDATED]: MemoryUpdatedEvent;
  [TAURI_EVENTS.QUESTION_REQUIRED]: AskUserQuestionRequest;
  [TAURI_EVENTS.APPROVAL_REQUIRED]: ApprovalRequest;
  [TAURI_EVENTS.TERMINAL_OUTPUT]: TerminalOutputEvent;
  [TAURI_EVENTS.TERMINAL_CLOSED]: TerminalClosedEvent;
  [TAURI_EVENTS.UPDATE_STATUS]: UpdateState;
  [TAURI_EVENTS.TOKEN_USAGE_UPDATED]: TokenUsageUpdatedEvent;
  [TAURI_EVENTS.NOTIFICATION_CLICKED]: NotificationClickedEvent;
  [TAURI_EVENTS.WEB_HOST_STATUS]: WebHostStatus;
  [TAURI_EVENTS.STATE_CHANGED]: StateChangedEvent;
};
