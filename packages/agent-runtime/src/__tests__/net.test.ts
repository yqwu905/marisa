import { afterEach, expect, it, vi } from "vitest";
import { runtimeFetch } from "../net.js";

afterEach(() => vi.unstubAllGlobals());

it("keeps connecting directly when the host configures no proxy", async () => {
  const base = vi.fn(async (_input: string | URL, _init?: RequestInit) => new Response("ok"));
  vi.stubGlobal("fetch", base);
  const response = await runtimeFetch()("https://example.org/mcp", { method: "POST" });
  expect(await response.text()).toBe("ok");
  expect(base).toHaveBeenCalledWith("https://example.org/mcp", { method: "POST" });
});

it("sends proxied requests through an undici dispatcher", async () => {
  const base = vi.fn(async (_input: string | URL, _init?: RequestInit) => new Response("ok"));
  vi.stubGlobal("fetch", base);
  await runtimeFetch("http://marisa:secret@127.0.0.1:4321")("https://example.org/mcp", { method: "POST" });
  expect(base).toHaveBeenCalledTimes(1);
  const init = base.mock.calls[0][1] as { dispatcher?: unknown; method?: string };
  expect(init.method).toBe("POST");
  expect(init.dispatcher).toBeDefined();
});
