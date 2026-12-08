import type { CallToolResult, McpFetch } from "@earendil-works/pi-mcp";
import { expect, it, vi } from "vitest";
import { searchWeb } from "../tools/web-search.js";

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
