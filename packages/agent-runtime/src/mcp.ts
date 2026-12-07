import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { addAbortListener } from "node:events";
import {
  createMcpExtension, createToolSearchExtension, type LoadedMcpConfig, type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import type { McpConnectionTestResult, RuntimeRpcMethods } from "@marisa/shared";
import { FileAuthStorageBackend } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js";
import {
  isMcpToolName, validateMcpServerConfig,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/core/mcp-servers.js";
import {
  createDefaultTransport, McpOAuthCredentialStore, McpServerConnection,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/runtime.js";
import { isRecord } from "./rpc-transport.js";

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
    const expanded = cwd === "~" ? homedir() : cwd.startsWith("~/") ? join(homedir(), cwd.slice(2)) : cwd;
    config.cwd = resolve(agentDir, expanded);
  }
  return config;
}

// Shutdown may race Pi's initialize handshake. Close the transport immediately and
// let every caller await the same process-group cleanup, including its SIGKILL escalation.
function abortableTransport(signal: AbortSignal, ...args: Parameters<typeof createDefaultTransport>) {
  signal.throwIfAborted();
  const transport = createDefaultTransport(...args);
  if ("url" in args[0].config) return transport;
  const close = transport.close.bind(transport);
  let closing: Promise<void> | undefined;
  const listener = addAbortListener(signal, () => { void transport.close().catch(() => {}); });
  transport.close = () => {
    listener[Symbol.dispose]();
    return closing ??= close();
  };
  return transport;
}

// Read only the selected global file. Project mcp.json can start processes and must
// never participate in this loader, even when the session has a project cwd.
export function loadGlobalMcpConfig(path: string, agentDir: string): LoadedMcpConfig {
  const result: LoadedMcpConfig = { servers: [], errors: [], autoEnableCodemode: false };
  try {
    const doc: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    if (!isRecord(doc) || (doc.mcpServers !== undefined && !isRecord(doc.mcpServers))) {
      throw new Error("Expected an mcpServers object");
    }
    const namespaces = new Set<string>();
    for (const [name, raw] of Object.entries(doc.mcpServers ?? {})) {
      const config = globalServerConfig(name, raw, agentDir);
      if (typeof config === "string") { result.errors.push(config); continue; }
      const namespace = name.replaceAll("-", "_");
      if (namespaces.has(namespace)) { result.errors.push("Conflicting MCP namespace: " + name); continue; }
      namespaces.add(namespace);
      if (!config.exposure || config.exposure === "codemode") config.exposure = "deferred";
      for (const [tool, exposure] of Object.entries(config.toolExposure ?? {})) {
        if (exposure === "codemode") config.toolExposure![tool] = "deferred";
      }
      result.servers.push({ name, config, source: path, scope: "global" });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") result.errors.push(path + ": " + String(error));
  }
  return result;
}

export function mcpExtensions(agentDir: string, shutdown: AbortSignal, configPath?: string | null) {
  return [createToolSearchExtension(), createMcpExtension({
    loadConfig: () => loadGlobalMcpConfig(configPath ?? join(agentDir, "mcp.json"), agentDir),
    createTransport: (...args) => abortableTransport(shutdown, ...args),
    logPath: join(agentDir, "mcp.log"), credentials: credentials(agentDir),
  })];
}

type TestParams = RuntimeRpcMethods["runtime.testMcpServer"]["params"];

export async function testMcpConnection(params: TestParams, agentDir: string, getRuntime: () => Promise<ModelRuntime>, shutdown: AbortSignal): Promise<McpConnectionTestResult> {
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
        const transport = abortableTransport(signal, ...args);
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
