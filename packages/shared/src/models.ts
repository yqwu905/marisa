export type ApprovalMode = "auto" | "smart" | "ask";

export type AuthMethod = "key" | "password";

export type ProxyMode = "direct" | "system" | "custom";

export type ServerStatus =
  | "disconnected"
  | "connecting"
  | "deploying"
  | "connected"
  | "error";

export interface SshServer {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  privateKeyPath: string | null;
  hasStoredSecret: boolean;
  os: string | null;
  arch: string | null;
  notes: string;
  proxyEnabled: boolean;
  proxyBashEnabled: boolean;
  upstreamProxyMode: ProxyMode;
  upstreamProxyUrl: string | null;
  defaultApprovalMode: ApprovalMode;
  status: ServerStatus;
  deployedAgentVersion: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ServerBashLocation {
  nodeHost: string;
  serverName: string | null;
  folderAlias: string | null;
  cwd: string;
}

export interface ServerBashTargetInfo extends ServerBashLocation {
  targetFingerprint: string;
  effectiveApprovalMode: ApprovalMode;
}

export interface ServerBashResult extends ServerBashLocation {
  exitCode: number | null;
  output: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

export interface SshServerPublicInfo {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  os: string | null;
  arch: string | null;
  notes: string;
  proxyEnabled: boolean;
  proxyBashEnabled: boolean;
  status: ServerStatus;
  deployedAgentVersion: string | null;
}

export interface SshServerInput {
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  privateKeyPath?: string | null;
  /** Password or key passphrase; persisted only in secure secret store. */
  secret?: string | null;
  notes?: string;
  proxyEnabled?: boolean;
  proxyBashEnabled?: boolean;
  upstreamProxyMode?: ProxyMode;
  upstreamProxyUrl?: string | null;
  defaultApprovalMode?: ApprovalMode;
}

export type SshImportConflictStrategy = "skip" | "overwrite" | "rename";

export interface SshConfigHostCandidate {
  alias: string;
  host: string;
  port: number;
  username: string;
  usernameInferred: boolean;
  authMethod: AuthMethod;
  privateKeyPath: string | null;
  identityFiles: string[];
  sourceFile: string;
  proxyJump: string | null;
  proxyCommand: string | null;
  warnings: string[];
  existingServerIdByName: string | null;
  existingServerNameByEndpoint: string | null;
}

export interface SshConfigDiscoveryResult {
  configPath: string;
  exists: boolean;
  hosts: SshConfigHostCandidate[];
  warnings: string[];
}

export interface SshServerImportError {
  name: string;
  reason: string;
}

export interface ImportSshServersResult {
  created: SshServer[];
  updated: SshServer[];
  skipped: string[];
  errors: SshServerImportError[];
}

export interface SshDirectoryCandidate {
  name: string;
  path: string;
  isSymlink: boolean;
}

export interface SshPathCompletionResult {
  serverId: string;
  resolvedHome: string;
  searchDir: string;
  prefix: string;
  normalizedInput: string;
  entries: SshDirectoryCandidate[];
  truncated: boolean;
}

export type FolderLocationType = "local" | "ssh";

export interface Project {
  id: string;
  name: string;
  description: string;
  systemPrompt?: string;
  defaultModel: string | null;
  defaultApprovalMode: ApprovalMode;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectInput {
  name: string;
  description?: string;
  systemPrompt?: string;
  defaultModel?: string | null;
  defaultApprovalMode?: ApprovalMode;
}

export interface ProjectFolder {
  id: string;
  projectId: string;
  alias: string;
  locationType: FolderLocationType;
  sshServerId: string | null;
  path: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectFolderInput {
  projectId: string;
  alias: string;
  locationType: FolderLocationType;
  sshServerId?: string | null;
  path: string;
  description?: string;
}

export type TaskStatus =
  | "todo"
  | "in_progress"
  | "blocked"
  | "in_review"
  | "done"
  | "cancelled";

export type TaskPriority = "low" | "medium" | "high" | "urgent";

export interface TaskNote {
  id: string;
  taskId: string;
  author: "user" | "agent";
  sessionId: string | null;
  content: string;
  createdAt: string;
}

export type ExperimentStatus = "planned" | "running" | "completed" | "failed";

export interface ProjectExperiment {
  id: string;
  key: string;
  projectId: string;
  parentId: string | null;
  name: string;
  status: ExperimentStatus;
  conclusion: string;
  machine: string;
  swanLabUrl: string;
  metrics: Record<string, number | string>;
  createdAt: string;
  updatedAt: string;
}

export type UpdateExperimentInput = Partial<Pick<ProjectExperiment,
  "parentId" | "name" | "status" | "conclusion" | "machine" | "swanLabUrl" | "metrics"
>>;

export interface CreateExperimentInput extends UpdateExperimentInput {
  projectId: string;
  name: string;
}

export interface ProjectTask {
  id: string;
  key: string;
  projectId: string;
  parentTaskId: string | null;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  blockedBy: string[];
  folderIds: string[];
  sessionIds: string[];
  mentionedSessionIds: string[];
  updatedSessionIds: string[];
  notes: TaskNote[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateTaskInput {
  projectId: string;
  parentTaskId?: string | null;
  title: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  blockedBy?: string[];
  folderIds?: string[];
}

export interface UpdateTaskInput {
  title?: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  blockedBy?: string[];
  folderIds?: string[];
  appendNote?: {
    author: "user" | "agent";
    sessionId?: string | null;
    content: string;
  };
}

export type GitFileStatus = "modified" | "added" | "deleted" | "renamed" | "copied" | "untracked" | "conflicted";

export interface GitDiffFileEntry {
  path: string;
  oldPath: string | null;
  status: GitFileStatus;
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
  isBinary: boolean;
}

export interface GitDiffSummary {
  folderId: string;
  isGitRepo: boolean;
  branch: string | null;
  headShortSha: string | null;
  dirtyCount: number;
  totalAdditions: number;
  totalDeletions: number;
  files: GitDiffFileEntry[];
}

export interface GitFileDiff {
  folderId: string;
  path: string;
  status: GitFileStatus;
  diff: string;
  truncated: boolean;
  isBinary: boolean;
}

export type SessionKind = "standard" | "side_chat";

export interface CreateSideChatInput {
  parentSessionId: string;
  title?: string;
  model?: string | null;
  thinkingLevel?: string | null;
}

export type SessionScope = "project" | "folder" | "subagent";

export type SessionStatus =
  | "idle"
  | "starting"
  | "running"
  | "waiting_input"
  | "paused"
  | "waiting_approval"
  | "error"
  | "closed";

export type SessionTitleSource = "default" | "auto" | "user";

export interface AgentSessionRecord {
  role?: import("./workbench.js").AgentRole;
  archivedAt?: string | null;
  archiveRevision?: number;
  sessionKind?: SessionKind;
  id: string;
  projectId: string;
  scope: SessionScope;
  folderId: string | null;
  parentSessionId: string | null;
  linkedTaskId: string | null;
  title: string;
  titleSource?: SessionTitleSource;
  model: string | null;
  thinkingLevel: string | null;
  approvalMode: ApprovalMode;
  requestedApprovalMode?: ApprovalMode;
  status: SessionStatus;
  /** "local" or an SshServer.id */
  nodeHost: string;
  createdAt: string;
  updatedAt: string;
}

export interface DeleteCascadeResult {
  deleted: boolean;
  deletedSessionIds: string[];
}

export interface CreateSessionInput {
  roleName?: string;
  projectId: string;
  scope: "project" | "folder";
  folderId?: string | null;
  linkedTaskId?: string | null;
  title?: string;
  model?: string | null;
  thinkingLevel?: string | null;
  approvalMode?: ApprovalMode;
}

export interface ForkSessionInput {
  sourceSessionId: string;
  messageId: string;
  title?: string;
}

export interface MemoryFileEntry {
  path: string;
  sizeBytes: number;
  updatedAt: string;
}

export interface AskUserQuestionOption {
  label: string;
  description: string;
  preview?: string;
}

export interface AskUserQuestionItem {
  question: string;
  header: string;
  options: AskUserQuestionOption[];
  multiSelect?: boolean;
}

export interface AskUserQuestionRequest {
  id: string;
  sessionId: string;
  rootSessionId: string;
  toolCallId: string;
  cwd: string;
  nodeHost: string;
  sessionTitle?: string | null;
  folderAlias?: string | null;
  questions: AskUserQuestionItem[];
  createdAt: string;
}

export interface AskUserQuestionAnswer {
  questionIndex: number;
  question: string;
  kind: "option" | "custom" | "multi";
  answer: string | null;
  selected?: string[];
  notes?: string;
  preview?: string;
}

export interface AskUserQuestionResponse {
  requestId: string;
  answers: AskUserQuestionAnswer[];
  cancelled: boolean;
  globalNote?: string;
  unanswered?: number[];
}

export type TodoStatus = "pending" | "in_progress" | "completed" | "deleted";
export type TodoAction = "create" | "update" | "list" | "get" | "delete" | "clear";
export interface TodoItem {
  id: number;
  subject: string;
  description?: string;
  activeForm?: string;
  status: TodoStatus;
  blockedBy?: number[];
  owner?: string;
  metadata?: Record<string, unknown>;
}
export interface SessionTodoState { tasks: TodoItem[]; nextId: number }

export type ScheduledTaskStatus = "pending" | "paused" | "delivered" | "cancelled";

export interface ScheduledTaskRecord {
  intervalSeconds?: number | null;
  cron?: string | null;
  id: string;
  sessionId: string;
  projectId: string;
  message: string;
  runAt: string;
  runAtLocal: string;
  status: ScheduledTaskStatus;
  createdAt: string;
  updatedAt: string;
  deliveredAt: string | null;
  cancelledAt: string | null;
}

export interface SubagentSummaryRecord {
  subSession: AgentSessionRecord;
  folderAlias: string;
  depth: number;
  latestSummary?: string | null;
}

export interface SessionSummaryRecord {
  session: AgentSessionRecord;
  folderAlias: string | null;
  isCurrent: boolean;
  messageCount: number;
  latestSummary?: string | null;
}

export interface SessionContextToolCall {
  toolName: string;
  status: "running" | "done" | "error";
  intent?: string | null;
  args?: string | null;
  output?: string | null;
  diff?: string | null;
  isError?: boolean;
}

export interface SessionContextMessage {
  index: number;
  role: "user" | "assistant" | "system";
  text: string;
  thinking?: string | null;
  toolCalls?: SessionContextToolCall[];
  timestamp: string;
}

export interface SessionLinkedTaskSummary {
  id: string;
  key: string;
  title: string;
  status: TaskStatus;
}

export interface SessionContextResult {
  session: AgentSessionRecord;
  folderAlias: string | null;
  linkedTask: SessionLinkedTaskSummary | null;
  todos: SessionTodoState;
  totalMessages: number;
  returnedCount: number;
  rangeStart: number;
  rangeEnd: number;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  truncated: boolean;
  messages: SessionContextMessage[];
}

export interface ApprovalRequest {
  targetFingerprint?: string;
  id: string;
  sessionId: string;
  rootSessionId: string;
  toolCallId: string;
  toolName: string;
  intent?: string;
  args: Record<string, unknown>;
  cwd: string;
  nodeHost: string;
  source: "smart_escalated" | "ask_mode";
  riskSummary: string | null;
  createdAt: string;
}

export interface ApprovalDecision {
  approvedByUser?: boolean;
  requestId: string;
  approved: boolean;
  reason?: string | null;
  recheck?: boolean;
}

export interface ChatToolCallView {
  toolCallId: string;
  toolName: string;
  intent?: string;
  args: Record<string, unknown>;
  status: "running" | "done" | "error";
  output: string;
  diff?: string | null;
  patch?: string | null;
  details?: Record<string, unknown> | null;
  isError?: boolean;
}

export interface TokenUsageCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface MessageTokenUsage extends TokenUsageCounts {
  provider: string | null;
  model: string | null;
  durationMs: number | null;
  ttftMs: number | null;
  generationDurationMs: number | null;
  outputTokensPerSec: number | null;
}

export type TokenStatsTimeGranularity = "hour" | "day" | "month";

export const PROJECT_COORDINATOR_FOLDER_KEY = "__project_coordinator__";

export interface TokenStatsBreakdownItem extends TokenUsageCounts {
  key: string;
  label: string;
  subtitle: string | null;
  projectId?: string | null;
  projectName?: string | null;
  folderId?: string | null;
  folderPath?: string | null;
  nodeHost?: string | null;
  eventCount: number;
  sessionCount: number;
  avgOutputTokensPerSec: number | null;
  sharePercent: number;
}

export interface TokenStatsTimeBucket extends TokenUsageCounts {
  bucketStart: string;
  label: string;
  eventCount: number;
  avgOutputTokensPerSec: number | null;
}

export interface SessionContextUsage {
  revision?: number | null;
  fallbackSeq?: number | null;
  inputSignature?: string | null;
  usedTokens: number | null;
  contextWindow: number | null;
  systemPromptTokens: number | null;
  toolDefinitionsTokens: number | null;
  conversationTokens: number | null;
  model: string | null;
  isEstimated: boolean;
  updatedAt: string | null;
}

export interface SessionTokenStats {
  sessionId: string;
  direct: TokenUsageCounts;
  subagents: TokenUsageCounts;
  total: TokenUsageCounts;
  directResponseCount: number;
  subagentResponseCount: number;
  totalResponseCount: number;
  avgOutputTokensPerSec: number | null;
  lastOutputTokensPerSec: number | null;
  peakOutputTokensPerSec: number | null;
  avgTtftMs: number | null;
  totalDurationMs: number;
  modelDurationMs: number;
  toolDurationMs: number;
  contextUsage: SessionContextUsage | null;
  byModel: TokenStatsBreakdownItem[];
  lastUpdatedAt: string | null;
}

export interface GlobalTokenStatsQuery {
  projectId?: string | null;
  model?: string | null;
  folderId?: string | null;
  folderPath?: string | null;
  from?: string | null;
  to?: string | null;
  granularity?: TokenStatsTimeGranularity | null;
  /** Optional IANA timezone name (e.g. "America/Los_Angeles", "Asia/Shanghai") for DST-aware local bucketing. */
  timeZone?: string | null;
  /** Fallback fixed UTC offset in minutes (e.g. +480 for UTC+8) when timeZone is omitted. Defaults to 0 (UTC). */
  utcOffsetMinutes?: number | null;
}

export interface TokenStatsFilterOption {
  value: string;
  label: string;
  subtitle?: string | null;
  projectId?: string | null;
  folderPath?: string | null;
}

export interface GlobalTokenStatsFilterOptions {
  projects: TokenStatsFilterOption[];
  models: TokenStatsFilterOption[];
  folders: TokenStatsFilterOption[];
}

export interface GlobalTokenStatsSummary extends TokenUsageCounts {
  eventCount: number;
  sessionCount: number;
  projectCount: number;
  modelCount: number;
  folderCount: number;
  avgOutputTokensPerSec: number | null;
  avgTtftMs: number | null;
}

export interface GlobalTokenStatsResponse {
  summary: GlobalTokenStatsSummary;
  granularity: TokenStatsTimeGranularity;
  byProject: TokenStatsBreakdownItem[];
  byModel: TokenStatsBreakdownItem[];
  byFolder: TokenStatsBreakdownItem[];
  timeline: TokenStatsTimeBucket[];
  filterOptions: GlobalTokenStatsFilterOptions;
}

export interface PromptImage {
  type: "image";
  mimeType: string;
  data: string;
}

export interface ChatMessageView {
  /** Informational system notice in the live transcript. */
  isNotice?: boolean;
  images?: PromptImage[];
  id: string;
  /** Stable persisted JSONL entry ID when known (live-streamed messages may have an ephemeral `id`). */
  entryId?: string | null;
  role: "user" | "assistant" | "system";
  content: string;
  thinking?: string;
  toolCalls?: ChatToolCallView[];
  usage?: MessageTokenUsage | null;
  /** Model stop reason when known (e.g. "stop", "length", "toolUse", "error", "aborted"). */
  stopReason?: string | null;
  /** Provider error recorded in the failed assistant's JSONL entry. */
  errorMessage?: string | null;
  timestamp: string;
}

export type TurnOutcome = "completed" | "failed" | "aborted";

export type SessionEventPayload =
  | { kind: "context_updated"; contextUsage: SessionContextUsage; contextSeq?: number }
  | {
      kind: "status_changed";
      status: SessionStatus;
      turnId?: number;
      detail?: string | null;
      outcome?: TurnOutcome;
    }
  | { kind: "message_start"; messageId: string; role: "user" | "assistant" }
  | { kind: "text_delta"; messageId: string; delta: string }
  | { kind: "thinking_delta"; messageId: string; delta: string }
  | {
      kind: "usage_progress";
      messageId: string;
      outputTokens: number;
      elapsedMs: number;
      outputTokensPerSec: number | null;
      estimated: boolean;
    }
  | {
      kind: "message_end";
      images?: PromptImage[];
      messageId: string;
      text: string;
      thinking?: string | null;
      usage?: MessageTokenUsage | null;
      /** Stable JSONL entry ID when known, for exact timing correlation without fuzzy matching. */
      entryId?: string | null;
      /** Assistant request start timestamp (Unix ms) from Pi AssistantMessage, for fallback exact correlation. */
      assistantTimestampMs?: number | null;
      /** Model stop reason when known (e.g. "stop", "length", "toolUse", "error", "aborted"). */
      stopReason?: string | null;
    }
  | {
      kind: "message_persisted";
      messageId: string;
      entryId: string;
    }
  | {
      kind: "tool_start";
      toolCallId: string;
      toolName: string;
      intent?: string;
      args: Record<string, unknown>;
    }
  | { kind: "tool_update"; toolCallId: string; outputDelta: string }
  | {
      kind: "tool_end";
      durationMs?: number | null;
      toolCallId: string;
      toolName: string;
      output: string;
      isError: boolean;
      diff?: string | null;
      patch?: string | null;
      details?: Record<string, unknown> | null;
    }
  | {
      kind: "subagent_spawned";
      subSession: AgentSessionRecord;
      folderAlias: string;
      prompt: string;
    }
  | {
      kind: "subagent_completed";
      subSessionId: string;
      folderAlias: string;
      summary: string;
      isError: boolean;
      paused?: boolean;
    }
  | { kind: "subagent_updated"; subSession: AgentSessionRecord; folderAlias: string; summary?: string | null; isError?: boolean; steerText?: string | null }
  | { kind: "question_required"; request: AskUserQuestionRequest }
  | { kind: "question_resolved"; requestId: string; cancelled: boolean; answers: AskUserQuestionAnswer[]; globalNote?: string | null; unanswered?: number[] }
  | { kind: "todo_updated"; tasks: TodoItem[]; nextId: number; action?: TodoAction | null }
  | { kind: "title_updated"; title: string; titleSource?: SessionTitleSource }
  | { kind: "approval_required"; request: ApprovalRequest }
  | { kind: "approval_resolved"; requestId: string; approved: boolean; reason?: string | null }
  | { kind: "turn_end" }
  | { kind: "agent_end" }
  | { kind: "error"; message: string };

export interface SessionStreamEvent {
  sessionId: string;
  rootSessionId: string;
  timestamp: string;
  payload: SessionEventPayload;
}

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
  modifiedAt: string | null;
}

export interface FileContentPreview {
  path: string;
  content: string;
  truncated: boolean;
  sizeBytes: number;
  isBinary: boolean;
}

export interface TerminalSessionInfo {
  id: string;
  folderId: string;
  locationType: FolderLocationType;
  nodeHost: string;
  cwd: string;
  cols: number;
  rows: number;
}

export interface TerminalOutputEvent {
  sequence?: number;
  terminalId: string;
  data: string;
}

export type CodexLoginRequest =
  | { action: "start" | "status" | "open" | "cancel"; id: string }
  | { action: "submit"; id: string; input: string };

export type CodexLoginStatus =
  | { status: "pending"; url?: string; acceptsCode: boolean }
  | { status: "complete" | "cancelled" }
  | { status: "failed"; message: string };

export type SubscriptionCli = "claude" | "gemini";

export interface ModelCatalogItem {
  contextWindow?: number | null;
  provider: string;
  id: string;
  fullId: string;
  name: string;
  hasAuth: boolean;
}

export const MODEL_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ModelThinkingLevel = (typeof MODEL_THINKING_LEVELS)[number];
export type ModelModality = "text" | "image";

export interface BuiltinModelSelection {
  enabled: boolean;
  modelIds: string[];
}

export interface CustomModel {
  id: string;
  name: string;
  enabled: boolean;
  contextWindow: number;
  maxTokens: number;
  modalities: ModelModality[];
  thinkingLevels: ModelThinkingLevel[];
  defaultThinkingLevel: ModelThinkingLevel;
}

export interface CustomProvider {
  id: string;
  name: string;
  baseUrl: string;
  enabled: boolean;
  maxTokensField: "max_tokens" | "max_completion_tokens";
  models: CustomModel[];
}

export interface CustomProviderSettings extends CustomProvider {
  hasApiKey: boolean;
  requestHeaderNames: string[];
}

export interface RequestHeaderInput {
  name: string;
  /** Omit to keep the saved value for this header at the same base URL. */
  value?: string;
}

export interface ModelProxySettings {
  mode: ProxyMode | null;
  url: string | null;
}

export interface ModelSettings {
  proxy: ModelProxySettings;
  builtinProviders: Record<string, BuiltinModelSelection>;
  customProviders: CustomProviderSettings[];
}

export interface SaveModelSettingsInput {
  proxy?: ModelProxySettings;
  builtinProviders: ModelSettings["builtinProviders"];
  customProviders: (CustomProvider & { apiKey?: string; requestHeaders?: RequestHeaderInput[] })[];
}

export interface DiscoverModelsInput {
  proxy?: ModelProxySettings;
  id: string;
  baseUrl: string;
  apiKey?: string;
  requestHeaders?: RequestHeaderInput[];
}

export type ThemeMode = "dark" | "light" | "system";

export type SidebarProjectMode = "single" | "all";

export type WebSearchProvider = "you" | "exa" | "parallel";

export interface AppSettings {
  webSearchProvider: WebSearchProvider | null;
  defaultUpstreamProxyMode: ProxyMode;
  defaultUpstreamProxyUrl: string | null;
  proxyNoProxy: string;
  verifySsl: boolean;
  defaultApprovalMode: ApprovalMode;
  smartApprovalModel: string | null;
  sidecarIdleTimeoutSec: number;
  autoCheckUpdates: boolean;
  includePrereleaseUpdates: boolean;
  themeMode: ThemeMode;
  sidebarProjectMode: SidebarProjectMode;
  notifyOnApproval: boolean;
  notifyOnCompletion: boolean;
  webHostEnabled?: boolean;
  webHostListenAddr?: string;
  webHostPort?: number;
}

export interface WebHostStatus {
  enabled: boolean;
  running: boolean;
  listenAddr: string;
  port: number;
  boundAddr: string | null;
  urls: string[];
  hasPassword: boolean;
  connectedClients: number;
  lastError: string | null;
}

export interface UpdateWebHostConfigInput {
  enabled: boolean;
  listenAddr: string;
  port: number;
  /** undefined = keep existing password; "" = clear password (passwordless); non-empty = set new password */
  password?: string;
}

export type StateChangeScope =
  | "projects"
  | "folders"
  | "sessions"
  | "servers"
  | "tasks"
  | "experiments"
  | "settings"
  | "models"
  | "skills"
  | "memory"
  | "mcp";

export interface StateChangedEvent {
  scope: StateChangeScope;
  projectId?: string | null;
}

export type UpdateStatus =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "verifying"
  | "ready"
  | "installing"
  | "error";

export type UpdateInstallKind =
  | "windows_nsis"
  | "windows_msi"
  | "macos_dmg"
  | "linux_appimage"
  | "linux_deb"
  | "manual";

export interface UpdateAssetInfo {
  name: string;
  downloadUrl: string;
  sizeBytes: number;
  sha256: string | null;
  installKind: UpdateInstallKind;
}

export interface UpdateReleaseInfo {
  tagName: string;
  version: string;
  name: string;
  notes: string;
  htmlUrl: string;
  publishedAt: string | null;
  prerelease: boolean;
  asset: UpdateAssetInfo | null;
}

export interface UpdateDownloadProgress {
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

export interface UpdateState {
  revision: number;
  status: UpdateStatus;
  currentVersion: string;
  repository: string;
  lastCheckedAt: string | null;
  release: UpdateReleaseInfo | null;
  progress: UpdateDownloadProgress | null;
  downloadedPath: string | null;
  sha256Verified: boolean;
  canAutoInstall: boolean;
  error: string | null;
}

export interface InstallUpdateResult {
  started: boolean;
  willRestart: boolean;
  blockedByActiveWork: boolean;
  activeWorkCount: number;
  blockedByOtherInstance: boolean;
}

export type WorkspacePathSearchKind = "all" | "file" | "folder";

export interface WorkspacePathCandidate {
  folderId: string;
  folderAlias: string;
  locationType: FolderLocationType;
  /** Folder-relative POSIX path, e.g. "src/App.tsx" or "src/components" */
  path: string;
  /** Basename, e.g. "App.tsx" or "components" */
  name: string;
  isDir: boolean;
}

export interface WorkspacePathSearchResult {
  items: WorkspacePathCandidate[];
  truncated: boolean;
  skippedDisconnectedFolders: string[];
}

export type SkillScope = "folder" | "project" | "user";

export interface SkillCatalogItem {
  id: string;
  name: string;
  description: string;
  scope: SkillScope;
  folderId: string | null;
  folderAlias: string | null;
  filePath: string;
  baseDir: string;
  /** "local" or SshServer.id */
  nodeHost: string;
}

export type PromptReference =
  | {
      kind: "file";
      folderId: string;
      folderAlias: string;
      path: string;
    }
  | {
      kind: "folder";
      folderId: string;
      folderAlias: string;
      /** Empty string "" for project folder root, or folder-relative POSIX path */
      path: string;
    }
  | {
      kind: "session";
      sessionId: string;
      title: string;
    }
  | {
      kind: "task";
      taskId: string;
      key: string;
      title: string;
    }
  | {
      kind: "experiment";
      experimentId: string;
      key: string;
      title: string;
    };

export interface PromptSkillInvocation {
  id?: string | null;
  name: string;
}

export interface OpenVikingInput {
  url: string;
  /** Omit to reuse the saved key at the same endpoint. An empty string clears it. */
  apiKey?: string;
}

export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  builtIn: boolean;
  openViking?: { url: string; hasApiKey: boolean };
  enabled: boolean;
  skills: boolean;
  serverNames: string[];
  imChannels?: string[];
  error: string | null;
}

export interface PluginsOverview {
  directory: string;
  plugins: PluginInfo[];
}

export type SkillSourceKind =
  | "plugin"
  | "marisa"
  | "pi"
  | "agents"
  | "claude"
  | "pi_settings"
  | "custom";

export interface ManagedSkillItem {
  id: string;
  name: string;
  description: string;
  source: SkillSourceKind;
  filePath: string;
  baseDir: string;
  enabled: boolean;
  disableModelInvocation: boolean;
  editable: boolean;
  deletable: boolean;
  supportingFiles: string[];
  shadowedBy?: string | null;
}

export interface SkillDiagnostic {
  filePath: string;
  source: SkillSourceKind;
  message: string;
}

export interface SkillCustomPathEntry {
  path: string;
  resolvedPath: string;
  exists: boolean;
  source: "marisa" | "pi_settings";
}

export interface GlobalAgentsFile {
  path: string;
  content: string;
}

export interface SkillsOverview {
  marisaSkillsDir: string;
  piSkillsDir: string | null;
  skills: ManagedSkillItem[];
  extraPaths: SkillCustomPathEntry[];
  diagnostics: SkillDiagnostic[];
}

export interface SkillFileContent {
  id: string;
  filePath: string;
  content: string;
  editable: boolean;
}

export interface CreateSkillInput {
  name: string;
  description: string;
  body: string;
  disableModelInvocation?: boolean;
}

export interface UpdateSkillInput {
  id: string;
  content: string;
}

export interface SetSkillEnabledInput {
  id: string;
  enabled: boolean;
}

export interface SaveSkillPathsInput {
  extraPaths: string[];
}

export type McpTransportType = "stdio" | "http";
export type McpExposure = "direct" | "deferred" | "codemode" | "hidden";
export type McpProtocolVersion = "auto" | "2026-07-28";

export interface McpServerEntryConfig {
  name: string;
  transport: McpTransportType;
  enabled: boolean;
  exposure: McpExposure;
  description?: string | null;
  timeout?: number | null;
  protocol?: McpProtocolVersion | null;
  command?: string | null;
  args?: string[];
  cwd?: string | null;
  env?: Record<string, string>;
  url?: string | null;
  headers?: Record<string, string>;
  hasOAuth?: boolean;
  authProvider?: string | null;
  toolExposureCount?: number;
}

export interface McpSettingsOverview {
  configPath: string;
  exists: boolean;
  revision: string;
  servers: McpServerEntryConfig[];
  errors: string[];
  rawJson: string;
}

export interface SaveMcpServerInput {
  originalName?: string | null;
  name: string;
  transport: McpTransportType;
  enabled: boolean;
  exposure: McpExposure;
  description?: string | null;
  timeout?: number | null;
  protocol?: McpProtocolVersion | null;
  command?: string | null;
  args?: string[];
  cwd?: string | null;
  env?: Record<string, string>;
  url?: string | null;
  headers?: Record<string, string>;
  allowCrossOriginHeaders?: boolean;
}

export interface SetMcpServerEnabledInput {
  name: string;
  enabled: boolean;
}

export interface ImportMcpJsonInput {
  json: string;
  mode: "merge" | "replace";
  expectedRevision?: string | null;
  allowCrossOriginHeaders?: boolean;
}

export interface McpToolSummary {
  name: string;
  description: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export type McpConnectionTestStatus = "connected" | "needs_auth" | "failed";

export interface McpConnectionTestResult {
  name: string;
  status: McpConnectionTestStatus;
  tools: McpToolSummary[];
  hasResources: boolean;
  instructions?: string | null;
  error?: string | null;
  stderrTail?: string | null;
  durationMs: number;
}

export interface TestMcpServerInput {
  name: string;
  server?: SaveMcpServerInput | null;
}
