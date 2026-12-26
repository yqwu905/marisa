import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  PROJECT_COORDINATOR_FOLDER_KEY,
  TAURI_EVENTS,
  type AgentSessionRecord,
  type AppSettings,
  type ApprovalRequest,
  type AskUserQuestionRequest,
  type AskUserQuestionResponse,
  type ChatMessageView,
  type CreateSideChatInput,
  type CreateSkillInput,
  type DiscoverModelsInput,
  type FileContentPreview,
  type FileEntry,
  type ForkSessionInput,
  type GitDiffSummary,
  type GitFileDiff,
  type GlobalTokenStatsQuery,
  type GlobalTokenStatsResponse,
  type ImportMcpJsonInput,
  type ImportSshServersResult,
  type InstallUpdateResult,
  type ManagedSkillItem,
  type McpConnectionTestResult,
  type McpServerEntryConfig,
  type McpSettingsOverview,
  type MemoryFileEntry,
  type MessageTokenUsage,
  type ModelCatalogItem,
  type ModelSettings,
  type OpenVikingInput,
  type PluginInfo,
  type Project,
  type ProjectFolder,
  type ProjectFolderInput,
  type ProjectTask,
  type ProjectExperiment,
  type PromptReference,
  type PromptSkillInvocation,
  type SaveMcpServerInput,
  type SaveModelSettingsInput,
  type SaveSkillPathsInput,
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
  type TauriCommandMap,
  type TauriEventPayloadMap,
  type TerminalSessionInfo,
  type TestMcpServerInput,
  type TokenStatsBreakdownItem,
  type TokenStatsTimeBucket,
  type TokenStatsTimeGranularity,
  type TokenUsageCounts,
  type UpdateSkillInput,
  type UpdateState,
  type UpdateWebHostConfigInput,
  type WebHostStatus,
  type WorkspacePathCandidate,
  type WorkspacePathSearchKind,
  type WorkspacePathSearchResult,
} from "@marisa/shared";
import { EMPTY_MODEL_SETTINGS } from "./modelOptions";
import { sanitizeLinkHref } from "./markdownPipeline";
import { isStandardSession } from "./rightPanel";
import {
  findOwningStandardSessionId,
  hasActiveWorkInSessionTree,
  isArchivedSession,
  isSessionActiveStatus,
} from "./sessionArchive";
import { computeZonedTimeBucket, parseStrictRfc3339Ms } from "./tokenFormat";
import { webInvoke, webListenEvent } from "./webClient";

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

export function isWebHostRuntime(): boolean {
  if (isTauriRuntime()) return false;
  if (typeof document === "undefined") return false;
  return (
    document.querySelector('meta[name="marisa-web-host"][content="1"]') !== null
  );
}

export function hasLiveBackend(): boolean {
  return isTauriRuntime() || isWebHostRuntime();
}

/**
 * Strongly typed wrapper for Tauri #[tauri::command] calls.
 * Routes to Tauri IPC in desktop mode, HTTP/WS Web Host API in web mode,
 * and falls back to an in-memory mock backend for standalone `vite dev` preview & tests.
 */
export async function invokeCmd<K extends keyof TauriCommandMap>(
  command: K,
  args: TauriCommandMap[K]["args"]
): Promise<TauriCommandMap[K]["result"]> {
  if (isTauriRuntime()) {
    return invoke<TauriCommandMap[K]["result"]>(
      command,
      args as Record<string, unknown>
    );
  }
  if (isWebHostRuntime()) {
    return webInvoke(command, args);
  }
  return mockInvoke(command, args);
}

const mockEventListeners = new Map<
  keyof TauriEventPayloadMap,
  Set<(payload: never) => void>
>();

function emitMockEvent<K extends keyof TauriEventPayloadMap>(
  eventName: K,
  payload: TauriEventPayloadMap[K]
): void {
  const listeners = mockEventListeners.get(eventName);
  if (!listeners) return;
  for (const handler of [...listeners]) {
    (handler as (payload: TauriEventPayloadMap[K]) => void)(payload);
  }
}

export async function listenEvent<K extends keyof TauriEventPayloadMap>(
  eventName: K,
  handler: (payload: TauriEventPayloadMap[K]) => void
): Promise<UnlistenFn> {
  if (isTauriRuntime()) {
    return listen<TauriEventPayloadMap[K]>(eventName, (event) => {
      handler(event.payload);
    });
  }
  if (isWebHostRuntime()) {
    return webListenEvent(eventName, handler);
  }
  let listeners = mockEventListeners.get(eventName);
  if (!listeners) {
    listeners = new Set();
    mockEventListeners.set(eventName, listeners);
  }
  const fn = handler as (payload: never) => void;
  listeners.add(fn);
  return () => {
    listeners?.delete(fn);
    if (listeners && listeners.size === 0) {
      mockEventListeners.delete(eventName);
    }
  };
}

// ---------------------------------------------------------------------------
// Lightweight Browser-Preview Fallback (zero overhead inside real Tauri app)
// ---------------------------------------------------------------------------

const nowIso = () => new Date().toISOString();

interface MockTokenUsageEvent {
  id: string;
  sessionId: string;
  rootSessionId: string;
  sessionScope: "project" | "folder" | "subagent";
  projectId: string;
  projectName: string;
  folderId: string | null;
  folderAlias: string | null;
  folderPath: string | null;
  nodeHost: string;
  provider: string | null;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
  durationMs: number | null;
  ttftMs: number | null;
  generationDurationMs: number | null;
  createdAt: string;
  createdAtMs: number;
}

const emptyCounts = (): TokenUsageCounts => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  costUsd: 0,
});

function addCounts(target: TokenUsageCounts, ev: TokenUsageCounts): void {
  target.inputTokens += ev.inputTokens;
  target.outputTokens += ev.outputTokens;
  target.cacheReadTokens += ev.cacheReadTokens;
  target.cacheWriteTokens += ev.cacheWriteTokens;
  target.reasoningTokens += ev.reasoningTokens;
  target.totalTokens += ev.totalTokens;
  target.costUsd += ev.costUsd;
}

function removeMockSessionsCascade(seedIds: Iterable<string>): string[] {
  const removed = new Set<string>();
  for (const id of seedIds) {
    if (id && mockState.sessions.some((s) => s.id === id)) {
      removed.add(id);
    }
  }
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const s of mockState.sessions) {
      if (s.parentSessionId && removed.has(s.parentSessionId) && !removed.has(s.id)) {
        removed.add(s.id);
        expanded = true;
      }
    }
  }
  if (removed.size > 0) {
    mockState.sessions = mockState.sessions.filter((s) => !removed.has(s.id));
    mockState.tasks = mockState.tasks.map((task) => ({
      ...task,
      sessionIds: task.sessionIds.filter((id) => !removed.has(id)),
      mentionedSessionIds: task.mentionedSessionIds.filter((id) => !removed.has(id)),
      updatedSessionIds: task.updatedSessionIds.filter((id) => !removed.has(id)),
    }));
    for (const id of removed) {
      delete mockState.messages[id];
      delete mockState.todos[id];
    }
    mockState.questions = mockState.questions.filter(
      (q) => !removed.has(q.sessionId) && !removed.has(q.rootSessionId)
    );
    mockState.approvals = mockState.approvals.filter(
      (a) => !removed.has(a.sessionId) && !removed.has(a.rootSessionId)
    );
  }
  return [...removed];
}

function effectiveDurationMs(
  generationDurationMs: number | null,
  durationMs: number | null
): number | null {
  if (generationDurationMs != null && generationDurationMs >= 50) {
    return generationDurationMs;
  }
  if (durationMs != null && durationMs > 0) {
    return durationMs;
  }
  return null;
}

function calcSpeed(
  outputTokens: number,
  generationDurationMs: number | null,
  durationMs: number | null
): number | null {
  const dur = effectiveDurationMs(generationDurationMs, durationMs);
  if (outputTokens <= 0 || dur == null) return null;
  return Math.round((outputTokens / (dur / 1000)) * 10) / 10;
}

export function deriveSessionTodosFromMessages(
  messages: readonly ChatMessageView[]
): SessionTodoState {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const calls = messages[i].toolCalls ?? [];
    for (let j = calls.length - 1; j >= 0; j -= 1) {
      const tc = calls[j];
      if (
        tc.toolName === "todo" &&
        tc.status === "done" &&
        tc.details &&
        Array.isArray(tc.details.tasks) &&
        typeof tc.details.nextId === "number"
      ) {
        return {
          nextId: tc.details.nextId,
          tasks: (tc.details.tasks as SessionTodoState["tasks"]).map((t) => ({
            ...t,
          })),
        };
      }
    }
  }
  return { tasks: [], nextId: 1 };
}

const mockNowMs = Date.now();
const hoursAgo = (h: number) => new Date(mockNowMs - h * 3600_000).toISOString();

const mockState: {
  settings: AppSettings;
  webHostStatus: WebHostStatus;
  servers: SshServer[];
  projects: Project[];
  folders: ProjectFolder[];
  tasks: ProjectTask[];
  experiments: ProjectExperiment[];
  experimentsPlugin: PluginInfo;
  memory: Record<string, Record<string, string>>;
  sessions: AgentSessionRecord[];
  messages: Record<string, ChatMessageView[]>;
  todos: Record<string, SessionTodoState>;
  questions: AskUserQuestionRequest[];
  approvals: ApprovalRequest[];
  models: ModelCatalogItem[];
  modelSettings: ModelSettings;
  updateState: UpdateState;
  tokenEvents: MockTokenUsageEvent[];
  managedSkills: Array<
    ManagedSkillItem & {
      content: string;
      supportingContents?: Record<string, string>;
    }
  >;
  globalAgentsContent: string;
  skillExtraPaths: string[];
  memoryPlugin: PluginInfo;
  openViking: PluginInfo;
  mcpServers: McpServerEntryConfig[];
} = {
  managedSkills: [
    {
      id: "~/.marisa/skills/commit/SKILL.md",
      name: "commit",
      description: "Inspect git diff and craft a clean commit.",
      source: "marisa",
      filePath: "~/.marisa/skills/commit/SKILL.md",
      baseDir: "~/.marisa/skills/commit",
      enabled: true,
      disableModelInvocation: false,
      editable: true,
      deletable: true,
      supportingFiles: ["checklist.md"],
      content:
        "---\nname: commit\ndescription: Inspect git diff and craft a clean commit.\n---\n\n# Commit\n\nReview staged and unstaged changes before committing.\n",
      supportingContents: {
        "checklist.md": "# Checklist\n\n- Verify tests pass\n- Keep commit message concise\n",
      },
    },
    {
      id: "~/.claude/skills/readonly-guide/SKILL.md",
      name: "readonly-guide",
      description: "Read-only external skill example.",
      source: "claude",
      filePath: "~/.claude/skills/readonly-guide/SKILL.md",
      baseDir: "~/.claude/skills/readonly-guide",
      enabled: true,
      disableModelInvocation: false,
      editable: false,
      deletable: false,
      supportingFiles: [],
      content:
        "---\nname: readonly-guide\ndescription: Read-only external skill example.\n---\n\nRead-only guide.\n",
      supportingContents: {},
    },
  ],
  globalAgentsContent: "",
  skillExtraPaths: [],
  experiments: [],
  experimentsPlugin: {
    id: "builtin:experiments", name: "Experiments", version: "dev", description: "",
    builtIn: true, enabled: false, skills: false, serverNames: [], error: null,
  },
  memoryPlugin: {
    id: "builtin:memory", name: "Memory", version: "dev", description: "",
    builtIn: true, enabled: true, skills: false, serverNames: [], error: null,
  },
  openViking: {
    id: "builtin:openviking", name: "OpenViking", version: "dev", description: "",
    builtIn: true, enabled: false, skills: false, serverNames: ["openviking"], error: null,
    openViking: { url: "http://127.0.0.1:1933/mcp", hasApiKey: false },
  },
  mcpServers: [
    {
      name: "filesystem",
      transport: "stdio",
      enabled: true,
      exposure: "direct",
      description: "Local workspace filesystem tools",
      timeout: 60,
      protocol: "auto",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
      cwd: null,
      env: {},
    },
  ],
  modelSettings: EMPTY_MODEL_SETTINGS,
  settings: {
    defaultUpstreamProxyMode: "system",
    defaultUpstreamProxyUrl: "http://127.0.0.1:7890",
    proxyNoProxy: "",
    verifySsl: true,
    defaultApprovalMode: "smart",
    smartApprovalModel: "anthropic/claude-haiku-4-5",
    sidecarIdleTimeoutSec: 300,
    autoCheckUpdates: true,
    includePrereleaseUpdates: false,
    themeMode: "dark",
    sidebarProjectMode: "all",
    notifyOnApproval: true,
    notifyOnCompletion: true,
    webSearchProvider: null,
    webHostEnabled: false,
    webHostListenAddr: "127.0.0.1",
    webHostPort: 14200,
  },
  webHostStatus: {
    enabled: false,
    running: false,
    listenAddr: "127.0.0.1",
    port: 14200,
    boundAddr: null,
    urls: [],
    hasPassword: false,
    connectedClients: 0,
    lastError: null,
  },
  servers: [
    {
      id: "srv-gpu-1",
      name: "gpu-a100-lab",
      host: "10.24.0.88",
      port: 22,
      username: "researcher",
      authMethod: "key",
      privateKeyPath: "~/.ssh/id_ed25519",
      hasStoredSecret: true,
      os: "linux",
      arch: "x86_64",
      notes: "内网无外网 8xA100 训练机，CUDA 12.4，conda 位于 /data/miniconda3",
      proxyEnabled: true,
      proxyBashEnabled: true,
      upstreamProxyMode: "system",
      upstreamProxyUrl: null,
      defaultApprovalMode: "smart",
      status: "disconnected",
      deployedAgentVersion: "0.1.0",
      lastError: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    },
  ],
  projects: [
    {
      id: "proj-demo",
      name: "Marisa Preview Workspace",
      description: "浏览器预览模式下的示例项目（在 Tauri 桌面端中自动连接真实后端）",
      defaultModel: "anthropic/claude-sonnet-4-5",
      defaultApprovalMode: "smart",
      createdAt: nowIso(),
      updatedAt: nowIso(),
    },
  ],
  folders: [
    {
      id: "fld-local",
      projectId: "proj-demo",
      alias: "web-client",
      locationType: "local",
      sshServerId: null,
      path: "/Users/demo/workspace/web-client",
      description: "本地前端仓库",
      createdAt: nowIso(),
      updatedAt: nowIso(),
    },
    {
      id: "fld-remote",
      projectId: "proj-demo",
      alias: "gpu-trainer",
      locationType: "ssh",
      sshServerId: "srv-gpu-1",
      path: "/data/projects/trainer",
      description: "内网 GPU 服务器训练代码目录",
      createdAt: nowIso(),
      updatedAt: nowIso(),
    },
  ],
  tasks: [
    {
      id: "task-1",
      key: "TASK-1",
      projectId: "proj-demo",
      parentTaskId: null,
      title: "联调推理接口与前端流式展示",
      description: "对齐 `gpu-trainer` 导出的推理响应结构，并同步更新 `web-client` 解析器。",
      status: "in_progress",
      priority: "high",
      blockedBy: [],
      folderIds: ["fld-local", "fld-remote"],
      sessionIds: [],
      mentionedSessionIds: [],
      updatedSessionIds: [],
      notes: [
        {
          id: "note-1",
          taskId: "task-1",
          author: "agent",
          sessionId: null,
          content: "已确认需要保持 SSE chunk 协议向后兼容。",
          createdAt: nowIso(),
        },
      ],
      createdAt: nowIso(),
      updatedAt: nowIso(),
    },
  ],
  memory: {
    "proj-demo": {
      "MEMORY.md":
        "# Project Memory\n\n- `web-client`: 本地 React 前端。\n- `gpu-trainer`: 运行在无外网内网机器 `gpu-a100-lab`，需经 SSH 反向代理访问 pip 与 LLM。\n",
    },
  },
  sessions: [],
  messages: {},
  todos: {},
  questions: [],
  approvals: [],
  models: [
    {
      provider: "anthropic",
      id: "claude-sonnet-4-5",
      fullId: "anthropic/claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      hasAuth: true,
      contextWindow: 200_000,
    },
    {
      provider: "openai",
      id: "gpt-5",
      fullId: "openai/gpt-5",
      name: "GPT-5",
      hasAuth: true,
      contextWindow: 400_000,
    },
  ],
  updateState: {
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
  },
  tokenEvents: [
    {
      id: "mock-ev-1",
      sessionId: "sess-demo-1",
      rootSessionId: "sess-demo-1",
      sessionScope: "folder",
      projectId: "proj-demo",
      projectName: "Marisa Preview Workspace",
      folderId: "fld-local",
      folderAlias: "web-client",
      folderPath: "/Users/demo/workspace/web-client",
      nodeHost: "local",
      provider: "anthropic",
      model: "anthropic/claude-sonnet-4-5",
      inputTokens: 12400,
      outputTokens: 1860,
      cacheReadTokens: 28500,
      cacheWriteTokens: 4200,
      reasoningTokens: 420,
      totalTokens: 46960,
      costUsd: 0.0842,
      durationMs: 26800,
      ttftMs: 920,
      generationDurationMs: 25880,
      createdAt: hoursAgo(2),
      createdAtMs: mockNowMs - 2 * 3600_000,
    },
    {
      id: "mock-ev-2",
      sessionId: "sess-demo-2",
      rootSessionId: "sess-demo-2",
      sessionScope: "folder",
      projectId: "proj-demo",
      projectName: "Marisa Preview Workspace",
      folderId: "fld-remote",
      folderAlias: "gpu-trainer",
      folderPath: "/data/projects/trainer",
      nodeHost: "srv-gpu-1",
      provider: "openai",
      model: "openai/gpt-5",
      inputTokens: 18200,
      outputTokens: 3120,
      cacheReadTokens: 14000,
      cacheWriteTokens: 0,
      reasoningTokens: 1180,
      totalTokens: 35320,
      costUsd: 0.0715,
      durationMs: 38200,
      ttftMs: 1350,
      generationDurationMs: 36850,
      createdAt: hoursAgo(26),
      createdAtMs: mockNowMs - 26 * 3600_000,
    },
    {
      id: "mock-ev-3",
      sessionId: "sess-demo-coord",
      rootSessionId: "sess-demo-coord",
      sessionScope: "project",
      projectId: "proj-demo",
      projectName: "Marisa Preview Workspace",
      folderId: null,
      folderAlias: null,
      folderPath: null,
      nodeHost: "local",
      provider: "anthropic",
      model: "anthropic/claude-sonnet-4-5",
      inputTokens: 6400,
      outputTokens: 980,
      cacheReadTokens: 9600,
      cacheWriteTokens: 1800,
      reasoningTokens: 240,
      totalTokens: 18780,
      costUsd: 0.0391,
      durationMs: 15200,
      ttftMs: 780,
      generationDurationMs: 14420,
      createdAt: hoursAgo(52),
      createdAtMs: mockNowMs - 52 * 3600_000,
    },
  ],
};

