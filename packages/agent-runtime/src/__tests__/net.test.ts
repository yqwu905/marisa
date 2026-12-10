import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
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

it("uses Node's native fetch through an authenticated HTTP proxy", async () => {
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const proxy = createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    let pending = "";
    socket.on("data", chunk => {
      pending += chunk;
      const end = pending.indexOf("\r\n\r\n");
      if (end < 0) return;
      requests.push(pending.slice(0, end));
      pending = pending.slice(end + 4);
      socket.end("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok");
    });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  try {
    const port = (proxy.address() as AddressInfo).port;
    const response = await runtimeFetch(`http://marisa:fixture@127.0.0.1:${port}`)("http://example.invalid/mcp", {
      signal: AbortSignal.timeout(2_000),
    });
    expect(await response.text()).toBe("ok");
    expect(requests[0]).toMatch(/^GET http:\/\/example.invalid\/mcp HTTP/);
    expect(requests[0].toLowerCase()).toContain("proxy-authorization: basic ");
    expect(requests).toHaveLength(1);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
  }
});
