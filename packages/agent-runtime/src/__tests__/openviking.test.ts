import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { McpFetch } from "@earendil-works/pi-mcp";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openVikingExtension } from "../openviking.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "marisa-ov-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function session(id: string, fetch: McpFetch, key = "", readOnly = false) {
  const manager = SessionManager.inMemory(root, { id });
  type Handler = (event: object, ctx: object) => Promise<unknown>;
  const hooks = new Map<string, Handler>();
  const factory = openVikingExtension({
    baseDir: root, url: "https://memory.example.org/mcp",
    headers: key ? { Authorization: "Bearer " + key } : undefined,
  }, { manager, allowed: name => !readOnly || name !== "mcp__openviking__remember" }, fetch);
  await factory({ on: (name: string, handler: Handler) => hooks.set(name, handler) } as unknown as ExtensionAPI);
  const emit = (type: string, data = {}) => hooks.get(type)!({ type, ...data }, { sessionManager: manager });
  await emit("session_start");
  await emit("before_agent_start", { prompt: "Recall this", systemPrompt: "system" });
  return {
    emit,
    async turn(content: string) {
      manager.appendMessage({ role: "user", content, timestamp: Date.now() });
      await emit("turn_end");
    },
  };
}

it("commits each captured interval once across compaction and shutdown, respecting read-only roles", async () => {
  const writes: string[] = [];
  const authenticated: string[] = [];
  const fetch: McpFetch = async (input, init) => {
    const path = new URL(input).pathname;
    if (new Headers(init?.headers).has("authorization")) authenticated.push(path);
    if (path.startsWith("/api/v1/sessions/")) writes.push(path);
    return Response.json({ status: "ok", result: {} });
  };
  const active = await session("a", fetch);
  await active.turn("before compaction");
  await active.emit("session_before_compact");
  expect(writes.at(-1)).toBe("/api/v1/sessions/pi-a/commit");
  await active.emit("session_compact");
  await active.turn("after compaction");
  await active.emit("session_shutdown");
  const reader = await session("b", fetch, "", true);
  await reader.turn("read only");
  await reader.emit("session_shutdown");
  expect(authenticated).toEqual([]);
  expect(writes).toEqual(["messages/batch", "config", "commit", "messages/batch", "commit"]
    .map(suffix => "/api/v1/sessions/pi-a/" + suffix));
});

it("replays pending messages before commit only for the original OpenViking account", async () => {
  const offline = await session("a", async () => { throw new Error("offline"); }, "original");
  await offline.turn("queued message");
  await offline.emit("session_shutdown");
  const writes: string[] = [];
  const fetch: McpFetch = async (input, init) => {
    const path = new URL(input).pathname;
    if (path.startsWith("/api/v1/sessions/")) {
      writes.push(path + " " + new Headers(init?.headers).get("authorization"));
    }
    return Response.json({ status: "ok", result: {} });
  };
  await (await session("b", fetch, "other")).emit("session_shutdown");
  expect(writes).toEqual([]);
  await (await session("c", fetch, "original")).emit("session_shutdown");
  expect(writes).toEqual([
    "/api/v1/sessions/pi-a/messages Bearer original",
    "/api/v1/sessions/pi-a/commit Bearer original",
  ]);
});