const experimentCounters = new Map<string, number>();
let taskCounter = 2;
let folderCounter = 1;

function completeMockDirectory({
  serverId,
  pathInput,
  limit,
}: TauriCommandMap["complete_ssh_directory"]["args"]): SshPathCompletionResult {
  const input = pathInput ?? "";
  const requestedLimit = limit ?? 50;
  if (!Number.isInteger(requestedLimit) || requestedLimit < 0 || requestedLimit > 0xffff_ffff) {
    throw new Error("Expected an unsigned 32-bit directory completion limit");
  }
  if (input.includes("\0")) throw new Error("SSH directory path contains a NUL character");
  const server = mockState.servers.find((entry) => entry.id === serverId);
  if (!server) throw new Error("servers record not found");
  const home = server.username === "root" ? "/root" : `/home/${server.username}`;
  const directories = new Map<string, string[]>([
    ["/", ["data", "home", "opt", "root", "tmp", "var"]],
    ["/home", home === "/root" ? [] : [server.username]],
    ["/root", []],
    ["/data", ["datasets", "miniconda3", "models", "projects"]],
    ["/data/datasets", ["documents", "images"]],
    ["/data/datasets/documents", []],
    ["/data/datasets/images", []],
    ["/data/miniconda3", []],
    ["/data/models", []],
    ["/data/projects", ["inference", "trainer", "trainer-benchmarks", "Trainer-archive"]],
    ["/data/projects/inference", ["configs", "src", "README.md"]],
    ["/data/projects/inference/configs", []],
    ["/data/projects/inference/src", []],
    ["/data/projects/trainer", [".git", "configs", "src", "pyproject.toml"]],
    ["/data/projects/trainer/.git", []],
    ["/data/projects/trainer/configs", []],
    ["/data/projects/trainer/src", []],
    ["/data/projects/trainer-benchmarks", []],
    ["/data/projects/Trainer-archive", []],
    ["/opt", ["cuda", "tools"]],
    ["/opt/cuda", []],
    ["/opt/tools", []],
    ["/tmp", []],
    ["/var", []],
    [home, [".cache", ".config", ".ssh", "datasets", "latest-training", "models", "projects", "README.md"]],
    [`${home}/.cache`, []],
    [`${home}/.config`, []],
    [`${home}/.ssh`, []],
    [`${home}/projects`, ["marisa", "notebooks"]],
    [`${home}/projects/marisa`, []],
    [`${home}/projects/notebooks`, []],
  ]);
  const symlinks = new Map([
    [`${home}/datasets`, "/data/datasets"],
    [`${home}/latest-training`, "/data/projects/trainer"],
    [`${home}/models`, "/data/models"],
  ]);
  let normalizedInput = home;
  let searchDir = home;
  let prefix = "";
  if (input.trim() && input !== "~") {
    normalizedInput = (input.startsWith("/") ? input : `${home}/${input.replace(/^~\//, "")}`)
      .replace(/\/{2,}/g, "/");
    const split = normalizedInput.lastIndexOf("/");
    searchDir = normalizedInput.slice(0, split) || "/";
    prefix = normalizedInput.slice(split + 1);
  }
  const parts: string[] = [];
  for (const part of searchDir.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
    const target = symlinks.get(`/${parts.join("/")}`);
    if (target) parts.splice(0, parts.length, ...target.slice(1).split("/"));
    if (!directories.has(`/${parts.join("/")}`)) {
      throw new Error(`Could not list SSH directory ${searchDir}`);
    }
  }
  const listedDir = `/${parts.join("/")}`;
  const foldedPrefix = prefix.toLowerCase();
  const candidates = directories.get(listedDir)!.flatMap((name) => {
    if ((!prefix.startsWith(".") && name.startsWith(".")) || !name.toLowerCase().startsWith(foldedPrefix)) {
      return [];
    }
    const resolvedPath = `${listedDir.replace(/\/$/, "")}/${name}`;
    const target = symlinks.get(resolvedPath);
    if (!directories.has(target ?? resolvedPath)) return [];
    return [{ name, path: `${searchDir.replace(/\/$/, "")}/${name}`, isSymlink: target !== undefined }];
  });
  const compare = (a: string, b: string) => (a < b ? -1 : Number(a > b));
  candidates.sort((a, b) =>
    Number(b.name.startsWith(prefix)) - Number(a.name.startsWith(prefix)) ||
    compare(a.name.toLowerCase(), b.name.toLowerCase()) || compare(a.name, b.name));
  const count = Math.min(200, Math.max(1, requestedLimit));
  return {
    serverId,
    resolvedHome: home,
    searchDir,
    prefix,
    normalizedInput,
    entries: candidates.slice(0, count),
    truncated: candidates.length > count,
  };
}

function isAbsoluteMockFolder(path: string, windows: boolean): boolean {
  if (!windows) return path.startsWith("/");
  if (/^(?:\\\\\?\\)?[a-z]:/i.test(path)) return /^(?:\\\\\?\\)?[a-z]:[\\/]/i.test(path);
  return /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(path);
}

function trimMockFolderSeparators(path: string, windows: boolean): string {
  const trimmed = path.replace(windows ? /[\\/]+$/ : /\/+$/, "");
  if ((!trimmed && path) || (isAbsoluteMockFolder(path, windows) && !isAbsoluteMockFolder(trimmed, windows))) {
    return path.slice(0, trimmed.length + 1);
  }
  return trimmed;
}

function checkedMockFolder(folder: ProjectFolder, previous?: ProjectFolder): ProjectFolder {
  const local = folder.locationType === "local";
  if (!local && folder.locationType !== "ssh") throw new Error("Invalid folder location type");
  if (typeof folder.alias !== "string" || !folder.alias.trim()) throw new Error("Folder alias cannot be empty");
  if (typeof folder.path !== "string") throw new Error("Expected an absolute folder path");
  if (typeof folder.description !== "string") throw new Error("Expected a folder description string");
  const isWindows = typeof navigator !== "undefined" && navigator.platform.startsWith("Win");
  const windows = local && isWindows;
  const alias = folder.alias !== previous?.alias ? folder.alias.trim() : folder.alias;
  const path = folder.path !== previous?.path
    ? trimMockFolderSeparators(folder.path, windows)
    : folder.path;
  if (!path.trim() || !isAbsoluteMockFolder(path, windows) || path.includes("\0")) {
    throw new Error("Expected an absolute folder path");
  }
  if (local && folder.sshServerId !== null) throw new Error("Local folders cannot reference an SSH server");
  if (!local && folder.sshServerId === null) throw new Error("SSH folders require an SSH server");
  if (previous) {
    const previousPath = trimMockFolderSeparators(previous.path, isWindows && previous.locationType === "local");
    const locationChanged = folder.locationType !== previous.locationType ||
      trimMockFolderSeparators(path, windows) !== previousPath || folder.sshServerId !== previous.sshServerId;
    if (locationChanged && mockState.sessions.some((session) => session.folderId === folder.id)) {
      throw new Error("Cannot change folder location or path while it has bound sessions");
    }
  }
  if (!local && !mockState.servers.some((server) => server.id === folder.sshServerId)) {
    throw new Error("SSH server not found");
  }
  if (alias !== previous?.alias && mockState.folders.some((entry) =>
    entry.id !== previous?.id && entry.projectId === folder.projectId && entry.alias.trim() === alias)) {
    throw new Error("A folder with this alias already exists in the project");
  }
  return { ...folder, alias, path };
}

const MOCK_MCP_NAME_RE = /^[A-Za-z0-9_-]{1,128}$/;

function mockRevisionHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + ((i & 0xff) << 8);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

function mockHttpOrigin(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("无效的 HTTP URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("HTTP URL 必须使用 http 或 https");
  }
  return parsed.origin;
}

function buildMockMcpOverview(): McpSettingsOverview {
  const servers = [...mockState.mcpServers].sort((x, y) =>
    x.name.localeCompare(y.name)
  );
  const mcpServersObj: Record<string, unknown> = {};
  for (const s of servers) {
    mcpServersObj[s.name] =
      s.transport === "http"
        ? {
            url: s.url,
            ...(s.headers && Object.keys(s.headers).length > 0
              ? { headers: s.headers }
              : {}),
            enabled: s.enabled,
            exposure: s.exposure,
            ...(s.description ? { description: s.description } : {}),
            ...(s.timeout != null ? { timeout: s.timeout } : {}),
            ...(s.protocol && s.protocol !== "auto" ? { protocol: s.protocol } : {}),
          }
        : {
            command: s.command,
            ...(s.args && s.args.length > 0 ? { args: s.args } : {}),
            ...(s.cwd ? { cwd: s.cwd } : {}),
            ...(s.env && Object.keys(s.env).length > 0 ? { env: s.env } : {}),
            enabled: s.enabled,
            exposure: s.exposure,
            ...(s.description ? { description: s.description } : {}),
            ...(s.timeout != null ? { timeout: s.timeout } : {}),
            ...(s.protocol && s.protocol !== "auto" ? { protocol: s.protocol } : {}),
          };
  }
  const rawJson = JSON.stringify({ mcpServers: mcpServersObj }, null, 2) + "\n";
  return {
    configPath: "~/.pi/agent/mcp.json",
    exists: true,
    revision: mockRevisionHash(rawJson),
    servers,
    errors: [],
    rawJson,
  };
}

function validateMockMcpFormInput(
  input: SaveMcpServerInput,
  existingServers: McpServerEntryConfig[]
): McpServerEntryConfig {
  if (!MOCK_MCP_NAME_RE.test(input.name)) {
    throw new Error("服务器名只允许 1 至 128 个字母、数字、下划线或连字符");
  }
  const previous = input.originalName
    ? existingServers.find((s) => s.name === input.originalName)
    : undefined;
  if (input.originalName && !previous) {
    throw new Error("原服务器不存在");
  }
  const targetNs = input.name.replace(/-/g, "_");
  for (const other of existingServers) {
    if (other.name === input.originalName) continue;
    if (other.name.replace(/-/g, "_") === targetNs) {
      throw new Error("服务器名称或命名空间已存在");
    }
  }
  if (
    input.timeout != null &&
    (!Number.isFinite(input.timeout) || input.timeout < 1 || input.timeout > 3600)
  ) {
    throw new Error("超时必须在 1 至 3600 秒之间");
  }
  if (input.transport === "stdio") {
    if (
      (input.url && input.url.trim().length > 0) ||
      (input.headers && Object.keys(input.headers).length > 0)
    ) {
      throw new Error("stdio 配置不能包含 HTTP 字段");
    }
    const command = input.command?.trim() ?? "";
    if (!command || command.includes("\0")) {
      throw new Error("无效的 command");
    }
    return {
      name: input.name,
      transport: "stdio",
      enabled: input.enabled,
      exposure: input.exposure,
      description: input.description ?? null,
      timeout: input.timeout ?? null,
      protocol: input.protocol ?? "auto",
      command,
      args: input.args ?? [],
      cwd: input.cwd ?? null,
      env: input.env ?? {},
      url: null,
      headers: {},
    };
  }
  if (
    (input.command && input.command.trim().length > 0) ||
    (input.args && input.args.length > 0) ||
    (input.cwd && input.cwd.trim().length > 0) ||
    (input.env && Object.keys(input.env).length > 0)
  ) {
    throw new Error("HTTP 配置不能包含 stdio 字段");
  }
  const url = input.url?.trim() ?? "";
  if (!url) throw new Error("缺少 url");
  const nextOrigin = mockHttpOrigin(url);
  const headers = input.headers ?? {};
  if (previous && previous.transport === "http" && previous.url) {
    const prevOrigin = mockHttpOrigin(previous.url);
    const prevEntries = Object.entries(previous.headers ?? {});
    if (prevOrigin !== nextOrigin && prevEntries.length > 0 && !input.allowCrossOriginHeaders) {
      const carriesInherited = Object.entries(headers).some(([k, v]) =>
        prevEntries.some(
          ([pk, pv]) => pk.toLowerCase() === k.toLowerCase() && pv.trim() === v.trim()
        )
      );
      if (carriesInherited) {
        throw new Error("目标地址源已变更，不能自动发送原请求头，请清除请求头或明确确认沿用");
      }
    }
  }
  return {
    name: input.name,
    transport: "http",
    enabled: input.enabled,
    exposure: input.exposure,
    description: input.description ?? null,
    timeout: input.timeout ?? null,
    protocol: input.protocol ?? "auto",
    command: null,
    args: [],
    cwd: null,
    env: {},
    url,
    headers,
    hasOAuth: previous?.url === url ? previous.hasOAuth : false,
    authProvider: previous?.url === url ? previous.authProvider : null,
    toolExposureCount: previous?.url === url ? previous.toolExposureCount : 0,
  };
}

