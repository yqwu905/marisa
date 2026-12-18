import { createHash } from "node:crypto";
import { join } from "node:path";
import type { ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import type { McpFetch } from "@earendil-works/pi-mcp";

export interface MemorySession {
  manager: SessionManager;
  allowed: (name: string) => boolean;
  isImported?: (id: string) => boolean;
}

export interface OpenVikingSource {
  baseDir: string;
  url: string;
  headers?: Record<string, string>;
}

// Called only for the built-in source that won MCP namespace resolution. A
// user-installed server with the same name never receives conversation traffic.
export function openVikingExtension(
  source: OpenVikingSource,
  { manager, allowed, isImported }: MemorySession,
  fetch: McpFetch,
): ExtensionFactory {
  return async pi => {
    const { default: install, buildUserAgent, resolveKnobs, version } = await import("../vendor/openviking/index.mjs");
    // The desktop canonicalizes the MCP URL and escapes literal dollars for Pi.
    const endpoint = source.url.replace(/\/mcp\/?$/, "");
    const apiKey = source.headers?.Authorization?.slice("Bearer ".length).replaceAll("$$", "$") ?? "";
    // Queued messages and recall blocks must not follow a change of server or user.
    const scope = createHash("sha256").update(endpoint).update("\0").update(apiKey).digest("hex");
    const root = join(source.baseDir, scope);
    // Do not backfill a restored transcript, including messages from before
    // opt-in, while disabled, or inherited by a fork. Follow-up parent imports
    // belong to the main conversation, even after the side chat has started.
    const prior = new Set(manager.getBranch().map(entry => entry.id));
    const { settings } = resolveKnobs({ harness: "pi" });
    await install(pi, {
      ...settings,
      enabled: true,
      harness: "pi",
      endpoint, baseUrl: endpoint, apiKey, extraHeaders: {},
      userAgent: buildUserAgent("pi", version),
      mcpEnabled: false, takeoverEnabled: false,
      autoRecall: true,
      autoCapture: allowed("mcp__openviking__remember"),
      stateDir: join(root, "state"), hookStateDir: join(root, "hooks"),
      pendingDir: join(root, "pending"), ledgerDir: join(root, "ledger"),
      fetch,
      captureBranch: branch => prior.size || isImported
        ? branch.filter(entry => !prior.has(entry.id) && !isImported?.(entry.id))
        : branch,
    }, manager.getCwd());
  };
}
