import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { addAbortListener } from "node:events";
import {
  createMcpExtension, createToolSearchExtension, type LoadedMcpConfig, type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { StreamableHttpTransport, type McpFetch } from "@earendil-works/pi-mcp";
import { resolveHeadersOrThrow } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/resolve-config-value.js";
import type { McpConnectionTestResult, PluginMcpSource, RuntimeRpcMethods, SessionMcpConfig } from "@marisa/shared";
import { FileAuthStorageBackend } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js";
import {
  isMcpToolName, validateMcpServerConfig,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/core/mcp-servers.js";
import {
  createDefaultTransport, McpOAuthCredentialStore, McpServerConnection,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/runtime.js";
import { openVikingExtension, type MemorySession, type OpenVikingSource } from "./openviking.js";
import { runtimeFetch } from "./net.js";
import { isRecord } from "./rpc-transport.js";

export const mcpToolPatterns = ["tool_search", "mcp__*", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
export const isExtensionTool = (name: string) => name === "tool_search" || isMcpToolName(name);

export function credentials(agentDir: string) {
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
export function abortableTransport(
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
