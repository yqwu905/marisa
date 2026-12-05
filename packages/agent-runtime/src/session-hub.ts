import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isAbsolute, join } from "node:path";
import { stat } from "node:fs/promises";
import {
  createAgentSession, createBashToolDefinition, createEditToolDefinition, createFindToolDefinition,
  createGrepToolDefinition, createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  DefaultResourceLoader, defineTool, getAgentDir, ModelRuntime,
  SessionManager, SettingsManager, type AgentSession, type AgentSessionEvent, type FileEntry, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { MessageTokenUsage, RuntimeRpcMethods, SessionEventPayload } from "@marisa/shared";
import { ApprovalPolicy, modelClassifier } from "./approval.js";
import { HostClient } from "./host-client.js";
import { CodexLogin } from "./codex-login.js";
import { orientation } from "./prompt.js";
import {
  bashProxyHook, CUSTOM_PROVIDER_PREFIX, customThinkingLevel, installLocalModelGateway,
  remoteModelRuntime, syncCustomModels,
} from "./proxy-hooks.js";
import { RpcError, RpcTransport, isRecord } from "./rpc-transport.js";
import { eventTranslator } from "./session-events.js";
import { Questions } from "./tools/ask-user-question.js";
import { todoTool } from "./tools/todo.js";
import { replayFromBranch } from "./tools/todo-state.js";
import { marisaTools, registerTools } from "./tools/index.js";
import pkg from "../package.json" with { type: "json" };

type Methods = RuntimeRpcMethods;
type Open = Methods["session.open"]["params"];
type Update = Methods["session.updateConfig"]["params"];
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

function thinkingLevel(level?: string | null): ThinkingLevel | undefined {
  if (level == null) return undefined;
  switch (level) {
    case "off": case "minimal": case "low": case "medium": case "high": case "xhigh": case "max": return level;
    default: throw new RpcError(-32602, "Unknown thinking level: " + level);
  }
}

interface Live {
  pi: AgentSession;
  acceptingQueue: boolean;
  params: Open;
  approval: ApprovalPolicy;
  questions: Questions;
  beginPrompt(): (error?: string) => void;
  reportPromptError(message: string): void;
  flush(): void;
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
  private invocations = 0;
  private lastTurnId = 0;
  private host: HostClient;
  get activeSessions() { return this.sessions.size + this.opening.size; }

  get idle() {
    return this.invocations === 0 && !this.codexLogin.active && !this.operations.size && !this.opening.size &&
      [...this.sessions.values()].every(live => live.pi.isIdle);
  }

  constructor(private mode: Mode, transport: RpcTransport, private agentDir = getAgentDir()) {
    this.host = new HostClient(transport);
    const handlers: { [K in keyof Methods]: (p: Methods[K]["params"]) => Methods[K]["result"] | Promise<Methods[K]["result"]> } = {
      "runtime.ping": () => ({ mode, version, activeSessions: this.activeSessions, customModels: true, agentTools: true, turnIds: true, approvalRecheck: true, codexLogin: mode === "local-sidecar" }),
      "runtime.codexLogin": p => {
        if (mode !== "local-sidecar") throw new RpcError(-32601, "Sign-in is available on the desktop only");
        return this.codexLogin.handle(p);
      },
      "runtime.listModels": async () => ({ models: await this.models() }),
      "session.open": p => this.open(p),
      "session.prompt": p => this.withSession(p.sessionId, live => this.prompt(live, p)),
      "session.steer": p => this.withSession(p.sessionId, async live => this.queue(live, p.text, "steer")),
      "session.followUp": p => this.withSession(p.sessionId, async live => this.queue(live, p.text, "followUp")),
      "session.abort": p => this.withSession(p.sessionId, async ({ pi }) => {
        if (pi.isIdle && !pi.agent.state.isStreaming &&
            !pi.agent.hasQueuedMessages() && pi.pendingMessageCount === 0) {
          return { aborted: false };
        }
        pi.clearQueue();
        await pi.abort();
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
    return runtime.getModels().filter(model => !model.provider.startsWith(CUSTOM_PROVIDER_PREFIX)).map(({ provider, id, name }) => ({
      provider, id, name, fullId: provider + "/" + id, hasAuth: runtime.hasConfiguredAuth(provider),
    }));
  }

  private async open(p: Open) {
    const id = p.session?.id;
    if (!id || !p.context || !p.rootSessionId || !Array.isArray(p.initialJsonlLines) ||
      !["project", "folder", "subagent"].includes(p.session.scope) ||
      !["ask", "smart", "auto"].includes(p.session.approvalMode)) throw new RpcError(-32602, "Invalid session.open parameters");
    if ((this.mode === "local-sidecar") !== (p.session.nodeHost === "local") ||
      (p.session.scope === "project" && (this.mode !== "local-sidecar" || p.cwd !== null))) {
      throw new RpcError(-32602, "Invalid session host or coordinator cwd");
    }
    const entries: FileEntry[] = p.initialJsonlLines.map(line => {
      let entry: unknown;
      try { entry = JSON.parse(line); } catch { throw new RpcError(-32602, "Invalid session JSONL entry"); }
      if (!isRecord(entry) || typeof entry.type !== "string") throw new RpcError(-32602, "Invalid session JSONL entry");
      return entry as unknown as FileEntry;
    });
    if (entries.length && (entries[0].type !== "session" || entries[0].id !== id || entries.slice(1).some(e => e.type === "session"))) {
      throw new RpcError(-32602, "Invalid session JSONL header");
    }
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
    if (p.cwd !== live.params.cwd || p.session.scope !== live.params.session.scope ||
        p.session.nodeHost !== live.params.session.nodeHost || p.session.projectId !== live.params.session.projectId ||
        p.session.folderId !== live.params.session.folderId || p.rootSessionId !== live.params.rootSessionId ||
        !isDeepStrictEqual(p.proxyConfig ?? null, live.params.proxyConfig ?? null)) {
      throw new RpcError(-32602, "Session binding changed. Close the session before reopening it.");
    }
    const { pi } = live;
    return { sessionId: id, model: pi.model ? pi.model.provider + "/" + pi.model.id : null };
  }

  private async createForOpen(p: Open, entries: FileEntry[]) {
    const id = p.session.id;
    try {
      const live = await this.create(p, entries);
      if (this.closing.has(id)) {
        this.dispose(id, live.pi);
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
    const runtime = await this.runtime(proxyConfig);
    syncCustomModels(runtime, params.customModelGateway ?? null);
    const modelName = session.model ?? context.project.defaultModel;
    const model = modelByName(runtime, modelName, !modelName?.startsWith(CUSTOM_PROVIDER_PREFIX));
    const trust = { projectTrusted: false };
    const settings = remote ? SettingsManager.inMemory({}, trust) : SettingsManager.create(cwd, this.agentDir, trust);
    // reload() resolves packages before it checks noExtensions. Give resource discovery
    // an install-free snapshot while preserving Pi's file-backed user preferences.
    const resourceSettings = SettingsManager.inMemory({ ...settings.getGlobalSettings(), packages: [] }, trust);
    const skillDir = join(cwd, ".pi", "skills");
    const manager = SessionManager.inMemory(cwd, { id: session.id }, entries.length ? entries : undefined);
    const assistantEntryIds = new WeakMap<object, string>();
    const pendingTimings = new WeakMap<object, { messageId: string; usage: MessageTokenUsage }>();
    let cursor = manager.getEntryCount();
    let needsHeader = entries.length === 0;
    const flush = () => {
      if (!needsHeader && manager.getEntryCount() === cursor) return;
      const added = manager.getEntries().slice(cursor);
      const entryTimings = [];
      for (const entry of added) {
        if (entry.type !== "message" || entry.message.role !== "assistant" || !entry.id) continue;
        assistantEntryIds.set(entry.message, entry.id);
        const timing = pendingTimings.get(entry.message);
        if (timing) {
          entryTimings.push({ entryId: entry.id, ...timing });
          pendingTimings.delete(entry.message);
        }
      }
      const lines = (needsHeader ? [manager.getHeader(), ...added] : added).map(e => JSON.stringify(e));
      this.host.emit("event.jsonlAppend", { sessionId: session.id, lines, batchId: randomUUID(), entryTimings });
      cursor += added.length;
      needsHeader = false;
    };
    let turnId: number | undefined;
    const currentTurn = () => {
      if (turnId === undefined) throw new Error("Session turn has settled");
      return turnId;
    };
    const emit = (payload: SessionEventPayload) => this.host.emit("event.session", {
      sessionId: session.id, rootSessionId, timestamp: new Date().toISOString(),
      payload: payload.kind === "status_changed" && turnId !== undefined ? { ...payload, turnId } : payload,
    });
    const coordinator = session.scope === "project";
    let pi: AgentSession | undefined;
    const approval = new ApprovalPolicy(this.host, { sessionId: session.id, rootSessionId, cwd, nodeHost: session.nodeHost },
      modelClassifier(runtime, () => modelByName(runtime, params.smartApprovalModel) ?? pi?.model), currentTurn, session.approvalMode);
    const guarded = <Params extends TSchema, Details, State>(tool: ToolDefinition<Params, Details, State>) => defineTool({
      ...tool,
      async execute(id, input, signal, update, ctx) {
        return approval.executeGuarded(id, signal, { name: tool.name, args: input },
          () => tool.execute(id, input, signal, update, ctx));
      },
    });
    const nativeTools = coordinator ? [] : [
      defineTool(createReadToolDefinition(cwd, { autoResizeImages: settings.getImageAutoResize() })),
      guarded(createWriteToolDefinition(cwd)),
      guarded(createEditToolDefinition(cwd)),
      guarded(createBashToolDefinition(cwd, remote ? { spawnHook: bashProxyHook(proxyConfig) } : {
        commandPrefix: settings.getShellCommandPrefix(), shellPath: settings.getShellPath(),
      })),
      defineTool(createGrepToolDefinition(cwd)),
      defineTool(createFindToolDefinition(cwd)),
      defineTool(createLsToolDefinition(cwd)),
    ];
    const questions = new Questions();
    const initialTodos = replayFromBranch(entries);
    const tools = [...nativeTools, ...marisaTools(this.host, session), questions.tool(this.host, {
      sessionId: session.id, rootSessionId, cwd, nodeHost: session.nodeHost,
    }, currentTurn)];
    const loader = new DefaultResourceLoader({
      cwd, agentDir: this.agentDir, settingsManager: resourceSettings, packageCommandOutput: "capture",
      additionalSkillPaths: session.scope !== "project" && existsSync(skillDir) ? [skillDir] : [],
      noExtensions: true, noThemes: true, noSkills: remote, noPromptTemplates: remote,
      extensionFactories: [extension => {
        const todos = todoTool(initialTodos, details => {
          extension.appendEntry("rpiv-todo-state", details);
          flush();
          emit({ kind: "todo_updated", tasks: details.tasks, nextId: details.nextId, action: details.action });
        });
        registerTools(extension, [...tools, todos]);
        extension.on("tool_execution_start", e => {
          if (e.toolName === "ask_user_question") questions.captureBounds(e.toolCallId, e.args);
        });
        extension.on("message_end", ({ message }) => {
          if (message.role !== "toolResult" || message.toolName !== "ask_user_question") return;
          const result = questions.validationResult(message.toolCallId, true);
          if (message.isError && result) return { message: { ...message, ...result, isError: false } };
        });
        extension.on("before_agent_start", e => ({ systemPrompt: orientation(session.scope, context) + "\n\n" + e.systemPrompt }));
        extension.on("tool_call", (call, ctx) => approval.check(call, ctx.signal));
      }],
    });
    await loader.reload();
    const names = [...tools.map(t => t.name), "todo"];
    try {
      ({ session: pi } = await createAgentSession({
        cwd, agentDir: this.agentDir, settingsManager: settings, modelRuntime: runtime, sessionManager: manager,
        resourceLoader: loader, noTools: coordinator ? "builtin" : undefined, tools: names,
        model, thinkingLevel: thinkingLevel(session.thinkingLevel) ?? customThinkingLevel(runtime, model),
      }));
      await pi.bindExtensions({ mode: "rpc", onError: error => console.error(error.error) });
      const active = new Set(pi.getActiveToolNames());
      if (names.some(name => !active.has(name)) || active.size !== names.length) throw new Error("Pi tool registration mismatch");
      const translate = eventTranslator(emit, message => assistantEntryIds.get(message),
        (message, messageId, usage) => pendingTimings.set(message, { messageId, usage }));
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
      const live = { pi, params, approval, questions, flush, emit, beginPrompt, reportPromptError, acceptingQueue: false };
      pi.subscribe(event => {
        // Pi drains its queues before agent_end and may run post-turn handlers
        // before isIdle changes. Input arriving in that interval needs a resume.
        if (event.type === "agent_start") {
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
        if (event.type === "agent_settled") {
          if (promptFinished) pendingSettlement = event;
          else if (turnId !== undefined) settle(event);
        } else translate(event);
      });
      if (!this.closing.has(session.id)) {
        flush();
        emit({ kind: "status_changed", status: "idle" });
        if (initialTodos.tasks.length) emit({ kind: "todo_updated", ...initialTodos });
      }
      return live;
    } catch (error) {
      if (pi) this.dispose(session.id, pi);
      throw error;
    }
  }

  private queue({ pi, acceptingQueue }: Live, text: string, behavior: "steer" | "followUp") {
    if (typeof text !== "string" || !text.trim()) throw new RpcError(-32602, "Expected steering text");
    // AgentSession.steer awaits input handlers before inserting. Use the public
    // synchronous Pi agent queue so settlement cannot interleave with insertion.
    if (!acceptingQueue || pi.isIdle || !pi.agent.state.isStreaming) return { accepted: false };
    pi.agent[behavior]({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    return { accepted: true };
  }

  private updateApprovalModel(live: Live, model: Open["smartApprovalModel"]) {
    if (model === undefined || model === live.params.smartApprovalModel) return;
    live.params.smartApprovalModel = model;
    live.approval.restartClassifiers();
  }

  private async prompt(live: Live, p: Methods["session.prompt"]["params"]) {
    if (typeof p.text !== "string") throw new RpcError(-32602, "Expected prompt text");
    if (p.streamingBehavior !== undefined && p.streamingBehavior !== "steer" && p.streamingBehavior !== "followUp") {
      throw new RpcError(-32602, "Invalid streaming behavior");
    }
    this.updateApprovalModel(live, p.smartApprovalModel);
    if (p.streamingBehavior && live.params.session.scope === "subagent") {
      return this.queue(live, p.text, p.streamingBehavior);
    }
    if (live.pi.isIdle && p.customModelGateway !== undefined) {
      const { pi, params } = live;
      const runtime = pi.modelRuntime;
      syncCustomModels(runtime, p.customModelGateway);
      const selected = params.session.model ?? params.context.project.defaultModel;
      const active = pi.model;
      if (selected?.startsWith(CUSTOM_PROVIDER_PREFIX) || active?.provider.startsWith(CUSTOM_PROVIDER_PREFIX)) {
        const current = selected
          ? modelByName(runtime, selected)
          : active && runtime.getModel(active.provider, active.id);
        if (!current) throw new RpcError(-32602, "Select an available model before sending a prompt");
        if (!isDeepStrictEqual(current, active)) await pi.setModel(current);
        pi.setThinkingLevel(thinkingLevel(params.session.thinkingLevel) ?? customThinkingLevel(runtime, current) ?? "off");
      }
    }
    return new Promise<{ accepted: boolean }>((resolve, reject) => {
      let accepted = false;
      const accept = () => { accepted = true; resolve({ accepted: true }); };
      let finish: ((error?: string) => void) | undefined;
      void live.pi.prompt(p.text, { streamingBehavior: p.streamingBehavior, source: "rpc", preflightResult: disposition => {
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
    thinkingLevel(p.thinkingLevel);
    if (p.approvalMode !== undefined && !["ask", "smart", "auto"].includes(p.approvalMode)) throw new RpcError(-32602, "Invalid approval mode");
    if (p.customModelGateway !== undefined) syncCustomModels(pi.modelRuntime, p.customModelGateway);
    if (p.model !== undefined) {
      const model = modelByName(pi.modelRuntime, p.model ?? params.context.project.defaultModel) ?? pi.modelRuntime.getAvailableSnapshot()[0];
      if (!model) throw new RpcError(-32602, "No available default model");
      await pi.setModel(model);
      params.session.model = p.model;
    }
    if (p.thinkingLevel !== undefined) params.session.thinkingLevel = p.thinkingLevel;
    if (p.model !== undefined || p.thinkingLevel !== undefined) {
      const level = thinkingLevel(params.session.thinkingLevel) ?? customThinkingLevel(pi.modelRuntime, pi.model);
      if (p.thinkingLevel !== undefined || level !== undefined) {
        pi.setThinkingLevel(level ?? pi.settingsManager.getDefaultThinkingLevel() ?? "medium");
      }
    }
    flush();
    this.updateApprovalModel(live, p.smartApprovalModel);
    // An explicit RPC rejection must leave the previous approval policy in force.
    if (p.approvalMode) {
      params.session.approvalMode = p.approvalMode;
      approval.setMode(p.approvalMode);
    }
    return { ok: true };
  }

  private dispose(id: string, pi: AgentSession) {
    try { pi.dispose(); }
    catch (error) {
      // Later cleanup RPCs must also fail until the coordinator retires this peer.
      this.disposalErrors.set(id, error);
      throw error;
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
      : this.withSession(id, async ({ pi, flush, emit }) => {
          try {
            try { await pi.abort(); }
            catch (error) { console.error("Failed to abort session " + id + " during close", error); }
            flush();
            emit({ kind: "status_changed", status: "closed" });
          } finally { this.dispose(id, pi); }
          return { closed: true };
        });
    const closing = dispose.finally(() => { this.sessions.delete(id); this.closing.delete(id); });
    this.closing.set(id, closing);
    return closing;
  }

  async shutdown() {
    this.stopped = true;
    await this.codexLogin.shutdown();
    await Promise.allSettled([...this.sessions.keys(), ...this.opening.keys()].map(id => this.close(id)));
    await (await this.localModels)?.settleCredentialWrites();
  }
}
