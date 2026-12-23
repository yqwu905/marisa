import type { CallToolResult, McpFetch } from "@earendil-works/pi-mcp";
import { expect, it, vi } from "vitest";
import { searchWeb, webSearchTool } from "../tools/web-search.js";

const url = "https://example.org/docs";
const hit = { url, title: "Documentation", snippets: ["Search excerpt"], excerpts: ["Search excerpt"] };
const query = "official project documentation";

function server(result: CallToolResult | Response) {
  const calls: Array<{ url: string; params: unknown }> = [];
  const fetchMcp: McpFetch = async (url, request) => {
    expect(new Headers(request?.headers).has("Authorization")).toBe(false);
    const { id, method, params } = JSON.parse(String(request?.body));
    if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: {
      protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
    } });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    expect(method).toBe("tools/call");
    calls.push({ url: String(url), params });
    return result instanceof Response ? result : Response.json({ jsonrpc: "2.0", id, result });
  };
  return { fetchMcp, calls };
}

it.each([
  { provider: "you", url: "https://api.you.com/mcp/free", name: "you-search", args: { query, count: 5, knowledge: { mode: "off" } },
    label: "You.com", payload: { content: [], structuredContent: { results: { web: [hit], news: [hit] } } } },
  { provider: "exa", url: "https://mcp.exa.ai/mcp", name: "web_search_exa", args: { query, objective: query, numResults: 5 },
    label: "Exa", payload: { content: [{ type: "text", text: `Title: Documentation\nURL: ${url}\nSearch excerpt` }] } },
  { provider: "parallel", url: "https://mcp.parallel.ai/mcp", name: "web_search", args: { objective: query, search_queries: [query] },
    label: "Parallel", payload: { content: [], structuredContent: { results: [hit] } } },
] as const)("searches with $label's anonymous API and preserves citations", async fixture => {
  const { calls, fetchMcp } = server({ ...fixture.payload, content: [...fixture.payload.content] });
  const result = await searchWeb(fixture.provider, "  " + query, undefined, fetchMcp);
  expect(calls).toEqual([{ url: fixture.url, params: { name: fixture.name, arguments: fixture.args } }]);
  expect(result.provider).toBe(fixture.label);
  expect(result.text.split(url)).toHaveLength(2);
  expect(result.text).toContain("Search excerpt");
});

it("reports free limits without sending the query to another provider", async () => {
  const { calls, fetchMcp } = server(new Response("Too many requests", { status: 429 }));
  await expect(searchWeb("exa", query, undefined, fetchMcp)).rejects.toThrow("Exa web search reached its free rate limit");
  expect(calls).toHaveLength(1);
  const limited = server({ content: [{ type: "text", text: "Rate limited by You.com API." }], isError: true });
  await expect(searchWeb("you", query, undefined, limited.fetchMcp)).rejects.toThrow("You.com web search reached its free rate limit");
});

it("does not send invalid or canceled queries", async () => {
  const fetchMcp = vi.fn<McpFetch>();
  const controller = new AbortController();
  controller.abort(new Error("Canceled"));
  await expect(searchWeb("parallel", "  ", undefined, fetchMcp)).rejects.toThrow("requires a query");
  await expect(searchWeb("parallel", query, controller.signal, fetchMcp)).rejects.toThrow("Canceled");
  expect(fetchMcp).not.toHaveBeenCalled();
});

it("reports an unroutable provider as a connect failure instead of a search timeout", async () => {
  const refused: McpFetch = async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:9"); };
  await expect(searchWeb("exa", query, undefined, refused)).rejects.toThrow(/Exa web search could not connect: connect ECONNREFUSED/);
  const hanging: McpFetch = (_url, request) => new Promise((_resolve, reject) => {
    request?.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
  });
  await expect(searchWeb("exa", query, undefined, hanging, { connectTimeoutMs: 20 }))
    .rejects.toThrow("Exa web search could not connect. Check the network or proxy settings.");
});

it("keeps a slow search inside its own budget after a successful handshake", async () => {
  const fetchMcp: McpFetch = async (_url, request) => {
    const { id, method } = JSON.parse(String(request?.body));
    if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: {
      protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
    } });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    return new Promise((_resolve, reject) => {
      request?.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
    });
  };
  await expect(searchWeb("parallel", query, undefined, fetchMcp, { callTimeoutMs: 20 }))
    .rejects.toThrow("Parallel web search timed out.");
});

it("searches through the fetch supplied by the session", async () => {
  const { calls, fetchMcp } = server({ content: [{ type: "text", text: `Title: Documentation\nURL: ${url}\nSearch excerpt` }] });
  const guarded = (<T,>(definition: T) => definition) as unknown as Parameters<typeof webSearchTool>[1];
  const tool = webSearchTool("exa", guarded, fetchMcp) as unknown as {
    execute(id: string, params: { query: string }, signal?: AbortSignal): Promise<{ content: Array<{ type: string; text: string }> }>;
  };
  const result = await tool.execute("call-1", { query }, undefined);
  expect(calls).toHaveLength(1);
  expect(result.content[0]).toEqual({ type: "text", text: expect.stringContaining(url) });
});

it.each([301, 302, 307, 308])("preserves search POSTs on same-origin HTTP %i redirects", async status => {
  const target = server({ content: [{ type: "text", text: "found" }] });
  const result = await searchWeb("exa", query, undefined, async (input, init) => {
    if (new URL(input).pathname === "/mcp") return new Response(null, { status, headers: { location: "/canonical" } });
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("content-type")).toContain("application/json");
    return target.fetchMcp(input, init);
  });
  expect(result.text).toBe("found");
  expect(target.calls[0].url).toBe("https://mcp.exa.ai/canonical");
});

it.each(["exa", "you", "parallel"] as const)("reports only origins when %s is redirected to a login page", async provider => {
  const location = "https://user:password@login.example.org/private?token=secret";
  const fetchMcp = vi.fn(async () => new Response(null, { status: 302, headers: { location } }));
  await expect(searchWeb(provider, query, undefined, fetchMcp)).rejects.toThrow(
    /could not connect: Refused cross-origin MCP redirect \(HTTP 302, https:\/\/[a-z.]+ → https:\/\/login.example.org\). Check the proxy or network sign-in\.$/,
  );
  expect(fetchMcp).toHaveBeenCalledTimes(1);
});

it("stops before sending the Exa query when a proxy redirects initialization to an HTTP IP", async () => {
  const location = "http://114.114.114.114:9421/login?token=secret";
  const fetchMcp = vi.fn<McpFetch>(async () => new Response(null, { status: 302, headers: { location } }));
  await expect(searchWeb("exa", query, undefined, fetchMcp)).rejects.toThrow(
    /Refused cross-origin MCP redirect \(HTTP 302, https:\/\/mcp\.exa\.ai → http:\/\/114\.114\.114\.114:9421\)\. Check the proxy or network sign-in\.$/,
  );
  expect(fetchMcp).toHaveBeenCalledTimes(1);
  const [input, init] = fetchMcp.mock.calls[0];
  expect(String(input)).toBe("https://mcp.exa.ai/mcp");
  expect(init?.redirect).toBe("manual");
  expect(JSON.parse(String(init?.body)).method).toBe("initialize");
  expect(String(init?.body)).not.toContain(query);
});
