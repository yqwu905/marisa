import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { addAbortListener } from "node:events";
import {
  createMcpExtension, createToolSearchExtension, type LoadedMcpConfig, type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { createMcpToolName, StreamableHttpTransport, type McpFetch } from "@earendil-works/pi-mcp";
import { resolveHeadersOrThrow } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/resolve-config-value.js";
import type {
  BridgedMcpCallToolResult,
  BridgedMcpListResourcesResult,
  BridgedMcpListResourceTemplatesResult,
  BridgedMcpListToolsResult,
  BridgedMcpReadResourceResult,
  BridgedMcpServerInfo,
  BridgedMcpToolAnnotations,
  BridgedMcpToolInfo,
  McpConnectionTestResult,
  PluginMcpSource,
  RuntimeRpcMethods,
  SessionMcpConfig,
} from "@marisa/shared";
import { FileAuthStorageBackend } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js";
import {
  isMcpToolName, validateMcpServerConfig,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/core/mcp-servers.js";
import {
  getMcpToolExposure, type McpServerEntry,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/config.js";
import {
  createDefaultTransport, McpOAuthCredentialStore, McpServerConnection,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/runtime.js";
import { openVikingExtension, type MemorySession, type OpenVikingSource } from "./openviking.js";
import { runtimeFetch } from "./net.js";
import { isRecord, RpcError } from "./rpc-transport.js";

export const mcpToolPatterns = ["tool_search", "mcp__*", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
export const isExtensionTool = (name: string) => name === "tool_search" || isMcpToolName(name);

function credentials(agentDir: string) {
  return new McpOAuthCredentialStore(new FileAuthStorageBackend(join(agentDir, "mcp-auth.json")), agentDir);
}

function globalServerConfig(name: string, raw: unknown, agentDir: string) {
  if (isRecord(raw)) {
    const stdio = raw.type === "stdio" || ["command", "args", "cwd", "env"].some(key => Object.hasOwn(raw, key));
    const http = raw.type === "http" || raw.type === "streamable-http" ||
      ["url", "headers", "oauth", "auth"].some(key => Object.hasOwn(raw, key));
    if (stdio && http) return `server "${name}": cannot mix stdio and HTTP fields`;
    if ("timeout" in raw && (typeof raw.timeout !== "number" || !Number.isFinite(raw.timeout) || raw.timeout < 1 || raw.timeout > 3600)) {
      return `server "${name}": timeout must be between 1 and 3600 seconds`;
    }
  }
  const config = validateMcpServerConfig(name, raw);
  if (typeof config !== "string" && "command" in config) {
    const cwd = config.cwd ?? ".";
    const homeRelative = cwd.startsWith("~/") || (process.platform === "win32" && cwd.startsWith("~\\"));
    const expanded = cwd === "~" ? homedir() : homeRelative ? join(homedir(), cwd.slice(2)) : cwd;
    config.cwd = resolve(agentDir, expanded);
  }
  return config;
}

export function redirectSafeFetch(base: McpFetch = fetch, { preservePost = false } = {}): McpFetch {
  return async (input, init = {}) => {
    let url = new URL(input);
    const initialOrigin = url.origin;
    const headers = new Headers(init.headers);
    // Preserve init.signal untouched: Pi passes its transport controller signal on MCP requests,
    // and omits init.signal during OAuth token refresh so rotated refresh tokens are saved.
    const request = { ...init, headers, redirect: "manual" as const };
    for (let redirects = 0; ; redirects++) {
      const response = await base(url, request);
      const location = response.headers.get("location");
      const status = response.status;
      if (location === null || ![301, 302, 303, 307, 308].includes(status)) return response;
      await response.body?.cancel();
      if (redirects >= 5) throw new Error("MCP HTTP redirect limit exceeded");
      const next = new URL(location, url);
      if (next.protocol !== "http:" && next.protocol !== "https:") throw new Error("Invalid MCP HTTP redirect scheme");
      if (next.origin !== initialOrigin || next.origin !== url.origin) {
        // Locations can contain credentials or signed query strings. Report only origins.
        throw new Error(`Refused cross-origin MCP redirect (HTTP ${status}, ${url.origin} → ${next.origin}). Check the proxy or network sign-in.`);
      }
      const method = request.method?.toUpperCase() ?? "GET";
      if ((status === 303 && method !== "HEAD") || (!preservePost && (status === 301 || status === 302) && method === "POST")) {
        request.method = "GET";
        delete request.body;
        for (const key of ["content-length", "content-type", "content-encoding", "content-language", "content-location"]) headers.delete(key);
      }
      url = next;
    }
  };
}

// Shutdown may race Pi's initialize handshake. Close the transport immediately and
// let every caller await the same process-group cleanup, including its SIGKILL escalation.
function abortableTransport(
  signal: AbortSignal,
  fetchMcp: McpFetch,
  ...args: Parameters<typeof createDefaultTransport>
) {
  signal.throwIfAborted();
  const [entry, , authProvider] = args;
  const transport = "url" in entry.config
    ? new StreamableHttpTransport({
        url: entry.config.url,
        headers: resolveHeadersOrThrow(entry.config.headers, `MCP server "${entry.name}"`),
        authProvider,
        fetch: redirectSafeFetch(fetchMcp),
      })
    : createDefaultTransport(...args);
  const close = transport.close.bind(transport);
  let closing: Promise<void> | undefined;
  const listener = addAbortListener(signal, () => { void transport.close().catch(() => {}); });
  transport.close = () => {
    listener[Symbol.dispose]();
    return closing ??= close();
  };
  return transport;
}

type SessionServers = LoadedMcpConfig & { openViking?: OpenVikingSource };

// Accept only the selected user file and the desktop’s enabled package manifests.
// A project cwd must never contribute MCP process definitions.
export function loadGlobalMcpConfig(path: string, agentDir: string, plugins: readonly PluginMcpSource[] = []): SessionServers {
  const result: SessionServers = { servers: [], errors: [], autoEnableCodemode: false };
  const namespaces = new Set<string>();
  const addServers = (servers: Record<string, unknown>, baseDir: string, source: string, builtinId?: string) => {
    for (const [name, raw] of Object.entries(servers)) {
      const config = globalServerConfig(name, raw, baseDir);
      if (typeof config === "string") { result.errors.push(config); continue; }
      const namespace = name.replaceAll("-", "_");
      if (namespaces.has(namespace)) { result.errors.push("Conflicting MCP namespace: " + name); continue; }
      namespaces.add(namespace);
      if (!config.exposure || config.exposure === "codemode") config.exposure = "deferred";
      for (const [tool, exposure] of Object.entries(config.toolExposure ?? {})) {
        if (exposure === "codemode") config.toolExposure![tool] = "deferred";
      }
      result.servers.push({ name, config, source, scope: "global" });
      if (builtinId === "builtin:openviking" && name === "openviking" && "url" in config && config.enabled !== false) {
        result.openViking = { baseDir, url: config.url, headers: config.headers };
      }
    }
  };
  try {
    const doc: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    if (!isRecord(doc) || (doc.mcpServers !== undefined && !isRecord(doc.mcpServers))) {
      throw new Error("Expected an mcpServers object");
    }
    addServers(doc.mcpServers ?? {}, agentDir, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") result.errors.push(path + ": " + String(error));
  }
  for (const plugin of plugins) addServers(plugin.mcpServers, plugin.baseDir, join(plugin.baseDir, "plugin.json"), plugin.builtinId);
  return result;
}

export function mcpExtensions(
  agentDir: string, shutdown: AbortSignal, settings: SessionMcpConfig | null | undefined, fetchMcp: McpFetch,
  session: MemorySession,
) {
  const { openViking, ...config } = loadGlobalMcpConfig(
    settings?.configPath ?? join(agentDir, "mcp.json"), agentDir, settings?.pluginSources,
  );
  const extensions = [createToolSearchExtension(), createMcpExtension({
    loadConfig: () => config,
    createTransport: (...args) => abortableTransport(shutdown, fetchMcp, ...args),
    logPath: join(agentDir, "mcp.log"), credentials: credentials(agentDir),
  })];
  if (openViking && session.allowed("mcp__openviking__search") && session.allowed("mcp__openviking__read")) {
    extensions.push(openVikingExtension(openViking, session, redirectSafeFetch(fetchMcp, { preservePost: true })));
  }
  return extensions;
}

type TestParams = RuntimeRpcMethods["runtime.testMcpServer"]["params"];

export async function testMcpConnection(params: TestParams, agentDir: string, getRuntime: () => Promise<ModelRuntime>, shutdown: AbortSignal, fetchMcp: McpFetch = runtimeFetch()): Promise<McpConnectionTestResult> {
  const started = Date.now();
  const { name } = params;
  const result: McpConnectionTestResult = { name, status: "failed", tools: [], hasResources: false, durationMs: 0 };
  let connection: McpServerConnection | undefined;
  let cancel: Disposable | undefined;
  let stderr: (() => string) | undefined;
  try {
    const config = globalServerConfig(name, params.config, agentDir);
    if (typeof config === "string") throw new Error(config);
    const seconds = Math.min(config.timeout ?? 15, 30);
    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(Math.ceil(seconds * 1000))]);
    connection = new McpServerConnection({
      entry: { name, config: { ...config, timeout: seconds }, source: params.configPath ?? join(agentDir, "mcp.json"), scope: "global" },
      cwd: agentDir, credentials: credentials(agentDir),
      providerToken: async provider => (await (await getRuntime()).getAuth(provider))?.auth.apiKey,
      createTransport: (...args) => {
        const transport = abortableTransport(signal, fetchMcp, ...args);
        if ("stderr" in transport) stderr = () => String(transport.stderr ?? "").trim().slice(-2000);
        return transport;
      },
      onTools: () => {},
    });
    signal.throwIfAborted();
    await Promise.race([connection.getClient(), new Promise<never>((_, reject) => {
      cancel = addAbortListener(signal, () => reject(signal.reason));
    })]);
    result.status = "connected";
    result.hasResources = connection.hasResources;
    result.instructions = connection.instructions;
    result.tools = connection.tools.map(({ name, description, annotations }) => ({
      name, description: description ?? "", readOnlyHint: annotations?.readOnlyHint,
      destructiveHint: annotations?.destructiveHint, idempotentHint: annotations?.idempotentHint,
      openWorldHint: annotations?.openWorldHint,
    }));
  } catch (error) {
    result.status = connection?.state === "needs-auth" ? "needs_auth" : "failed";
    result.error = connection?.error ?? (error instanceof Error ? error.message : String(error));
  } finally {
    cancel?.[Symbol.dispose]();
    await connection?.close();
    result.stderrTail = stderr?.() || undefined;
    result.durationMs = Date.now() - started;
  }
  return result;
}

type BridgeExposure = "direct" | "deferred" | "hidden";

function normalizeExposure(exposure: string | undefined): BridgeExposure {
  if (exposure === "direct" || exposure === "hidden") return exposure;
  return "deferred";
}

function isMcpAppResource(item: { uri?: string; uriTemplate?: string; mimeType?: string }): boolean {
  const uri = item.uri ?? item.uriTemplate ?? "";
  return uri.startsWith("ui://") || /;\s*profile\s*=\s*"?mcp-app"?/i.test(item.mimeType ?? "");
}

function extractAnnotations(annotations: Record<string, unknown> | undefined): BridgedMcpToolAnnotations | undefined {
  if (!annotations) return undefined;
  const out: BridgedMcpToolAnnotations = {};
  if (typeof annotations.readOnlyHint === "boolean") out.readOnlyHint = annotations.readOnlyHint;
  if (typeof annotations.destructiveHint === "boolean") out.destructiveHint = annotations.destructiveHint;
  if (typeof annotations.idempotentHint === "boolean") out.idempotentHint = annotations.idempotentHint;
  if (typeof annotations.openWorldHint === "boolean") out.openWorldHint = annotations.openWorldHint;
  return Object.keys(out).length > 0 ? out : undefined;
}

interface BridgePool {
  key: string;
  errors: string[];
  entries: McpServerEntry[];
  connections: Map<string, McpServerConnection>;
}

export class LocalMcpBridge {
  private pool?: BridgePool;
  private poolInit?: Promise<BridgePool>;
  private inFlight = new Map<string, AbortController>();

  constructor(
    private agentDir: string,
    private getRuntime: () => Promise<ModelRuntime>,
    private shutdown: AbortSignal,
  ) {}

  cancel(requestId: string): { cancelled: boolean } {
    const controller = this.inFlight.get(requestId);
    if (!controller) return { cancelled: false };
    controller.abort(new Error("MCP request cancelled"));
    return { cancelled: true };
  }

  private async runWithSignal<T>(
    requestId: string | undefined,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.shutdown.throwIfAborted();
    const controller = new AbortController();
    if (requestId) this.inFlight.set(requestId, controller);
    const signal = AbortSignal.any([this.shutdown, controller.signal]);
    try {
      return await fn(signal);
    } finally {
      if (requestId && this.inFlight.get(requestId) === controller) {
        this.inFlight.delete(requestId);
      }
    }
  }

  private async getPool(
    configPath?: string | null,
    configRevision?: number,
    fetchProxyUrl?: string | null,
    pluginSources?: readonly PluginMcpSource[],
  ): Promise<BridgePool> {
    const resolvedPath = configPath ?? join(this.agentDir, "mcp.json");
    const key = `${resolvedPath}\0${configRevision ?? 0}\0${fetchProxyUrl ?? ""}\0${JSON.stringify(pluginSources ?? [])}`;
    if (this.pool?.key === key) return this.pool;
    if (this.poolInit) {
      await this.poolInit.catch(() => {});
      if (this.pool?.key === key) return this.pool;
    }
    const init = (async () => {
      const previous = this.pool;
      this.pool = undefined;
      if (previous) {
        await Promise.allSettled([...previous.connections.values()].map(conn => conn.close()));
      }
      const loaded = loadGlobalMcpConfig(resolvedPath, this.agentDir, pluginSources);
      const fetchMcp = runtimeFetch(fetchProxyUrl);
      const creds = credentials(this.agentDir);
      const entries = loaded.servers.filter(entry => entry.config.enabled !== false);
      const connections = new Map<string, McpServerConnection>();
      for (const entry of entries) {
        const connection = new McpServerConnection({
          entry,
          cwd: this.agentDir,
          credentials: creds,
          providerToken: async provider => (await (await this.getRuntime()).getAuth(provider))?.auth.apiKey,
          createTransport: (...args) => abortableTransport(this.shutdown, fetchMcp, ...args),
          onTools: () => {},
        });
        connections.set(entry.name, connection);
      }
      const next: BridgePool = { key, errors: [...loaded.errors], entries, connections };
      this.pool = next;
      return next;
    })();
    this.poolInit = init;
    try {
      return await init;
    } finally {
      if (this.poolInit === init) this.poolInit = undefined;
    }
  }

  private async connectWithSignal(connection: McpServerConnection, signal: AbortSignal) {
    signal.throwIfAborted();
    let cancel: Disposable | undefined;
    try {
      await Promise.race([
        connection.getClient(),
        new Promise<never>((_, reject) => {
          cancel = addAbortListener(signal, () => reject(signal.reason));
        }),
      ]);
    } finally {
      cancel?.[Symbol.dispose]();
    }
  }

  async listTools(params: RuntimeRpcMethods["runtime.mcp.listTools"]["params"]): Promise<BridgedMcpListToolsResult> {
    return this.runWithSignal(params.requestId, async signal => {
      const pool = await this.getPool(params.configPath, params.configRevision, params.fetchProxyUrl, params.pluginSources);
      const errors = [...pool.errors];
      const servers: BridgedMcpServerInfo[] = [];
      const tools: BridgedMcpToolInfo[] = [];
      const toolOwners = new Map<string, string>();

      await Promise.allSettled(
        pool.entries.map(async entry => {
          const connection = pool.connections.get(entry.name);
          if (!connection) return;
          try {
            await this.connectWithSignal(connection, signal);
          } catch (error) {
            if (signal.aborted) throw error;
            errors.push(`${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }),
      );
      signal.throwIfAborted();

      for (const entry of pool.entries) {
        const connection = pool.connections.get(entry.name);
        if (!connection || connection.state !== "connected") continue;
        const serverExposure = normalizeExposure(entry.config.exposure);
        servers.push({
          name: entry.name,
          ...(entry.config.description ? { description: entry.config.description } : {}),
          ...(connection.instructions ? { instructions: connection.instructions } : {}),
          exposure: serverExposure,
          hasResources: connection.hasResources,
        });

        const current = new Set<string>();
        const plain = [...new Set(connection.tools.map(t => t.name))].map(t => createMcpToolName(entry.name, t));
        for (const tool of connection.tools) {
          const exposure = normalizeExposure(getMcpToolExposure(entry.config, tool.name));
          if (exposure === "hidden") continue;
          const owner = `${entry.name}\0${tool.name}`;
          const registeredName = createMcpToolName(entry.name, tool.name, candidate => {
            const existing = toolOwners.get(candidate);
            return (
              (existing !== undefined && existing !== owner) ||
              current.has(candidate) ||
              plain.indexOf(candidate) !== plain.lastIndexOf(candidate)
            );
          });
          toolOwners.set(registeredName, owner);
          current.add(registeredName);
          const annotations = extractAnnotations(tool.annotations as Record<string, unknown> | undefined);
          tools.push({
            server: entry.name,
            name: tool.name,
            registeredName,
            ...(tool.title ? { title: tool.title } : {}),
            ...(tool.description ? { description: tool.description } : {}),
            ...(tool.inputSchema ? { inputSchema: tool.inputSchema as Record<string, unknown> } : {}),
            ...(tool.outputSchema ? { outputSchema: tool.outputSchema as Record<string, unknown> } : {}),
            ...(annotations ? { annotations } : {}),
            exposure,
          });
        }
      }

      return { servers, tools, ...(errors.length > 0 ? { errors } : {}) };
    });
  }

  async callTool(params: RuntimeRpcMethods["runtime.mcp.callTool"]["params"]): Promise<BridgedMcpCallToolResult> {
    return this.runWithSignal(params.requestId, async signal => {
      const pool = await this.getPool(params.configPath, params.configRevision, params.fetchProxyUrl, params.pluginSources);
      const connection = pool.connections.get(params.server);
      const entry = pool.entries.find(e => e.name === params.server);
      if (!connection || !entry) {
        throw new RpcError(-32602, `Unknown or disabled MCP server "${params.server}"`);
      }
      if (normalizeExposure(getMcpToolExposure(entry.config, params.tool)) === "hidden") {
        throw new RpcError(-32602, `MCP tool "${params.server}/${params.tool}" is hidden`);
      }
      const result = await connection.callTool(params.tool, params.args ?? {}, {
        signal,
        timeoutMs: connection.timeoutMs,
      });
      const { _meta: _ignored, ...clean } = result as unknown as Record<string, unknown>;
      return clean as unknown as BridgedMcpCallToolResult;
    });
  }

  private resourceConnections(pool: BridgePool): McpServerConnection[] {
    return pool.entries
      .filter(entry => normalizeExposure(entry.config.exposure) !== "hidden")
      .map(entry => pool.connections.get(entry.name))
      .filter((conn): conn is McpServerConnection => conn !== undefined && conn.hasResources);
  }

  private findResourceConnection(pool: BridgePool, serverName: string): McpServerConnection {
    const connections = this.resourceConnections(pool);
    const conn = connections.find(c => c.name === serverName);
    if (conn) return conn;
    const available = connections.map(c => c.name).join(", ");
    throw new RpcError(
      -32602,
      `MCP server "${serverName}" has no resources${available ? `. Servers with resources: ${available}` : ""}`,
    );
  }

  async listResources(params: RuntimeRpcMethods["runtime.mcp.listResources"]["params"]): Promise<BridgedMcpListResourcesResult> {
    return this.runWithSignal(params.requestId, async signal => {
      const pool = await this.getPool(params.configPath, params.configRevision, params.fetchProxyUrl, params.pluginSources);
      await Promise.allSettled(pool.entries.map(async entry => {
        const conn = pool.connections.get(entry.name);
        if (conn && conn.state !== "connected") await this.connectWithSignal(conn, signal).catch(() => {});
      }));
      signal.throwIfAborted();

      const strip = (server: string, item: Record<string, unknown>) => {
        const { _meta: _m, icons: _i, ...rest } = item;
        return { server, ...rest } as unknown as BridgedMcpListResourcesResult["resources"][number];
      };

      if (params.server) {
        const conn = this.findResourceConnection(pool, params.server);
        const page = await conn.resourcesPage(params.cursor, { signal, timeoutMs: conn.timeoutMs });
        return {
          server: conn.name,
          resources: page.resources
            .filter(item => !isMcpAppResource(item))
            .map(item => strip(conn.name, item as unknown as Record<string, unknown>)),
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
        };
      }
      if (params.cursor) throw new RpcError(-32602, "cursor can only be used when a server is specified");
      const conns = this.resourceConnections(pool).sort((a, b) => a.name.localeCompare(b.name));
      const results = await Promise.allSettled(
        conns.map(conn => conn.allResources({ signal, timeoutMs: conn.timeoutMs })),
      );
      const resources: BridgedMcpListResourcesResult["resources"] = [];
      const errors: NonNullable<BridgedMcpListResourcesResult["errors"]> = [];
      results.forEach((res, i) => {
        const name = conns[i].name;
        if (res.status === "fulfilled") {
          resources.push(
            ...res.value
              .filter(item => !isMcpAppResource(item))
              .map(item => strip(name, item as unknown as Record<string, unknown>)),
          );
        } else {
          errors.push({ server: name, error: res.reason instanceof Error ? res.reason.message : String(res.reason) });
        }
      });
      return { resources, ...(errors.length > 0 ? { errors } : {}) };
    });
  }

  async listResourceTemplates(
    params: RuntimeRpcMethods["runtime.mcp.listResourceTemplates"]["params"],
  ): Promise<BridgedMcpListResourceTemplatesResult> {
    return this.runWithSignal(params.requestId, async signal => {
      const pool = await this.getPool(params.configPath, params.configRevision, params.fetchProxyUrl, params.pluginSources);
      await Promise.allSettled(pool.entries.map(async entry => {
        const conn = pool.connections.get(entry.name);
        if (conn && conn.state !== "connected") await this.connectWithSignal(conn, signal).catch(() => {});
      }));
      signal.throwIfAborted();

      const strip = (server: string, item: Record<string, unknown>) => {
        const { _meta: _m, icons: _i, ...rest } = item;
        return { server, ...rest } as unknown as BridgedMcpListResourceTemplatesResult["resourceTemplates"][number];
      };

      if (params.server) {
        const conn = this.findResourceConnection(pool, params.server);
        const page = await conn.resourceTemplatesPage(params.cursor, { signal, timeoutMs: conn.timeoutMs });
        return {
          server: conn.name,
          resourceTemplates: page.resourceTemplates
            .filter(item => !isMcpAppResource(item))
            .map(item => strip(conn.name, item as unknown as Record<string, unknown>)),
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
        };
      }
      if (params.cursor) throw new RpcError(-32602, "cursor can only be used when a server is specified");
      const conns = this.resourceConnections(pool).sort((a, b) => a.name.localeCompare(b.name));
      const results = await Promise.allSettled(
        conns.map(conn => conn.allResourceTemplates({ signal, timeoutMs: conn.timeoutMs })),
      );
      const resourceTemplates: BridgedMcpListResourceTemplatesResult["resourceTemplates"] = [];
      const errors: NonNullable<BridgedMcpListResourceTemplatesResult["errors"]> = [];
      results.forEach((res, i) => {
        const name = conns[i].name;
        if (res.status === "fulfilled") {
          resourceTemplates.push(
            ...res.value
              .filter(item => !isMcpAppResource(item))
              .map(item => strip(name, item as unknown as Record<string, unknown>)),
          );
        } else {
          errors.push({ server: name, error: res.reason instanceof Error ? res.reason.message : String(res.reason) });
        }
      });
      return { resourceTemplates, ...(errors.length > 0 ? { errors } : {}) };
    });
  }

  async readResource(params: RuntimeRpcMethods["runtime.mcp.readResource"]["params"]): Promise<BridgedMcpReadResourceResult> {
    return this.runWithSignal(params.requestId, async signal => {
      const pool = await this.getPool(params.configPath, params.configRevision, params.fetchProxyUrl, params.pluginSources);
      const conn = pool.connections.get(params.server);
      if (conn && conn.state !== "connected") {
        await this.connectWithSignal(conn, signal);
      }
      const resourceConn = this.findResourceConnection(pool, params.server);
      const result = await resourceConn.readResource(params.uri, { signal, timeoutMs: resourceConn.timeoutMs });
      const contents = result.contents.map(item => {
        const { _meta: _ignored, ...rest } = item as unknown as Record<string, unknown>;
        return rest as unknown as BridgedMcpReadResourceResult["contents"][number];
      });
      return { server: resourceConn.name, uri: params.uri, contents };
    });
  }

  async close(): Promise<void> {
    for (const controller of this.inFlight.values()) {
      controller.abort(new Error("Runtime shutting down"));
    }
    this.inFlight.clear();
    const pending = this.poolInit;
    if (pending) await pending.catch(() => {});
    const pool = this.pool;
    this.pool = undefined;
    if (pool) {
      await Promise.allSettled([...pool.connections.values()].map(conn => conn.close()));
    }
  }
}
