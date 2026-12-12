import type { McpFetch } from "@earendil-works/pi-mcp";
import { expect, it, vi } from "vitest";
import {
  fetchWeb,
  htmlToMarkdown,
  validateHttpUrl,
  WEB_FETCH_TOOL_NAME,
  webFetchTool,
  webRedirectFetch,
} from "../tools/web-fetch.js";

it("rejects non-HTTP schemes and invalid URLs before issuing any network request", async () => {
  const fetchFn = vi.fn<McpFetch>();
  for (const bad of ["file:///etc/passwd", "ftp://example.com/a", "data:text/plain,hello", "javascript:alert(1)", "not a url", "   "]) {
    expect(() => validateHttpUrl(bad)).toThrow();
    await expect(fetchWeb(bad, {}, undefined, fetchFn)).rejects.toThrow();
  }
  expect(fetchFn).not.toHaveBeenCalled();
});

it("fails closed when fetchProxyUrl transport is missing", async () => {
  await expect(fetchWeb("https://example.org", {}, undefined, null)).rejects.toThrow(/fetchProxyUrl|fetch proxy/i);
  const guarded = (<T,>(definition: T) => definition) as unknown as Parameters<typeof webFetchTool>[0];
  const tool = webFetchTool(guarded, null) as unknown as {
    name: string;
    execute(id: string, params: { url: string }, signal?: AbortSignal): Promise<unknown>;
  };
  expect(tool.name).toBe(WEB_FETCH_TOOL_NAME);
  await expect(tool.execute("call-1", { url: "https://example.org" })).rejects.toThrow(/fetchProxyUrl|fetch proxy/i);
});

it("converts HTML to clean Markdown and strips scripts, styles, and noscript", () => {
  const html = `<!doctype html>
  <html>
    <head>
      <title>API Reference &amp; Guide</title>
      <style>body { display: none; }</style>
      <script>const secret = "do-not-leak";</script>
    </head>
    <body>
      <main>
        <h1>Endpoints</h1>
        <p>Read the <a href="/docs/auth">Authentication</a> guide &mdash; use <code>Bearer</code> tokens.</p>
        <noscript>Enable JS</noscript>
        <ul>
          <li>First <strong>item</strong></li>
          <li>Second <em>item</em></li>
        </ul>
        <pre><code>GET /v1/items\nAccept: application/json</code></pre>
      </main>
    </body>
  </html>`;
  const md = htmlToMarkdown(html, "https://api.example.org/ref/index.html");
  expect(md).toContain("# Endpoints");
  expect(md).toContain("[Authentication](https://api.example.org/docs/auth)");
  expect(md).toContain("— use `Bearer` tokens.");
  expect(md).toContain("- First **item**");
  expect(md).toContain("- Second *item*");
  expect(md).toContain("```\nGET /v1/items\nAccept: application/json\n```");
  expect(md).not.toContain("do-not-leak");
  expect(md).not.toContain("display: none");
  expect(md).not.toContain("Enable JS");
});

it("passes through text/plain, text/markdown, and formats application/json", async () => {
  const cases = [
    { contentType: "text/plain; charset=utf-8", body: "plain text body", expected: "plain text body", mime: "text/plain" },
    { contentType: "text/markdown", body: "# Hello\n\nWorld", expected: "# Hello\n\nWorld", mime: "text/markdown" },
    { contentType: "application/json; charset=utf-8", body: '{"a":1,"b":[2,3]}', expected: '{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}', mime: "application/json" },
  ] as const;

  for (const fixture of cases) {
    const baseFetch: McpFetch = async () => new Response(fixture.body, {
      status: 200,
      headers: { "content-type": fixture.contentType },
    });
    const result = await fetchWeb("https://example.org/resource", {}, undefined, baseFetch);
    expect(result.status).toBe(200);
    expect(result.contentType).toBe(fixture.mime);
    expect(result.text).toBe(fixture.expected);
    expect(result.truncated).toBe(false);
    expect(result.nextOffset).toBeNull();
  }
});

it("rejects unsupported binary content types with a clear error", async () => {
  for (const contentType of ["application/pdf", "image/png", "application/octet-stream", "audio/mpeg"]) {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); },
      cancel() { cancelled = true; },
    });
    const baseFetch: McpFetch = async () => new Response(stream, {
      status: 200,
      headers: { "content-type": contentType },
    });
    await expect(fetchWeb("https://example.org/file", {}, undefined, baseFetch))
      .rejects.toThrow(new RegExp(`Unsupported content type "${contentType}"`));
    expect(cancelled).toBe(true);
  }
});

