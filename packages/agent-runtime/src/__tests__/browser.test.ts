import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { ApprovalPolicy, guardedTools } from "../approval.js";
import { SessionBrowser, browserTool, proxySettings } from "../tools/browser.js";

it("separates the forwarding proxy endpoint from its decoded credentials", () => {
  expect(proxySettings("http://marisa:pw@127.0.0.1:1234")).toEqual({
    server: "http://127.0.0.1:1234", username: "marisa", password: "pw",
  });
  expect(proxySettings("http://user%40host:p%40ss%3A%25%2B@127.0.0.1:1234/")).toEqual({
    server: "http://127.0.0.1:1234", username: "user@host", password: "p@ss:%+",
  });
});

it("keeps anonymous proxies and direct connections free of credentials", () => {
  expect(proxySettings("http://127.0.0.1:1234")).toStrictEqual({ server: "http://127.0.0.1:1234" });
  for (const raw of [undefined, null, ""]) expect(proxySettings(raw)).toBeUndefined();
});

it("does not launch for previews, invalid navigation, or cancelled work", async () => {
  const start = vi.fn();
  const session = new SessionBrowser(null, start);
  expect(await session.display({ action: "preview" })).toEqual({ title: "", url: "" });
  for (const url of ["file:///tmp/page", "javascript:alert(1)", "https://me:pass@example.org"]) {
    await expect(session.perform({ action: "navigate", url })).rejects.toThrow();
  }
  await expect(session.perform({ action: "navigate", url: "https://example.org" }, AbortSignal.abort())).rejects.toThrow();
  expect(start).not.toHaveBeenCalled();
});

it("requires approval in ask mode", async () => {
  const call = vi.fn(async () => ({ approved: false, reason: "denied" }));
  const policy = new ApprovalPolicy({ call } as never, {
    projectId: "p", sessionId: "s", rootSessionId: "s", cwd: "/", nodeHost: "local",
  }, vi.fn(), () => 1, "ask");
  const result = await policy.check({ toolName: "browser", toolCallId: "b", input: { action: "snapshot" } });
  expect(result).toMatchObject({ block: true });
  expect(call).toHaveBeenCalledOnce();
});

it.runIf(process.env.MARISA_BROWSER_PATH)("shares a live Chromium page between the panel and agent", async () => {
  const { chromium } = await import("playwright-core");
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<title>Fixture</title><input aria-label="Name" autofocus>
      <button onclick="document.querySelector('h1').textContent=document.querySelector('input').value">Save</button><h1></h1>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/";
  const session = new SessionBrowser(null, () => chromium.launch({ executablePath: process.env.MARISA_BROWSER_PATH }));
  const tool = browserTool(session, guardedTools({
    executeGuarded: (_id, _signal, _tool, run) => run({ mode: "auto", approvedByUser: false, turnId: 1 }),
  }));
  const act = (input: Parameters<typeof tool.execute>[1]) =>
    tool.execute("b", input, undefined, undefined, {} as never);
  try {
    expect(await session.display({ action: "navigate", url })).toMatchObject({ title: "Fixture", jpeg: expect.any(String) });
    await session.display({ action: "insert", text: "用户" });
    expect((await act({ action: "snapshot" })).content[0]).toMatchObject({ text: expect.stringContaining("用户") });
    await act({ action: "fill", selector: "input", value: "Marisa" });
    const saved = await act({ action: "click", selector: "text=Save" });
    expect(saved.content[0]).toMatchObject({ text: expect.stringMatching(/heading.*Marisa/) });
    expect((await act({ action: "screenshot" })).content[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    expect((await session.display({ action: "preview" })).url).toBe(url);
    await act({ action: "close" });
    expect((await session.display({ action: "preview" })).jpeg).toBeUndefined();
  } finally {
    await session.dispose();
    server.close();
  }
}, 30000);