function parseMockMcpJsonEntry(name: string, raw: unknown): McpServerEntryConfig {
  if (!MOCK_MCP_NAME_RE.test(name)) {
    throw new Error(`${name}: 服务器名无效`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${name}: 服务器配置必须是对象`);
  }
  const obj = raw as Record<string, unknown>;
  const typ = typeof obj.type === "string" ? obj.type : undefined;
  if (typ === "sse") {
    throw new Error(`${name}: 不支持旧版 SSE 传输，请使用流式 HTTP URL`);
  }
  const hasStdioFields = ["command", "args", "cwd", "env"].some((k) => k in obj);
  const hasHttpFields = ["url", "headers", "oauth", "auth"].some((k) => k in obj);
  let transport: "stdio" | "http";
  if (typ === "http" || typ === "streamable-http") {
    transport = "http";
  } else if (typ === "stdio") {
    transport = "stdio";
  } else if (typ !== undefined) {
    throw new Error(`${name}: 不支持的 MCP 传输类型`);
  } else if ("url" in obj && "command" in obj) {
    throw new Error(`${name}: 不能同时配置 command 和 url`);
  } else if ("url" in obj) {
    transport = "http";
  } else {
    transport = "stdio";
  }
  if (transport === "stdio" && hasHttpFields) {
    throw new Error(`${name}: stdio 配置不能包含 HTTP 字段`);
  }
  if (transport === "http" && hasStdioFields) {
    throw new Error(`${name}: HTTP 配置不能包含 stdio 字段`);
  }
  const timeout =
    obj.timeout === undefined
      ? null
      : typeof obj.timeout === "number" && Number.isFinite(obj.timeout) && obj.timeout >= 1 && obj.timeout <= 3600
      ? obj.timeout
      : (() => {
          throw new Error(`${name}: 超时必须在 1 至 3600 秒之间`);
        })();
  const exposure =
    obj.exposure === undefined
      ? "codemode"
      : obj.exposure === "direct" ||
        obj.exposure === "deferred" ||
        obj.exposure === "codemode" ||
        obj.exposure === "hidden"
      ? obj.exposure
      : (() => {
          throw new Error(`${name}: 无效的 exposure`);
        })();
  if (transport === "http") {
    if (typeof obj.url !== "string" || !obj.url.trim()) {
      throw new Error(`${name}: 缺少 url`);
    }
    mockHttpOrigin(obj.url);
    return {
      name,
      transport: "http",
      enabled: obj.enabled !== false,
      exposure,
      description: typeof obj.description === "string" ? obj.description : null,
      timeout,
      protocol: obj.protocol === "2026-07-28" ? "2026-07-28" : "auto",
      command: null,
      args: [],
      cwd: null,
      env: {},
      url: obj.url,
      headers:
        obj.headers && typeof obj.headers === "object" && !Array.isArray(obj.headers)
          ? (obj.headers as Record<string, string>)
          : {},
      hasOAuth: "oauth" in obj,
      authProvider:
        obj.auth && typeof obj.auth === "object" && typeof (obj.auth as Record<string, unknown>).provider === "string"
          ? String((obj.auth as Record<string, unknown>).provider)
          : null,
    };
  }
  if (typeof obj.command !== "string" || !obj.command.trim()) {
    throw new Error(`${name}: 缺少 command`);
  }
  return {
    name,
    transport: "stdio",
    enabled: obj.enabled !== false,
    exposure,
    description: typeof obj.description === "string" ? obj.description : null,
    timeout,
    protocol: obj.protocol === "2026-07-28" ? "2026-07-28" : "auto",
    command: obj.command.trim(),
    args: Array.isArray(obj.args) ? obj.args.map(String) : [],
    cwd: typeof obj.cwd === "string" ? obj.cwd : null,
    env:
      obj.env && typeof obj.env === "object" && !Array.isArray(obj.env)
        ? (obj.env as Record<string, string>)
        : {},
    url: null,
    headers: {},
  };
}

async function mockInvoke<K extends keyof TauriCommandMap>(
  command: K,
  args: TauriCommandMap[K]["args"]
): Promise<TauriCommandMap[K]["result"]> {
  const a = args as Record<string, unknown>;
  switch (command) {
    case "get_settings":
      return { ...mockState.settings } as TauriCommandMap[K]["result"];
    case "update_settings": {
      mockState.settings = {
        ...mockState.settings,
        ...(a.settings as Partial<AppSettings>),
      };
      return { ...mockState.settings } as TauriCommandMap[K]["result"];
    }
    case "get_web_host_status":
      return {
        ...mockState.webHostStatus,
        urls: [...mockState.webHostStatus.urls],
      } as TauriCommandMap[K]["result"];
    case "save_web_host_config": {
      const input = a.input as UpdateWebHostConfigInput;
      const addr = input.listenAddr.trim() || "127.0.0.1";
      const normalized = addr.toLowerCase() === "localhost" ? "127.0.0.1" : addr;
      const port = Number(input.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("无效端口");
      }
      const hasPassword =
        input.password === undefined
          ? mockState.webHostStatus.hasPassword
          : input.password.length > 0;
      const isIpv6 = normalized.includes(":");
      const boundAddr = input.enabled
        ? isIpv6
          ? `[${normalized}]:${port}`
          : `${normalized}:${port}`
        : null;
      const urls = input.enabled
        ? normalized === "0.0.0.0"
          ? [`http://127.0.0.1:${port}`]
          : normalized === "::"
            ? [`http://[::1]:${port}`]
            : [`http://${boundAddr}`]
        : [];
      mockState.settings = {
        ...mockState.settings,
        webHostEnabled: input.enabled,
        webHostListenAddr: normalized,
        webHostPort: port,
      };
      mockState.webHostStatus = {
        enabled: input.enabled,
        running: input.enabled,
        listenAddr: normalized,
        port,
        boundAddr,
        urls,
        hasPassword,
        connectedClients: input.enabled ? mockState.webHostStatus.connectedClients : 0,
        lastError: null,
      };
      emitMockEvent(TAURI_EVENTS.WEB_HOST_STATUS, {
        ...mockState.webHostStatus,
        urls: [...mockState.webHostStatus.urls],
      });
      return {
        ...mockState.webHostStatus,
        urls: [...mockState.webHostStatus.urls],
      } as TauriCommandMap[K]["result"];
    }
    case "get_pending_notification_click":
      return null as TauriCommandMap[K]["result"];
    case "ack_notification_click":
      return true as TauriCommandMap[K]["result"];
    case "get_model_settings":
      return mockState.modelSettings as TauriCommandMap[K]["result"];
    case "save_model_settings": {
      const input = a.input as SaveModelSettingsInput;
      const old = new Map(mockState.modelSettings.customProviders.map(provider => [provider.id, provider]));
      const proxy = input.proxy ?? mockState.modelSettings.proxy;
      const url = proxy.mode === "custom" ? (proxy.url ?? "").trim() : null;
      if (proxy.mode === "custom" && (!url || !URL.canParse(url) || new URL(url).protocol !== "http:")) {
        throw new Error("请输入有效的 HTTP 代理 URL");
      }
      mockState.modelSettings = {
        proxy: { mode: proxy.mode, url },
        builtinProviders: input.builtinProviders,
        customProviders: input.customProviders.map(({ apiKey, requestHeaders, ...provider }) => {
          const baseUrl = new URL(provider.baseUrl.trim()).href.replace(/\/+$/, "");
          const previous = old.get(provider.id);
          const sameBase = previous?.baseUrl === baseUrl;
          return {
            ...provider, baseUrl,
            hasApiKey: apiKey === undefined ? sameBase && !!previous?.hasApiKey : !!apiKey.trim(),
            requestHeaderNames: requestHeaders?.map(({ name }) => name.trim().toLowerCase()).sort()
              ?? (sameBase ? previous.requestHeaderNames : []),
          };
        }),
      };
      return mockState.modelSettings as TauriCommandMap[K]["result"];
    }
    case "discover_provider_models": {
      const input = a.input as DiscoverModelsInput;
      if (!input.baseUrl.trim()) throw new Error("请输入 API Base URL");
      return [{
        id: "preview/model", name: "Preview Model", enabled: false, contextWindow: 32_768, maxTokens: 4096,
        modalities: ["text"], thinkingLevels: ["off"], defaultThinkingLevel: "off",
      }] as TauriCommandMap[K]["result"];
    }
    case "list_models":
      return [...mockState.models] as TauriCommandMap[K]["result"];
    case "codex_login":
    case "open_subscription_terminal":
      throw new Error("请在 Marisa 桌面端登录");
    case "list_servers":
      return [...mockState.servers] as TauriCommandMap[K]["result"];
    case "create_server": {
      const input = a.input as Record<string, unknown>;
      const srv: SshServer = {
        id: `srv-${Date.now()}`,
        name: String(input.name ?? "ssh-server"),
        host: String(input.host ?? "127.0.0.1"),
        port: Number(input.port ?? 22),
        username: String(input.username ?? "root"),
        authMethod: (input.authMethod as SshServer["authMethod"]) ?? "key",
        privateKeyPath: (input.privateKeyPath as string | null) ?? null,
        hasStoredSecret: Boolean(input.secret),
        os: null,
        arch: null,
        notes: String(input.notes ?? ""),
        proxyEnabled: Boolean(input.proxyEnabled ?? true),
        proxyBashEnabled: Boolean(input.proxyBashEnabled ?? false),
        upstreamProxyMode:
          (input.upstreamProxyMode as SshServer["upstreamProxyMode"]) ?? "system",
        upstreamProxyUrl: (input.upstreamProxyUrl as string | null) ?? null,
        defaultApprovalMode:
          (input.defaultApprovalMode as SshServer["defaultApprovalMode"]) ?? "smart",
        status: "disconnected",
        deployedAgentVersion: null,
        lastError: null,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      mockState.servers.push(srv);
      return srv as TauriCommandMap[K]["result"];
    }
    case "update_server": {
      const id = String(a.id);
      const input = a.input as Partial<SshServer> & { secret?: string };
      const idx = mockState.servers.findIndex((s) => s.id === id);
      if (idx < 0) throw new Error("Server not found");
      mockState.servers[idx] = {
        ...mockState.servers[idx],
        ...input,
        hasStoredSecret: input.secret ? true : mockState.servers[idx].hasStoredSecret,
        updatedAt: nowIso(),
      };
      return mockState.servers[idx] as TauriCommandMap[K]["result"];
    }
    case "delete_server": {
      const id = String(a.id);
      mockState.servers = mockState.servers.filter((s) => s.id !== id);
      return true as TauriCommandMap[K]["result"];
    }
    case "connect_server":
    case "deploy_server_agent": {
      const id = String(a.id);
      const srv = mockState.servers.find((s) => s.id === id);
      if (!srv) throw new Error("Server not found");
      srv.status = "connected";
      srv.deployedAgentVersion = "0.1.0";
      srv.os = srv.os ?? "linux";
      srv.arch = srv.arch ?? "x86_64";
      return { ...srv } as TauriCommandMap[K]["result"];
    }
    case "disconnect_server": {
      const id = String(a.id);
      const srv = mockState.servers.find((s) => s.id === id);
      if (!srv) throw new Error("Server not found");
      srv.status = "disconnected";
      return { ...srv } as TauriCommandMap[K]["result"];
    }
    case "discover_ssh_config_hosts": {
      const mockCandidates = [
        {
          alias: "gpu-a100-lab",
          host: "10.24.0.88",
          port: 22,
          username: "researcher",
          usernameInferred: false,
          authMethod: "key" as const,
          privateKeyPath: "~/.ssh/id_ed25519",
          identityFiles: ["~/.ssh/id_ed25519"],
          sourceFile: "~/.ssh/config",
          proxyJump: null,
          proxyCommand: null,
          warnings: [],
        },
        {
          alias: "staging-api",
          host: "10.24.1.42",
          port: 2222,
          username: "deploy",
          usernameInferred: false,
          authMethod: "key" as const,
          privateKeyPath: "~/.ssh/id_staging",
          identityFiles: ["~/.ssh/id_staging"],
          sourceFile: "~/.ssh/config",
          proxyJump: null,
          proxyCommand: null,
          warnings: [],
        },
        {
          alias: "internal-db-jump",
          host: "10.24.9.10",
          port: 22,
          username: "ubuntu",
          usernameInferred: true,
          authMethod: "key" as const,
          privateKeyPath: null,
          identityFiles: [],
          sourceFile: "~/.ssh/config.d/internal.conf",
          proxyJump: "bastion.corp",
          proxyCommand: null,
          warnings: [
            "配置了 ProxyJump (bastion.corp)，当前内置 SSH 客户端暂不支持跳板机直连",
          ],
        },
      ];
      const hosts = mockCandidates.map((c) => {
        const byName = mockState.servers.find((s) => s.name.trim() === c.alias);
        const byEndpoint = mockState.servers.find(
          (s) =>
            s.host.trim().toLowerCase() === c.host.toLowerCase() &&
            s.port === c.port &&
            s.username.trim() === c.username
        );
        return {
          ...c,
          existingServerIdByName: byName?.id ?? null,
          existingServerNameByEndpoint: byEndpoint?.name ?? null,
        };
      });
      const result: SshConfigDiscoveryResult = {
        configPath: "~/.ssh/config",
        exists: true,
        hosts,
        warnings: [],
      };
      return result as TauriCommandMap[K]["result"];
    }
    case "import_ssh_config_hosts": {
      const inputs = Array.isArray(a.inputs) ? (a.inputs as unknown[]) : [];
      const strategy: SshImportConflictStrategy =
        (a.conflictStrategy as SshImportConflictStrategy | undefined) ?? "skip";
      const overwritePolicy = Boolean(a.overwritePolicy);
      const result: ImportSshServersResult = {
        created: [],
        updated: [],
        skipped: [],
        errors: [],
      };
      const approvalRank: Record<SshServer["defaultApprovalMode"], number> = {
        auto: 0,
        smart: 1,
        ask: 2,
      };
      const validAuthMethods = new Set<SshServer["authMethod"]>(["key", "password"]);
      const validProxyModes = new Set<SshServer["upstreamProxyMode"]>([
        "direct",
        "system",
        "custom",
      ]);
      const validApprovalModes = new Set<SshServer["defaultApprovalMode"]>([
        "auto",
        "smart",
        "ask",
      ]);
      const isValidHttpProxy = (url: string | null | undefined): boolean => {
        if (!url || !url.trim()) return false;
        try {
          const parsed = new URL(url.trim());
          return parsed.protocol === "http:" && Boolean(parsed.hostname);
        } catch {
          return false;
        }
      };
      let counter = 0;
      for (const entry of inputs) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          result.errors.push({ name: "", reason: "配置行必须为对象" });
          continue;
        }
        const raw = entry as Record<string, unknown>;
        const name = typeof raw.name === "string" ? raw.name.trim() : "";
        const host = typeof raw.host === "string" ? raw.host.trim() : "";
        const username = typeof raw.username === "string" ? raw.username.trim() : "";
        const port = raw.port;
        const authMethod = raw.authMethod;
        if (
          !name ||
          !host ||
          !username ||
          typeof port !== "number" ||
          !Number.isInteger(port) ||
          port < 1 ||
          port > 65535 ||
          typeof authMethod !== "string" ||
          !validAuthMethods.has(authMethod as SshServer["authMethod"])
        ) {
          result.errors.push({ name, reason: "配置字段无效" });
          continue;
        }
        if (
          raw.privateKeyPath !== undefined &&
          raw.privateKeyPath !== null &&
          typeof raw.privateKeyPath !== "string"
        ) {
          result.errors.push({ name, reason: "私钥路径格式无效" });
          continue;
        }

        const typedAuth = authMethod as SshServer["authMethod"];
        const matchingIndices = mockState.servers
          .map((s, idx) => (s.name.trim() === name ? idx : -1))
          .filter((idx) => idx >= 0);
        const stripIgnoredPolicy =
          strategy === "overwrite" && matchingIndices.length > 0 && !overwritePolicy;

        if (!stripIgnoredPolicy) {
          if (
            raw.upstreamProxyMode !== undefined &&
            (typeof raw.upstreamProxyMode !== "string" ||
              !validProxyModes.has(
                raw.upstreamProxyMode as SshServer["upstreamProxyMode"]
              ))
          ) {
            result.errors.push({ name, reason: "上游代理策略无效" });
            continue;
          }
          if (
            raw.defaultApprovalMode !== undefined &&
            (typeof raw.defaultApprovalMode !== "string" ||
              !validApprovalModes.has(
                raw.defaultApprovalMode as SshServer["defaultApprovalMode"]
              ))
          ) {
            result.errors.push({ name, reason: "默认审批模式无效" });
            continue;
          }
          if (
            raw.upstreamProxyUrl !== undefined &&
            raw.upstreamProxyUrl !== null &&
            typeof raw.upstreamProxyUrl !== "string"
          ) {
            result.errors.push({ name, reason: "上游代理 URL 格式无效" });
            continue;
          }
        }

        if (matchingIndices.length > 0) {
          if (strategy === "skip") {
            result.skipped.push(name);
            continue;
          }
          if (strategy === "overwrite") {
            if (matchingIndices.length > 1) {
              result.errors.push({
                name,
                reason: `存在多台名为 ${name} 的服务器，无法自动覆盖`,
              });
              continue;
            }
            const existingIdx = matchingIndices[0];
            const prev = mockState.servers[existingIdx];
            const nextKeyPath =
              "privateKeyPath" in raw
                ? ((raw.privateKeyPath as string | null) ?? null)
                : prev.privateKeyPath;

            const nextProxyEnabled =
              overwritePolicy && typeof raw.proxyEnabled === "boolean"
                ? raw.proxyEnabled
                : prev.proxyEnabled;
            const nextProxyBash =
              overwritePolicy && typeof raw.proxyBashEnabled === "boolean"
                ? raw.proxyBashEnabled
                : prev.proxyBashEnabled;
            const modeExplicitlyProvided =
              overwritePolicy && raw.upstreamProxyMode !== undefined;
            const nextProxyMode = modeExplicitlyProvided
              ? (raw.upstreamProxyMode as SshServer["upstreamProxyMode"])
              : prev.upstreamProxyMode;
            const urlExplicitlyProvided =
              overwritePolicy && "upstreamProxyUrl" in raw;
            const nextProxyUrl = !overwritePolicy
              ? prev.upstreamProxyUrl
              : modeExplicitlyProvided && nextProxyMode !== "custom"
              ? null
              : urlExplicitlyProvided
              ? typeof raw.upstreamProxyUrl === "string"
                ? raw.upstreamProxyUrl.trim() || null
                : null
              : prev.upstreamProxyUrl;

            if (
              nextProxyEnabled &&
              nextProxyMode === "custom" &&
              !isValidHttpProxy(nextProxyUrl)
            ) {
              result.errors.push({ name, reason: "自定义上游代理 URL 无效（需为 http://）" });
              continue;
            }

            const authContextUnchanged =
              prev.authMethod === typedAuth &&
              prev.host.trim().toLowerCase() === host.toLowerCase() &&
              prev.port === port &&
              prev.username.trim() === username &&
              (typedAuth !== "key" || prev.privateKeyPath === nextKeyPath);
            const hasNewSecret =
              typeof raw.secret === "string" && raw.secret.trim().length > 0;
            const nextHasStoredSecret = hasNewSecret
              ? true
              : raw.secret === null
              ? false
              : authContextUnchanged
              ? prev.hasStoredSecret
              : false;
            const nextApproval =
              overwritePolicy && raw.defaultApprovalMode !== undefined
                ? (raw.defaultApprovalMode as SshServer["defaultApprovalMode"])
                : prev.defaultApprovalMode;

            const invalidated =
              nextHasStoredSecret !== prev.hasStoredSecret ||
              hasNewSecret ||
              approvalRank[nextApproval] > approvalRank[prev.defaultApprovalMode] ||
              prev.host !== host ||
              prev.port !== port ||
              prev.username !== username ||
              prev.authMethod !== typedAuth ||
              prev.privateKeyPath !== nextKeyPath ||
              prev.proxyEnabled !== nextProxyEnabled ||
              prev.proxyBashEnabled !== nextProxyBash ||
              prev.upstreamProxyMode !== nextProxyMode ||
              prev.upstreamProxyUrl !== nextProxyUrl;
            const disconnectLiveNode = invalidated && prev.status === "connected";
            const next: SshServer = {
              ...prev,
              name,
              host,
              port,
              username,
              authMethod: typedAuth,
              privateKeyPath: nextKeyPath,
              hasStoredSecret: nextHasStoredSecret,
              notes:
                typeof raw.notes === "string" && raw.notes.trim()
                  ? raw.notes
                  : prev.notes,
              proxyEnabled: nextProxyEnabled,
              proxyBashEnabled: nextProxyBash,
              upstreamProxyMode: nextProxyMode,
              upstreamProxyUrl: nextProxyUrl,
              defaultApprovalMode: nextApproval,
              status: disconnectLiveNode ? "disconnected" : prev.status,
              lastError: disconnectLiveNode ? null : prev.lastError,
              updatedAt: nowIso(),
            };
            mockState.servers[existingIdx] = next;
            result.updated.push({ ...next });
            continue;
          }
        }
        const usedNames = new Set(mockState.servers.map((s) => s.name.trim()));
        let finalName = name;
        if (usedNames.has(finalName)) {
          let suffix = 2;
          while (usedNames.has(`${name} (${suffix})`)) suffix++;
          finalName = `${name} (${suffix})`;
        }
        const proxyEnabled =
          typeof raw.proxyEnabled === "boolean" ? raw.proxyEnabled : true;
        const explicitProxyMode = raw.upstreamProxyMode !== undefined;
        const upstreamProxyMode =
          (raw.upstreamProxyMode as SshServer["upstreamProxyMode"] | undefined) ??
          mockState.settings.defaultUpstreamProxyMode;
        const upstreamProxyUrl =
          explicitProxyMode && upstreamProxyMode !== "custom"
            ? null
            : "upstreamProxyUrl" in raw
            ? typeof raw.upstreamProxyUrl === "string"
              ? raw.upstreamProxyUrl.trim() || null
              : null
            : mockState.settings.defaultUpstreamProxyUrl;
        if (
          proxyEnabled &&
          upstreamProxyMode === "custom" &&
          !isValidHttpProxy(upstreamProxyUrl)
        ) {
          result.errors.push({
            name,
            reason: "自定义上游代理 URL 无效（需为 http://）",
          });
          continue;
        }
        const srv: SshServer = {
          id: `srv-${Date.now()}-${++counter}`,
          name: finalName,
          host,
          port,
          username,
          authMethod: typedAuth,
          privateKeyPath: (raw.privateKeyPath as string | null | undefined) ?? null,
          hasStoredSecret:
            typeof raw.secret === "string" && raw.secret.trim().length > 0,
          os: null,
          arch: null,
          notes: typeof raw.notes === "string" ? raw.notes : "",
          proxyEnabled,
          proxyBashEnabled:
            typeof raw.proxyBashEnabled === "boolean" ? raw.proxyBashEnabled : false,
          upstreamProxyMode,
          upstreamProxyUrl,
          defaultApprovalMode:
            (raw.defaultApprovalMode as SshServer["defaultApprovalMode"] | undefined) ??
            mockState.settings.defaultApprovalMode,
          status: "disconnected",
          deployedAgentVersion: null,
          lastError: null,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        };
        mockState.servers.push(srv);
        result.created.push({ ...srv });
      }
      return result as TauriCommandMap[K]["result"];
    }
    case "list_projects":
      return [...mockState.projects] as TauriCommandMap[K]["result"];
    case "create_project": {
      const input = a.input as Record<string, unknown>;
      const proj: Project = {
        id: `proj-${Date.now()}`,
        systemPrompt: String(input.systemPrompt ?? ""),
        name: String(input.name ?? "Untitled"),
        description: String(input.description ?? ""),
        defaultModel: (input.defaultModel as string | null) ?? null,
        defaultApprovalMode:
          (input.defaultApprovalMode as Project["defaultApprovalMode"]) ?? "smart",
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      mockState.projects.push(proj);
      if (mockState.memoryPlugin.enabled) mockState.memory[proj.id] = { "MEMORY.md": `# ${proj.name} Memory\n` };
      return proj as TauriCommandMap[K]["result"];
    }
    case "update_project": {
      const id = String(a.id);
      const idx = mockState.projects.findIndex((p) => p.id === id);
      if (idx < 0) throw new Error("Project not found");
      mockState.projects[idx] = {
        ...mockState.projects[idx],
        ...(a.input as Partial<Project>),
        updatedAt: nowIso(),
      };
      return mockState.projects[idx] as TauriCommandMap[K]["result"];
    }
    case "delete_project": {
      const id = String(a.id);
      const existed = mockState.projects.some((p) => p.id === id);
      const deletedSessionIds = removeMockSessionsCascade(
        mockState.sessions.filter((s) => s.projectId === id).map((s) => s.id)
      );
      mockState.folders = mockState.folders.filter((f) => f.projectId !== id);
      mockState.tasks = mockState.tasks.filter((t) => t.projectId !== id);
      mockState.experiments = mockState.experiments.filter(e => e.projectId !== id);
      experimentCounters.delete(id);
      mockState.projects = mockState.projects.filter((p) => p.id !== id);
      return {
        deleted: existed,
        deletedSessionIds,
      } as TauriCommandMap[K]["result"];
    }
    case "complete_ssh_directory":
      return completeMockDirectory(args as TauriCommandMap["complete_ssh_directory"]["args"]) as TauriCommandMap[K]["result"];
    case "list_folders": {
      const projectId = String(a.projectId);
      return mockState.folders.filter(
        (f) => f.projectId === projectId
      ) as TauriCommandMap[K]["result"];
    }
    case "add_folder": {
      const input = a.input as ProjectFolderInput;
      if (!mockState.projects.some((project) => project.id === input.projectId)) {
        throw new Error("Project not found");
      }
      const folder = checkedMockFolder({
        ...input,
        id: `fld-${folderCounter++}`,
        sshServerId: input.sshServerId ?? null,
        description: input.description ?? "",
        createdAt: nowIso(),
        updatedAt: nowIso(),
      });
      mockState.folders.push(folder);
      return folder as TauriCommandMap[K]["result"];
    }
    case "update_folder": {
      const id = String(a.id);
      const idx = mockState.folders.findIndex((folder) => folder.id === id);
      if (idx < 0) throw new Error("Folder not found");
      const input = a.input as TauriCommandMap["update_folder"]["args"]["input"];
      for (const key of Object.keys(input)) {
        if (!["alias", "description", "locationType", "path", "sshServerId"].includes(key)) {
          throw new Error(`unknown or immutable field ${key}`);
        }
      }
      const previous = mockState.folders[idx];
      const folder = checkedMockFolder({
        ...previous,
        ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)),
        sshServerId: input.sshServerId === undefined
          ? (input.locationType === "local" ? null : previous.sshServerId)
          : input.sshServerId,
        updatedAt: nowIso(),
      }, previous);
      mockState.folders[idx] = folder;
      return folder as TauriCommandMap[K]["result"];
    }
    case "remove_folder": {
      const id = String(a.id);
      const existed = mockState.folders.some((f) => f.id === id);
      const deletedSessionIds = removeMockSessionsCascade(
        mockState.sessions.filter((s) => s.folderId === id).map((s) => s.id)
      );
      mockState.folders = mockState.folders.filter((f) => f.id !== id);
      return {
        deleted: existed,
        deletedSessionIds,
      } as TauriCommandMap[K]["result"];
    }
    case "list_experiments":
    case "create_experiment":
    case "update_experiment":
    case "delete_experiment": {
      const input = a.input as TauriCommandMap["create_experiment"]["args"]["input"] | undefined;
      const projectId = input?.projectId ?? String(a.projectId);
      const enabled = mockState.experimentsPlugin.enabled;
      const rows = mockState.experiments.filter(e => e.projectId === projectId);
      if (command === "list_experiments") return (enabled ? rows : null) as TauriCommandMap[K]["result"];
      if (!enabled) throw new Error("Experiments 插件未启用");
      if (!mockState.projects.some(p => p.id === projectId)) throw new Error("项目不存在");
      const find = (id: string) => rows.find(e => e.id === id || e.key === id);
      const current = find(String(a.experimentIdOrKey));
      if (!current && command === "delete_experiment") return false as TauriCommandMap[K]["result"];
      if (!input && !current) throw new Error("实验不存在");
      const notify = () => emitMockEvent(TAURI_EVENTS.STATE_CHANGED, { scope: "experiments", projectId });
      if (command === "delete_experiment" && current) {
        mockState.experiments = mockState.experiments.filter(e => e.id !== current.id)
          .map(e => e.parentId === current.id ? { ...e, parentId: current.parentId, updatedAt: nowIso() } : e);
        notify();
        return true as TauriCommandMap[K]["result"];
      }
      const seq = (experimentCounters.get(projectId) ?? 0) + 1;
      const next: ProjectExperiment = {
        ...(current ?? {
          id: crypto.randomUUID(), key: `EXP-${seq}`, projectId, name: "", parentId: null,
          status: "planned", machine: "", swanLabUrl: "", conclusion: "", metrics: {}, createdAt: nowIso(),
        }),
        ...(input ?? a.patch as TauriCommandMap["update_experiment"]["args"]["patch"]),
        updatedAt: nowIso(),
      };
      next.name = next.name.trim();
      if (!next.name) throw new Error("请输入实验名称");
      if (next.swanLabUrl && !/^https?:\/\//i.test(new URL(next.swanLabUrl).href)) throw new Error("无效的 SwanLab 链接");
      if (next.parentId !== null) {
        const parent = find(next.parentId);
        if (!parent) throw new Error("父实验不存在");
        next.parentId = parent.id;
        for (let node: ProjectExperiment | undefined = parent; node; node = node.parentId ? find(node.parentId) : undefined) {
          if (node.id === next.id) throw new Error("实验关系不能成环");
        }
      }
      if (current) {
        mockState.experiments = mockState.experiments.map(e => e.id === current.id ? next : e);
      } else {
        experimentCounters.set(projectId, seq);
        mockState.experiments.push(next);
      }
      notify();
      return next as TauriCommandMap[K]["result"];
    }
    case "list_tasks": {
      const projectId = String(a.projectId);
      return mockState.tasks.filter(
        (t) => t.projectId === projectId
      ) as TauriCommandMap[K]["result"];
    }
    case "create_task": {
      const input = a.input as Record<string, unknown>;
      const task: ProjectTask = {
        id: `task-${Date.now()}`,
        key: `TASK-${taskCounter++}`,
        projectId: String(input.projectId),
        parentTaskId: (input.parentTaskId as string | null) ?? null,
        title: String(input.title),
        description: String(input.description ?? ""),
        status: (input.status as ProjectTask["status"]) ?? "todo",
        priority: (input.priority as ProjectTask["priority"]) ?? "medium",
        blockedBy: (input.blockedBy as string[]) ?? [],
        folderIds: (input.folderIds as string[]) ?? [],
        sessionIds: [],
        mentionedSessionIds: [],
        updatedSessionIds: [],
        notes: [],
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      mockState.tasks.push(task);
      return task as TauriCommandMap[K]["result"];
    }
    case "update_task": {
      const taskId = String(a.taskId);
      const patch = a.patch as Record<string, unknown>;
      const idx = mockState.tasks.findIndex((t) => t.id === taskId);
      if (idx < 0) throw new Error("Task not found");
      const current = mockState.tasks[idx];
      const nextNotes = [...current.notes];
      if (patch.appendNote) {
        const note = patch.appendNote as {
          author: "user" | "agent";
          sessionId?: string | null;
          content: string;
        };
        nextNotes.push({
          id: `note-${Date.now()}`,
          taskId,
          author: note.author,
          sessionId: note.sessionId ?? null,
          content: note.content,
          createdAt: nowIso(),
        });
      }
      mockState.tasks[idx] = {
        ...current,
        title: (patch.title as string) ?? current.title,
        description: (patch.description as string) ?? current.description,
        status: (patch.status as ProjectTask["status"]) ?? current.status,
        priority: (patch.priority as ProjectTask["priority"]) ?? current.priority,
        blockedBy: (patch.blockedBy as string[]) ?? current.blockedBy,
        folderIds: (patch.folderIds as string[]) ?? current.folderIds,
        notes: nextNotes,
        updatedAt: nowIso(),
      };
      return mockState.tasks[idx] as TauriCommandMap[K]["result"];
    }
    case "delete_task": {
      const taskId = String(a.taskId);
      mockState.tasks = mockState.tasks.filter(
        (t) => t.id !== taskId && t.parentTaskId !== taskId
      );
      return true as TauriCommandMap[K]["result"];
    }
    case "search_sessions": {
      const { query, projectId, offset = 0 } = (args as TauriCommandMap["search_sessions"]["args"]).input;
      const matches = (s: string) => s.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
      const hits = mockState.sessions
        .filter((s) => !projectId || s.projectId === projectId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .flatMap(({ id, projectId, title, updatedAt }) => {
          const message = matches(title)
            ? undefined
            : [...(mockState.messages[id] ?? [])].reverse().find((m) => matches(m.content));
          if (!message && !matches(title)) return [];
          return [
            {
              sessionId: id,
              projectId,
              title,
              updatedAt,
              snippet: message?.content ?? title,
              messageId: message?.id,
            },
          ];
        });
      return hits.slice(offset, offset + 50) as TauriCommandMap[K]["result"];
    }
    case "scoped_memory": {
      if (!mockState.memoryPlugin.enabled) throw new Error("Memory 插件未启用");
      const p = (args as TauriCommandMap["scoped_memory"]["args"]).input;
      const key = p.serverId ? "server/" + p.serverId : p.projectId;
      const memory = (mockState.memory[key] ??= {});
      const path = p.path ?? "";
      if (p.action === "search") {
        const query = p.query?.trim().toLocaleLowerCase() ?? "";
        const hits = Object.entries(memory).flatMap(([path, content]) => {
          const result = path.toLocaleLowerCase().includes(query) ? [{ path, line: 0, snippet: "" }] : [];
          if (query)
            content.split("\n").forEach((snippet, n) => {
              if (snippet.toLocaleLowerCase().includes(query))
                result.push({ path, line: n + 1, snippet });
            });
          return result;
        });
        return { hits: hits.slice(0, 200) } as TauriCommandMap[K]["result"];
      }
      const content = memory[path] ?? null;
      if (p.action === "read") return { content } as TauriCommandMap[K]["result"];
      if (p.expected !== content) throw new Error("记忆文件已变更");
      if (p.action === "delete") delete memory[path];
      else memory[path] = p.content ?? "";
      return { deleted: p.action === "delete" } as TauriCommandMap[K]["result"];
    }
    case "write_activity":
      return [] as TauriCommandMap[K]["result"];
    case "manage_roles":
    case "im_channels":
    case "manage_schedules":
    case "background_jobs":
    case "watch_writes":
    case "manage_artifacts":
    case "save_text_file":
    case "git_operation": {
      const { action, enabled } = a.input as { action?: string; enabled?: boolean };
      if (command === "manage_artifacts" && action === "list") {
        return { items: [] } as TauriCommandMap[K]["result"];
      }
      if (command === "git_operation" && action === "inspect") {
        return { branches: ["main"], remotes: [], worktrees: [] } as TauriCommandMap[K]["result"];
      }
      if (action === "list" || (command === "watch_writes" && enabled === undefined)) {
        return [] as TauriCommandMap[K]["result"];
      }
      throw new Error("请使用桌面应用或 Web Host");
    }
    case "list_memory_files": {
      if (!mockState.memoryPlugin.enabled) return null as TauriCommandMap[K]["result"];
      const projectId = String(a.projectId);
      const dir = (mockState.memory[projectId] ??= { "MEMORY.md": "# Memory\n" });
      const entries: MemoryFileEntry[] = Object.entries(dir).map(([path, content]) => ({
        path,
        sizeBytes: new TextEncoder().encode(content).length,
        updatedAt: nowIso(),
      }));
      return entries as TauriCommandMap[K]["result"];
    }
    case "read_memory_file": {
      if (!mockState.memoryPlugin.enabled) throw new Error("Memory 插件未启用");
      const projectId = String(a.projectId);
      const path = String(a.path);
      return (mockState.memory[projectId]?.[path] ?? "") as TauriCommandMap[K]["result"];
    }
    case "write_memory_file": {
      if (!mockState.memoryPlugin.enabled) throw new Error("Memory 插件未启用");
      const projectId = String(a.projectId);
      const path = String(a.path);
      const content = String(a.content);
      mockState.memory[projectId] = mockState.memory[projectId] ?? {};
      mockState.memory[projectId][path] = content;
      const entry: MemoryFileEntry = {
        path,
        sizeBytes: new TextEncoder().encode(content).length,
        updatedAt: nowIso(),
      };
      return entry as TauriCommandMap[K]["result"];
    }
    case "delete_memory_file": {
      if (!mockState.memoryPlugin.enabled) throw new Error("Memory 插件未启用");
      const projectId = String(a.projectId);
      const path = String(a.path);
      if (mockState.memory[projectId]) {
        delete mockState.memory[projectId][path];
      }
      return true as TauriCommandMap[K]["result"];
    }
    case "list_sessions": {
      const projectId = String(a.projectId);
      return mockState.sessions.filter(
        (s) => s.projectId === projectId
      ) as TauriCommandMap[K]["result"];
    }
    case "create_session": {
      const input = a.input as Record<string, unknown>;
      const folder = input.folderId
        ? mockState.folders.find((f) => f.id === input.folderId)
        : null;
      const explicitTitle =
        typeof input.title === "string" && input.title.trim()
          ? input.title.trim()
          : null;
      const rec: AgentSessionRecord = {
        id: `sess-${Date.now()}`,
        projectId: String(input.projectId),
        scope: (input.scope as AgentSessionRecord["scope"]) ?? "project",
        folderId: (input.folderId as string | null) ?? null,
        parentSessionId: null,
        linkedTaskId: (input.linkedTaskId as string | null) ?? null,
        title: explicitTitle ?? "新会话",
        titleSource: explicitTitle ? "user" : "default",
        model: (input.model as string | null) ?? "anthropic/claude-sonnet-4-5",
        thinkingLevel: (input.thinkingLevel as string | null) ?? "medium",
        approvalMode: (input.approvalMode as AgentSessionRecord["approvalMode"]) ?? "smart",
        status: "idle",
        nodeHost:
          folder && folder.locationType === "ssh" && folder.sshServerId
            ? folder.sshServerId
            : "local",
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      mockState.sessions.unshift(rec);
      mockState.messages[rec.id] = [];
      return rec as TauriCommandMap[K]["result"];
    }
    case "fork_session": {
      const input = a.input as ForkSessionInput;
      const source = mockState.sessions.find((s) => s.id === input.sourceSessionId);
      if (!source) throw new Error("Source session not found");
      const targetMessageId = input.messageId.trim();
      if (!targetMessageId) {
        throw new Error("Fork target message ID is required");
      }
      const sourceMessages = mockState.messages[source.id] ?? [];
      const targetIdx = sourceMessages.findIndex(
        (m) => (m.entryId ?? m.id) === targetMessageId || m.id === targetMessageId
      );
      if (targetIdx < 0) throw new Error("Target message not found");
      const targetMessage = sourceMessages[targetIdx];
      if (targetMessage.role !== "assistant") {
        throw new Error("Can only fork from an assistant message");
      }
      if (targetMessage.toolCalls?.some((tc) => tc.status === "running")) {
        throw new Error("Cannot fork while tool calls are still running");
      }
      const folder = source.folderId
        ? mockState.folders.find((f) => f.id === source.folderId)
        : null;
      const host =
        folder && folder.locationType === "ssh" && folder.sshServerId
          ? folder.sshServerId
          : "local";
      const rank: Record<AgentSessionRecord["approvalMode"], number> = {
        auto: 0,
        smart: 1,
        ask: 2,
      };
      const stricter = (
        x: AgentSessionRecord["approvalMode"],
        y: AgentSessionRecord["approvalMode"]
      ) => (rank[x] >= rank[y] ? x : y);
      const hostFloor: AgentSessionRecord["approvalMode"] =
        host === "local"
          ? "auto"
          : mockState.servers.find((srv) => srv.id === host)?.defaultApprovalMode ??
            "auto";

      let nextScope: AgentSessionRecord["scope"] = source.scope;
      let nextModel = source.model;
      let nextThinking = source.thinkingLevel;
      let requestedApproval: AgentSessionRecord["approvalMode"] =
        source.requestedApprovalMode ?? source.approvalMode;

      if (source.scope === "subagent") {
        if (!folder) {
          throw new Error("Subagent fork requires a folder");
        }
        nextScope = "folder";
        requestedApproval = source.approvalMode;
      } else if (source.sessionKind === "side_chat") {
        const parent = source.parentSessionId
          ? mockState.sessions.find((s) => s.id === source.parentSessionId)
          : null;
        if (!parent) {
          throw new Error("Side Chat requires a parent session");
        }
        if (nextModel == null) nextModel = parent.model;
        if (nextThinking == null) nextThinking = parent.thinkingLevel;
        requestedApproval = parent.requestedApprovalMode ?? parent.approvalMode;
      }
      const effectiveApproval = stricter(requestedApproval, hostFloor);
      const linkedTaskId =
        source.linkedTaskId &&
        mockState.tasks.some(
          (t) => t.id === source.linkedTaskId && t.projectId === source.projectId
        )
          ? source.linkedTaskId
          : null;

      const existingTitles = new Set(
        mockState.sessions
          .filter((s) => s.projectId === source.projectId)
          .map((s) => s.title)
      );
      const explicitTitle = input.title?.replace(/\s+/g, " ").trim();
      let title = explicitTitle ?? "";
      let titleSource: AgentSessionRecord["titleSource"] = explicitTitle
        ? "user"
        : "auto";
      if (!title) {
        const base =
          source.title.replace(/\s+\(Fork(?:\s+\d+)?\)$/, "").trim() || "新会话";
        let candidate = `${base} (Fork)`;
        let seq = 2;
        while (existingTitles.has(candidate)) {
          candidate = `${base} (Fork ${seq})`;
          seq += 1;
        }
        title = candidate;
      }
      const now = nowIso();
      const rec: AgentSessionRecord = {
        ...source,
        id: `sess-fork-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        scope: nextScope,
        linkedTaskId,
        sessionKind: "standard",
        parentSessionId: null,
        model: nextModel,
        thinkingLevel: nextThinking,
        approvalMode: effectiveApproval,
        requestedApprovalMode: requestedApproval,
        nodeHost: host,
        title,
        titleSource,
        status: "idle",
        createdAt: now,
        updatedAt: now,
      };
      delete rec.archivedAt;
      delete rec.archiveRevision;
      const truncatedMessages = sourceMessages
        .slice(0, targetIdx + 1)
        .map((m) => ({
          ...m,
          toolCalls: m.toolCalls?.map((tc) => ({
            ...tc,
            args: { ...tc.args },
            details: tc.details ? structuredClone(tc.details) : tc.details,
          })),
          usage: m.usage ? { ...m.usage } : m.usage,
        }));
      mockState.sessions.unshift(rec);
      mockState.messages[rec.id] = truncatedMessages;

      // Derive Todo state strictly from the truncated history (never copy later mutations).
      mockState.todos[rec.id] = deriveSessionTodosFromMessages(truncatedMessages);
      return rec as TauriCommandMap[K]["result"];
    }
    case "create_side_chat": {
      const input = a.input as CreateSideChatInput;
      const parent = mockState.sessions.find((s) => s.id === input.parentSessionId);
      if (!parent) throw new Error("Parent session not found");
      if (parent.scope === "subagent" || parent.sessionKind === "side_chat") {
        throw new Error("Side chat requires a standard main session");
      }
      const rec: AgentSessionRecord = {
        id: `side-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        projectId: parent.projectId,
        scope: parent.scope,
        folderId: parent.folderId,
        parentSessionId: parent.id,
        linkedTaskId: parent.linkedTaskId,
        role: parent.role,
        sessionKind: "side_chat",
        title: input.title?.trim() || "Side Chat",
        model: input.model !== undefined ? input.model : null,
        thinkingLevel:
          input.thinkingLevel !== undefined ? input.thinkingLevel : null,
        approvalMode: parent.approvalMode,
        status: "idle",
        nodeHost: parent.nodeHost,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      mockState.sessions.unshift(rec);
      mockState.messages[rec.id] = [];
      return rec as TauriCommandMap[K]["result"];
    }
    case "promote_side_chat": {
      const sessionId = String(a.sessionId);
      const s = mockState.sessions.find((x) => x.id === sessionId);
      if (!s) throw new Error("Session not found");
      if (s.sessionKind !== "side_chat") {
        throw new Error("Session is not a side chat");
      }
      if (isSessionActiveStatus(s.status)) throw new Error("Side Chat is busy");
      const parent = mockState.sessions.find((x) => x.id === s.parentSessionId);
      if (!parent) throw new Error("Parent session not found");
      s.model ??= parent.model;
      s.thinkingLevel ??= parent.thinkingLevel;
      s.requestedApprovalMode = s.approvalMode;
      s.status = "idle";
      s.sessionKind = "standard";
      s.parentSessionId = null;
      delete s.archivedAt;
      delete s.archiveRevision;
      if (typeof a.title === "string" && a.title.trim()) {
        s.title = a.title.trim();
        s.titleSource = "user";
      }
      s.updatedAt = nowIso();
      return { ...s } as TauriCommandMap[K]["result"];
    }
    case "set_session_archived": {
      const sessionId = String(a.sessionId);
      const archived = Boolean(a.archived);
      const s = mockState.sessions.find((x) => x.id === sessionId);
      if (!s) throw new Error("Session not found");
      if (!isStandardSession(s)) {
        throw new Error("仅支持归档普通会话");
      }
      if (archived) {
        const projectSessions = mockState.sessions.filter(
          (x) => x.projectId === s.projectId
        );
        if (
          hasActiveWorkInSessionTree(
            s.id,
            projectSessions,
            mockState.approvals,
            mockState.questions
          )
        ) {
          throw new Error("会话正在运行，请先停止后再归档");
        }
        if (isArchivedSession(s)) {
          return { ...s } as TauriCommandMap[K]["result"];
        }
        const ts = nowIso();
        s.archivedAt = ts;
        s.archiveRevision = (s.archiveRevision ?? 0) + 1;
        s.updatedAt = ts;
        return { ...s } as TauriCommandMap[K]["result"];
      }
      if (!isArchivedSession(s)) {
        return { ...s } as TauriCommandMap[K]["result"];
      }
      delete s.archivedAt;
      s.archiveRevision = (s.archiveRevision ?? 0) + 1;
      s.updatedAt = nowIso();
      return { ...s } as TauriCommandMap[K]["result"];
    }
    case "delete_session": {
      const sessionId = String(a.sessionId);
      const target = mockState.sessions.find((x) => x.id === sessionId);
      if (target) {
        if (
          a.expectedSessionKind !== undefined &&
          (target.sessionKind ?? "standard") !== a.expectedSessionKind
        ) {
          throw new Error("Session role changed; reload before deleting");
        }
        if (
          a.expectedParentSessionId !== undefined &&
          (target.parentSessionId ?? null) !== (a.expectedParentSessionId ?? null)
        ) {
          throw new Error("Session role changed; reload before deleting");
        }
      }
      const deletedSessionIds = removeMockSessionsCascade([sessionId]);
      return {
        deleted: deletedSessionIds.length > 0,
        deletedSessionIds,
      } as TauriCommandMap[K]["result"];
    }
    case "get_session_messages": {
      const sessionId = String(a.sessionId);
      return [...(mockState.messages[sessionId] ?? [])] as TauriCommandMap[K]["result"];
    }
    case "compact_session":
    case "send_session_prompt": {
      const sessionId = String(a.sessionId);
      const text = String(a.text);
      const behavior = a.streamingBehavior;
      if (
        behavior !== undefined &&
        behavior !== null &&
        behavior !== "steer" &&
        behavior !== "followUp"
      ) {
        throw new Error("invalid streaming behavior");
      }
      const session = mockState.sessions.find((s) => s.id === sessionId);
      if (session) {
        const effectiveKind = session.sessionKind ?? "standard";
        if (
          a.expectedSessionKind !== undefined &&
          effectiveKind !== a.expectedSessionKind
        ) {
          throw new Error("Session role changed; reload before sending");
        }
        if (
          a.expectedParentSessionId !== undefined &&
          session.parentSessionId !== a.expectedParentSessionId
        ) {
          throw new Error("Session parent changed; reload before sending");
        }
      }
      if (command === "compact_session") {
        if (!session) throw new Error("Session not found");
        if (session.scope === "subagent") throw new Error("子 Agent 不支持手动压缩");
        if (isSessionActiveStatus(session.status)) throw new Error("会话运行中，暂时无法压缩");
        emitMockEvent(TAURI_EVENTS.SESSION_STREAM, {
          sessionId,
          rootSessionId: session.parentSessionId ?? sessionId,
          timestamp: nowIso(),
          payload: {
            kind: "status_changed",
            status: "idle",
            outcome: "completed",
            detail: "当前上下文无需压缩",
          },
        });
        return true as TauriCommandMap[K]["result"];
      }
      const mockRefs = Array.isArray(a.references)
        ? (a.references as PromptReference[])
        : [];
      for (const ref of mockRefs) {
        if (ref.kind !== "experiment") continue;
        if (!mockState.experimentsPlugin.enabled) throw new Error("Experiments 插件未启用");
        if (!mockState.experiments.some(e => e.projectId === session?.projectId && e.id === ref.experimentId)) {
          throw new Error("找不到实验");
        }
      }
      const mockSkill =
        a.skill && typeof a.skill === "object"
          ? (a.skill as PromptSkillInvocation)
          : null;
      const parts: string[] = [];
      let remainingText = text;
      if (mockSkill?.name) {
        const prefixRegex = new RegExp(
          `^\\s*/(?:skill:)?${mockSkill.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[ \\t]+|\\r?\\n|$)`
        );
        remainingText = remainingText.replace(prefixRegex, "");
        parts.push(
          `<skill name="${mockSkill.name}" location="~/.pi/agent/skills/${mockSkill.name}/SKILL.md">\nReferences are relative to ~/.pi/agent/skills/${mockSkill.name}.\n\nMock skill instructions.\n</skill>`
        );
      }
      if (mockRefs.length > 0) {
        const refsJson = JSON.stringify({ refs: mockRefs }).replace(/>/g, "\\u003e");
        parts.push(
          `<marisa_context>\n<!--marisa_refs:${refsJson}-->\n</marisa_context>`
        );
      }
      if (remainingText.trim()) {
        parts.push(remainingText.trim());
      }
      const images = Array.isArray(a.images) ? (a.images as ChatMessageView["images"]) : undefined;
      if (parts.length === 0 && !images?.length) {
        throw new Error("prompt is empty");
      }
      if (session) {
        const ownerId = findOwningStandardSessionId(
          session.id,
          mockState.sessions
        );
        const owner = ownerId
          ? mockState.sessions.find((x) => x.id === ownerId)
          : null;
        if (owner && isArchivedSession(owner)) {
          delete owner.archivedAt;
          owner.archiveRevision = (owner.archiveRevision ?? 0) + 1;
          owner.updatedAt = nowIso();
        }
      }
      const project = session
        ? mockState.projects.find((p) => p.id === session.projectId)
        : null;
      const folder = session?.folderId
        ? mockState.folders.find((f) => f.id === session.folderId)
        : null;
      const list = mockState.messages[sessionId] ?? [];
      list.push({
        id: `msg-${Date.now()}-${list.length}-u`,
        role: "user",
        content: parts.join("\n\n") || text,
        ...(images?.length ? { images } : {}),
        timestamp: nowIso(),
      });
      const inputTokens = Math.max(120, text.length * 4 + list.length * 180);
      const outputTokens = 148;
      const cacheReadTokens = list.length > 1 ? 640 : 0;
      const durationMs = 2450;
      const ttftMs = 420;
      const generationDurationMs = 2030;
      const model = session?.model ?? "anthropic/claude-sonnet-4-5";
      const provider = model.includes("/") ? model.split("/")[0] : null;
      const usage: MessageTokenUsage = {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
        reasoningTokens: 32,
        totalTokens: inputTokens + outputTokens + cacheReadTokens,
        costUsd: Number(((inputTokens * 3 + outputTokens * 15) / 1_000_000).toFixed(5)),
        provider,
        model,
        durationMs,
        ttftMs,
        generationDurationMs,
        outputTokensPerSec: calcSpeed(outputTokens, generationDurationMs, durationMs),
      };
      const ts = nowIso();
      const msgId = `msg-${Date.now()}-${list.length}-a`;
      list.push({
        id: msgId,
        role: "assistant",
        content:
          "当前运行在浏览器预览模式。请在 Tauri 桌面端 (`pnpm dev:tauri`) 中运行以连接真实本地 Pi Sidecar 与 SSH 远端 Agent。",
        usage,
        timestamp: ts,
      });
      mockState.messages[sessionId] = list;
      if (session) {
        const mentions = new Set(mockRefs.flatMap((ref) => ref.kind === "task" ? [ref.taskId] : []));
        for (const [index, task] of mockState.tasks.entries()) {
          if (task.projectId !== session.projectId || !mentions.has(task.id) ||
              task.mentionedSessionIds.includes(sessionId)) continue;
          const next = {
            ...task,
            sessionIds: [...new Set([...task.sessionIds, sessionId])],
            mentionedSessionIds: [...task.mentionedSessionIds, sessionId],
          };
          mockState.tasks[index] = next;
          emitMockEvent(TAURI_EVENTS.TASK_UPDATED, { projectId: task.projectId, task: next });
        }
        mockState.tokenEvents.push({
          id: `${sessionId}:${msgId}`,
          sessionId,
          rootSessionId: session.parentSessionId ?? sessionId,
          sessionScope: session.scope,
          projectId: session.projectId,
          projectName: project?.name ?? session.projectId,
          folderId: session.folderId,
          folderAlias: folder?.alias ?? null,
          folderPath: folder?.path ?? null,
          nodeHost: session.nodeHost,
          provider,
          model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          reasoningTokens: usage.reasoningTokens,
          totalTokens: usage.totalTokens,
          costUsd: usage.costUsd,
          durationMs,
          ttftMs,
          generationDurationMs,
          createdAt: ts,
          createdAtMs: Date.now(),
        });
      }
      return true as TauriCommandMap[K]["result"];
    }
    case "abort_session":
      return true as TauriCommandMap[K]["result"];
    case "rename_session": {
      const sessionId = String(a.sessionId);
      const nextTitle = String(a.title ?? "").replace(/\s+/g, " ").trim();
      if (!nextTitle) throw new Error("会话名称不能为空");
      const s = mockState.sessions.find((x) => x.id === sessionId);
      if (!s) throw new Error("Session not found");
      s.title = Array.from(nextTitle).slice(0, 120).join("");
      s.titleSource = "user";
      s.updatedAt = nowIso();
      return { ...s } as TauriCommandMap[K]["result"];
    }
    case "recap_session_title": {
      const sessionId = String(a.sessionId);
      const s = mockState.sessions.find((x) => x.id === sessionId);
      if (!s) throw new Error("Session not found");
      const msgs = mockState.messages[sessionId] ?? [];
      const firstUser = msgs.find((m) => m.role === "user" && m.content.trim());
      if (!firstUser) {
        throw new Error("当前会话还没有对话内容，无法重新命名");
      }
      const hint = typeof a.hint === "string" ? a.hint.trim() : "";
      const basis = (hint || firstUser.content).replace(/\s+/g, " ").trim();
      const chars = Array.from(basis);
      s.title = chars.length > 24 ? chars.slice(0, 24).join("") : basis;
      s.titleSource = "auto";
      s.updatedAt = nowIso();
      return { ...s } as TauriCommandMap[K]["result"];
    }
    case "update_session_config": {
      const sessionId = String(a.sessionId);
      const s = mockState.sessions.find((x) => x.id === sessionId);
      if (!s) throw new Error("Session not found");
      if (a.model !== undefined) s.model = a.model as string | null;
      if (a.thinkingLevel !== undefined) s.thinkingLevel = a.thinkingLevel as string | null;
      if (a.approvalMode !== undefined) {
        const rank: Record<AgentSessionRecord["approvalMode"], number> = {
          auto: 0,
          smart: 1,
          ask: 2,
        };
        const stricter = (
          x: AgentSessionRecord["approvalMode"],
          y: AgentSessionRecord["approvalMode"]
        ) => (rank[x] >= rank[y] ? x : y);
        const hostFloor = (nodeHost: string): AgentSessionRecord["approvalMode"] => {
          if (nodeHost === "local") return "auto";
          return (
            mockState.servers.find((srv) => srv.id === nodeHost)?.defaultApprovalMode ??
            "auto"
          );
        };
        const effective = (
          target: AgentSessionRecord,
          requested: AgentSessionRecord["approvalMode"]
        ): AgentSessionRecord["approvalMode"] => {
          let mode = stricter(requested, hostFloor(target.nodeHost));
          let pid = target.parentSessionId;
          const seen = new Set<string>([target.id]);
          while (pid && !seen.has(pid)) {
            seen.add(pid);
            const parent = mockState.sessions.find((x) => x.id === pid);
            if (!parent) break;
            mode = stricter(mode, stricter(parent.approvalMode, hostFloor(parent.nodeHost)));
            pid = parent.parentSessionId;
          }
          return mode;
        };
        const rootOf = (target: AgentSessionRecord): string => {
          let curr: AgentSessionRecord | undefined = target;
          const seen = new Set<string>([target.id]);
          while (curr?.parentSessionId && curr.sessionKind !== "side_chat" && !seen.has(curr.parentSessionId)) {
            seen.add(curr.parentSessionId);
            const next = mockState.sessions.find((x) => x.id === curr!.parentSessionId);
            if (!next) break;
            curr = next;
          }
          return curr?.id ?? target.id;
        };
        const applyApproval = (
          target: AgentSessionRecord,
          requested: AgentSessionRecord["approvalMode"]
        ) => {
          const prevMode = target.approvalMode;
          const prevStatus = target.status;
          target.approvalMode = effective(target, requested);
          let resolvedApprovals: ApprovalRequest[] = [];
          if (target.approvalMode === "auto") {
            resolvedApprovals = mockState.approvals.filter(
              (req) => req.sessionId === target.id
            );
            if (resolvedApprovals.length > 0) {
              mockState.approvals = mockState.approvals.filter(
                (req) => req.sessionId !== target.id
              );
              if (target.status === "waiting_approval") {
                target.status = "running";
              }
            }
          }
          const rootSessionId = rootOf(target);
          for (const req of resolvedApprovals) {
            emitMockEvent(TAURI_EVENTS.SESSION_STREAM, {
              sessionId: target.id,
              rootSessionId,
              timestamp: nowIso(),
              payload: {
                kind: "approval_resolved",
                requestId: req.id,
                approved: true,
                reason: "Approval policy switched to auto",
              },
            });
          }
          if (target.status !== prevStatus) {
            emitMockEvent(TAURI_EVENTS.SESSION_STREAM, {
              sessionId: target.id,
              rootSessionId,
              timestamp: nowIso(),
              payload: {
                kind: "status_changed",
                status: target.status,
              },
            });
          }
          if (
            target.parentSessionId &&
            (target.approvalMode !== prevMode || target.status !== prevStatus)
          ) {
            const folderAlias =
              mockState.folders.find((f) => f.id === target.folderId)?.alias ?? "folder";
            emitMockEvent(TAURI_EVENTS.SESSION_STREAM, {
              sessionId: target.parentSessionId,
              rootSessionId,
              timestamp: nowIso(),
              payload: {
                kind: "subagent_updated",
                subSession: { ...target },
                folderAlias,
              },
            });
          }
        };
        const directRequested = a.approvalMode as AgentSessionRecord["approvalMode"];
        s.requestedApprovalMode = directRequested;
        applyApproval(s, directRequested);
        const queue = [s.id];
        const visited = new Set<string>([s.id]);
        while (queue.length > 0) {
          const parentId = queue.shift()!;
          for (const child of mockState.sessions) {
            if (child.parentSessionId === parentId && !visited.has(child.id)) {
              visited.add(child.id);
              applyApproval(child, child.requestedApprovalMode ?? "auto");
              queue.push(child.id);
            }
          }
        }
      }
      return { ...s } as TauriCommandMap[K]["result"];
    }
    case "list_pending_questions":
      return [...mockState.questions] as TauriCommandMap[K]["result"];
    case "respond_question": {
      const response = a.response as AskUserQuestionResponse;
      mockState.questions = mockState.questions.filter((q) => q.id !== response.requestId);
      return true as TauriCommandMap[K]["result"];
    }
    case "get_session_todos": {
      const sessionId = String(a.sessionId);
      const state =
        mockState.todos[sessionId] ??
        deriveSessionTodosFromMessages(mockState.messages[sessionId] ?? []);
      return {
        tasks: state.tasks.map((t) => ({ ...t })),
        nextId: state.nextId,
      } as TauriCommandMap[K]["result"];
    }
    case "pause_subagent": {
      const sessionId = String(a.sessionId);
      const s = mockState.sessions.find((x) => x.id === sessionId);
      if (!s) throw new Error("Session not found");
      if (s.scope !== "subagent" && isArchivedSession(s)) {
        throw new Error("session is not a subagent");
      }
      s.status = "paused";
      s.updatedAt = nowIso();
      return { ...s } as TauriCommandMap[K]["result"];
    }
    case "resume_subagent": {
      const sessionId = String(a.sessionId);
      const s = mockState.sessions.find((x) => x.id === sessionId);
      if (!s) throw new Error("Session not found");
      if (s.scope !== "subagent" && (isArchivedSession(s) || s.status !== "paused")) {
        throw new Error("session is not a subagent");
      }
      if (a.prompt !== undefined && a.prompt !== null && !String(a.prompt).trim()) {
        throw new Error("prompt is empty");
      }
      if (s.status !== "paused" && s.status !== "idle" && s.status !== "error") {
        throw new Error("subagent already working or closed");
      }
      if (s.scope === "subagent") {
        const ownerId = findOwningStandardSessionId(s.id, mockState.sessions);
        const owner = ownerId
          ? mockState.sessions.find((x) => x.id === ownerId)
          : null;
        if (owner && isArchivedSession(owner)) {
          delete owner.archivedAt;
          owner.archiveRevision = (owner.archiveRevision ?? 0) + 1;
          owner.updatedAt = nowIso();
        }
      }
      if (a.model !== undefined) s.model = a.model as string | null;
      if (a.thinkingLevel !== undefined) s.thinkingLevel = a.thinkingLevel as string | null;
      s.status = "running";
      s.updatedAt = nowIso();
      return { ...s } as TauriCommandMap[K]["result"];
    }
    case "steer_subagent": {
      const sessionId = String(a.sessionId);
      const text = String(a.text ?? "");
      if (text.trim()) {
        mockState.messages[sessionId] = [
          ...(mockState.messages[sessionId] ?? []),
          { id: `steer-${Date.now()}`, role: "user", content: text, timestamp: nowIso() },
        ];
      }
      return true as TauriCommandMap[K]["result"];
    }
    case "list_pending_approvals":
      return [...mockState.approvals] as TauriCommandMap[K]["result"];
    case "respond_approval":
      return true as TauriCommandMap[K]["result"];
    case "list_directory": {
      const entries: FileEntry[] = [
        {
          name: "README.md",
          path: "README.md",
          isDir: false,
          sizeBytes: 1024,
          modifiedAt: nowIso(),
        },
      ];
      return entries as TauriCommandMap[K]["result"];
    }
    case "read_file_preview": {
      const preview: FileContentPreview = {
        path: String(a.relativePath),
        content: "# Preview Mode\nReal local/SFTP file preview runs inside Tauri Desktop.",
        truncated: false,
        sizeBytes: 72,
        isBinary: false,
      };
      return preview as TauriCommandMap[K]["result"];
    }
    case "search_project_paths": {
      const projectId = String(a.projectId);
      const preferredFolderId =
        typeof a.folderId === "string" ? a.folderId : null;
      const query = String(a.query ?? "").trim().toLowerCase();
      const kind = (a.kind as WorkspacePathSearchKind | undefined) ?? "all";
      const limit = Math.min(100, Math.max(1, Number(a.limit ?? 40)));
      const folders = mockState.folders.filter((f) => f.projectId === projectId);
      const skippedDisconnectedFolders: string[] = [];
      const mockTree: Record<string, Array<{ path: string; isDir: boolean }>> = {
        "fld-local": [
          { path: "src", isDir: true },
          { path: "src/components", isDir: true },
          { path: "src/App.tsx", isDir: false },
          { path: "src/components/ChatPane.tsx", isDir: false },
          { path: "package.json", isDir: false },
          { path: "README.md", isDir: false },
        ],
        "fld-remote": [
          { path: "src", isDir: true },
          { path: "configs", isDir: true },
          { path: "src/train.py", isDir: false },
          { path: "pyproject.toml", isDir: false },
        ],
      };
      const items: WorkspacePathCandidate[] = [];
      for (const folder of folders) {
        if (folder.locationType === "ssh") {
          const srv = mockState.servers.find((s) => s.id === folder.sshServerId);
          if (!srv || srv.status !== "connected") {
            skippedDisconnectedFolders.push(folder.alias);
            continue;
          }
        }
        const entries = mockTree[folder.id] ?? [
          { path: "README.md", isDir: false },
        ];
        for (const entry of entries) {
          if (kind === "file" && entry.isDir) continue;
          if (kind === "folder" && !entry.isDir) continue;
          const name = entry.path.split("/").pop() ?? entry.path;
          const haystack = `${folder.alias}/${entry.path}`.toLowerCase();
          if (query && !haystack.includes(query)) continue;
          items.push({
            folderId: folder.id,
            folderAlias: folder.alias,
            locationType: folder.locationType,
            path: entry.path,
            name,
            isDir: entry.isDir,
          });
        }
      }
      items.sort((x, y) => {
        const xp = x.folderId === preferredFolderId ? 0 : 1;
        const yp = y.folderId === preferredFolderId ? 0 : 1;
        return xp - yp || x.path.localeCompare(y.path);
      });
      const result: WorkspacePathSearchResult = {
        items: items.slice(0, limit),
        truncated: items.length > limit,
        skippedDisconnectedFolders,
      };
      return result as TauriCommandMap[K]["result"];
    }
    case "list_skills": {
      const folderId = typeof a.folderId === "string" ? a.folderId : null;
      const folder = folderId
        ? mockState.folders.find((f) => f.id === folderId)
        : null;
      const skills: SkillCatalogItem[] = [
        ...(folder
          ? [
              {
                id: `folder:local:${folder.path}/.pi/skills/review/SKILL.md`,
                name: "review",
                description: "Review recent code changes and check edge cases.",
                scope: "folder" as const,
                folderId: folder.id,
                folderAlias: folder.alias,
                filePath: `${folder.path}/.pi/skills/review/SKILL.md`,
                baseDir: `${folder.path}/.pi/skills/review`,
                nodeHost: folder.sshServerId ?? "local",
              },
            ]
          : []),
        ...mockState.managedSkills
          .filter((s) => s.enabled)
          .map((s) => ({
            id: `user:local:${s.filePath}`,
            name: s.name,
            description: s.description,
            scope: "user" as const,
            folderId: null,
            folderAlias: null,
            filePath: s.filePath,
            baseDir: s.baseDir,
            nodeHost: "local",
          })),
      ];
      return skills as TauriCommandMap[K]["result"];
    }
    case "read_global_agents":
      return {
        path: "~/.pi/agent/AGENTS.md",
        content: mockState.globalAgentsContent,
      } as TauriCommandMap[K]["result"];
    case "save_global_agents":
      if (a.expectedContent !== mockState.globalAgentsContent) {
        throw new Error("AGENTS.md 已被修改，请重新加载文件后再保存");
      }
      mockState.globalAgentsContent = String(a.content);
      return null as TauriCommandMap[K]["result"];
    case "get_plugins":
    case "set_plugin_enabled":
    case "save_openviking":
    case "test_openviking": {
      const plugins = [mockState.memoryPlugin, mockState.openViking, mockState.experimentsPlugin];
      if (command === "set_plugin_enabled") {
        const plugin = plugins.find(p => p.id === a.id);
        if (!plugin) throw new Error("未找到插件");
        plugin.enabled = Boolean(a.enabled);
        emitMockEvent(TAURI_EVENTS.STATE_CHANGED, { scope: plugin === mockState.memoryPlugin ? "memory" : plugin === mockState.experimentsPlugin ? "experiments" : "mcp" });
      } else if (command === "save_openviking" || command === "test_openviking") {
        const plugin = mockState.openViking;
        const { url, apiKey } = a.input as OpenVikingInput;
        const parsed = new URL(url);
        if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
          throw new Error("无效的 OpenViking 地址");
        }
        const base = parsed.href.replace(/\/+$/, "");
        const endpoint = parsed.pathname.replace(/\/+$/, "").endsWith("/mcp") ? base : base + "/mcp";
        const saved = plugin.openViking!;
        if (saved.hasApiKey && saved.url !== endpoint && apiKey === undefined) {
          throw new Error("OpenViking 地址已更改，请重填或清除 API Key");
        }
        if (command === "test_openviking") return 3 as TauriCommandMap[K]["result"];
        plugin.openViking = { url: endpoint, hasApiKey: apiKey === undefined ? saved.hasApiKey : !!apiKey.trim() };
      }
      return { directory: "~/.marisa/plugins", plugins: plugins.map(plugin => ({ ...plugin })) } as TauriCommandMap[K]["result"];
    }
    case "get_skills_overview": {
      const overview: SkillsOverview = {
        marisaSkillsDir: "~/.marisa/skills",
        piSkillsDir: "~/.pi/agent/skills",
        skills: mockState.managedSkills.map(
          ({ content: _c, supportingContents: _sc, ...item }) => item
        ),
        extraPaths: mockState.skillExtraPaths.map((path) => ({
          path,
          resolvedPath: path,
          exists: true,
          source: "marisa" as const,
        })),
        diagnostics: [],
      };
      return overview as TauriCommandMap[K]["result"];
    }
    case "read_skill_content": {
      const id = String(a.id);
      const found = mockState.managedSkills.find((s) => s.id === id);
      if (!found) throw new Error("未找到用户技能");
      const relPath =
        typeof a.relativePath === "string" && a.relativePath.length > 0
          ? a.relativePath
          : null;
      if (relPath !== null) {
        const parts = relPath.split("/");
        if (
          relPath.startsWith("/") ||
          relPath.includes("\\") ||
          relPath.includes("\0") ||
          parts.some(
            (part) =>
              !part ||
              part === "." ||
              part === ".." ||
              part.startsWith(".") ||
              part.toLowerCase() === "node_modules" ||
              part.toLowerCase() === "skill.md"
          )
        ) {
          throw new Error("无效的附属文件路径");
        }
        const supportingText = found.supportingContents?.[relPath];
        if (
          !found.supportingFiles.includes(relPath) ||
          supportingText === undefined
        ) {
          throw new Error("附属文件不存在");
        }
        const content: SkillFileContent = {
          id: found.id,
          filePath: `${found.baseDir}/${relPath}`,
          content: supportingText,
          editable: false,
        };
        return content as TauriCommandMap[K]["result"];
      }
      const content: SkillFileContent = {
        id: found.id,
        filePath: found.filePath,
        content: found.content,
        editable: found.editable,
      };
      return content as TauriCommandMap[K]["result"];
    }
    case "create_skill": {
      const input = a.input as CreateSkillInput;
      const id = `~/.marisa/skills/${input.name}/SKILL.md`;
      if (mockState.managedSkills.some((s) => s.id === id || s.name === input.name)) {
        throw new Error(`Skill 已存在: ${input.name}`);
      }
      const fm = [
        "---",
        `name: ${input.name}`,
        `description: ${JSON.stringify(input.description)}`,
        ...(input.disableModelInvocation
          ? ["disable-model-invocation: true"]
          : []),
        "---",
        "",
        input.body,
      ].join("\n");
      const created: ManagedSkillItem & {
        content: string;
        supportingContents?: Record<string, string>;
      } = {
        id,
        name: input.name,
        description: input.description,
        source: "marisa",
        filePath: id,
        baseDir: `~/.marisa/skills/${input.name}`,
        enabled: true,
        disableModelInvocation: Boolean(input.disableModelInvocation),
        editable: true,
        deletable: true,
        supportingFiles: [],
        content: fm,
        supportingContents: {},
      };
      mockState.managedSkills.push(created);
      const { content: _c, supportingContents: _sc, ...item } = created;
      return item as TauriCommandMap[K]["result"];
    }
    case "update_skill": {
      const input = a.input as UpdateSkillInput;
      const found = mockState.managedSkills.find((s) => s.id === input.id);
      if (!found) throw new Error("未找到用户技能");
      if (!found.editable) throw new Error("该技能不可编辑");
      if (input.content.length > 256 * 1024 || input.content.includes("\0")) {
        throw new Error("技能文件必须是 256 KiB 以内的文本");
      }
      const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(input.content);
      if (!fmMatch) {
        throw new Error("缺少 YAML frontmatter");
      }
      const descMatch = /^description:\s*(.+)$/m.exec(fmMatch[1]);
      const parsedDesc = descMatch
        ? descMatch[1].trim().replace(/^["']|["']$/g, "").trim()
        : "";
      if (!parsedDesc) {
        throw new Error("缺少有效的 description");
      }
      found.content = input.content;
      found.description = parsedDesc;
      found.disableModelInvocation = /^disable-model-invocation:\s*true\s*$/m.test(
        fmMatch[1]
      );
      const { content: _c, supportingContents: _sc, ...item } = found;
      return item as TauriCommandMap[K]["result"];
    }
    case "delete_skill": {
      const id = String(a.id);
      const found = mockState.managedSkills.find((s) => s.id === id);
      if (!found) throw new Error("未找到用户技能");
      if (!found.deletable) throw new Error("仅可删除 Marisa 管理的技能");
      mockState.managedSkills = mockState.managedSkills.filter((s) => s.id !== id);
      return true as TauriCommandMap[K]["result"];
    }
    case "set_skill_enabled": {
      const input = a.input as SetSkillEnabledInput;
      const found = mockState.managedSkills.find((s) => s.id === input.id);
      if (found) found.enabled = input.enabled;
      return mockInvoke("get_skills_overview", {}) as Promise<TauriCommandMap[K]["result"]>;
    }
    case "save_skill_extra_paths": {
      const input = a.input as SaveSkillPathsInput;
      mockState.skillExtraPaths = [...new Set(input.extraPaths.map((p) => p.trim()).filter(Boolean))];
      return mockInvoke("get_skills_overview", {}) as Promise<TauriCommandMap[K]["result"]>;
    }
    case "get_mcp_settings": {
      const overview = buildMockMcpOverview();
      return overview as TauriCommandMap[K]["result"];
    }
    case "save_mcp_server": {
      const input = a.input as SaveMcpServerInput;
      const nextEntry = validateMockMcpFormInput(input, mockState.mcpServers);
      const removeName = input.originalName ?? input.name;
      mockState.mcpServers = mockState.mcpServers.filter(
        (s) => s.name !== removeName && s.name !== input.name
      );
      mockState.mcpServers.push(nextEntry);
      return buildMockMcpOverview() as TauriCommandMap[K]["result"];
    }
    case "delete_mcp_server": {
      const name = String(a.name);
      if (!mockState.mcpServers.some((s) => s.name === name)) {
        throw new Error("服务器不存在");
      }
      mockState.mcpServers = mockState.mcpServers.filter((s) => s.name !== name);
      return buildMockMcpOverview() as TauriCommandMap[K]["result"];
    }
    case "set_mcp_server_enabled": {
      const input = a.input as SetMcpServerEnabledInput;
      const found = mockState.mcpServers.find((s) => s.name === input.name);
      if (!found) throw new Error("服务器不存在");
      found.enabled = input.enabled;
      return buildMockMcpOverview() as TauriCommandMap[K]["result"];
    }
    case "import_mcp_json": {
      const input = a.input as ImportMcpJsonInput;
      const currentOverview = buildMockMcpOverview();
      if (input.mode === "replace") {
        if (!input.expectedRevision) {
          throw new Error("覆盖配置需要携带当前修订版本");
        }
        if (input.expectedRevision !== currentOverview.revision) {
          throw new Error("MCP 配置已被其他客户端更新，请刷新后再替换");
        }
      }
      const parsed = JSON.parse(input.json.replace(/^\uFEFF/, "")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("无效的 JSON 对象");
      }
      const rootObj = parsed as Record<string, unknown>;
      const rawMap =
        "mcpServers" in rootObj ? rootObj.mcpServers : rootObj;
      if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) {
        throw new Error("mcpServers 必须是对象");
      }
      const previousByName = new Map(mockState.mcpServers.map((s) => [s.name, s]));
      const nextServers: McpServerEntryConfig[] =
        input.mode === "replace" ? [] : [...mockState.mcpServers];
      for (const [name, raw] of Object.entries(rawMap as Record<string, unknown>)) {
        const entry = parseMockMcpJsonEntry(name, raw);
        const prev = previousByName.get(name);
        if (
          prev &&
          prev.transport === "http" &&
          prev.url &&
          entry.transport === "http" &&
          entry.url &&
          !input.allowCrossOriginHeaders
        ) {
          const prevOrigin = mockHttpOrigin(prev.url);
          const nextOrigin = mockHttpOrigin(entry.url);
          const prevEntries = Object.entries(prev.headers ?? {});
          if (prevOrigin !== nextOrigin) {
            const carriesHeader =
              prevEntries.length > 0 &&
              Object.entries(entry.headers ?? {}).some(([k, v]) =>
                prevEntries.some(
                  ([pk, pv]) =>
                    pk.toLowerCase() === k.toLowerCase() && pv.trim() === v.trim()
                )
              );
            const carriesProvider =
              Boolean(prev.authProvider?.trim()) &&
              prev.authProvider?.trim() === entry.authProvider?.trim();
            if (carriesHeader || carriesProvider) {
              throw new Error(
                "目标地址源已变更，不能自动发送原凭据/请求头，请清除或明确确认沿用"
              );
            }
          }
        }
        const existingIdx = nextServers.findIndex((s) => s.name === name);
        if (existingIdx >= 0) nextServers.splice(existingIdx, 1);
        nextServers.push(entry);
      }
      const seenNamespaces = new Set<string>();
      for (const s of nextServers) {
        const ns = s.name.replace(/-/g, "_");
        if (seenNamespaces.has(ns)) {
          throw new Error(`${s.name}: 服务器命名空间冲突`);
        }
        seenNamespaces.add(ns);
      }
      mockState.mcpServers = nextServers;
      return buildMockMcpOverview() as TauriCommandMap[K]["result"];
    }
    case "test_mcp_server": {
      const input = a.input as TestMcpServerInput;
      let target: McpServerEntryConfig;
      if (input.server) {
        if (input.name !== input.server.name) {
          throw new Error("测试名称与表单不匹配");
        }
        target = validateMockMcpFormInput(input.server, mockState.mcpServers);
      } else {
        const existing = mockState.mcpServers.find((s) => s.name === input.name);
        if (!existing) throw new Error("服务器不存在");
        target = existing;
      }
      if (target.transport === "http") {
        const url = target.url ?? "";
        const hasAuthHeader = Object.keys(target.headers ?? {}).some(
          (k) => k.toLowerCase() === "authorization"
        );
        if (/fail|invalid|unreachable/i.test(url)) {
          const res: McpConnectionTestResult = {
            name: target.name,
            status: "failed",
            tools: [],
            hasResources: false,
            error: `无法连接到 ${url}`,
            durationMs: 18,
          };
          return res as TauriCommandMap[K]["result"];
        }
        if ((/oauth|auth/i.test(url) || target.hasOAuth) && !hasAuthHeader) {
          const res: McpConnectionTestResult = {
            name: target.name,
            status: "needs_auth",
            tools: [],
            hasResources: false,
            error: "需要 OAuth 认证",
            durationMs: 24,
          };
          return res as TauriCommandMap[K]["result"];
        }
      } else {
        const cmd = target.command ?? "";
        if (!cmd || /^(missing|fail|invalid)/i.test(cmd)) {
          const res: McpConnectionTestResult = {
            name: target.name,
            status: "failed",
            tools: [],
            hasResources: false,
            error: `命令不可执行: ${cmd || "(空)"}`,
            stderrTail: `spawn ${cmd} ENOENT`,
            durationMs: 12,
          };
          return res as TauriCommandMap[K]["result"];
        }
      }
      const res: McpConnectionTestResult = {
        name: target.name,
        status: "connected",
        tools: [
          {
            name: "read_file",
            description: "Read file contents",
            readOnlyHint: true,
          },
        ],
        hasResources: false,
        durationMs: 42,
      };
      return res as TauriCommandMap[K]["result"];
    }
    case "get_git_diff_summary": {
      const summary: GitDiffSummary = {
        folderId: String(a.folderId),
        isGitRepo: true,
        branch: "main",
        headShortSha: "preview",
        dirtyCount: 1,
        totalAdditions: 4,
        totalDeletions: 1,
        files: [
          {
            path: "README.md",
            oldPath: null,
            status: "modified",
            staged: false,
            unstaged: true,
            additions: 4,
            deletions: 1,
            isBinary: false,
          },
        ],
      };
      return summary as TauriCommandMap[K]["result"];
    }
    case "get_git_file_diff": {
      const path = String(a.path);
      const diff: GitFileDiff = {
        folderId: String(a.folderId),
        path,
        status: "modified",
        diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,2 +1,5 @@\n # Preview\n-old line\n+new line 1\n+new line 2`,
        truncated: false,
        isBinary: false,
      };
      return diff as TauriCommandMap[K]["result"];
    }
    case "open_terminal": {
      const info: TerminalSessionInfo = {
        id: `term-${Date.now()}`,
        folderId: String(a.folderId),
        locationType: "local",
        nodeHost: "local",
        cwd: "~",
        cols: Number(a.cols ?? 80),
        rows: Number(a.rows ?? 24),
      };
      return info as TauriCommandMap[K]["result"];
    }
    case "write_terminal":
    case "resize_terminal":
    case "close_terminal":
      return true as TauriCommandMap[K]["result"];
    case "get_update_state":
      return { ...mockState.updateState } as TauriCommandMap[K]["result"];
    case "check_for_updates": {
      mockState.updateState = {
        ...mockState.updateState,
        revision: mockState.updateState.revision + 1,
        status: "up_to_date",
        lastCheckedAt: nowIso(),
        release: null,
        progress: null,
        downloadedPath: null,
        sha256Verified: false,
        canAutoInstall: false,
        error: null,
      };
      return { ...mockState.updateState } as TauriCommandMap[K]["result"];
    }
    case "download_update": {
      if (!mockState.updateState.release) {
        throw new Error("当前没有可下载的新版本");
      }
      mockState.updateState = {
        ...mockState.updateState,
        revision: mockState.updateState.revision + 1,
        status: "ready",
        progress: {
          downloadedBytes: mockState.updateState.release.asset?.sizeBytes ?? 0,
          totalBytes: mockState.updateState.release.asset?.sizeBytes ?? 0,
          percent: 100,
        },
        downloadedPath: "~/.marisa/cache/updates/Marisa-setup.exe",
        sha256Verified: true,
        error: null,
      };
      return { ...mockState.updateState } as TauriCommandMap[K]["result"];
    }
    case "cancel_update_download": {
      mockState.updateState = {
        ...mockState.updateState,
        revision: mockState.updateState.revision + 1,
        status: mockState.updateState.release ? "available" : "idle",
        progress: null,
        error: null,
      };
      return { ...mockState.updateState } as TauriCommandMap[K]["result"];
    }
    case "install_update": {
      const result: InstallUpdateResult = {
        started: true,
        willRestart: false,
        blockedByActiveWork: false,
        activeWorkCount: 0,
        blockedByOtherInstance: false,
      };
      return result as TauriCommandMap[K]["result"];
    }
    case "open_update_release_page": {
      const url =
        mockState.updateState.release?.htmlUrl ??
        `https://github.com/${mockState.updateState.repository}/releases`;
      if (typeof window !== "undefined") {
        window.open(url, "_blank", "noopener,noreferrer");
      }
      return true as TauriCommandMap[K]["result"];
    }
    case "open_external_url": {
      const safe = sanitizeLinkHref(String(a.url ?? ""));
      if (!safe || safe.kind !== "external") {
        throw new Error("Unsupported external URL scheme");
      }
      if (typeof window !== "undefined") {
        window.open(safe.href, "_blank", "noopener,noreferrer");
      }
      return true as TauriCommandMap[K]["result"];
    }
    case "get_session_token_stats": {
      const sessionId = String(a.sessionId);
      const directEvents = mockState.tokenEvents.filter(
        (e) => e.sessionId === sessionId
      );
      const subEvents = mockState.tokenEvents.filter(
        (e) => e.rootSessionId === sessionId && e.sessionId !== sessionId
      );
      const allEvents = [...directEvents, ...subEvents];
      const direct = emptyCounts();
      const subagents = emptyCounts();
      const total = emptyCounts();
      let speedOutput = 0;
      let speedDurMs = 0;
      let modelDurationMs = 0;
      let peakSpeed: number | null = null;
      let lastSpeed: number | null = null;
      let lastSpeedTs = -1;
      let ttftSum = 0;
      let ttftCount = 0;
      let lastUpdatedAt: string | null = null;
      let lastUpdatedMs = -1;
      let latestDirectEvent: MockTokenUsageEvent | null = null;

      for (const e of directEvents) {
        addCounts(direct, e);
        addCounts(total, e);
        const rawDur = e.durationMs ?? e.generationDurationMs;
        if (rawDur != null && rawDur > 0) {
          modelDurationMs += rawDur;
        }
        if (!latestDirectEvent || e.createdAtMs >= latestDirectEvent.createdAtMs) {
          latestDirectEvent = e;
        }
        const dur = effectiveDurationMs(e.generationDurationMs, e.durationMs);
        if (e.outputTokens > 0 && dur != null) {
          speedOutput += e.outputTokens;
          speedDurMs += dur;
          const spd = calcSpeed(e.outputTokens, e.generationDurationMs, e.durationMs);
          if (spd != null) {
            peakSpeed = peakSpeed == null ? spd : Math.max(peakSpeed, spd);
            if (e.createdAtMs >= lastSpeedTs) {
              lastSpeedTs = e.createdAtMs;
              lastSpeed = spd;
            }
          }
        }
        if (e.ttftMs != null) {
          ttftSum += e.ttftMs;
          ttftCount += 1;
        }
      }
      for (const e of subEvents) {
        addCounts(subagents, e);
        addCounts(total, e);
      }
      for (const e of allEvents) {
        if (e.createdAtMs >= lastUpdatedMs) {
          lastUpdatedMs = e.createdAtMs;
          lastUpdatedAt = e.createdAt;
        }
      }

      const byModelMap = new Map<
        string,
        TokenUsageCounts & {
          events: number;
          sessions: Set<string>;
          out: number;
          dur: number;
          provider: string | null;
        }
      >();
      for (const e of allEvents) {
        const cur = byModelMap.get(e.model) ?? {
          ...emptyCounts(),
          events: 0,
          sessions: new Set<string>(),
          out: 0,
          dur: 0,
          provider: e.provider,
        };
        addCounts(cur, e);
        cur.events += 1;
        cur.sessions.add(e.sessionId);
        const dur = effectiveDurationMs(e.generationDurationMs, e.durationMs);
        if (e.outputTokens > 0 && dur != null) {
          cur.out += e.outputTokens;
          cur.dur += dur;
        }
        byModelMap.set(e.model, cur);
      }
      const byModel: TokenStatsBreakdownItem[] = Array.from(byModelMap.entries())
        .map(([key, v]) => ({
          key,
          label: key,
          subtitle: v.provider,
          inputTokens: v.inputTokens,
          outputTokens: v.outputTokens,
          cacheReadTokens: v.cacheReadTokens,
          cacheWriteTokens: v.cacheWriteTokens,
          reasoningTokens: v.reasoningTokens,
          totalTokens: v.totalTokens,
          costUsd: v.costUsd,
          eventCount: v.events,
          sessionCount: v.sessions.size,
          avgOutputTokensPerSec:
            v.out > 0 && v.dur > 0
              ? Math.round((v.out / (v.dur / 1000)) * 10) / 10
              : null,
          sharePercent:
            total.totalTokens > 0
              ? Math.round((v.totalTokens / total.totalTokens) * 1000) / 10
              : 0,
        }))
        .sort((x, y) => y.totalTokens - x.totalTokens);

      const mockModelInfo = latestDirectEvent
        ? mockState.models.find((m) => m.fullId === latestDirectEvent.model)
        : null;
      const mockUsedTokens = latestDirectEvent
        ? latestDirectEvent.totalTokens
        : null;
      const stats: SessionTokenStats = {
        sessionId,
        direct,
        subagents,
        total,
        directResponseCount: directEvents.length,
        subagentResponseCount: subEvents.length,
        totalResponseCount: allEvents.length,
        avgOutputTokensPerSec:
          speedOutput > 0 && speedDurMs > 0
            ? Math.round((speedOutput / (speedDurMs / 1000)) * 10) / 10
            : null,
        lastOutputTokensPerSec: lastSpeed,
        peakOutputTokensPerSec: peakSpeed,
        avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
        totalDurationMs: speedDurMs,
        modelDurationMs,
        toolDurationMs: 0,
        contextUsage:
          mockUsedTokens != null
            ? {
                usedTokens: mockUsedTokens,
                contextWindow: mockModelInfo?.contextWindow ?? null,
                systemPromptTokens: 2400,
                toolDefinitionsTokens: 8600,
                conversationTokens: Math.max(0, mockUsedTokens - 11000),
                model: latestDirectEvent?.model ?? null,
                isEstimated: false,
                updatedAt: lastUpdatedAt,
              }
            : null,
        byModel,
        lastUpdatedAt,
      };
      return stats as TauriCommandMap[K]["result"];
    }
    case "get_global_token_stats": {
      const q = (a.query as GlobalTokenStatsQuery | undefined) ?? {};
      const parseIsoBound = (val: string | null | undefined, name: string): number | null => {
        if (val == null || val === "") return null;
        return parseStrictRfc3339Ms(val, name);
      };
      const fromMs = parseIsoBound(q.from, "from");
      const toMs = parseIsoBound(q.to, "to");
      if (fromMs != null && toMs != null && fromMs > toMs) {
        throw new Error("from must be at or before to");
      }
      const timeZone = q.timeZone?.trim() || null;
      if (timeZone) {
        try {
          new Intl.DateTimeFormat("en-US", { timeZone });
        } catch {
          throw new Error(`Invalid timeZone: ${timeZone}`);
        }
      }
      const offsetMin = Math.max(-720, Math.min(840, q.utcOffsetMinutes ?? 0));
      const folderPathLower = q.folderPath?.trim().toLowerCase() || null;

      const projectNameMap = new Map(mockState.projects.map((p) => [p.id, p.name]));
      const folderMap = new Map(mockState.folders.map((f) => [f.id, f]));

      const filtered = mockState.tokenEvents.filter((e) => {
        if (q.projectId && e.projectId !== q.projectId) return false;
        if (q.model && e.model !== q.model) return false;
        if (q.folderId) {
          if (q.folderId === PROJECT_COORDINATOR_FOLDER_KEY) {
            if (e.folderId !== null) return false;
          } else if (e.folderId !== q.folderId) {
            return false;
          }
        }
        if (folderPathLower) {
          const livePath = e.folderId ? folderMap.get(e.folderId)?.path : null;
          const matchesSnap = e.folderPath?.toLowerCase().includes(folderPathLower);
          const matchesLive = livePath?.toLowerCase().includes(folderPathLower);
          if (!matchesSnap && !matchesLive) return false;
        }
        if (fromMs != null && Number.isFinite(fromMs) && e.createdAtMs < fromMs) {
          return false;
        }
        if (toMs != null && Number.isFinite(toMs) && e.createdAtMs > toMs) {
          return false;
        }
        return true;
      });

      const summaryCounts = emptyCounts();
      const sessionIds = new Set<string>();
      const projectIds = new Set<string>();
      const modelIds = new Set<string>();
      const folderKeys = new Set<string>();
      let speedOut = 0;
      let speedDur = 0;
      let ttftSum = 0;
      let ttftCount = 0;

      for (const e of filtered) {
        addCounts(summaryCounts, e);
        sessionIds.add(e.sessionId);
        projectIds.add(e.projectId);
        modelIds.add(e.model);
        folderKeys.add(e.folderId ?? PROJECT_COORDINATOR_FOLDER_KEY);
        const dur = effectiveDurationMs(e.generationDurationMs, e.durationMs);
        if (e.outputTokens > 0 && dur != null) {
          speedOut += e.outputTokens;
          speedDur += dur;
        }
        if (e.ttftMs != null) {
          ttftSum += e.ttftMs;
          ttftCount += 1;
        }
      }

      const groupBy = (
        extract: (e: MockTokenUsageEvent) => {
          key: string;
          label: string;
          subtitle: string | null;
          projectId?: string | null;
          projectName?: string | null;
          folderId?: string | null;
          folderPath?: string | null;
          nodeHost?: string | null;
        }
      ): TokenStatsBreakdownItem[] => {
        const map = new Map<
          string,
          {
            meta: ReturnType<typeof extract>;
            counts: TokenUsageCounts;
            events: number;
            sessions: Set<string>;
            out: number;
            dur: number;
          }
        >();
        for (const e of filtered) {
          const meta = extract(e);
          const cur = map.get(meta.key) ?? {
            meta,
            counts: emptyCounts(),
            events: 0,
            sessions: new Set<string>(),
            out: 0,
            dur: 0,
          };
          addCounts(cur.counts, e);
          cur.events += 1;
          cur.sessions.add(e.sessionId);
          const dur = effectiveDurationMs(e.generationDurationMs, e.durationMs);
          if (e.outputTokens > 0 && dur != null) {
            cur.out += e.outputTokens;
            cur.dur += dur;
          }
          map.set(meta.key, cur);
        }
        return Array.from(map.values())
          .map(({ meta, counts, events, sessions, out, dur }) => ({
            ...meta,
            ...counts,
            eventCount: events,
            sessionCount: sessions.size,
            avgOutputTokensPerSec:
              out > 0 && dur > 0 ? Math.round((out / (dur / 1000)) * 10) / 10 : null,
            sharePercent:
              summaryCounts.totalTokens > 0
                ? Math.round((counts.totalTokens / summaryCounts.totalTokens) * 1000) /
                  10
                : 0,
          }))
          .sort((x, y) => y.totalTokens - x.totalTokens);
      };

      const byProject = groupBy((e) => ({
        key: e.projectId,
        label: projectNameMap.get(e.projectId) ?? e.projectName,
        subtitle: null,
        projectId: e.projectId,
        projectName: projectNameMap.get(e.projectId) ?? e.projectName,
      }));
      const byModel = groupBy((e) => ({
        key: e.model,
        label: e.model,
        subtitle: e.provider,
      }));
      const byFolder = groupBy((e) => {
        if (!e.folderId) {
          return {
            key: PROJECT_COORDINATOR_FOLDER_KEY,
            label: "项目主协调（无目录）",
            subtitle: "跨目录编排会话",
            folderId: null,
            folderPath: null,
            nodeHost: "local",
          };
        }
        const live = folderMap.get(e.folderId);
        const pName = projectNameMap.get(e.projectId) ?? e.projectName;
        return {
          key: e.folderId,
          label: live?.alias ?? e.folderAlias ?? e.folderId,
          subtitle: live?.path ?? e.folderPath,
          projectId: e.projectId,
          projectName: pName,
          folderId: e.folderId,
          folderPath: live?.path ?? e.folderPath,
          nodeHost: e.nodeHost,
        };
      });

      let granularity: TokenStatsTimeGranularity = q.granularity ?? "day";
      if (!q.granularity) {
        const minMs =
          fromMs ??
          (filtered.length > 0
            ? Math.min(...filtered.map((e) => e.createdAtMs))
            : mockNowMs);
        const maxMs =
          toMs ??
          (filtered.length > 0
            ? Math.max(...filtered.map((e) => e.createdAtMs))
            : mockNowMs);
        const spanHours = (maxMs - minMs) / 3600_000;
        granularity = spanHours <= 48 ? "hour" : spanHours <= 90 * 24 ? "day" : "month";
      }

      const bucketMap = new Map<
        number,
        {
          bucketStart: string;
          baseLabel: string;
          offsetLabel: string;
          counts: TokenUsageCounts;
          events: number;
          out: number;
          dur: number;
        }
      >();
      for (const e of filtered) {
        const b = computeZonedTimeBucket(e.createdAtMs, granularity, timeZone, offsetMin);
        const cur = bucketMap.get(b.bucketStartMs) ?? {
          bucketStart: b.bucketStartIso,
          baseLabel: b.baseLabel,
          offsetLabel: b.offsetLabel,
          counts: emptyCounts(),
          events: 0,
          out: 0,
          dur: 0,
        };
        addCounts(cur.counts, e);
        cur.events += 1;
        const dur = effectiveDurationMs(e.generationDurationMs, e.durationMs);
        if (e.outputTokens > 0 && dur != null) {
          cur.out += e.outputTokens;
          cur.dur += dur;
        }
        bucketMap.set(b.bucketStartMs, cur);
      }
      const labelCounts = new Map<string, number>();
      for (const item of bucketMap.values()) {
        labelCounts.set(item.baseLabel, (labelCounts.get(item.baseLabel) ?? 0) + 1);
      }
      const timeline: TokenStatsTimeBucket[] = Array.from(bucketMap.entries())
        .sort(([aMs], [bMs]) => aMs - bMs)
        .map(([, { bucketStart, baseLabel, offsetLabel, counts, events, out, dur }]) => ({
          bucketStart,
          label:
            (labelCounts.get(baseLabel) ?? 0) > 1
              ? `${baseLabel} (${offsetLabel})`
              : baseLabel,
          ...counts,
          eventCount: events,
          avgOutputTokensPerSec:
            out > 0 && dur > 0 ? Math.round((out / (dur / 1000)) * 10) / 10 : null,
        }));

      const optProjects = new Map<string, { value: string; label: string }>();
      for (const p of mockState.projects) {
        optProjects.set(p.id, { value: p.id, label: p.name });
      }
      for (const e of mockState.tokenEvents) {
        if (!optProjects.has(e.projectId)) {
          optProjects.set(e.projectId, { value: e.projectId, label: e.projectName });
        }
      }

      const optModels = new Set<string>(mockState.tokenEvents.map((e) => e.model));
      const optFolders = new Map<
        string,
        {
          value: string;
          label: string;
          subtitle?: string | null;
          projectId?: string | null;
          folderPath?: string | null;
        }
      >();
      optFolders.set(PROJECT_COORDINATOR_FOLDER_KEY, {
        value: PROJECT_COORDINATOR_FOLDER_KEY,
        label: "项目主协调（无目录）",
        subtitle: "跨目录编排会话",
      });
      for (const f of mockState.folders) {
        optFolders.set(f.id, {
          value: f.id,
          label: f.alias,
          subtitle: f.path,
          projectId: f.projectId,
          folderPath: f.path,
        });
      }

      const response: GlobalTokenStatsResponse = {
        summary: {
          ...summaryCounts,
          eventCount: filtered.length,
          sessionCount: sessionIds.size,
          projectCount: projectIds.size,
          modelCount: modelIds.size,
          folderCount: folderKeys.size,
          avgOutputTokensPerSec:
            speedOut > 0 && speedDur > 0
              ? Math.round((speedOut / (speedDur / 1000)) * 10) / 10
              : null,
          avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
        },
        granularity,
        byProject,
        byModel,
        byFolder,
        timeline,
        filterOptions: {
          projects: Array.from(optProjects.values()),
          models: Array.from(optModels)
            .sort()
            .map((m) => ({ value: m, label: m })),
          folders: Array.from(optFolders.values()),
        },
      };
      return response as TauriCommandMap[K]["result"];
    }
    default:
      throw new Error(`Unhandled mock command: ${String(command)}`);
  }
}