it("follows up to 5 cross-origin redirects, strips Authorization and Cookie across origins, and rejects >5 hops", async () => {
  const seen: Array<{ url: string; auth: string | null; cookie: string | null }> = [];
  const baseFetch: McpFetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seen.push({ url, auth: headers.get("authorization"), cookie: headers.get("cookie") });
    if (url === "https://a.example/start") {
      return new Response(null, { status: 302, headers: { location: "/same-origin" } });
    }
    if (url === "https://a.example/same-origin") {
      return new Response(null, { status: 301, headers: { location: "https://b.example/final" } });
    }
    return new Response("reached", { status: 200, headers: { "content-type": "text/plain" } });
  };

  const { response, finalUrl, redirectCount } = await webRedirectFetch(baseFetch, "https://a.example/start", {
    headers: { Authorization: "Bearer secret", Cookie: "sid=123" },
  });
  expect(finalUrl).toBe("https://b.example/final");
  expect(redirectCount).toBe(2);
  expect(await response.text()).toBe("reached");
  expect(seen).toEqual([
    { url: "https://a.example/start", auth: "Bearer secret", cookie: "sid=123" },
    { url: "https://a.example/same-origin", auth: "Bearer secret", cookie: "sid=123" },
    { url: "https://b.example/final", auth: null, cookie: null },
  ]);

  let hops = 0;
  const looping: McpFetch = async () => {
    hops += 1;
    return new Response(null, { status: 302, headers: { location: `https://loop.example/${hops}` } });
  };
  await expect(webRedirectFetch(looping, "https://loop.example/0")).rejects.toThrow("Too many redirects (limit: 5)");
  expect(hops).toBe(6);

  const badScheme: McpFetch = async () => new Response(null, { status: 302, headers: { location: "file:///etc/hosts" } });
  await expect(webRedirectFetch(badScheme, "https://a.example/start")).rejects.toThrow(/Unsupported redirect scheme/);
});

it("streams response bodies with a hard raw download cap and cancels upstream cleanly", async () => {
  let producedChunks = 0;
  let cancelled = false;
  const chunk = new TextEncoder().encode("abcdefghij"); // 10 bytes
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      producedChunks += 1;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  const baseFetch: McpFetch = async () => new Response(stream, {
    status: 200,
    headers: { "content-type": "text/plain" },
  });

  const result = await fetchWeb("https://example.org/huge", { maxChars: 100 }, undefined, baseFetch, { maxRawBytes: 25 });
  expect(cancelled).toBe(true);
  expect(producedChunks).toBeLessThanOrEqual(4);
  expect(result.rawTruncated).toBe(true);
  expect(result.truncated).toBe(true);
  expect(result.text.length).toBe(25);
  expect(result.text).toBe("abcdefghijabcdefghijabcde");
});

it("supports offset and maxChars pagination with final URL and status metadata", async () => {
  const body = "0123456789abcdefghijABCDEFGHIJ";
  const baseFetch: McpFetch = async input => {
    if (String(input) === "https://example.org/old") {
      return new Response(null, { status: 301, headers: { location: "https://docs.example.org/new" } });
    }
    return new Response(body, { status: 200, headers: { "content-type": "text/plain" } });
  };
  const guarded = (<T,>(definition: T) => definition) as unknown as Parameters<typeof webFetchTool>[0];
  const tool = webFetchTool(guarded, baseFetch) as unknown as {
    execute(id: string, params: { url: string; offset?: number; maxChars?: number }, signal?: AbortSignal): Promise<{
      content: Array<{ type: string; text: string }>;
      details: Record<string, unknown>;
    }>;
  };

  const page1 = await fetchWeb("https://example.org/old", { offset: 0, maxChars: 10 }, undefined, baseFetch);
  expect(page1).toMatchObject({
    url: "https://docs.example.org/new",
    status: 200,
    contentType: "text/plain",
    text: "0123456789",
    offset: 0,
    returnedChars: 10,
    totalChars: 30,
    truncated: true,
    nextOffset: 10,
    redirectCount: 1,
  });

  const page2 = await fetchWeb("https://example.org/old", { offset: 10, maxChars: 15 }, undefined, baseFetch);
  expect(page2).toMatchObject({ text: "abcdefghijABCDE", truncated: true, nextOffset: 25 });

  const page3 = await fetchWeb("https://example.org/old", { offset: 25, maxChars: 15 }, undefined, baseFetch);
  expect(page3).toMatchObject({ text: "FGHIJ", truncated: false, nextOffset: null });

  const toolResult = await tool.execute("call-1", { url: "https://example.org/old", offset: 0, maxChars: 500 });
  expect(toolResult.content[0].text).toContain("URL: https://docs.example.org/new");
  expect(toolResult.content[0].text).toContain("Status: 200");
  expect(toolResult.content[0].text).toContain(body);
  expect(toolResult.details).toMatchObject({ url: "https://docs.example.org/new", status: 200, truncated: false, nextOffset: null });
});

it("enforces connect, total body streaming, and caller abort deadlines", async () => {
  const hangingConnect: McpFetch = (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });
  await expect(fetchWeb("https://slow.example", {}, undefined, hangingConnect, { connectTimeoutMs: 20, totalTimeoutMs: 200 }))
    .rejects.toThrow(/Timed out connecting/);

  let streamCancelled = false;
  const hangingBody: McpFetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("partial")); },
    cancel() { streamCancelled = true; },
  }), { status: 200, headers: { "content-type": "text/plain" } });
  await expect(fetchWeb("https://stalled.example", {}, undefined, hangingBody, { connectTimeoutMs: 200, totalTimeoutMs: 25 }))
    .rejects.toThrow(/Timed out reading response/);
  expect(streamCancelled).toBe(true);

  const caller = new AbortController();
  caller.abort(new Error("Turn aborted"));
  const unused = vi.fn<McpFetch>();
  await expect(fetchWeb("https://example.org", {}, caller.signal, unused)).rejects.toThrow("Turn aborted");
  expect(unused).not.toHaveBeenCalled();
});

it("fails on HTTP error responses including proxy SSRF 502 rejections", async () => {
  const blocked: McpFetch = async () => new Response("Upstream unavailable", { status: 502 });
  await expect(fetchWeb("http://127.0.0.1/secret", {}, undefined, blocked)).rejects.toThrow(/HTTP 502/);
});
