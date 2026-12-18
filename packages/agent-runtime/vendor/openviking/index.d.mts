import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { McpFetch } from "@earendil-works/pi-mcp";

export const version: string;
export function buildUserAgent(harness: string, version: string): string;
export function resolveKnobs(options: { harness: "pi" }): { settings: Record<string, unknown> };

export default function openViking(pi: ExtensionAPI, config: {
  enabled: boolean;
  endpoint: string;
  baseUrl: string;
  apiKey: string;
  extraHeaders: Record<string, string>;
  userAgent: string;
  harness: "pi";
  mcpEnabled: false;
  takeoverEnabled: false;
  autoCapture: boolean;
  autoRecall: boolean;
  stateDir: string;
  hookStateDir: string;
  pendingDir: string;
  ledgerDir: string;
  fetch: McpFetch;
  captureBranch: (branch: SessionEntry[]) => SessionEntry[];
}, cwd: string): Promise<void>;
