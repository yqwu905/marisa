import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AgentSessionRecord,
  AppSettings,
  ApprovalRequest,
  ChatMessageView,
  FileContentPreview,
  FileEntry,
  ImportSshServersResult,
  InstallUpdateResult,
  MemoryFileEntry,
  ModelCatalogItem,
  ModelSettings,
  SaveModelSettingsInput,
  DiscoverModelsInput,
  Project,
  ProjectFolder,
  ProjectFolderInput,
  ProjectTask,
  SshConfigDiscoveryResult,
  SshImportConflictStrategy,
  SshPathCompletionResult,
  SshServer,
  SshServerInput,
  TauriCommandMap,
  TauriEventPayloadMap,
  TerminalSessionInfo,
  UpdateState,
} from "@marisa/shared";
import { EMPTY_MODEL_SETTINGS } from "./modelOptions";

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

/**
 * Strongly typed wrapper for Tauri #[tauri::command] calls.
 * When running outside Tauri (e.g., standalone `vite dev` UI preview), falls back
 * to an in-memory mock backend so the entire UI remains inspectable and testable.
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
  return mockInvoke(command, args);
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
  return () => {};
}

// ---------------------------------------------------------------------------
// Lightweight Browser-Preview Fallback (zero overhead inside real Tauri app)
// ---------------------------------------------------------------------------

const nowIso = () => new Date().toISOString();

const mockState: {
  settings: AppSettings;
  servers: SshServer[];
  projects: Project[];
  folders: ProjectFolder[];
  tasks: ProjectTask[];
  memory: Record<string, Record<string, string>>;
  sessions: AgentSessionRecord[];
  messages: Record<string, ChatMessageView[]>;
  approvals: ApprovalRequest[];
  models: ModelCatalogItem[];
  modelSettings: ModelSettings;
  updateState: UpdateState;
} = {
  modelSettings: EMPTY_MODEL_SETTINGS,
  settings: {
    defaultUpstreamProxyMode: "system",
    defaultUpstreamProxyUrl: "http://127.0.0.1:7890",
    defaultApprovalMode: "smart",
    smartApprovalModel: "anthropic/claude-haiku-4-5",
    sidecarIdleTimeoutSec: 300,
    autoCheckUpdates: true,
    includePrereleaseUpdates: false,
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
  approvals: [],
  models: [
    {
      provider: "anthropic",
      id: "claude-sonnet-4-5",
      fullId: "anthropic/claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      hasAuth: true,
    },
    {
      provider: "openai",
      id: "gpt-5",
      fullId: "openai/gpt-5",
      name: "GPT-5",
      hasAuth: true,
    },
  ],
  updateState: {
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
  },
};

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
    case "get_model_settings":
      return mockState.modelSettings as TauriCommandMap[K]["result"];
    case "save_model_settings": {
      const input = a.input as SaveModelSettingsInput;
      const old = new Map(mockState.modelSettings.customProviders.map(provider => [provider.id, provider]));
      mockState.modelSettings = {
        builtinProviders: input.builtinProviders,
        customProviders: input.customProviders.map(({ apiKey, ...provider }) => ({
          ...provider, hasApiKey: apiKey === undefined
            ? !!old.get(provider.id)?.hasApiKey && old.get(provider.id)?.baseUrl === provider.baseUrl
            : !!apiKey.trim(),
        })),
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
        name: String(input.name ?? "Untitled"),
        description: String(input.description ?? ""),
        defaultModel: (input.defaultModel as string | null) ?? null,
        defaultApprovalMode:
          (input.defaultApprovalMode as Project["defaultApprovalMode"]) ?? "smart",
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      mockState.projects.push(proj);
      mockState.memory[proj.id] = { "MEMORY.md": `# ${proj.name} Memory\n` };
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
      mockState.projects = mockState.projects.filter((p) => p.id !== id);
      return true as TauriCommandMap[K]["result"];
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
      mockState.folders = mockState.folders.filter((f) => f.id !== id);
      return true as TauriCommandMap[K]["result"];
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
    case "list_memory_files": {
      const projectId = String(a.projectId);
      const dir = mockState.memory[projectId] ?? {};
      const entries: MemoryFileEntry[] = Object.entries(dir).map(([path, content]) => ({
        path,
        sizeBytes: new TextEncoder().encode(content).length,
        updatedAt: nowIso(),
      }));
      return entries as TauriCommandMap[K]["result"];
    }
    case "read_memory_file": {
      const projectId = String(a.projectId);
      const path = String(a.path);
      return (mockState.memory[projectId]?.[path] ?? "") as TauriCommandMap[K]["result"];
    }
    case "write_memory_file": {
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
      const rec: AgentSessionRecord = {
        id: `sess-${Date.now()}`,
        projectId: String(input.projectId),
        scope: (input.scope as AgentSessionRecord["scope"]) ?? "project",
        folderId: (input.folderId as string | null) ?? null,
        parentSessionId: null,
        linkedTaskId: (input.linkedTaskId as string | null) ?? null,
        title:
          (input.title as string) ||
          (folder ? `${folder.alias} 会话` : "项目协调主会话"),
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
    case "delete_session": {
      const sessionId = String(a.sessionId);
      mockState.sessions = mockState.sessions.filter(
        (s) => s.id !== sessionId && s.parentSessionId !== sessionId
      );
      delete mockState.messages[sessionId];
      return true as TauriCommandMap[K]["result"];
    }
    case "get_session_messages": {
      const sessionId = String(a.sessionId);
      return [...(mockState.messages[sessionId] ?? [])] as TauriCommandMap[K]["result"];
    }
    case "send_session_prompt": {
      const sessionId = String(a.sessionId);
      const text = String(a.text);
      const list = mockState.messages[sessionId] ?? [];
      list.push({
        id: `msg-${Date.now()}-u`,
        role: "user",
        content: text,
        timestamp: nowIso(),
      });
      list.push({
        id: `msg-${Date.now()}-a`,
        role: "assistant",
        content:
          "当前运行在浏览器预览模式。请在 Tauri 桌面端 (`pnpm dev:tauri`) 中运行以连接真实本地 Pi Sidecar 与 SSH 远端 Agent。",
        timestamp: nowIso(),
      });
      mockState.messages[sessionId] = list;
      return true as TauriCommandMap[K]["result"];
    }
    case "abort_session":
      return true as TauriCommandMap[K]["result"];
    case "update_session_config": {
      const sessionId = String(a.sessionId);
      const s = mockState.sessions.find((x) => x.id === sessionId);
      if (!s) throw new Error("Session not found");
      if (a.model !== undefined) s.model = a.model as string | null;
      if (a.thinkingLevel !== undefined) s.thinkingLevel = a.thinkingLevel as string | null;
      if (a.approvalMode !== undefined) {
        s.approvalMode = a.approvalMode as AgentSessionRecord["approvalMode"];
      }
      return { ...s } as TauriCommandMap[K]["result"];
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
    default:
      throw new Error(`Unhandled mock command: ${String(command)}`);
  }
}
