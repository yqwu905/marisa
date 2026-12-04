import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AgentSessionRecord,
  AppSettings,
  ApprovalRequest,
  ChatMessageView,
  FileContentPreview,
  FileEntry,
  MemoryFileEntry,
  ModelCatalogItem,
  Project,
  ProjectFolder,
  ProjectTask,
  SshServer,
  TauriCommandMap,
  TauriEventPayloadMap,
  TerminalSessionInfo,
} from "@marisa/shared";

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
} = {
  settings: {
    defaultUpstreamProxyMode: "system",
    defaultUpstreamProxyUrl: "http://127.0.0.1:7890",
    defaultApprovalMode: "smart",
    smartApprovalModel: "anthropic/claude-haiku-4-5",
    sidecarIdleTimeoutSec: 300,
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
};

let taskCounter = 2;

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
    case "list_folders": {
      const projectId = String(a.projectId);
      return mockState.folders.filter(
        (f) => f.projectId === projectId
      ) as TauriCommandMap[K]["result"];
    }
    case "add_folder": {
      const input = a.input as Record<string, unknown>;
      const fld: ProjectFolder = {
        id: `fld-${Date.now()}`,
        projectId: String(input.projectId),
        alias: String(input.alias),
        locationType: (input.locationType as ProjectFolder["locationType"]) ?? "local",
        sshServerId: (input.sshServerId as string | null) ?? null,
        path: String(input.path),
        description: String(input.description ?? ""),
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      mockState.folders.push(fld);
      return fld as TauriCommandMap[K]["result"];
    }
    case "update_folder": {
      const id = String(a.id);
      const idx = mockState.folders.findIndex((f) => f.id === id);
      if (idx < 0) throw new Error("Folder not found");
      mockState.folders[idx] = {
        ...mockState.folders[idx],
        ...(a.input as Partial<ProjectFolder>),
        updatedAt: nowIso(),
      };
      return mockState.folders[idx] as TauriCommandMap[K]["result"];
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
    default:
      throw new Error(`Unhandled mock command: ${String(command)}`);
  }
}
