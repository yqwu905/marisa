import type {
  AgentSessionRecord,
  AskUserQuestionRequest, AskUserQuestionResponse, SessionTodoState, SessionStatus, SubagentSummaryRecord,
  SessionContextResult, SessionContextUsage, SessionScope, SessionSummaryRecord,
  ApprovalDecision,
  ApprovalMode,
  ApprovalRequest,
  CreateTaskInput,
  McpConnectionTestResult,
  MemoryFileEntry,
  MessageTokenUsage,
  ModelCatalogItem, CodexLoginRequest, CodexLoginStatus,
  CustomProvider,
  Project,
  ProjectFolder,
  ProjectTask,
  ScheduledTaskRecord,
  SessionEventPayload,
  SshServerPublicInfo, ServerBashResult, ServerBashTargetInfo,
  TaskStatus,
  UpdateTaskInput,
  WebSearchProvider,
} from "./models.js";

interface AgentSubscription {
  subscriptionId: string;
  source: string;
  events: string[];
  once: boolean;
  prompt: string;
}

export interface AgentTeamMessage {
  id: string;
  senderId: string;
  senderTitle: string;
  kind: "message" | "completed" | "failed" | "scheduled" | "hook";
  event?: string;
  subscriptionId?: string;
  reminder?: string;
  text: string;
  scheduledTaskId?: string;
  scheduledFor?: string;
  deliveredAt?: string;
}

/**
 * Strict LF-delimited JSON-RPC 2.0 envelope exchanged over stdio between
 * Tauri Rust Control Plane and Pi Agent Runtime (both local sidecar and remote marisa-agent).
 */
export interface JsonRpcRequest<TParams = unknown> {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: TParams;
}

export interface JsonRpcNotification<TParams = unknown> {
  jsonrpc: "2.0";
  method: string;
  params?: TParams;
}

