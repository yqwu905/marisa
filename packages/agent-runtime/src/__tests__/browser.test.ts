import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ApprovalPolicy, guardedTools } from "../approval.js";
import { SessionBrowser, browserTool, proxySettings } from "../tools/browser.js";

const guard = guardedTools({
  executeGuarded: (_id, _signal, _tool, run) => run({ mode: "auto", approvedByUser: false, turnId: 1 }),
});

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

it("prevents panel RPC and read-disabled roles from bypassing tool permissions", async () => {
  const session = new SessionBrowser();
  const upload = { action: "upload" as const, selector: "input", files: ["file.txt"] };
  for (const input of [upload, { action: "evaluate", expression: "document.title" }]) {
    await expect(session.display(input as never)).rejects.toThrow("panel action");
  }
  for (const canRead of [false, true]) {
    const tool = browserTool(session, guard, { cwd: null, canRead });
    await expect(tool.execute("b", upload, undefined, undefined, {} as never))
      .rejects.toThrow(canRead ? "absolute upload paths" : "read permission");
  }
});

it.each(["evaluate", "upload"])("asks for approval before %s in smart mode", async action => {
  const call = vi.fn(async () => ({ approved: false, reason: "denied" }));
  const policy = new ApprovalPolicy({ call } as never, {
    projectId: "p", sessionId: "s", rootSessionId: "s", cwd: "/", nodeHost: "local",
  }, vi.fn(), () => 1, "smart");
  const decision = await policy.check({ toolName: "browser", toolCallId: "b", input: { action } });
  expect(decision).toMatchObject({ block: true });
  expect(call).toHaveBeenCalledWith("host.approval.request", expect.objectContaining({
    request: expect.objectContaining({ riskSummary: expect.stringContaining("webpage") }),
  }), expect.any(AbortSignal));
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
  const tool = browserTool(session, guard, { cwd: null, canRead: true });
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

it.runIf(process.env.MARISA_BROWSER_PATH)("evaluates page JS, clicks pixels, uploads files and reads complete or paged trees", async () => {
  const { chromium } = await import("playwright-core");
  const dir = await mkdtemp(join(tmpdir(), "marisa-browser-"));
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<title>Actions</title>
      <button id="point" style="position:fixed;left:0;top:0;width:80px;height:50px"
        onclick="this.textContent='Saved'">Save</button>
      <input type="file" multiple hidden>
      <main>${"long text ".repeat(2000)}🌏 end of tree</main>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/";
  const session = new SessionBrowser(null, () => chromium.launch({ executablePath: process.env.MARISA_BROWSER_PATH }));
  const tool = browserTool(session, guard, { cwd: dir, canRead: true });
  const act = async (input: Parameters<typeof tool.execute>[1]) => {
    const [block] = (await tool.execute("b", input, undefined, undefined, {} as never)).content;
    if (block.type !== "text") throw new Error("Expected browser result");
    return JSON.parse(block.text);
  };
  try {
    const preview = await act({ action: "navigate", url });
    const full = await act({ action: "snapshot" });
    expect(full.untrustedSnapshot.length).toBeGreaterThan(16000);
    expect(full.untrustedSnapshot).toContain("🌏 end of tree");
    expect(full).toMatchObject({ truncated: false, totalLength: full.untrustedSnapshot.length });
    const rest = await act({ action: "snapshot", offset: preview.nextOffset });
    expect(preview.untrustedSnapshot + rest.untrustedSnapshot).toBe(full.untrustedSnapshot);
    const first = await act({ action: "snapshot", limit: full.untrustedSnapshot.indexOf("🌏") + 1 });
    expect(first.untrustedSnapshot.endsWith("🌏")).toBe(true);
    const last = await act({ action: "snapshot", offset: first.nextOffset });
    expect(first.untrustedSnapshot + last.untrustedSnapshot).toBe(full.untrustedSnapshot);
    const button = await act({ action: "snapshot", selector: "#point", boxes: true });
    expect(button.untrustedSnapshot).toContain("box=0,0,80,50");
    expect(button.untrustedSnapshot).not.toContain("end of tree");

    await expect(act({ action: "click", x: 1 })).rejects.toThrow("both x and y");
    await expect(act({ action: "click", selector: "#point", x: 1, y: 1 })).rejects.toThrow("either");
    await expect(act({ action: "click", x: 960, y: 0 })).rejects.toThrow("outside");
    await act({ action: "click", x: 20, y: 10 });
    await expect(act({ action: "evaluate" })).rejects.toThrow("expression");
    await expect(act({ action: "evaluate", expression: "throw new Error('page failed')" })).rejects.toThrow("page failed");
    const changed = await act({ action: "evaluate", expression: `document.title = document.querySelector('#point').textContent;
      Promise.resolve({ text: document.title, node: typeof process })` });
    expect(changed).toMatchObject({ title: "Saved", untrustedResult: { text: "Saved", node: "undefined" } });
    expect((await session.display({ action: "preview" })).title).toBe("Saved");

    const upload = { action: "upload", selector: "input[type=file]" } as const;
    await expect(act(upload)).rejects.toThrow("requires files");
    await expect(act({ ...upload, files: [dir] })).rejects.toThrow("regular file");
    await writeFile(join(dir, "one.txt"), "one");
    await writeFile(join(dir, "二.txt"), "two");
    await act({ ...upload, files: ["one.txt", join(dir, "二.txt")] });
    const files = await act({ action: "evaluate", expression:
      "Promise.all(Array.from(document.querySelector('input').files, async f => [f.name, await f.text()]))" });
    expect(files.untrustedResult).toEqual([["one.txt", "one"], ["二.txt", "two"]]);

    const pending = act({ action: "evaluate", expression: "new Promise(() => {})" });
    const queued = act({ action: "navigate", url });
    await expect(pending).rejects.toThrow("JavaScript timed out");
    await expect(queued).resolves.toMatchObject({ title: "Actions" });
  } finally {
    await session.dispose();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 45000);
