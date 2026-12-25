import { join } from "node:path";
import { SessionManager, type ExtensionAPI, type ModelRuntime, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { createMcpToolName } from "@earendil-works/pi-mcp";
import type { DesktopMcpCatalog, DesktopMcpRequest, RuntimeRpcMethods } from "@marisa/shared";
import { getMcpToolExposure } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/mcp-servers.js";
import { McpServerConnection } from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/runtime.js";
import { abortableTransport, credentials, loadGlobalMcpConfig, redirectSafeFetch } from "./mcp.js";
import { runtimeFetch } from "./net.js";
import { openVikingExtension } from "./openviking.js";
import { permits } from "./role.js";
import { isRecord } from "./rpc-transport.js";

type Open = RuntimeRpcMethods["runtime.openMcp"]["params"];
type Hook = (event: object, ctx: object) => Promise<unknown>;

// One lease per SSH binding. The remote peer never chooses the config, credentials,
// executable, proxy, session identity or role used by this sidecar.
export class DesktopMcp {
  readonly catalog: DesktopMcpCatalog = { servers: [], openViking: false };
  private connections = new Map<string, McpServerConnection>();
  private pending = new Map<string, AbortController>();
  private stop = new AbortController();
  private hooks = new Map<string, Hook>();
  private branch = new Map<string, SessionEntry>();
  private memoryContext?: object;
  private allowed: (name: string) => boolean;

  constructor(agentDir: string, open: Open, runtime: () => Promise<ModelRuntime>) {
    const config = loadGlobalMcpConfig(open.config.configPath ?? join(agentDir, "mcp.json"), agentDir, open.config.pluginSources);
    const fetch = runtimeFetch(open.fetchProxyUrl);
    const allowed = this.allowed = name => permits(open.role, name);
    for (const entry of config.servers) {
      const { name, config: { enabled, description, timeout, exposure, toolExposure } } = entry;
      if (enabled === false) continue;
      this.catalog.servers.push({ name, description, timeout, exposure, toolExposure });
      this.connections.set(name, new McpServerConnection({
        entry, cwd: agentDir, credentials: credentials(agentDir),
        providerToken: async provider => (await (await runtime()).getAuth(provider))?.auth.apiKey,
        createTransport: (...args) => abortableTransport(this.stop.signal, fetch, ...args),
        onTools: () => {},
      }));
    }
    if (config.openViking && allowed("mcp__openviking__search") && allowed("mcp__openviking__read")) {
      this.catalog.openViking = true;
      const manager = SessionManager.inMemory(open.cwd, { id: open.sessionId });
      const factory = openVikingExtension(config.openViking, { manager, allowed }, redirectSafeFetch(fetch, { preservePost: true }));
      this.memoryContext = { sessionManager: { getSessionId: () => open.sessionId, getBranch: () => [...this.branch.values()] } };
      this.ready = Promise.resolve(factory({
        on: (name: string, hook: Hook) => this.hooks.set(name, hook),
      } as unknown as ExtensionAPI));
    }
  }

  private ready: Promise<void> = Promise.resolve();
  private memoryClosed = false;

  async request({ id, method, server, params = {} }: DesktopMcpRequest) {
    if (method === "cancel") { this.pending.get(id)?.abort(); return {}; }
    if (this.pending.has(id) || this.stop.signal.aborted) throw new Error("Invalid MCP request");
    if (method === "openviking") {
      await this.ready;
      const type = String(params.type);
      const hook = this.hooks.get(type);
      if (!hook || this.memoryClosed) throw new Error("Unavailable OpenViking event");
      if (Array.isArray(params.entries) && this.allowed("mcp__openviking__remember")) {
        for (const entry of params.entries) this.branch.set(entry.id, entry);
      }
      if (type === "session_shutdown") this.memoryClosed = true;
      return await hook({ type, ...params }, this.memoryContext!) ?? {};
    }
    const connection = server && this.connections.get(server);
    if (!connection) throw new Error("Unknown MCP server");
    const controller = new AbortController();
    this.pending.set(id, controller);
    try {
      const client = await connection.getClient().catch(() => { throw new Error("Desktop MCP connection failed"); });
      const options = { signal: controller.signal, timeoutMs: connection.timeoutMs };
      controller.signal.throwIfAborted();
      switch (method) {
        case "initialize":
          return { protocolVersion: params.protocolVersion, serverInfo: client.serverInfo,
            capabilities: { tools: {}, ...(connection.hasResources ? { resources: {} } : {}) },
            instructions: client.instructions };
        case "tools/list": return { tools: connection.tools };
        case "tools/call": {
          const name = params.name;
          if (typeof name !== "string" || !connection.tools.some(tool => tool.name === name) ||
              getMcpToolExposure(connection.entry.config, name) === "hidden") break;
          const names = [...new Set(connection.tools.map(tool => tool.name))].map(tool => createMcpToolName(connection.entry.name, tool));
          const registered = createMcpToolName(connection.entry.name, name, n => names.indexOf(n) !== names.lastIndexOf(n));
          if (!this.allowed(registered)) break;
          return await connection.callTool(name, isRecord(params.arguments) ? params.arguments : {}, options);
        }
        case "resources/list":
          if (this.allowed("list_mcp_resources")) return await connection.resourcesPage(typeof params.cursor === "string" ? params.cursor : undefined, options);
          break;
        case "resources/templates/list":
          if (this.allowed("list_mcp_resource_templates")) return await connection.resourceTemplatesPage(typeof params.cursor === "string" ? params.cursor : undefined, options);
          break;
        case "resources/read":
          if (this.allowed("read_mcp_resource") && typeof params.uri === "string") return await connection.readResource(params.uri, options);
          break;
      }
      throw new Error("Unavailable MCP operation");
    } finally {
      this.pending.delete(id);
    }
  }

  async close() {
    this.stop.abort();
    for (const controller of this.pending.values()) controller.abort();
    const closing = [...this.connections.values()].map(connection => connection.close());
    // A dropped SSH link may skip Pi's session_shutdown callback.
    if (this.memoryContext && !this.memoryClosed) {
      this.memoryClosed = true;
      closing.push(this.ready.then(async () => {
        await this.hooks.get("session_shutdown")?.({ type: "session_shutdown" }, this.memoryContext!);
      }));
    }
    await Promise.allSettled(closing);
  }
}
