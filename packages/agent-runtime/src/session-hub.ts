import { BackgroundTasks } from "./background.js";
import { permits } from "./role.js";
import { fileWatch } from "./file-watch.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, toNamespacedPath } from "node:path";
import { stat } from "node:fs/promises";
import {
  calculateContextTokens, createAgentSession, createEditToolDefinition, createFindToolDefinition,
  createGrepToolDefinition, createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  DefaultResourceLoader, defineTool, getAgentDir, ModelRuntime, type Skill,
  SessionManager, SettingsManager, type AgentSession, type AgentSessionEvent, type FileEntry, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
// Pi 1.8 does not re-export the resolver that its SDK uses for new sessions.
import { findInitialModel } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { MessageTokenUsage, RuntimeRpcMethods, SessionContextUsage, SessionEventPayload, SessionSkillEntry } from "@marisa/shared";
import { ApprovalPolicy, guardedTools, modelClassifier } from "./approval.js";
import { HostClient } from "./host-client.js";
import { isExtensionTool, LocalMcpBridge, mcpExtensions, mcpToolPatterns, testMcpConnection } from "./mcp.js";
import { remoteMcpExtensions } from "./remote-mcp.js";
import { configureRuntimeNetwork, runtimeFetch } from "./net.js";
import { CodexLogin } from "./codex-login.js";
import { contextInputs, measureContextUsage, modelContextWindow, modelId, recordContextInputs } from "./context-usage.js";
import { restoreSideMessage, SideHistory } from "./side-history.js";
import { orientation } from "./prompt.js";
import {
  bashProxyHook, CUSTOM_PROVIDER_PREFIX, customThinkingLevel, installLocalModelGateway,
  remoteModelRuntime, syncCustomModels,
} from "./proxy-hooks.js";
import { RpcError, RpcTransport, isRecord } from "./rpc-transport.js";
import { eventTranslator } from "./session-events.js";
import { generateSessionTitle } from "./session-title.js";
import { Questions } from "./tools/ask-user-question.js";
import { todoTool } from "./tools/todo.js";
import { replayFromBranch } from "./tools/todo-state.js";
import { marisaTools, registerTools } from "./tools/index.js";
import { imSendTool } from "./tools/im.js";
import { artifactTool } from "./tools/artifact.js";
import { SessionBrowser, browserTool } from "./tools/browser.js";
import { webFetchTool } from "./tools/web-fetch.js";
import { webSearchTool } from "./tools/web-search.js";
import {
  WORKSPACE_SKILL_SOURCES, discoverWorkspaceSkills, expandSkillPrompt, isLexicallyWithin,
  openWorkspaceSkillHandle, type WorkspaceSkillHandle, type WorkspaceSkillRef,
} from "./workspace-skills.js";
import pkg from "../package.json" with { type: "json" };

type Methods = RuntimeRpcMethods;
type Open = Methods["session.open"]["params"];
type Update = Methods["session.updateConfig"]["params"];
type QueueInput = Methods["session.steer"]["params"] & { turnId?: number };
export type Mode = Methods["runtime.ping"]["result"]["mode"];
export const version = pkg.version;

function modelByName(runtime: ModelRuntime, name?: string | null, required = true) {
  if (!name) return undefined;
  const split = name.indexOf("/");
  const model = split >= 0 ? runtime.getModel(name.slice(0, split), name.slice(split + 1)) :
    runtime.getModels().find(m => m.id === name);
  if (!model && required) throw new RpcError(-32602, "Unknown model: " + name);
  return model;
}

async function resolveDefaultModel(runtime: ModelRuntime, settings: SettingsManager) {
  const { model } = await findInitialModel({
    modelRuntime: runtime, scopedModels: [], isContinuing: false,
    defaultProvider: settings.getDefaultProvider(), defaultModelId: settings.getDefaultModel(),
  });
  return model;
}

function thinkingLevel(level?: string | null): ThinkingLevel | undefined {
  if (level == null) return undefined;
  switch (level) {
    case "off": case "minimal": case "low": case "medium": case "high": case "xhigh": case "max": return level;
    default: throw new RpcError(-32602, "Unknown thinking level: " + level);
  }
}

function appendHistoryLine(entries: FileEntry[], id: string, line: string) {
  let entry: unknown;
  try { entry = JSON.parse(line); } catch { throw new RpcError(-32602, "Invalid session JSONL entry"); }
  if (!isRecord(entry) || typeof entry.type !== "string") throw new RpcError(-32602, "Invalid session JSONL entry");
  if (entries.length === 0 ? entry.type !== "session" || entry.id !== id : entry.type === "session") {
    throw new RpcError(-32602, "Invalid session JSONL header");
  }
  entries.push(entry as unknown as FileEntry);
}

function replayForkMainContext(entries: readonly FileEntry[]): string | null {
  let ctx: string | null = null;
  for (const entry of entries) {
    if (
      entry.type === "custom" &&
      entry.customType === "marisa-fork-context" &&
      isRecord(entry.data) &&
      typeof entry.data.mainSessionContext === "string" &&
      entry.data.mainSessionContext.trim().length > 0
    ) {
      ctx = entry.data.mainSessionContext;
    }
  }
  return ctx;
}

interface Live {
  browser: SessionBrowser;
  background: BackgroundTasks;
  pi: AgentSession;
  manualCompaction?: { aborted: boolean; done: Promise<void> };
  acceptingQueue: boolean;
  queuedTeamMail: Set<string>;
  recordedTeamMail: Set<string>;
  activeTurn(): number | undefined;
  workspaceHandle?: WorkspaceSkillHandle;
  workspaceSkills: Map<string, WorkspaceSkillRef>;
  userSkills: Map<string, SessionSkillEntry>;
  params: Open;
  sideHistory?: SideHistory;
  approval: ApprovalPolicy;
  questions: Questions;
  beginPrompt(): (error?: string) => void;
  reportPromptError(message: string): void;
  flush(): void;
  nextContext(): { contextUsage: SessionContextUsage; contextSeq: number } | undefined;
  emitContext(): void;
  emit(payload: SessionEventPayload): void;
}

export class SessionHub {
  private opening = new Map<string, Promise<Live | undefined>>();
  private sessions = new Map<string, Live>();
  private operations = new Map<string, Promise<void>>();
  private closing = new Map<string, Promise<{ closed: boolean }>>();
  private disposalErrors = new Map<string, unknown>();
  private localModels?: Promise<ModelRuntime>;
  private codexLogin = new CodexLogin(() => this.runtime());
  private stopped = false;
  private mcpShutdown = new AbortController();
  private mcpTests = new Set<Promise<unknown>>();
  private mcpBridge: LocalMcpBridge;
  private invocations = 0;
  private lastTurnId = 0;
  private host: HostClient;
  get activeSessions() { return this.sessions.size + this.opening.size; }

  get idle() {
    return (
      this.invocations === 0 &&
      !this.codexLogin.active &&
      !this.operations.size &&
      !this.opening.size &&
      [...this.sessions.values()].every((live) => live.pi.isIdle && !live.manualCompaction && !live.background.running)
    );
  }

  constructor(private mode: Mode, transport: RpcTransport, private agentDir = getAgentDir()) {
    this.host = new HostClient(transport);
    this.mcpBridge = new LocalMcpBridge(this.agentDir, () => this.runtime(), this.mcpShutdown.signal);
    const requireLocalSidecar = (feature: string) => {
      if (mode !== "local-sidecar") throw new RpcError(-32601, `${feature} requires a local sidecar`);
    };
    const handlers: { [K in keyof Methods]: (p: Methods[K]["params"]) => Methods[K]["result"] | Promise<Methods[K]["result"]> } = {
      "runtime.ping": () => ({
        mode,
        version,
        activeSessions: this.activeSessions,
        images: true,
        roles: true,
        marisaDocs: true,
        memoryPlugin: true,
        pluginMcp: mode === "local-sidecar",
        openVikingMemory: mode === "local-sidecar",
        customModels: true,
        modelProxy: mode === "local-sidecar",
        agentTools: true,
        teamMail: true,
        serverBash: true,
        sideChat: true,
        sideChatTools: true,
        sideChatHistory: true,
        historyChunks: true,
        contextUsage: true,
        manualCompaction: true,
        turnIds: true,
        approvalRecheck: true,
        networkSettings: true,
        codexLogin: mode === "local-sidecar",
        sessionTitle: mode === "local-sidecar",
        mcp: mode === "local-sidecar",
        skillsConfig: mode === "local-sidecar",
        remoteMcpBridge: true,
        inlineSkills: true,
      }),
      "runtime.configureNetwork": p => {
        configureRuntimeNetwork(p);
        return { ok: true };
      },
      "runtime.testMcpServer": p => {
        if (mode !== "local-sidecar") throw new RpcError(-32601, "MCP connection tests require a local sidecar");
        const test = testMcpConnection(p, this.agentDir, () => this.runtime(), this.mcpShutdown.signal, runtimeFetch(p.fetchProxyUrl));
        this.mcpTests.add(test);
        return test.finally(() => this.mcpTests.delete(test));
      },
      "runtime.mcp.listTools": p => {
        requireLocalSidecar("MCP bridge");
        return this.mcpBridge.listTools(p);
      },
      "runtime.mcp.callTool": p => {
        requireLocalSidecar("MCP bridge");
        return this.mcpBridge.callTool(p);
      },
      "runtime.mcp.listResources": p => {
        requireLocalSidecar("MCP bridge");
        return this.mcpBridge.listResources(p);
      },
      "runtime.mcp.listResourceTemplates": p => {
        requireLocalSidecar("MCP bridge");
        return this.mcpBridge.listResourceTemplates(p);
      },
      "runtime.mcp.readResource": p => {
        requireLocalSidecar("MCP bridge");
        return this.mcpBridge.readResource(p);
      },
      "runtime.mcp.cancel": p => {
        requireLocalSidecar("MCP bridge");
        return this.mcpBridge.cancel(p.requestId);
      },
      "runtime.codexLogin": p => {
        if (mode !== "local-sidecar") throw new RpcError(-32601, "Sign-in is available on the desktop only");
        return this.codexLogin.handle(p);
      },
      "runtime.listModels": async () => ({ models: await this.models() }),
      "runtime.generateSessionTitle": p => this.generateTitle(p),
      "session.browser": async p => (await this.get(p.sessionId)).browser.display(p.input),
      "session.open": p => this.open(p),
      "session.prompt": p => this.withSession(p.sessionId, live => this.prompt(live, p)),
      "session.compact": p => this.withSession(p.sessionId, live => this.compact(live, p)),
      "session.teamMessage": p => this.withSession(p.sessionId, live => this.teamMessage(live, p)),
      "session.steer": (p: QueueInput) => this.withSession(p.sessionId, async live => this.queue(live, p.text, "steer", p.turnId,p.images)),
      "session.followUp": (p: QueueInput) => this.withSession(p.sessionId, async live => this.queue(live, p.text, "followUp", p.turnId,p.images)),
      "session.backgroundStop": p => this.sessions.get(p.sessionId)?.background.stop(p.id) ?? {stopped: false},
      "session.abort": p => this.withSession(p.sessionId, async ({ pi, manualCompaction }) => {
        if (!manualCompaction && pi.isIdle && !pi.agent.state.isStreaming &&
            !pi.agent.hasQueuedMessages() && pi.pendingMessageCount === 0) {
          return { aborted: false };
        }
        pi.clearQueue();
        await pi.abort();
        await manualCompaction?.done;
        return { aborted: true };
      }),
      "session.updateConfig": p => this.withSession(p.sessionId, live => this.update(live, p)),
      "session.close": p => this.close(p.sessionId),
      "question.resolve": response => ({ ok: [...this.sessions.values()].some(live => live.questions.resolve(response)) }),
      "approval.resolve": decision => {
        for (const live of this.sessions.values()) {
          if (live.approval.resolve(decision)) return { ok: true };
        }
        return { ok: false };
      },
    };
    for (const [method, fn] of Object.entries(handlers)) transport.on(method, async params => {
      if (this.stopped) throw new RpcError(-32000, "Runtime is closing");
      if (!isRecord(params)) throw new RpcError(-32602, "Expected named parameters");
      this.invocations++;
      try { return await fn(params as never); }
      finally { this.invocations--; }
    });
  }

  private async get(id: string) {
    if (this.closing.has(id)) throw new RpcError(-32001, "Session is closing");
    const live = this.sessions.get(id) ?? await this.opening.get(id);
    if (!live) throw new RpcError(-32001, "Session is closed or missing: " + id);
    return live;
  }

  // Serialize configuration changes and prompt acceptance for the same session.
  // The accepted Pi turn continues independently, so abort and steering remain available.
  private withSession<T>(id: string, operation: (live: Live) => Promise<T>): Promise<T> {
    const opening = this.get(id);
    const previous = this.operations.get(id);
    const result = Promise.all([previous, opening]).then(([, live]) => operation(live));
    const tail = result.then(() => {}, () => {});
    this.operations.set(id, tail);
    void tail.then(() => { if (this.operations.get(id) === tail) this.operations.delete(id); });
    return result;
  }

  private runtime(config?: Open["proxyConfig"]) {
    if (this.mode === "remote-agent") return remoteModelRuntime(config);
    return this.localModels ??= ModelRuntime.create({ authPath: this.agentDir + "/auth.json", modelsPath: this.agentDir + "/models.json" })
      .then(installLocalModelGateway)
      .catch(error => { this.localModels = undefined; throw error; });
  }

  private async models() {
    const runtime = await this.runtime();
    return runtime.getModels().filter(model => !model.provider.startsWith(CUSTOM_PROVIDER_PREFIX)).map(({ provider, id, name, contextWindow }) => ({
      provider, id, name, contextWindow: modelContextWindow(contextWindow), fullId: provider + "/" + id, hasAuth: runtime.hasConfiguredAuth(provider),
    }));
  }

  private async generateTitle(p: Methods["runtime.generateSessionTitle"]["params"]) {
    if (this.mode !== "local-sidecar") {
      throw new RpcError(-32601, "Session title generation is available on the desktop only");
    }
    const runtime = await this.runtime();
    if (p.customModelGateway !== undefined) {
      syncCustomModels(runtime, p.customModelGateway ?? null);
    }
    const settings = SettingsManager.create(this.agentDir, this.agentDir, { projectTrusted: false });
    const model = modelByName(runtime, p.model, false) ?? await resolveDefaultModel(runtime, settings);
    if (!model) {
      throw new RpcError(-32602, "No available model to generate session title");
    }
    const title = await generateSessionTitle(runtime, model, p);
    return { title };
  }

  private async open(p: Open) {
    const id = p.session?.id;
    const validHistory = p.initialJsonlBytes === undefined ? Array.isArray(p.initialJsonlLines) :
      p.initialJsonlLines === undefined && Number.isSafeInteger(p.initialJsonlBytes) && p.initialJsonlBytes > 0;
    if (!id || !p.context || !p.rootSessionId || !validHistory ||
      !["project", "folder", "subagent"].includes(p.session.scope) ||
      !["ask", "smart", "auto"].includes(p.session.approvalMode)) throw new RpcError(-32602, "Invalid session.open parameters");
    if (p.readOnly) throw new RpcError(-32602, "Update Marisa to use Side Chat tools with this agent");
    if ((this.mode === "local-sidecar") !== (p.session.nodeHost === "local") ||
      (p.session.scope === "project" && (this.mode !== "local-sidecar" || p.cwd !== null))) {
      throw new RpcError(-32602, "Invalid session host or coordinator cwd");
    }
    const entries: FileEntry[] = [];
    for (const line of p.initialJsonlLines ?? []) appendHistoryLine(entries, id, line);
    if (this.closing.has(id)) throw new RpcError(-32001, "Session is closing");
    if (this.disposalErrors.has(id)) throw this.disposalErrors.get(id);
    let live = this.sessions.get(id);
    if (!live) {
      let started = this.opening.get(id);
      if (!started) {
        started = this.createForOpen(p, entries);
        this.opening.set(id, started);
      }
      live = await started;
      if (!live) throw new RpcError(-32001, "Session open cancelled");
    }
    if (
      !!p.mcpBridge !== !!live.params.mcpBridge ||
      (p.session.sessionKind ?? "standard") !== (live.params.session.sessionKind ?? "standard") ||
      p.session.parentSessionId !== live.params.session.parentSessionId ||
      p.cwd !== live.params.cwd ||
      p.session.scope !== live.params.session.scope ||
      p.session.nodeHost !== live.params.session.nodeHost ||
      p.session.projectId !== live.params.session.projectId ||
      p.session.folderId !== live.params.session.folderId ||
      p.rootSessionId !== live.params.rootSessionId ||
      !isDeepStrictEqual(p.session.role, live.params.session.role) ||
      !isDeepStrictEqual(p.proxyConfig ?? null, live.params.proxyConfig ?? null)
    ) {
      throw new RpcError(-32602, "Session binding changed. Close the session before reopening it.");
    }
    if (p.effectiveModel !== undefined || p.effectiveThinkingLevel !== undefined || p.mainSessionContext !== undefined || p.emitContextUpdates !== undefined) {
      await this.withSession(id, async bound => {
        if (p.emitContextUpdates !== undefined) bound.params.emitContextUpdates = p.emitContextUpdates;
        if (p.effectiveModel !== undefined || p.effectiveThinkingLevel !== undefined) await this.applyTurnSettings(bound, p);
        if (p.mainSessionContext !== undefined) bound.params.mainSessionContext = p.mainSessionContext;
        bound.flush();
        bound.emitContext();
      });
    }
    const { pi } = live;
    return { sessionId: id, model: modelId(pi.model?.provider, pi.model?.id) };
  }

  private async readHistory(id: string, bytes: number, entries: FileEntry[]) {
    let tail = "";
    let offset = 0;
    while (offset < bytes) {
      const chunk = await this.host.call("host.session.historyChunk", { sessionId: id, offset });
      if (this.closing.has(id)) throw new RpcError(-32001, "Session open cancelled");
      const size = typeof chunk?.text === "string" ? Buffer.byteLength(chunk.text) : 0;
      if (!size || offset + size > bytes) {
        throw new RpcError(-32602, "Invalid session JSONL chunk");
      }
      offset += size;
      // A single image entry may span many frames. Keep only the incomplete line.
      const lines = chunk.text.split("\n");
      lines[0] = tail + lines[0];
      tail = lines.pop()!;
      for (const line of lines) appendHistoryLine(entries, id, line);
    }
    if (tail) appendHistoryLine(entries, id, tail);
  }

  private async createForOpen(p: Open, entries: FileEntry[]) {
    const id = p.session.id;
    try {
      if (p.initialJsonlBytes !== undefined) {
        await this.readHistory(id, p.initialJsonlBytes, entries);
        if (this.closing.has(id)) return undefined;
      }
      const live = await this.create(p, entries);
      if (this.closing.has(id)) {
        await this.dispose(id, live.pi, live.workspaceHandle);
        return undefined;
      }
      this.sessions.set(id, live);
      return live;
    } finally { this.opening.delete(id); }
  }

  private async create(params: Open, entries: FileEntry[]): Promise<Live> {
    const { session, rootSessionId, context, proxyConfig } = params;
    const cwd = params.cwd ?? this.agentDir;
    if (session.scope !== "project" && (!params.cwd || !isAbsolute(cwd) || !(await stat(cwd)).isDirectory())) {
      throw new RpcError(-32602, "Folder sessions require an absolute directory");
    }
    const remote = this.mode === "remote-agent";
    // Rust resolves the desktop proxy chain and passes its loopback forward proxy here;
    // web search and MCP servers must never fall back to a direct connection behind it.
    const webFetch = runtimeFetch(proxyConfig?.fetchProxyUrl);
    const runtime = await this.runtime(proxyConfig);
    syncCustomModels(runtime, params.customModelGateway ?? null);
    const modelName = params.effectiveModel !== undefined ? params.effectiveModel : session.model || context.project.defaultModel;
    const trust = { projectTrusted: false };
    const settings = remote ? SettingsManager.inMemory({}, trust) : SettingsManager.create(cwd, this.agentDir, trust);
    const model = modelName ? modelByName(runtime, modelName, params.effectiveModel !== undefined || !modelName.startsWith(CUSTOM_PROVIDER_PREFIX))
      : await resolveDefaultModel(runtime, settings);
    // reload() resolves packages before it checks noExtensions. Give resource discovery
    // an install-free snapshot while preserving Pi's file-backed user preferences.
    const resourceSettings = SettingsManager.inMemory({ ...settings.getGlobalSettings(), packages: [] }, trust);
    const workspaceHandle = session.scope === "project" ? undefined : openWorkspaceSkillHandle(cwd);
    const workspaceSkillRoots = session.scope === "project" ? []
      : WORKSPACE_SKILL_SOURCES.map(source => join(cwd, source, "skills"));
    let pi: AgentSession | undefined;
    try {
      const sideChat = session.sessionKind === "side_chat";
      let lastProjectedSideContext: string | undefined;
      const manager = SessionManager.inMemory(cwd, { id: session.id }, entries.length ? entries.map(restoreSideMessage) : undefined);
      const assistantEntryIds = new WeakMap<object, string>();
      const pendingMessageIds = new WeakMap<object, string>();
      const pendingTimings = new WeakMap<object, { messageId: string; usage: MessageTokenUsage }>();
      const pendingSideContexts = new WeakMap<object, string>();
      const pendingContextInputs = new WeakMap<object, string>();
      let cursor = manager.getEntryCount();
      let needsHeader = entries.length === 0;
      let sideHistory: SideHistory | undefined;
      if (sideChat && params.parentHistoryBytes !== undefined) {
        sideHistory = new SideHistory(this.host, session.id, manager);
        await sideHistory.fork(params.parentHistoryBytes);
      }
      const flush = () => {
        if (!needsHeader && manager.getEntryCount() === cursor) return;
        let added = manager.getEntries().slice(cursor);
        const entryTimings = [];
        const entryMessageIds = [];
        const entrySideContexts = [];
        let appendedInputs = false;
        for (const entry of added) {
          if (entry.type !== "message" || entry.message.role !== "assistant" || !entry.id) continue;
          assistantEntryIds.set(entry.message, entry.id);
          const messageId = pendingMessageIds.get(entry.message);
          if (messageId) {
            entryMessageIds.push({ entryId: entry.id, messageId });
            pendingMessageIds.delete(entry.message);
          }
          const timing = pendingTimings.get(entry.message);
          if (timing) {
            entryTimings.push({ entryId: entry.id, ...timing });
            pendingTimings.delete(entry.message);
          }
          const sideContext = pendingSideContexts.get(entry.message);
          if (sideContext !== undefined) {
            entrySideContexts.push({ entryId: entry.id, mainContext: sideContext });
            pendingSideContexts.delete(entry.message);
          } else if (sideChat && lastProjectedSideContext !== undefined) {
            entrySideContexts.push({ entryId: entry.id, mainContext: lastProjectedSideContext });
          }
          const signature = pendingContextInputs.get(entry.message);
          if (signature !== undefined) {
            recordContextInputs(manager, entry.id, signature);
            pendingContextInputs.delete(entry.message);
            appendedInputs = true;
          }
        }
        if (appendedInputs) added = manager.getEntries().slice(cursor);
        const lines = added.map(entry => JSON.stringify(sideHistory?.hide(entry) ?? entry));
        if (needsHeader) lines.unshift(JSON.stringify(manager.getHeader()));
        const batch = { sessionId: session.id, lines, batchId: randomUUID(), entryTimings, entryMessageIds,
          ...(entrySideContexts.length > 0 ? { entrySideContexts } : {}) };
        if (sideHistory && lines.reduce((bytes, line) => bytes + Buffer.byteLength(line), 0) > 2 * 1024 * 1024) {
          sideHistory.emitLargeBatch(batch);
        } else this.host.emit("event.jsonlAppend", batch);
        cursor += added.length;
        needsHeader = false;
      };
      let turnId: number | undefined;
      let turnPrestarted = false;
      let startPreTurn: (() => number) | undefined;
      const currentTurn = () => {
        if (turnId === undefined) throw new Error("Session turn has settled");
        return turnId;
      };
      const ensureTurn = () => {
        if (turnId !== undefined) return turnId;
        if (!startPreTurn) throw new Error("Session turn has settled");
        return startPreTurn();
      };
      const emit = (payload: SessionEventPayload) => this.host.emit("event.session", {
        sessionId: session.id, rootSessionId, timestamp: new Date().toISOString(),
        payload: payload.kind === "status_changed" && turnId !== undefined ? { ...payload, turnId } : payload,
      });
      const allowed = (name: string) => permits(session.role, name);
      const coordinator = session.scope === "project";
      const approval = new ApprovalPolicy(this.host, { projectId: session.projectId, sessionId: session.id, rootSessionId, cwd, nodeHost: session.nodeHost },
        modelClassifier(runtime, () => modelByName(runtime, params.smartApprovalModel) ?? pi?.model), currentTurn, session.approvalMode,
        name => pi?.getToolDefinition(name)?.annotations);
      const guarded = guardedTools(approval);
      const background = new BackgroundTasks(this.host, session);
      const canBackground = allowed("background");
      const watchFile = fileWatch(cwd, (path, status) =>
        this.host.emit("event.fileWrite", { sessionId: session.id, path, status })
      );
      const nativeTools = coordinator
        ? []
        : [
            watchFile(
              defineTool(
                createReadToolDefinition(cwd, { autoResizeImages: settings.getImageAutoResize() })
              )
            ),
            guarded(watchFile(createWriteToolDefinition(cwd))),
            guarded(watchFile(createEditToolDefinition(cwd))),
            guarded(
              background.shellTool(
                cwd,
                remote
                  ? { spawnHook: bashProxyHook(proxyConfig) }
                  : { shellPath: settings.getShellPath(), commandPrefix: settings.getShellCommandPrefix() }
              )
            ),
            defineTool(createGrepToolDefinition(cwd)),
            defineTool(createFindToolDefinition(cwd)),
            defineTool(createLsToolDefinition(cwd)),
          ];
      const questions = new Questions();
      const initialTodos = replayFromBranch(entries);
      const inheritedMainContext = replayForkMainContext(manager.getBranch());
      const tools = [...nativeTools, ...marisaTools(this.host, session, currentTurn, guarded, context)];
      if (canBackground) tools.push(background.control());
      if (!session.parentSessionId) tools.push(imSendTool(this.host, session, guarded));
      tools.push(artifactTool(this.host, session, guarded));
      const browser = new SessionBrowser(proxyConfig?.fetchProxyUrl);
      tools.push(browserTool(browser, guarded, { cwd: params.cwd, canRead: allowed("read") }));
      tools.push(webFetchTool(this.host, session, guarded));
      if (params.webSearchProvider) tools.push(webSearchTool(params.webSearchProvider, guarded, webFetch));
      tools.push(questions.tool(this.host, {
        sessionId: session.id, rootSessionId, cwd, nodeHost: session.nodeHost,
      }, currentTurn));
      let effectivePromptBase: string | undefined;
      const sideSystemPrompt = (base: string) => {
        const mainCtx = params.mainSessionContext || inheritedMainContext;
        return mainCtx
          ? base + "\n\nMain conversation transcript (reference only)\n" + mainCtx
          : base;
      };
      const workspaceSkills = new Map<string, WorkspaceSkillRef>();
      const userSkills = new Map<string, SessionSkillEntry>();
      const remoteMcp = remote && params.mcpBridge === true;
      const mcp =
        (!remote || remoteMcp) &&
        (!session.role?.tools ||
          session.role.tools.some((name) => isExtensionTool(name) && allowed(name)));
      const extensions = mcp
        ? (remoteMcp
            ? remoteMcpExtensions(this.host, session.id, ensureTurn)
            : mcpExtensions(this.agentDir, this.mcpShutdown.signal, params.mcpConfig, webFetch, {
                manager, allowed, isImported: sideHistory?.isImported.bind(sideHistory),
              }))
        : [];
      const skillsConfig = params.skillsConfig ?? undefined;
      const inlinePromptTemplates = remote && Array.isArray(params.promptTemplates) ? params.promptTemplates : undefined;
      const globalAgents = remote ? params.globalAgentsContent?.replace(/^\uFEFF/, "") : undefined;
      const projectPrompt = context.project.systemPrompt;
      const loader = new DefaultResourceLoader({
        cwd, agentDir: this.agentDir, settingsManager: resourceSettings, packageCommandOutput: "capture",
        additionalSkillPaths: [],
        agentsFilesOverride: ({ agentsFiles }) => {
          const files = [...agentsFiles];
          // Pi puts its user-level context first when one exists.
          if (projectPrompt?.trim()) {
            const hasGlobal = files.length && dirname(files[0].path) === resolve(this.agentDir);
            files.splice(hasGlobal ? 1 : 0, 0, { path: "Marisa project instructions", content: projectPrompt });
          }
          if (globalAgents) files.unshift({ path: "Marisa global AGENTS.md", content: globalAgents });
          return { agentsFiles: files };
        },
        promptsOverride: inlinePromptTemplates ? () => ({
          prompts: inlinePromptTemplates
            .filter(t => typeof t.name === "string" && t.name.trim().length > 0 && typeof t.content === "string")
            .map(t => ({
              name: t.name,
              description: typeof t.description === "string" ? t.description : "",
              ...(typeof t.argumentHint === "string" && t.argumentHint ? { argumentHint: t.argumentHint } : {}),
              content: t.content,
              filePath: typeof t.filePath === "string" ? t.filePath : `inline:${t.name}.md`,
              sourceInfo: {
                path: typeof t.filePath === "string" ? t.filePath : `inline:${t.name}.md`,
                source: "inline",
                scope: "user" as const,
                origin: "top-level" as const,
              },
            })),
          diagnostics: [],
        }) : undefined,
        skillsOverride: ({ skills, diagnostics }) => {
          workspaceSkills.clear();
          userSkills.clear();
          const merged = new Map<string, Skill>();
          if (workspaceHandle) {
            for (const { skill, ref } of discoverWorkspaceSkills(workspaceHandle)) {
              if (merged.has(skill.name)) continue;
              merged.set(skill.name, skill);
              workspaceSkills.set(skill.name, ref);
            }
          }
          if (skillsConfig) {
            for (const entry of skillsConfig.skills) {
              if (merged.has(entry.name) || typeof entry.name !== "string" || !entry.name.trim()
                || typeof entry.body !== "string" || typeof entry.description !== "string"
                || typeof entry.filePath !== "string" || typeof entry.baseDir !== "string") continue;
              const isInline = remote || skillsConfig.inline === true || entry.inline === true;
              if (isInline) {
                userSkills.set(entry.name, { ...entry, inline: true });
                merged.set(entry.name, {
                  name: entry.name,
                  description: entry.description,
                  disableModelInvocation: entry.disableModelInvocation === true,
                  filePath: entry.filePath,
                  baseDir: entry.baseDir,
                  sourceInfo: { path: entry.filePath, source: "inline", scope: "user", origin: "top-level", baseDir: entry.baseDir },
                });
                continue;
              }
              if (typeof entry.sourceRoot !== "string"
                || !isAbsolute(entry.sourceRoot) || !isAbsolute(entry.baseDir) || !isAbsolute(entry.filePath)
                || !isLexicallyWithin(entry.sourceRoot, entry.baseDir) || !isLexicallyWithin(entry.baseDir, entry.filePath)) continue;
              try {
                const sourceRoot = realpathSync(entry.sourceRoot);
                const baseDir = realpathSync(entry.baseDir);
                const filePath = realpathSync(entry.filePath);
                // Rust supplies a canonical source root. A new alias here means the root itself moved.
                if (relative(toNamespacedPath(sourceRoot), toNamespacedPath(entry.sourceRoot)) !== ""
                  || !isLexicallyWithin(sourceRoot, baseDir) || !isLexicallyWithin(baseDir, filePath)
                  || !statSync(filePath).isFile()) continue;
                userSkills.set(entry.name, { ...entry, filePath, baseDir });
                merged.set(entry.name, { name: entry.name, description: entry.description,
                  disableModelInvocation: entry.disableModelInvocation, filePath, baseDir,
                  sourceInfo: { path: filePath, source: "local", scope: "user", origin: "top-level", baseDir } });
              } catch { /* Removed or inaccessible since the settings snapshot. */ }
            }
          } else {
            for (const skill of skills) {
              if (merged.has(skill.name) || workspaceHandle && (remote || skill.sourceInfo?.scope === "project"
                || workspaceSkillRoots.some(dir => isLexicallyWithin(dir, skill.filePath))
                || isLexicallyWithin(cwd, skill.filePath) || isLexicallyWithin(workspaceHandle.realCwd, skill.filePath))) continue;
              merged.set(skill.name, skill);
            }
          }
          return { skills: [...merged.values()], diagnostics };
        },
        noExtensions: true, noThemes: true, noSkills: remote || !!skillsConfig, noPromptTemplates: remote,
        extensionFactories: [...extensions.map(factory => background.mcp(factory, allowed)), extension => {
          const todos = todoTool(initialTodos, details => {
            extension.appendEntry("rpiv-todo-state", details);
            flush();
            emit({ kind: "todo_updated", tasks: details.tasks, nextId: details.nextId, action: details.action });
          });
          registerTools(
            extension,
            [...tools, todos]
              .filter((t) => allowed(t.name))
              .map((t) => (canBackground ? background.wrap(t) : t))
          );
          extension.on("tool_execution_start", e => {
            if (e.toolName === "ask_user_question") questions.captureBounds(e.toolCallId, e.args);
          });
          extension.on("message_end", ({ message }) => {
            if (message.role !== "toolResult" || message.toolName !== "ask_user_question") return;
            const result = questions.validationResult(message.toolCallId, true);
            if (message.isError && result) return { message: { ...message, ...result, isError: false } };
          });
          extension.on("before_agent_start", e => {
            const base = orientation(session, context, e.systemPrompt);
            effectivePromptBase = base;
            if (sideChat && !sideHistory) lastProjectedSideContext = params.mainSessionContext ?? "";
            return { systemPrompt: sideSystemPrompt(base) };
          });
          extension.on("tool_call", (call, ctx) =>
            allowed(call.toolName)
              ? approval.check(call, ctx.signal)
              : { block: true, reason: "Tool disabled for this role" }
          );
        }],
      });
      await loader.reload();
      const names = [...tools.map((t) => t.name), "todo"].filter(allowed);
      ({ session: pi } = await createAgentSession({
        cwd,
        agentDir: this.agentDir,
        settingsManager: settings,
        modelRuntime: runtime,
        sessionManager: manager,
        resourceLoader: loader,
        noTools: coordinator || !!session.role ? "builtin" : undefined,
        tools: mcp ? [...names, ...mcpToolPatterns] : names,
        model,
        thinkingLevel:
          thinkingLevel(
            params.effectiveThinkingLevel !== undefined
              ? params.effectiveThinkingLevel
              : session.thinkingLevel
          ) ?? customThinkingLevel(runtime, model),
      }));
      await pi.bindExtensions({ mode: "rpc", onError: error => console.error(error.error) });
      // Reconcile historical tool lists with the current role after promotion or an app update.
      if (session.sessionKind || session.role) {
        pi.setActiveToolsByName(
          [
            ...names,
            ...(mcp ? ["tool_search", ...pi.getActiveToolNames().filter(isExtensionTool)] : []),
          ].filter(allowed)
        );
      }
      const agentSession = pi;
      const responseInputs = new WeakMap<object, string>();
      let requestSignature: string | undefined;
      const currentPrompt = () => {
        const base = effectivePromptBase ?? orientation(session, context, agentSession.systemPrompt);
        return sideSystemPrompt(base);
      };
      // Only legacy hosts supply a changing text snapshot. Modern Side Chats
      // use the same stable system prompt for every request in a run.
      const projectContext = pi.agent.transformContext;
      pi.agent.transformContext = async (messages, signal) => {
        const projected = projectContext ? await projectContext(messages, signal) : messages;
        const prompt = currentPrompt();
        requestSignature = contextInputs(agentSession, prompt).signature;
        const head = projected[0];
        if (!sideChat || sideHistory || head?.role !== "system" || effectivePromptBase === undefined) return projected;
        lastProjectedSideContext = params.mainSessionContext ?? "";
        return [{ ...head, content: prompt }, ...projected.slice(1)];
      };
      const active = new Set(pi.getActiveToolNames());
      if (
        names.some((name) => !active.has(name)) ||
        [...active].some(
          (name) => !allowed(name) || (!names.includes(name) && !(mcp && isExtensionTool(name)))
        )
      )
        throw new Error("Pi tool registration mismatch");
      const translate = eventTranslator(emit, message => assistantEntryIds.get(message),
        (message, messageId, usage) => pendingTimings.set(message, { messageId, usage }),
        (message, messageId) => {
          pendingMessageIds.set(message, messageId);
          if (sideChat && lastProjectedSideContext !== undefined) {
            pendingSideContexts.set(message, lastProjectedSideContext);
          }
        });
      let promptFinished: ((error?: string) => void) | undefined;
      let pendingSettlement: Extract<AgentSessionEvent, { type: "agent_settled" }> | undefined;
      const settle = (event: NonNullable<typeof pendingSettlement>) => {
        translate(event);
        turnId = undefined;
      };
      // Pi normally emits agent_settled before the owning prompt resolves or rejects.
      // Preparation after admission can also fail before Pi enters its finally block.
      const reportPromptError = (message: string) => translate({ type: "prompt_error", message });
      const beginPrompt = () => {
        if (pendingSettlement) promptFinished?.();
        const finish = (error?: string) => {
          if (promptFinished !== finish) return;
          promptFinished = undefined;
          const event = pendingSettlement;
          pendingSettlement = undefined;
          if (!event && this.closing.has(session.id)) return;
          if (error !== undefined) reportPromptError(error);
          settle(event ?? { type: "agent_settled", aborted: false });
        };
        promptFinished = finish;
        return finish;
      };
      let contextSeq = 0;
      let previousContext: Omit<ReturnType<typeof measureContextUsage>, "updatedAt"> | undefined;
      const nextContext = () => {
        if (params.emitContextUpdates !== true) {
          previousContext = undefined;
          return undefined;
        }
        const contextUsage = measureContextUsage(agentSession, currentPrompt(), responseInputs);
        const { updatedAt, ...values } = contextUsage;
        if (isDeepStrictEqual(values, previousContext)) return undefined;
        previousContext = values;
        return { contextUsage, contextSeq: ++contextSeq };
      };
      const emitContext = () => {
        const next = nextContext();
        if (next) emit({ kind: "context_updated", ...next });
      };
      const recordedTeamMail = new Set<string>();
      for (const entry of manager.getBranch()) {
        if (entry.type === "custom_message" && entry.customType === "marisa-team-message" &&
            isRecord(entry.details) && typeof entry.details.id === "string") recordedTeamMail.add(entry.details.id);
      }
      const live: Live = {
        browser,
        pi,
        background,
        queuedTeamMail: new Set<string>(),
        recordedTeamMail,
        sideHistory,
        params,
        approval,
        questions,
        flush,
        emit,
        nextContext,
        emitContext,
        beginPrompt,
        reportPromptError,
        acceptingQueue: false,
        activeTurn: () => turnId,
        workspaceHandle,
        workspaceSkills,
        userSkills,
      };
      startPreTurn = () => {
        if (pendingSettlement) promptFinished?.();
        turnId = ++this.lastTurnId;
        turnPrestarted = true;
        live.acceptingQueue = true;
        translate({ type: "agent_start" });
        return turnId;
      };
      pi.subscribe(event => {
        // Pi persists the input after notifying us, then builds the request from the
        // canonical session projection. Never insert a delta inside a pending tool group.
        if (sideHistory && event.type === "message_start" &&
            (event.message.role === "user" || event.message.role === "custom" && event.message.customType === "marisa-team-message")) {
          if (sideHistory.apply()) agentSession.agent.state.messages = manager.buildSessionContext().messages;
        }
        // Pi drains its queues before agent_end and may run post-turn handlers
        // before isIdle changes. Input arriving in that interval needs a resume.
        if (event.type === "agent_start") {
          if (turnPrestarted && turnId !== undefined) {
            turnPrestarted = false;
            live.acceptingQueue = true;
            return;
          }
          if (pendingSettlement) promptFinished?.();
          turnId = ++this.lastTurnId;
          live.acceptingQueue = true;
        }
        if (event.type === "agent_end") live.acceptingQueue = false;
        if (event.type === "tool_execution_end") approval.clearPrepared(event.toolCallId);
        if (event.type === "agent_end" || event.type === "agent_settled") approval.clearPrepared();
        flush();
        if (event.type === "tool_execution_end" && event.isError && event.toolName === "ask_user_question") {
          const result = questions.validationResult(event.toolCallId);
          if (result) return translate({ ...event, result, isError: false });
        }
        if (event.type === "compaction_end" && event.reason === "manual" && live.manualCompaction) {
          // The compact RPC owns this result. A failure must not leak into the next agent turn.
          live.manualCompaction.aborted = event.aborted;
        } else if (event.type === "agent_settled") {
          live.queuedTeamMail.clear();
          if (promptFinished) pendingSettlement = event;
          else if (turnId !== undefined) settle(event);
        } else translate(event);
        if (event.type === "message_end") {
          const message = event.message;
          if (message.role === "custom" && message.customType === "marisa-team-message" &&
              isRecord(message.details) && typeof message.details.id === "string") {
            live.recordedTeamMail.add(message.details.id);
            live.queuedTeamMail.delete(message.details.id);
          }
          const requestSig = message.role === "assistant" ? requestSignature : undefined;
          if (message.role === "assistant") requestSignature = undefined;
          const usage = message.role === "assistant" && message.usage ? calculateContextTokens(message.usage) : 0;
          const signature = message.role === "assistant" && requestSig !== undefined &&
            message.stopReason !== "error" && message.stopReason !== "aborted" &&
            Number.isFinite(usage) && usage > 0
            ? requestSig
            : undefined;
          if (signature !== undefined) {
            responseInputs.set(message, signature);
            pendingContextInputs.set(message, signature);
          }
          // Pi persists this message synchronously after notifying subscribers.
          queueMicrotask(() => {
            if (this.closing.has(session.id)) return;
            flush();
            emitContext();
          });
        } else if (event.type === "compaction_end" || event.type === "turn_end") emitContext();
      });
      if (!this.closing.has(session.id)) {
        flush();
        emit({ kind: "status_changed", status: "idle" });
        emitContext();
        if (initialTodos.tasks.length) emit({ kind: "todo_updated", ...initialTodos });
      }
      return live;
    } catch (error) {
      if (pi) await this.dispose(session.id, pi, workspaceHandle);
      else workspaceHandle?.close();
      throw error;
    }
  }

  private queue(live: Live, text: string, behavior: "steer" | "followUp", turnId?: number, images?: QueueInput["images"]) {
    if (typeof text !== "string" || !text.trim()) throw new RpcError(-32602, "Expected steering text");
    const { pi, acceptingQueue, activeTurn } = live;
    // AgentSession.steer awaits input handlers before inserting. Use the public
    // synchronous Pi agent queue so settlement cannot interleave with insertion.
    if ((turnId !== undefined && turnId !== activeTurn()) || !acceptingQueue || pi.isIdle || !pi.agent.state.isStreaming) {
      return { accepted: false };
    }
    text = expandSkillPrompt(text, live.workspaceHandle, live.workspaceSkills, live.userSkills);
    pi.agent[behavior]({
      role: "user",
      content: [{ type: "text", text }, ...(images ?? [])],
      timestamp: Date.now(),
    });
    return { accepted: true };
  }

  private async teamMessage(live: Live, p: Methods["session.teamMessage"]["params"]) {
    const { pi } = live;
    const mail = p.message;
    if (!mail?.id || !mail.senderId || typeof mail.text !== "string") throw new RpcError(-32602, "Invalid team message");
    if (live.recordedTeamMail.has(mail.id)) return { accepted: true, recorded: true };
    if (live.queuedTeamMail.has(mail.id)) return { accepted: true };
    if (live.manualCompaction) return { accepted: false };
    const prefix = mail.kind === "scheduled" ? "Scheduled self-message\n"
      : mail.kind === "hook" ? "Subscribed agent event (reminder from this session, text from source)\n"
      : "Agent team update\n";
    const custom = { customType: "marisa-team-message", details: mail, display: false,
      content: prefix + JSON.stringify(mail) };
    if (!p.queueOnly) {
      this.updateApprovalModel(live, p.smartApprovalModel);
      await this.applyTurnSettings(live, p);
      if (p.parentHistoryBytes !== undefined) await live.sideHistory?.stage(p.parentHistoryBytes);
      if (p.mainSessionContext !== undefined) live.params.mainSessionContext = p.mainSessionContext;
    }
    if (live.acceptingQueue && pi.agent.state.isStreaming) {
      if (p.turnId !== undefined && p.turnId !== live.activeTurn()) return { accepted: false };
      live.queuedTeamMail.add(mail.id);
      pi.agent.steer({ role: "custom", ...custom, timestamp: Date.now() });
      return { accepted: true };
    }
    if (p.queueOnly || !pi.isIdle) return { accepted: false };

    // Acknowledge admission on agent_start so a sender never waits for the recipient's tools.
    return new Promise<{ accepted: boolean }>((resolve, reject) => {
      const finish = live.beginPrompt();
      const unsubscribe = pi.subscribe(event => {
        if (event.type === "agent_start") resolve({ accepted: true });
      });
      live.queuedTeamMail.add(mail.id);
      void pi.sendCustomMessage(custom, { triggerTurn: true }).then(() => {
        finish();
        resolve({ accepted: true });
      }, error => {
        finish(error instanceof Error ? error.message : String(error));
        reject(error);
      }).finally(() => {
        live.queuedTeamMail.delete(mail.id);
        unsubscribe();
        live.flush();
      });
    });
  }

  private async applyTurnSettings({ pi, params }: Live,
    p: Pick<Open, "effectiveModel" | "effectiveThinkingLevel" | "customModelGateway">) {
    const runtime = pi.modelRuntime;
    if (p.customModelGateway !== undefined) syncCustomModels(runtime, p.customModelGateway);
    const effective = p.effectiveModel === undefined ? params.effectiveModel : p.effectiveModel;
    const selected = effective === undefined ? params.session.model || params.context.project.defaultModel : effective;
    const active = pi.model;
    if (p.effectiveModel !== undefined || selected?.startsWith(CUSTOM_PROVIDER_PREFIX) || active?.provider.startsWith(CUSTOM_PROVIDER_PREFIX)) {
      const current = selected ? modelByName(runtime, selected) : await resolveDefaultModel(runtime, pi.settingsManager);
      if (!current && (selected || active)) throw new RpcError(-32602, "Select an available model before sending a prompt");
      if (current && !isDeepStrictEqual(current, active)) await pi.setModel(current);
    }
    if (p.effectiveThinkingLevel !== undefined || pi.model?.provider.startsWith(CUSTOM_PROVIDER_PREFIX)) {
      const effectiveLevel = p.effectiveThinkingLevel === undefined ? params.effectiveThinkingLevel : p.effectiveThinkingLevel;
      const requested = effectiveLevel === undefined ? params.session.thinkingLevel : effectiveLevel;
      const model = pi.model;
      const level = thinkingLevel(requested) ?? customThinkingLevel(runtime, model) ??
        (model && pi.settingsManager.getModelThinkingLevel(model.provider, model.id)) ??
        pi.settingsManager.getDefaultThinkingLevel() ?? "medium";
      if (pi.thinkingLevel !== level) pi.setThinkingLevel(level);
    }
    if (p.effectiveModel !== undefined) params.effectiveModel = p.effectiveModel;
    if (p.effectiveThinkingLevel !== undefined) params.effectiveThinkingLevel = p.effectiveThinkingLevel;
  }

  private updateApprovalModel(live: Live, model: Open["smartApprovalModel"]) {
    if (model === undefined || model === live.params.smartApprovalModel) return;
    live.params.smartApprovalModel = model;
    live.approval.restartClassifiers();
  }

  private async compact(live: Live, p: Methods["session.compact"]["params"]) {
    const { pi } = live;
    if (p.customInstructions !== undefined && typeof p.customInstructions !== "string") {
      throw new RpcError(-32602, "Expected compaction instructions");
    }
    // Pi's manual entry point aborts any active run before it starts summarizing.
    if (live.manualCompaction || !pi.isIdle || live.activeTurn() !== undefined ||
        pi.agent.hasQueuedMessages() || pi.pendingMessageCount > 0) {
      throw new RpcError(-32002, "会话运行中，暂时无法压缩");
    }
    await this.applyTurnSettings(live, p);
    live.flush();
    live.emitContext();

    // Only serialize admission. session.abort and session.close must remain available
    // while the provider is generating the summary.
    const finish = (outcome: "completed" | "failed" | "aborted", detail: string) => {
      live.manualCompaction = undefined;
      if (outcome === "failed") live.emit({ kind: "error", message: detail });
      live.emit({ kind: "status_changed", status: "idle", outcome, detail });
    };
    const done = pi.compact(p.customInstructions?.trim() || undefined).then(
      () => finish("completed", "上下文已压缩"),
      error => {
        const message = error instanceof Error ? error.message : String(error);
        if (live.manualCompaction?.aborted) finish("aborted", "已取消压缩");
        else if (message === "Already compacted" || message === "Nothing to compact (session too small)") {
          finish("completed", "当前上下文无需压缩");
        } else finish("failed", "压缩失败：" + message);
      },
    );
    // Pi signals idle before its failure hooks finish. Drain them before releasing the host lock.
    live.manualCompaction = { aborted: false, done };
    return { accepted: true };
  }

  private async prompt(live: Live, p: Methods["session.prompt"]["params"]) {
    if (live.manualCompaction) throw new RpcError(-32002, "正在压缩上下文");
    if (typeof p.text !== "string") throw new RpcError(-32602, "Expected prompt text");
    if (p.streamingBehavior !== undefined && p.streamingBehavior !== "steer" && p.streamingBehavior !== "followUp") {
      throw new RpcError(-32602, "Invalid streaming behavior");
    }
    this.updateApprovalModel(live, p.smartApprovalModel);
    if (p.streamingBehavior && live.params.session.scope === "subagent") {
      return this.queue(live, p.text, p.streamingBehavior, undefined, p.images);
    }
    const updateSettings = (live.pi.isIdle || p.streamingBehavior) &&
      (p.effectiveModel !== undefined || p.effectiveThinkingLevel !== undefined || p.customModelGateway !== undefined);
    if (updateSettings) await this.applyTurnSettings(live, p);
    if (p.parentHistoryBytes !== undefined) await live.sideHistory?.stage(p.parentHistoryBytes);
    const contextChanged = p.mainSessionContext !== undefined && p.mainSessionContext !== live.params.mainSessionContext;
    if (contextChanged) live.params.mainSessionContext = p.mainSessionContext;
    if (updateSettings || contextChanged) {
      live.flush();
      live.emitContext();
    }
    const promptText = expandSkillPrompt(p.text, live.workspaceHandle, live.workspaceSkills, live.userSkills);
    return new Promise<{ accepted: boolean }>((resolve, reject) => {
      let accepted = false;
      const accept = () => { accepted = true; resolve({ accepted: true }); };
      let finish: ((error?: string) => void) | undefined;
      void live.pi.prompt(promptText, { images: p.images, streamingBehavior: p.streamingBehavior, source: "rpc", preflightResult: disposition => {
        if (disposition === "started") finish = live.beginPrompt();
        accept();
      } })
        .then(() => { finish?.(); accept(); }, error => {
          const message = error instanceof Error ? error.message : String(error);
          if (finish) finish(message);
          else if (accepted) live.reportPromptError(message);
          else live.emit({ kind: "error", message });
          if (!accepted) reject(error);
        }).finally(live.flush);
    });
  }

  private async update(live: Live, p: Update) {
    const { pi, params, approval, flush } = live;
    if (live.manualCompaction && (p.model !== undefined || p.thinkingLevel !== undefined)) {
      throw new RpcError(-32002, "正在压缩上下文");
    }
    thinkingLevel(p.thinkingLevel);
    if (p.approvalMode !== undefined && !["ask", "smart", "auto"].includes(p.approvalMode)) throw new RpcError(-32602, "Invalid approval mode");
    if (p.customModelGateway !== undefined) syncCustomModels(pi.modelRuntime, p.customModelGateway);
    if (p.model !== undefined) {
      const name = p.model || params.context.project.defaultModel;
      const model = name ? modelByName(pi.modelRuntime, name) : await resolveDefaultModel(pi.modelRuntime, pi.settingsManager);
      if (!model) throw new RpcError(-32602, "No available default model");
      await pi.setModel(model);
      params.session.model = p.model;
      params.effectiveModel = undefined;
    }
    if (p.thinkingLevel !== undefined) {
      params.session.thinkingLevel = p.thinkingLevel;
      params.effectiveThinkingLevel = undefined;
    }
    if (p.model !== undefined || p.thinkingLevel !== undefined) {
      const level = thinkingLevel(params.session.thinkingLevel) ?? customThinkingLevel(pi.modelRuntime, pi.model);
      if (p.thinkingLevel !== undefined || level !== undefined) {
        pi.setThinkingLevel(level ?? pi.settingsManager.getDefaultThinkingLevel() ?? "medium");
      }
    }
    flush();
    const next = p.model !== undefined || p.thinkingLevel !== undefined
      ? live.nextContext()
      : undefined;
    this.updateApprovalModel(live, p.smartApprovalModel);
    // An explicit RPC rejection must leave the previous approval policy in force.
    if (p.approvalMode) {
      params.session.approvalMode = p.approvalMode;
      approval.setMode(p.approvalMode);
    }
    return next ? { ok: true, ...next } : { ok: true };
  }

  private async dispose(id: string, pi: AgentSession, workspaceHandle?: WorkspaceSkillHandle) {
    try {
      await this.sessions.get(id)?.browser.dispose();
      await this.sessions.get(id)?.background.close();
      // Pi's synchronous dispose invalidates the runner but does not fire shutdown.
      // Commit pending OpenViking turns and let MCP close transports and reap stdio children.
      try { await pi.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
      finally { pi.dispose(); }
    }
    catch (error) {
      // Later cleanup RPCs must also fail until the coordinator retires this peer.
      this.disposalErrors.set(id, error);
      throw error;
    } finally {
      workspaceHandle?.close();
    }
  }

  private close(id: string) {
    const existing = this.closing.get(id);
    if (existing) return existing;
    if (this.disposalErrors.has(id)) return Promise.reject(this.disposalErrors.get(id));
    const opening = this.opening.get(id);
    if (!opening && !this.sessions.has(id)) return Promise.resolve({ closed: false });
    const dispose = opening
      ? opening.catch(() => {
          // A failed creation has nothing left to close unless Pi disposal itself failed.
          if (this.disposalErrors.has(id)) throw this.disposalErrors.get(id);
        }).then(() => ({ closed: true }))
      : this.withSession(id, async ({ pi, flush, emit, workspaceHandle, manualCompaction }) => {
          try {
            try { await pi.abort(); }
            catch (error) { console.error("Failed to abort session " + id + " during close", error); }
            await manualCompaction?.done;
            flush();
            emit({ kind: "status_changed", status: "closed" });
          } finally { await this.dispose(id, pi, workspaceHandle); }
          return { closed: true };
        });
    const closing = dispose.finally(() => { this.sessions.delete(id); this.closing.delete(id); });
    this.closing.set(id, closing);
    return closing;
  }

  async shutdown() {
    this.stopped = true;
    this.mcpShutdown.abort();
    await Promise.allSettled([this.codexLogin.shutdown(), this.mcpBridge.close(), ...this.mcpTests,
      ...[...this.sessions.keys(), ...this.opening.keys()].map(id => this.close(id)),
    ]);
    await (await this.localModels)?.settleCredentialWrites();
  }
}
