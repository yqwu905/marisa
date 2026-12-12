import { McpClient, McpHttpError, StreamableHttpTransport, type CallToolResult, type McpFetch } from "@earendil-works/pi-mcp";
import type { WebSearchProvider } from "@marisa/shared";
import { Type } from "typebox";
import type { guardedTools } from "../approval.js";
import { redirectSafeFetch } from "../mcp.js";
import { runtimeFetch } from "../net.js";
import { isRecord } from "../rpc-transport.js";

export const WEB_SEARCH_TOOL_NAME = "web_search";

const MAX_RESULTS = 5;
const MAX_QUERY_LENGTH = 400;
const MAX_OUTPUT_LENGTH = 12_000;
const CONNECT_TIMEOUT_MS = 8_000;
const CALL_TIMEOUT_MS = 20_000;

const providers = {
  you: {
    label: "You.com", url: "https://api.you.com/mcp/free", tool: "you-search",
    args: (query: string) => ({ query, count: MAX_RESULTS, knowledge: { mode: "off" } }),
  },
  exa: {
    label: "Exa", url: "https://mcp.exa.ai/mcp", tool: "web_search_exa",
    args: (query: string) => ({ query, objective: query, numResults: MAX_RESULTS }),
  },
  parallel: {
    label: "Parallel", url: "https://mcp.parallel.ai/mcp", tool: "web_search",
    args: (query: string) => ({ objective: query, search_queries: [query] }),
  },
} satisfies Record<WebSearchProvider, { label: string; url: string; tool: string; args(query: string): Record<string, unknown> }>;

/** Tests shorten the two deadlines; production uses the constants above. */
export interface SearchLimits {
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
}

function within(deadline: AbortSignal, signal?: AbortSignal | null) {
  return signal ? AbortSignal.any([deadline, signal]) : deadline;
}

function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function textBlocks(result: CallToolResult) {
  return result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n").trim();
}

function compactResults(structured: unknown): string | undefined {
  if (!isRecord(structured)) return;
  const hits = structured.results;
  const entries = Array.isArray(hits) ? hits
    : isRecord(hits) ? [...(Array.isArray(hits.web) ? hits.web : []), ...(Array.isArray(hits.news) ? hits.news : [])]
    : undefined;
  if (!entries) return;
  const seen = new Set<string>();
  const sources: string[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.url !== "string" || !/^https?:\/\/\S+$/i.test(entry.url) || seen.has(entry.url)) continue;
    seen.add(entry.url);
    const title = typeof entry.title === "string" ? entry.title.slice(0, 250) : "";
    const passages = entry.excerpts ?? entry.snippets;
    const excerpt = Array.isArray(passages) ? passages.filter(p => typeof p === "string").join("\n") : "";
    const snippet = excerpt || (typeof entry.description === "string" ? entry.description : "");
    sources.push([title, entry.url, snippet.trim().slice(0, 1_800)].filter(Boolean).join("\n"));
    if (sources.length === MAX_RESULTS) break;
  }
  return sources.join("\n\n");
}

export async function searchWeb(
  provider: WebSearchProvider,
  input: string,
  signal?: AbortSignal,
  baseFetch: McpFetch = runtimeFetch(),
  limits: SearchLimits = {},
) {
  if (!Object.hasOwn(providers, provider)) throw new Error("Unknown web search provider");
  const target = providers[provider];
  // Keep JSON-RPC intact on same-origin 301/302 redirects. A GET can lead to the
  // provider's public landing page instead of the MCP endpoint.
  const fetchMcp = redirectSafeFetch(baseFetch, { preservePost: true });
  const query = input.trim();
  if (!query || query.length > MAX_QUERY_LENGTH) throw new Error("Web search requires a query of 1–400 characters.");

  const connectDeadline = AbortSignal.timeout(limits.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
  const connect = within(connectDeadline, signal);
  connect.throwIfAborted();
  // The transport reuses one fetch for the handshake and the tool call, so the deadline
  // widens once the session exists. An unroutable provider then fails as a connect error
  // instead of consuming the whole search budget.
  const phase = { signal: connect };
  const client = new McpClient({ name: "Marisa", version: "1.0.0", requestTimeoutMs: limits.callTimeoutMs ?? CALL_TIMEOUT_MS });
  try {
    try {
      await client.connect(new StreamableHttpTransport({
        url: target.url,
        openGetStream: false,
        maxMessageBytes: 512 * 1024,
        fetch: (url, init = {}) => fetchMcp(url, { ...init, signal: within(phase.signal, init.signal) }),
      }));
    } catch (error) {
      signal?.throwIfAborted();
      if (connectDeadline.aborted) {
        throw new Error(`${target.label} web search could not connect. Check the network or proxy settings.`, { cause: error });
      }
      throw new Error(`${target.label} web search could not connect: ${message(error)}`, { cause: error });
    }
    const deadline = AbortSignal.timeout(limits.callTimeoutMs ?? CALL_TIMEOUT_MS);
    const request = within(deadline, signal);
    phase.signal = request;
    request.throwIfAborted();
    try {
      const result = await client.callTool(target.tool, target.args(query), { signal: request });
      if (result.isError) throw new Error(textBlocks(result) || "Search tool returned an error.");
      const output = compactResults(result.structuredContent) ??
        (textBlocks(result) || (result.structuredContent == null ? "" : JSON.stringify(result.structuredContent)));
      const text = output.length > MAX_OUTPUT_LENGTH
        ? output.slice(0, MAX_OUTPUT_LENGTH) + "\n[Results truncated]"
        : output || "No web results found.";
      return { text, provider: target.label };
    } catch (error) {
      signal?.throwIfAborted();
      const detail = message(error);
      if (deadline.aborted) throw new Error(`${target.label} web search timed out.`, { cause: error });
      if ((error instanceof McpHttpError && error.status === 429) || /rate limit|too many requests|quota exceeded/i.test(detail)) {
        throw new Error(`${target.label} web search reached its free rate limit. Try again later or change the provider in Settings.`, { cause: error });
      }
      throw new Error(`${target.label} web search failed: ${detail}`, { cause: error });
    }
  } finally {
    await client.close();
  }
}

export function webSearchTool(provider: WebSearchProvider, guarded: ReturnType<typeof guardedTools>, baseFetch: McpFetch = runtimeFetch()) {
  return guarded({
    name: WEB_SEARCH_TOOL_NAME,
    label: WEB_SEARCH_TOOL_NAME,
    description: "Search the public web for current information and primary sources. Returns source URLs and excerpts.",
    promptSnippet: "Search the public web and cite useful source URLs.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: MAX_QUERY_LENGTH, description: "A concise public web search query. Omit secrets and private context." }),
    }, { additionalProperties: false }),
    async execute(_id, { query }, signal) {
      const result = await searchWeb(provider, query, signal, baseFetch);
      return { content: [{ type: "text", text: result.text }], details: { provider: result.provider } };
    },
  });
}
