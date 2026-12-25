import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createMcpExtension, createToolSearchExtension, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { isJsonRpcRequest, type McpTransport } from "@earendil-works/pi-mcp";
import type { DesktopMcpCatalog, DesktopMcpRequest } from "@marisa/shared";
import type { HostClient } from "./host-client.js";
import type { MemorySession } from "./openviking.js";
import { isRecord } from "./rpc-transport.js";

type Relay = (request: DesktopMcpRequest, signal?: AbortSignal) => Promise<unknown>;

// Pi still owns registration, discovery, approvals, background calls and result
// conversion on SSH. Only the MCP protocol crosses the existing callback channel.
export function sshTransport(server: string, relay: Relay): McpTransport {
  const events = new EventEmitter();
  const closed = new AbortController();
  return {
    async start() { closed.signal.throwIfAborted(); },
    onMessage(fn) { events.on("message", fn); return () => events.off("message", fn); },
    onClose(fn) { events.on("close", fn); return () => events.off("close", fn); },
    onError(fn) { events.on("error", fn); return () => events.off("error", fn); },
    async close() {
      if (!closed.signal.aborted) { closed.abort(); events.emit("close"); }
    },
    async send(message, options) {
      if (!isJsonRpcRequest(message)) return;
      const signal = options?.signal ? AbortSignal.any([options.signal, closed.signal]) : closed.signal;
      signal.throwIfAborted();
      const id = randomUUID();
      const cancel = () => { void relay({ id, method: "cancel" }).catch(() => {}); };
      signal.addEventListener("abort", cancel, { once: true });
      const envelope = { jsonrpc: "2.0", id: message.id };
      try {
        const result = await relay({ id, server, method: message.method,
          params: isRecord(message.params) ? message.params : undefined }, signal);
        signal.removeEventListener("abort", cancel);
        if (!signal.aborted) events.emit("message", { ...envelope, result });
      } catch (error) {
        signal.removeEventListener("abort", cancel);
        if (!signal.aborted) events.emit("message", { ...envelope, error: { code: -32000, message: String(error) } });
      }
    },
  };
}

// Run the bundled hooks with the desktop's credential store and retry queue.
// Send only new entries, never the imported or restored transcript.
function memoryHooks(relay: Relay, { manager, allowed, isImported }: MemorySession): ExtensionFactory {
  const seen = new Set(manager.getBranch().map(entry => entry.id));
  const emit = async (type: string, data = {}) => {
    const result = await relay({ id: randomUUID(), method: "openviking", params: { type, ...data } });
    return isRecord(result) ? result : {};
  };
  return pi => {
    pi.on("session_start", async event => { await emit(event.type, { reason: event.reason }); });
    pi.on("before_agent_start", async event => {
      const result = await emit(event.type, { prompt: "prompt" in event ? event.prompt : undefined, messageType: event.messageType, systemPrompt: "" });
      if (typeof result.systemPrompt === "string") return { systemPrompt: event.systemPrompt + result.systemPrompt };
    });
    pi.on("context", async event => {
      const user = event.messages.findLast(message => message.role === "user");
      if (!user) return;
      const block = typeof user.content === "string" ? undefined : user.content.find(item => item.type === "text");
      const content = typeof user.content === "string" ? user.content : block?.text;
      const result = await emit(event.type, { messages: [{ role: "user", content: content ?? "" }] });
      if (!Array.isArray(result.messages)) return;
      const last = result.messages.at(-1);
      if (typeof last?.content === "string") {
        if (block) block.text = last.content;
        else if (typeof user.content === "string") user.content = last.content;
      }
      return { messages: [...result.messages.slice(0, -1), ...event.messages] };
    });
    const sync = async ({ type }: { type: string }) => {
      const entries = allowed("mcp__openviking__remember")
        ? manager.getBranch().filter(entry => !seen.has(entry.id) && !isImported?.(entry.id)) : [];
      await emit(type, { entries });
      for (const entry of entries) seen.add(entry.id);
    };
    pi.on("turn_end", sync);
    pi.on("session_before_compact", sync);
    pi.on("session_compact", sync);
    pi.on("session_shutdown", sync);
    pi.on("agent_end", async event => { await emit(event.type); });
  };
}

export function sshMcpExtensions(host: HostClient, sessionId: string, projectId: string,
  catalog: DesktopMcpCatalog, memory: MemorySession): ExtensionFactory[] {
  const relay: Relay = (request, signal) => host.call("host.mcp", { sessionId, projectId, request }, signal);
  const extensions = [createToolSearchExtension(), createMcpExtension({
    loadConfig: () => ({
      errors: [], autoEnableCodemode: false,
      servers: catalog.servers.map(({ name, ...metadata }) => ({
        name, scope: "global" as const, source: "desktop",
        config: { ...metadata, command: "desktop-mcp" },
      })),
    }),
    createTransport: entry => sshTransport(entry.name, relay),
  })];
  if (catalog.openViking) extensions.push(memoryHooks(relay, memory));
  return extensions;
}