export interface JsonRpcSuccess<TResult = unknown> {
  jsonrpc: "2.0";
  id: string | number;
  result: TResult;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: string | number | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcSuccess
  | JsonRpcFailure;

/**
 * Proxy & LLM Gateway runtime parameters passed by Rust Control Plane to a marisa-agent,
 * locally or over SSH.
 */
export interface RemoteProxyConfig {
  /** Local loopback proxy URL on the SSH server, e.g. http://127.0.0.1:43210 */
  httpProxyUrl: string | null;
  /** Inject HTTP_PROXY/HTTPS_PROXY into bash subprocesses */
  proxyBashEnabled: boolean;
  /** Loopback forward proxy for the runtime's own HTTP (web search, MCP servers) */
  fetchProxyUrl?: string | null;
  /** Local loopback LLM Gateway base URL on the SSH server, e.g. http://127.0.0.1:43211 */
  llmGatewayUrl: string | null;
  /** Ephemeral per-connection bearer token accepted by Rust Local LLM Gateway (NOT a real API key!) */
  llmGatewayToken: string | null;
  /** Available models hydrated from local ~/.pi/agent so remote agent knows configured models without auth.json */
  availableModels?: ModelCatalogItem[];
}

export interface CustomModelGateway {
  proxyBuiltin?: boolean;
  providers: CustomProvider[];
  llmGatewayUrl: string;
  llmGatewayToken: string;
}

export interface SessionSkillEntry {
  name: string;
  description: string;
  sourceRoot: string;
  filePath: string;
  baseDir: string;
  body: string;
  disableModelInvocation: boolean;
  inline?: boolean;
}

export interface SessionSkillsConfig {
  /** Validated, containment-checked, enabled user skills in priority order. */
  skills: SessionSkillEntry[];
  /** When true, entries are self-contained inline snapshots and must not be stat/realpath checked on disk. */
  inline?: boolean;
}

export interface SessionPromptTemplateEntry {
  name: string;
  description: string;
  argumentHint?: string;
  content: string;
  filePath: string;
}

export interface PluginMcpSource {
  /** Assigned by the desktop only. Directory manifests cannot opt into native hooks. */
  builtinId?: string;
  baseDir: string;
  mcpServers: Record<string, unknown>;
}

export interface SessionMcpConfig {
  /** Validated user-installed packages in plugin ID order, local sessions only. */
  pluginSources?: PluginMcpSource[];
  /** Path to the user mcp.json file. Defaults to <agentDir>/mcp.json when omitted. */
  configPath?: string | null;
}

export interface BridgedMcpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface BridgedMcpServerInfo {
  name: string;
  description?: string;
  instructions?: string;
  exposure: "direct" | "deferred" | "hidden";
  hasResources: boolean;
}

export interface BridgedMcpToolInfo {
  server: string;
  name: string;
  registeredName: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: BridgedMcpToolAnnotations;
  exposure: "direct" | "deferred" | "hidden";
}

export interface BridgedMcpListToolsResult {
  servers: BridgedMcpServerInfo[];
  tools: BridgedMcpToolInfo[];
  errors?: string[];
}

export interface BridgedMcpCallToolResult {
  content: Array<Record<string, unknown>>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface BridgedMcpResourceInfo {
  server: string;
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}

export interface BridgedMcpResourceTemplateInfo {
  server: string;
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface BridgedMcpListingError {
  server: string;
  error: string;
}

export interface BridgedMcpListResourcesResult {
  server?: string;
  resources: BridgedMcpResourceInfo[];
  nextCursor?: string;
  errors?: BridgedMcpListingError[];
}

export interface BridgedMcpListResourceTemplatesResult {
  server?: string;
  resourceTemplates: BridgedMcpResourceTemplateInfo[];
  nextCursor?: string;
  errors?: BridgedMcpListingError[];
}

export interface BridgedMcpResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

export interface BridgedMcpReadResourceResult {
  server: string;
  uri: string;
  contents: BridgedMcpResourceContent[];
}

export interface SessionInitContext {
  roles?: { name: string; description: string }[];
  project: Project;
  folders: ProjectFolder[];
  servers?: SshServerPublicInfo[];
  currentFolder: ProjectFolder | null;
  linkedTask: ProjectTask | null;
  /** Omitted when the built-in Memory plugin is off. An empty index still enables its tools. */
  memoryIndexContent?: string;
}

/**
 * Control Plane -> Agent Runtime requests (Rust calls Sidecar or Remote marisa-agent)
 */
export type BrowserInput =
  | { action: "preview" | "back" | "forward" | "reload" | "close" }
  | { action: "navigate"; url: string }
  // Coordinates are fractions of the displayed frame.
  | { action: "pointer"; x: number; y: number }
  | { action: "wheel"; delta: number }
  | { action: "key"; key: string }
  | { action: "insert"; text: string };

export interface BrowserFrame {
  url: string;
  title: string;
  jpeg?: string;
}

export interface RuntimeRpcMethods {
  "session.browser": {
    params: { sessionId: string; input: BrowserInput };
    result: BrowserFrame;
  };
  "runtime.ping": {
    params: Record<string, never>;
    result: { version: string; mode: "local-sidecar" | "remote-agent"; activeSessions: number; images?: boolean; roles?: boolean; customModels?: boolean; modelProxy?: boolean; agentTools?: boolean; teamMail?: boolean; turnIds?: boolean; serverBash?: boolean; sideChat?: boolean; sideChatTools?: boolean; sideChatHistory?: boolean; contextUsage?: boolean; manualCompaction?: boolean; approvalRecheck?: boolean; networkSettings?: boolean; codexLogin?: boolean; sessionTitle?: boolean; mcp?: boolean; skillsConfig?: boolean; marisaDocs?: boolean; pluginMcp?: boolean; memoryPlugin?: boolean; openVikingMemory?: boolean; historyChunks?: boolean; remoteMcpBridge?: boolean; inlineSkills?: boolean };
  };
  "runtime.codexLogin": { params: CodexLoginRequest; result: CodexLoginStatus };
  "runtime.listModels": {
    params: Record<string, never>;
    result: { models: ModelCatalogItem[] };
  };
  "runtime.configureNetwork": {
    params: { fetchProxyUrl?: string | null; verifySsl: boolean };
    result: { ok: true };
  };
  "runtime.testMcpServer": {
    params: {
      name: string;
      /** Raw Pi mcp.json server entry object (stdio or streamable HTTP). */
      config: Record<string, unknown>;
      configPath?: string | null;
      /** Loopback forward proxy for the probe's HTTP transport. */
      fetchProxyUrl?: string | null;
    };
    result: McpConnectionTestResult;
  };
  "runtime.mcp.listTools": {
    params: {
      requestId?: string;
      configPath?: string | null;
      pluginSources?: PluginMcpSource[];
      fetchProxyUrl?: string | null;
      configRevision?: number;
    };
    result: BridgedMcpListToolsResult;
  };
  "runtime.mcp.callTool": {
    params: {
      requestId: string;
      server: string;
      tool: string;
      args?: Record<string, unknown>;
      configPath?: string | null;
      pluginSources?: PluginMcpSource[];
      fetchProxyUrl?: string | null;
      configRevision?: number;
    };
    result: BridgedMcpCallToolResult;
  };
  "runtime.mcp.listResources": {
    params: {
      requestId: string;
      server?: string;
      cursor?: string;
      configPath?: string | null;
      pluginSources?: PluginMcpSource[];
      fetchProxyUrl?: string | null;
      configRevision?: number;
    };
    result: BridgedMcpListResourcesResult;
  };
  "runtime.mcp.listResourceTemplates": {
    params: {
      requestId: string;
      server?: string;
      cursor?: string;
      configPath?: string | null;
      pluginSources?: PluginMcpSource[];
      fetchProxyUrl?: string | null;
      configRevision?: number;
    };
    result: BridgedMcpListResourceTemplatesResult;
  };
  "runtime.mcp.readResource": {
    params: {
      requestId: string;
      server: string;
      uri: string;
      configPath?: string | null;
      pluginSources?: PluginMcpSource[];
      fetchProxyUrl?: string | null;
      configRevision?: number;
    };
    result: BridgedMcpReadResourceResult;
  };
  "runtime.mcp.cancel": {
    params: { requestId: string };
    result: { cancelled: boolean };
  };
  "runtime.generateSessionTitle": {
    params: {
      model?: string | null;
      customModelGateway?: CustomModelGateway | null;
      projectName?: string | null;
      folderAlias?: string | null;
      currentTitle?: string | null;
      hint?: string | null;
      mode: "initial" | "recap";
      messages: Array<{ role: "user" | "assistant"; text: string }>;
    };
    result: { title: string };
  };
  "session.open": {
    params: {
      /** Legacy hosts can request read-only access. New agents reject it before opening. */
      readOnly?: boolean;
      emitContextUpdates?: boolean;
      /** Exclusive UTF-8 byte offset in the append-only parent log, captured at admission. */
      parentHistoryBytes?: number;
      /** Legacy desktop transcript. */
      mainSessionContext?: string | null;
      effectiveModel?: string | null;
      effectiveThinkingLevel?: string | null;
      session: AgentSessionRecord;
      rootSessionId: string;
      cwd: string | null;
      context: SessionInitContext;
      proxyConfig?: RemoteProxyConfig | null;
      customModelGateway?: CustomModelGateway | null;
      smartApprovalModel?: string | null;
      skillsConfig?: SessionSkillsConfig | null;
      promptTemplates?: SessionPromptTemplateEntry[] | null;
      mcpConfig?: SessionMcpConfig | null;
      mcpBridge?: boolean | null;
      globalAgentsContent?: string;
      webSearchProvider?: WebSearchProvider;
    } & (
      | { initialJsonlLines: string[]; initialJsonlBytes?: never }
      /** UTF-8 byte length of the snapshot available through host.session.historyChunk. */
      | { initialJsonlBytes: number; initialJsonlLines?: never }
    );
    result: { sessionId: string; model: string | null };
  };
  "session.prompt": {
    params: {
      images?: import("./models.js").PromptImage[];
      sessionId: string;
      text: string;
      /** Exclusive UTF-8 byte offset in the append-only parent log, captured at admission. */
      parentHistoryBytes?: number;
      /** Legacy desktop transcript. */
      mainSessionContext?: string | null;
      effectiveModel?: string | null;
      effectiveThinkingLevel?: string | null;
      streamingBehavior?: "steer" | "followUp";
      customModelGateway?: CustomModelGateway | null;
      smartApprovalModel?: string | null;
    };
    result: { accepted: boolean };
  };
  "session.compact": {
    params: Pick<RuntimeRpcMethods["session.prompt"]["params"],
      "sessionId" | "effectiveModel" | "effectiveThinkingLevel" | "customModelGateway"> & {
      customInstructions?: string;
    };
    /** Compaction settles through status_changed after its JSONL and context updates. */
    result: { accepted: boolean };
  };
  "session.teamMessage": {
    params: Omit<RuntimeRpcMethods["session.prompt"]["params"], "text"> & { message: AgentTeamMessage; queueOnly?: boolean; turnId?: number };
    result: { accepted: boolean; recorded?: boolean };
  };
  "session.followUp": {
    params: { sessionId: string; text: string; turnId?: number; images?: import("./models.js").PromptImage[] };
    result: { accepted: boolean };
  };
  "session.steer": {
    params: { sessionId: string; text: string; turnId?: number; images?: import("./models.js").PromptImage[] };
    result: { accepted: boolean };
  };
  "session.backgroundStop": {params: {sessionId: string;id: string};result: {stopped: boolean}};
  "session.abort": {
    params: { sessionId: string };
    result: { aborted: boolean };
  };
  "session.updateConfig": {
    params: {
      sessionId: string;
      model?: string | null;
      thinkingLevel?: string | null;
      customModelGateway?: CustomModelGateway | null;
      approvalMode?: ApprovalMode;
      smartApprovalModel?: string | null;
    };
    result: { ok: boolean; contextUsage?: SessionContextUsage; contextSeq?: number };
  };
  "session.close": {
    params: { sessionId: string };
    result: { closed: boolean };
  };
  "question.resolve": { params: AskUserQuestionResponse; result: { ok: boolean } };
  "approval.resolve": {
    params: ApprovalDecision;
    result: { ok: boolean };
  };
}

/**
 * Agent Runtime -> Control Plane callback requests (Sidecar or Remote marisa-agent calls Rust Core)
 */
type SubagentParent = { projectId: string; parentSessionId: string };
type SubagentTarget = SubagentParent & { subSessionId: string };
type SubagentTurnOptions = { model?: string; thinkingLevel?: string; wait?: boolean };
type SubagentTurnResult = {
  subSession: AgentSessionRecord; subSessionId: string; folderAlias: string;
  status: SessionStatus; summary?: string | null; isError?: boolean; paused?: boolean;
};

type ServerBashTargetParams = {
  projectId: string; sessionId: string; serverIdOrName?: string; folderIdOrAlias?: string; cwd?: string;
};

export interface HostCallbackRpcMethods {
  "host.im.send": {
    params: { projectId: string; sessionId: string; channel: string; recipient: string; text: string };
    result: { id: string; queued: boolean };
  };
  "host.artifact": {
    params: import("./workbench.js").ArtifactInput;
    result: import("./workbench.js").ArtifactResult;
  };
  "host.background": {
    params: {
      projectId: string;
      sessionId: string;
      action: string;
      id?: string;
      tool?: string;
      label?: string;
      output?: string;
      state?: string;
    } & import("./workbench.js").WakeSettings;
    result: unknown;
  };
  "host.server.bashTarget": { params: ServerBashTargetParams; result: ServerBashTargetInfo };
  "host.server.bash": {
    params: ServerBashTargetParams &
      import("./workbench.js").WakeSettings & {
        background?: boolean;
        turnId: number;
        toolCallId: string;
        expectedTargetFingerprint: string;
        evaluatedApprovalMode: ApprovalMode;
        approvedByUser: boolean;
        command: string;
        timeoutSec?: number;
      };
    result: ServerBashResult | { jobId: string; state: "running"; tool: "server_bash" };
  };
  "host.server.list": {
    params: { projectId: string };
    result: { servers: SshServerPublicInfo[] };
  };
  "host.server.get": {
    params: { projectId: string; serverIdOrName: string };
    result: { server: SshServerPublicInfo | null };
  };
  "host.project.get": {
    params: { projectId: string };
    result: { project: Project; folders: ProjectFolder[] };
  };
  "host.folder.list": {
    params: { projectId: string };
    result: { folders: ProjectFolder[] };
  };
  "host.folder.get": {
    params: { projectId: string; folderIdOrAlias: string };
    result: { folder: ProjectFolder | null; server: SshServerPublicInfo | null };
  };
  "host.session.list": {
    params: {
      projectId: string;
      sessionId: string;
      folderIdOrAlias?: string;
      currentFolderOnly?: boolean;
      scope?: SessionScope;
      includeSubagents?: boolean;
      includeSideChats?: boolean;
      includeArchived?: boolean;
      query?: string;
      limit?: number;
    };
    result: {
      sessions: SessionSummaryRecord[];
      total: number;
      truncated: boolean;
    };
  };
  "host.docs.read": {
    params: { projectId: string; topic?: string };
    result: { topic: string; content: string };
  };
  "host.session.parentHistoryChunk": {
    params: { sessionId: string; offset: number; end: number };
    result: { text: string };
  };
  "host.session.historyChunk": {
    params: { sessionId: string; offset: number };
    result: { text: string };
  };
  "host.session.read": {
    params: {
      projectId: string;
      callerSessionId: string;
      sessionId: string;
      from?: "start" | "end";
      offset?: number;
      maxMessages?: number;
      maxChars?: number;
      includeToolCalls?: boolean;
      includeThinking?: boolean;
    };
    result: SessionContextResult;
  };
  "host.task.list": {
    params: {
      projectId: string;
      status?: TaskStatus;
      folderId?: string;
      parentTaskId?: string | null;
    };
    result: { tasks: ProjectTask[] };
  };
  "host.task.get": {
    params: { projectId: string; taskIdOrKey: string };
    result: { task: ProjectTask | null; subtasks: ProjectTask[] };
  };
  "host.task.create": {
    params: CreateTaskInput & { sessionId: string };
    result: { task: ProjectTask };
  };
  "host.task.update": {
    params: {
      projectId: string;
      taskIdOrKey: string;
      sessionId: string;
      patch: UpdateTaskInput;
    };
    result: { task: ProjectTask };
  };
  "host.web.fetch": {
    params: {projectId: string;sessionId: string;url:string};
    result: {url:string;mime:string;text:string;truncated:boolean};
  };
  "host.memory.search": {
    params: { projectId: string; serverId?: string; query: string };
    result: { hits: import("./workbench.js").MemoryHit[] };
  };
  "host.memory.list": {
    params: { serverId?: string; projectId: string };
    result: { files: MemoryFileEntry[] };
  };
  "host.memory.read": {
    params: { serverId?: string; projectId: string; path: string };
    result: { path: string; content: string | null };
  };
  "host.memory.write": {
    params: { sessionId: string; serverId?: string; projectId: string; path: string; content: string };
    result: { path: string; sizeBytes: number };
  };
  "host.memory.edit": {
    params: {
      sessionId: string; serverId?: string; projectId: string;
      path: string;
      oldText: string;
      newText: string;
    };
    result: { path: string; replaced: boolean; sizeBytes: number };
  };
  "host.subagent.create": {
    params: SubagentParent & SubagentTurnOptions & { folderIdOrAlias?: string; prompt: string; title?: string; isolation?: "worktree"; roleName?: string };
    result: SubagentTurnResult;
  };
  "host.subagent.resume": {
    params: SubagentTarget & SubagentTurnOptions & { prompt?: string };
    result: SubagentTurnResult;
  };
  "host.subagent.pause": {
    params: SubagentTarget;
    result: { subSession: AgentSessionRecord; subSessionId: string; folderAlias: string; paused: boolean };
  };
  "host.subagent.steer": {
    params: SubagentTarget & { prompt: string };
    result: { subSession: AgentSessionRecord; subSessionId: string; accepted: boolean };
  };
  "host.subagent.members": {
    params: SubagentParent;
    result: { members: Array<Pick<AgentSessionRecord, "id" | "parentSessionId" | "title" | "status">> };
  };
  "host.subagent.subscribe": {
    params: SubagentParent & Omit<AgentSubscription, "subscriptionId" | "prompt"> & { prompt?: string };
    result: AgentSubscription;
  };
  "host.subagent.subscriptions": {
    params: SubagentParent;
    result: { subscriptions: AgentSubscription[] };
  };
  "host.subagent.unsubscribe": {
    params: SubagentParent & { subscriptionId: string };
    result: { removed: boolean };
  };
  "host.subagent.emit": {
    params: SubagentParent & { event: string; prompt: string };
    result: { queued: number };
  };
  "host.subagent.message": {
    params: SubagentParent & { to: string; prompt: string };
    result: { messageId: string; recipientId: string; queued: boolean };
  };
  "host.subagent.list": { params: SubagentParent; result: { subagents: SubagentSummaryRecord[] } };
  "host.subagent.read": {
    params: SubagentTarget & { maxMessages?: number };
    result: {
      subSession: AgentSessionRecord; folderAlias: string; todos: SessionTodoState;
      messages: Array<{ role: string; text: string; timestamp: string }>;
    };
  };
  "host.schedule.create": {
    params: {
      projectId: string;
      sessionId: string;
      message: string;
      runAt?: string;
      delaySeconds?: number;
      intervalSeconds?: number;
      cron?: string;
    };
    result: {
      task: ScheduledTaskRecord;
      currentTime: string;
      timeZone?: string | null;
    };
  };
  "host.schedule.list": {
    params: {
      projectId: string;
      sessionId: string;
      includeCompleted?: boolean;
    };
    result: {
      tasks: ScheduledTaskRecord[];
      currentTime: string;
      timeZone?: string | null;
    };
  };
  "host.schedule.pause": {
    params: { projectId: string; sessionId: string; taskId: string };
    result: { task:ScheduledTaskRecord;currentTime: string;timeZone?: string|null };
  };
  "host.schedule.resume": {
    params: { projectId: string; sessionId: string; taskId: string };
    result: { task:ScheduledTaskRecord;currentTime: string;timeZone?: string|null };
  };
  "host.schedule.cancel": {
    params: {
      projectId: string;
      sessionId: string;
      taskId: string;
    };
    result: {
      task: ScheduledTaskRecord;
      cancelled: boolean;
      currentTime: string;
      timeZone?: string | null;
    };
  };
  "host.mcp.listTools": {
    params: {
      sessionId: string;
      turnId: number;
    };
    result: BridgedMcpListToolsResult;
  };
  "host.mcp.callTool": {
    params: {
      sessionId: string;
      turnId: number;
      server: string;
      tool: string;
      args?: Record<string, unknown>;
    };
    result: BridgedMcpCallToolResult;
  };
  "host.mcp.listResources": {
    params: {
      sessionId: string;
      turnId: number;
      server?: string;
      cursor?: string;
    };
    result: BridgedMcpListResourcesResult;
  };
  "host.mcp.listResourceTemplates": {
    params: {
      sessionId: string;
      turnId: number;
      server?: string;
      cursor?: string;
    };
    result: BridgedMcpListResourceTemplatesResult;
  };
  "host.mcp.readResource": {
    params: {
      sessionId: string;
      turnId: number;
      server: string;
      uri: string;
    };
    result: BridgedMcpReadResourceResult;
  };
  "host.question.request": { params: { turnId: number; request: AskUserQuestionRequest }; result: AskUserQuestionResponse };
  /** Ask Rust Core to surface an approval card in UI and block until user decides */
  "host.approval.request": {
    params: {
      turnId: number;
      request: ApprovalRequest;
    };
    result: ApprovalDecision;
  };
}

/**
 * Unidirectional notifications from Agent Runtime -> Control Plane
 */
export interface RuntimeToHostNotifications {
  "event.session": {
    sessionId: string;
    rootSessionId: string;
    timestamp: string;
    payload: SessionEventPayload;
  };
  "event.fileWrite": { sessionId: string; path: string; status: string };
  "event.jsonlAppend": {
    sessionId: string;
    lines: string[];
    /** Bounded fragments of an inherited batch. Only the final frame commits its cursor. */
    sideHistoryChunk?: { text: string; last: boolean };
    /** Optional stable batch identifier so replaying an ID-less batch deduplicates without colliding across distinct batches. */
    batchId?: string;
    /** Optional exact entry-level timing enrichments bound to newly appended JSONL entry IDs. */
    entryTimings?: Array<{
      entryId: string;
      messageId: string;
      usage: MessageTokenUsage;
    }>;
    /** Optional exact mapping from newly appended JSONL entry IDs to live stream message IDs. */
    entryMessageIds?: Array<{
      entryId: string;
      messageId: string;
    }>;
    /** Optional exact mainSessionContext actually projected for each newly appended Side Chat assistant entry. */
    entrySideContexts?: Array<{
      entryId: string;
      mainContext: string;
    }>;
  };
}
