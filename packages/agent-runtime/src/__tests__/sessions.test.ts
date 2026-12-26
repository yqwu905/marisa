import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile, readFile, readdir } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { AgentSession, DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { estimateTextTokens } from "../context-usage.js";
import { loadGlobalMcpConfig } from "../mcp.js";
import * as network from "../net.js";
import { SessionHub } from "../session-hub.js";
import { RpcTransport } from "../rpc-transport.js";
import { it, expect, vi } from "vitest";
import { openParams } from "./fixtures.js";
import type { HostCallbackRpcMethods, RuntimeRpcMethods, RuntimeToHostNotifications, SessionStreamEvent } from "@marisa/shared";

function start(mode: string, home: string, extra: Record<string, string> = {}, autoApprove = true, parent?: { text: string; offsets: number[] }) {
  const bin = process.env.MARISA_TEST_BINARY;
  const child = spawn(bin ?? process.execPath, [...(bin ? [] : ["--import", "tsx", resolve("src/cli.ts")]), "--mode", mode], {
    env: { HOME: home, PATH: bin ? "/usr/bin:/bin" : process.env.PATH, TMPDIR: home, ...extra }, stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });
  const lines: string[] = [];
  const batches: RuntimeToHostNotifications["event.jsonlAppend"][] = [];
  const events: SessionStreamEvent[] = [];
  const waiting = new Map<string, { resolve(value: any): void; reject(error: Error): void }>();
  let completed!: () => void;
  const settled = new Promise<void>(r => { completed = r; });
  let approval: any;
  const inputTurns: number[] = [];
  const commands: HostCallbackRpcMethods["host.server.bash"]["params"][] = [];
  const jobs: HostCallbackRpcMethods["host.background"]["params"][] = [];
  const send = (frame: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  type Relay = (request: HostCallbackRpcMethods["host.mcp"]["params"]["request"]) => Promise<unknown>;
  let relay: Relay | undefined;
  const frames = createInterface({ input: child.stdout, crlfDelay: Infinity });
  frames.on("line", line => {
    const f = JSON.parse(line);
    if (f.method === "event.jsonlAppend") {
      batches.push(f.params);
      lines.push(...f.params.lines);
    } else if (f.method === "host.session.parentHistoryChunk" && parent) {
      const { offset, end } = f.params;
      parent.offsets.push(offset);
      send({ id: f.id, result: { text: Buffer.from(parent.text).subarray(offset, end).toString() } });
    } else if (f.method === "event.session") {
      events.push(f.params);
      if (f.params.payload.kind === "agent_end") completed();
    } else if (f.method === "host.mcp" && relay) {
      void relay(f.params.request).then(result => send({ id: f.id, result }),
        error => send({ id: f.id, error: { code: -32000, message: String(error) } }));
    } else if (f.method === "host.background") {
      jobs.push(f.params);
      send({ id: f.id, result: { id: "job-1" } });
    } else if (f.method === "host.server.bashTarget") {
      send({ id: f.id, result: { nodeHost: "ssh-1", serverName: "Build", folderAlias: "source", cwd: "/srv/work", effectiveApprovalMode: "ask", targetFingerprint: "build-v1" } });
    } else if (f.method === "host.server.bash") {
      commands.push(f.params);
      inputTurns.push(f.params.turnId);
      send({ id: f.id, result: { nodeHost: "ssh-1", serverName: "Build", folderAlias: "source", cwd: "/srv/work",
        output: "/srv/work", exitCode: 0, timedOut: false, truncated: false, durationMs: 2 } });
    } else if (f.method === "host.question.request") {
      inputTurns.push(f.params.turnId);
      const q = f.params.request;
      send({ id: f.id, result: { requestId: q.id, cancelled: false, answers: [
        { questionIndex: 0, question: q.questions[0].question, kind: "option", answer: "Yes" },
      ] } });
    } else if (f.method === "host.approval.request") {
      inputTurns.push(f.params.turnId);
      approval = f.params.request;
      if (autoApprove) send({ id: f.id, result: { approved: true, approvedByUser: true, requestId: approval.id } });
    } else if (f.id) {
      const item = waiting.get(f.id);
      waiting.delete(f.id);
      if (f.error) item?.reject(new Error(f.error.message)); else item?.resolve(f.result);
    }
  });
  void exited.then(() => {
    for (const item of waiting.values()) item.reject(new Error("Runtime exited: " + stderr));
  });
  let counter = 0;
  return {
    relay(fn: Relay) { relay = fn; },
    events, lines, batches, inputTurns, commands, jobs, get approval() { return approval; }, get stderr() { return stderr; }, settled, exited, child,
    call<K extends keyof RuntimeRpcMethods>(method: K, params: RuntimeRpcMethods[K]["params"]): Promise<RuntimeRpcMethods[K]["result"]> {
      const id = "host-" + ++counter;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        send({ id, method, params });
      });
    },
    async end() { child.stdin.end(); await exited; },
  };
}

it("starts and cancels ChatGPT OAuth in the local sidecar", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-login-"));
  const agentDir = join(home, ".pi", "agent");
  const rt = start("local-sidecar", home, { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agentDir });
  const id = crypto.randomUUID();
  try {
    expect(await rt.call("runtime.codexLogin", { action: "start", id })).toMatchObject({ status: "pending" });
    await vi.waitFor(async () => {
      const state = await rt.call("runtime.codexLogin", { action: "status", id });
      expect(state.status).toBe("pending");
      if (state.status !== "pending") return;
      expect(state.acceptsCode).toBe(true);
      const url = new URL(state.url!);
      expect(url.origin).toBe("https://auth.openai.com");
      expect(url.searchParams.get("state")).toBeTruthy();
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    });
    await expect(rt.call("runtime.codexLogin", { action: "start", id: crypto.randomUUID() }))
      .rejects.toThrow("sign-in is in progress");
    expect(await rt.call("runtime.codexLogin", { action: "cancel", id })).toEqual({ status: "cancelled" });
    await vi.waitFor(async () => {
      expect(await rt.call("runtime.codexLogin", { action: "status", id })).toEqual({ status: "cancelled" });
    });
    expect(JSON.parse(await readFile(join(agentDir, "auth.json"), "utf8"))["openai-codex"]).toBeUndefined();
  } finally {
    await rt.end();
    await rm(home, { recursive: true, force: true });
  }
});

it.each(["IPv6 callback", "rejected callback", "manual fallback"] as const)(
  "finishes ChatGPT OAuth through the %s",
  async scenario => {
    const home = await mkdtemp(join(tmpdir(), "marisa-login-callback-"));
    const input = new PassThrough();
    const output = new PassThrough();
    const transport = new RpcTransport(input, output);
    const host = new RpcTransport(output, input);
    const hub = new SessionHub("local-sidecar", transport, home);
    const id = crypto.randomUUID();
    const browserFetch = globalThis.fetch;
    const occupied = createServer();
    const oauth = (action: "start" | "status") =>
      host.request<RuntimeRpcMethods["runtime.codexLogin"]["result"]>("runtime.codexLogin", { action, id });
    const payload = Buffer.from(JSON.stringify({
      name: "用户🧪",
      "https://api.openai.com/auth": { chatgpt_account_id: "fixture" },
    })).toString("base64url");
    const access = `e30.${payload}.fixture`;
    const refused = scenario === "rejected callback";
    const manual = scenario === "manual fallback";
    let completeExchange!: (response: Response) => void;
    const tokenExchange = new Promise<Response>(resolve => { completeExchange = resolve; });
    const fetch = vi.fn((..._args: Parameters<typeof globalThis.fetch>) => tokenExchange);
    vi.stubEnv("PI_OFFLINE", "1");
    vi.stubEnv("PI_OAUTH_CALLBACK_HOST", undefined);
    vi.stubGlobal("fetch", fetch);
    try {
      if (manual) {
        occupied.listen(1455, "127.0.0.1");
        await once(occupied, "listening");
      }
      expect(payload).toMatch(/[-_]/);
      await oauth("start");
      const url = await vi.waitFor(async () => {
        const result = await oauth("status");
        if (result.status !== "pending" || !result.url || !result.acceptsCode) {
          throw new Error("Waiting for ChatGPT authorization URL");
        }
        return new URL(result.url);
      });
      const callback = new URL(url.searchParams.get("redirect_uri")!);
      callback.searchParams.set("code", "fixture-code");
      callback.searchParams.set("state", url.searchParams.get("state")!);
      let response: Promise<Response> | undefined;
      if (manual) {
        await host.request("runtime.codexLogin", { action: "submit", id, input: callback.href });
      } else {
        callback.hostname = scenario === "IPv6 callback" ? "[::1]" : "127.0.0.1";
        const wrongState = new URL(callback);
        wrongState.searchParams.set("state", "wrong");
        const invalid = await browserFetch(wrongState);
        expect(invalid.status).toBe(400);
        await invalid.text();
        expect(fetch).not.toHaveBeenCalled();
        response = browserFetch(callback, { signal: AbortSignal.timeout(3000) });
        void response.catch(() => undefined);
      }
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      expect(await oauth("status")).toMatchObject({ status: "pending" });
      expect(fetch).toHaveBeenCalledWith("https://auth.openai.com/oauth/token", expect.objectContaining({
        body: expect.any(URLSearchParams),
      }));
      const body = fetch.mock.calls[0]?.[1]?.body as URLSearchParams;
      expect(body.get("redirect_uri")).toBe("http://localhost:1455/auth/callback");
      expect(body.get("code")).toBe("fixture-code");
      completeExchange(refused
        ? Response.json({ error: { code: "token_expired", message: "private token service detail" } }, { status: 401 })
        : Response.json({ access_token: access, refresh_token: "fixture-refresh", expires_in: 3600 }));
      if (response) {
        const page = await response;
        expect(page.status).toBe(refused ? 502 : 200);
        const html = await page.text();
        expect(html.includes("Signed in to OpenAI")).toBe(!refused);
        expect(html).not.toContain("private token service detail");
      }
      await vi.waitFor(async () => expect(await oauth("status")).toEqual(refused
        ? { status: "failed", message: "ChatGPT 授权码失效，请重新登录" }
        : { status: "complete" }));
      const { models } = await host.request<RuntimeRpcMethods["runtime.listModels"]["result"]>("runtime.listModels", {});
      expect(models.some(model => model.provider === "openai-codex" && model.hasAuth)).toBe(!refused);
      const stored = JSON.parse(await readFile(join(home, "auth.json"), "utf8"))["openai-codex"];
      if (refused) expect(stored).toBeUndefined();
      else expect(stored).toMatchObject({ access, accountId: "fixture", refresh: "fixture-refresh" });
    } finally {
      completeExchange(new Response(null, { status: 500 }));
      if (occupied.listening) await new Promise<void>(resolve => occupied.close(() => resolve()));
      await hub.shutdown();
      host.close();
      transport.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  },
);

it("maps live replies to their appended Pi entries with and without provider usage", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-entry-ids-"));
  const input = new PassThrough(), output = new PassThrough();
  const transport = new RpcTransport(input, output), host = new RpcTransport(output, input);
  const hub = new SessionHub("remote-agent", transport, home);
  const created = vi.spyOn(SessionManager, "inMemory");
  const subscribed = vi.spyOn(AgentSession.prototype, "subscribe");
  const batches: RuntimeToHostNotifications["event.jsonlAppend"][] = [];
  const ends: Array<{ messageId: string; stopReason?: string | null }> = [];
  host.on("event.jsonlAppend", p => batches.push(p as typeof batches[number]));
  host.on("event.session", p => {
    const { payload } = p as SessionStreamEvent;
    if (payload.kind === "message_end") {
      ends.push({ messageId: payload.messageId, stopReason: payload.stopReason });
    }
  });
  try {
    await host.request("session.open", { ...openParams(), cwd: home });
    const manager = created.mock.results[0].value as SessionManager;
    const notify = subscribed.mock.calls.at(-1)![0];
    const entryIds: string[] = [];
    const metered: AssistantMessage["usage"] = { input: 1, output: 2, totalTokens: 3, cacheRead: 0, cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    for (const [usage, stopReason] of [[metered, "stop"], [undefined, "error"]] as const) {
      const message = { role: "assistant", api: "anthropic-messages", provider: "anthropic", model: "test",
        content: [], timestamp: 123, stopReason, usage } as AssistantMessage;
      notify({ type: "message_start", message });
      notify({ type: "message_end", message });
      entryIds.push(manager.appendMessage(message));
    }
    await host.request("session.close", { sessionId: "s" });
    expect(ends).toHaveLength(2);
    expect(new Set(ends.map(e => e.messageId)).size).toBe(2);
    expect(ends.map(e => e.stopReason)).toEqual(["stop", "error"]);
    expect(batches.flatMap(batch => batch.entryMessageIds ?? [])).toEqual(
      entryIds.map((entryId, i) => ({ entryId, messageId: ends[i].messageId })));
    expect(batches.flatMap(batch => batch.entryTimings ?? []).map(t => t.entryId)).toEqual([entryIds[0]]);
  } finally {
    subscribed.mockRestore();
    created.mockRestore();
    await hub.shutdown();
    transport.close();
    host.close();
    await rm(home, { recursive: true, force: true });
  }
});

const model = "claude-haiku-4-5";
type ToolUse = { name: string; input: Record<string, unknown> };
const edit: ToolUse = { name: "edit", input: { path: "sample.txt", edits: [{ oldText: "before", newText: "after" }] } };
function anthropicStream(tool?: ToolUse | ToolUse[], text = "done", inputTokens = 10) {
  const events: [string, object][] = [
    ["message_start", { message: { id: "msg", type: "message", role: "assistant", model, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 0 } } }],
  ];
  for (const [index, part] of (Array.isArray(tool) ? tool : [tool]).entries()) {
    events.push(
      ["content_block_start", { index, content_block: part
        ? { type: "tool_use", id: index ? "tool-" + index : "tool-id", name: part.name, input: {} } : { type: "text", text: "" } }],
      ["content_block_delta", { index, delta: part
        ? { type: "input_json_delta", partial_json: JSON.stringify(part.input) } : { type: "text_delta", text } }],
      ["content_block_stop", { index }],
    );
  }
  events.push(
    ["message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 6 } }],
    ["message_stop", {}],
  );
  return events.map(([type, data]) => "event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n").join("");
}

it.each(["local-sidecar", "remote-agent"] as const)("leaves Chromium networking to the host in %s sessions", async mode => {
  const { chromium } = await import("playwright-core");
  const home = await mkdtemp(join(tmpdir(), "marisa-browser-network-"));
  const input = new PassThrough(), output = new PassThrough();
  const transport = new RpcTransport(input, output), host = new RpcTransport(output, input);
  const hub = new SessionHub(mode, transport, home);
  const fetchProxyUrl = "http://marisa:fixture@127.0.0.1:1234";
  const proxy = vi.spyOn(network, "runtimeProxyEnv").mockReturnValue({ http_proxy: fetchProxyUrl });
  const launch = vi.spyOn(chromium, "launch").mockRejectedValue(new Error("launch intercepted"));
  vi.stubEnv("MARISA_BROWSER_PATH", process.execPath);
  try {
    const remote = mode === "remote-agent";
    const p = openParams(remote ? "folder" : "project");
    if (remote) p.cwd = home;
    p.proxyConfig = { fetchProxyUrl, httpProxyUrl: remote ? fetchProxyUrl : null, proxyBashEnabled: remote,
      llmGatewayUrl: null, llmGatewayToken: null };
    await host.request("session.open", p);
    await expect(host.request("session.browser", {
      sessionId: p.session.id, input: { action: "navigate", url: "https://intranet.example.test/" },
    })).rejects.toThrow("launch intercepted");
    const [options] = launch.mock.calls[0];
    expect(options?.proxy).toBeUndefined();
    expect(options?.env).toBeUndefined();
    expect(options?.args ?? []).not.toContainEqual(expect.stringMatching(/^--(?:no-)?proxy-/));
  } finally {
    launch.mockRestore();
    proxy.mockRestore();
    vi.unstubAllEnvs();
    await hub.shutdown();
    transport.close();
    host.close();
    await rm(home, { recursive: true, force: true });
  }
});

it.runIf(process.env.MARISA_TEST_BINARY)("shares the packaged browser between the agent and panel independently of the runtime proxy", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-packaged-browser-"));
  const actions: ToolUse[] = [];
  const originAuth: boolean[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/private.js") {
      originAuth.push(!!(req.headers.authorization || req.headers["proxy-authorization"]));
      // A Basic challenge would wait for an interactive browser login in headless mode.
      res.writeHead(401, { "WWW-Authenticate": 'Bearer realm="website"' }).end();
      return;
    }
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/html" }).end('<title>Loopback</title><script src="/private.js"></script>');
      return;
    }
    for await (const _ of req) { /* drain the model request */ }
    res.writeHead(200, { "content-type": "text/event-stream" }).end(anthropicStream(actions.shift()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  // Prefer a non-loopback site so Chromium's implicit localhost bypass cannot hide a proxy regression.
  const address = Object.values(networkInterfaces()).flat()
    .find(entry => entry?.family === "IPv4" && !entry.internal)?.address ?? "127.0.0.1";
  const site = createServer((req, res) => {
    if (req.url !== "/page" && req.url !== "/panel") return res.writeHead(404).end();
    originAuth.push(!!(req.headers.authorization || req.headers["proxy-authorization"]));
    res.writeHead(200, { "content-type": "text/html" }).end(`<title>Fixture</title><h1>Marisa browser</h1>
      <button style="position:fixed;top:0;left:0;width:100px;height:50px" onclick="this.textContent='Clicked'">Click</button>
      <input type="file" hidden><p>${"test ".repeat(3400)}end of snapshot</p>`);
  });
  site.listen(0, address);
  await once(site, "listening");
  const origin = "http://" + address + ":" + (site.address() as AddressInfo).port;
  const url = origin + "/page";
  const panelUrl = origin + "/panel";
  let proxyConnections = 0;
  const proxy = createTcpServer(socket => {
    proxyConnections++;
    socket.destroy();
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const fetchProxyUrl = "http://marisa:fixture%40pw@127.0.0.1:" + (proxy.address() as AddressInfo).port;
  const upload = join(home, "fixture.txt");
  await writeFile(upload, "uploaded fixture");
  actions.push(
    { name: "browser", input: { action: "navigate", url } },
    { name: "browser", input: { action: "snapshot" } },
    { name: "browser", input: { action: "screenshot" } },
    { name: "browser", input: { action: "click", x: 25, y: 15 } },
    { name: "browser", input: { action: "upload", selector: "input[type=file]", files: [upload] } },
    { name: "browser", input: { action: "evaluate", expression: "document.querySelector('input').files[0].text()" } },
  );
  await writeFile(join(home, "models.json"), JSON.stringify({ providers: { anthropic: { baseUrl } } }));
  await writeFile(join(home, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fixture" } }));
  // Let the sidecar discover an installed browser without MARISA_BROWSER_PATH.
  const env: Record<string, string> = { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: home };
  if (process.platform === "win32") {
    for (const key of ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "SystemRoot", "PATH", "USERPROFILE", "TEMP", "TMP"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  const rt = start("local-sidecar", home, env);
  try {
    await rt.call("runtime.configureNetwork", { fetchProxyUrl, verifySsl: true });
    const p = openParams("project");
    p.session.model = "anthropic/" + model;
    p.session.approvalMode = "auto";
    p.proxyConfig = { fetchProxyUrl, httpProxyUrl: null, proxyBashEnabled: false, llmGatewayUrl: null, llmGatewayToken: null };
    const { sessionId } = await rt.call("session.open", p);
    await rt.call("session.prompt", { sessionId, text: "Inspect the fixture" });
    await rt.settled;
    const results = rt.lines.map(line => JSON.parse(line).message).filter(m => m?.role === "toolResult");
    for (const result of results) expect(result.isError, result.content[0]?.text).toBe(false);
    expect(results).toMatchObject([
      { toolName: "browser", details: { url, title: "Fixture" } },
      { toolName: "browser", content: [{ text: expect.stringContaining("end of snapshot") }] },
      { toolName: "browser", content: [
        { type: "text" }, { type: "image", mimeType: "image/jpeg", data: expect.stringMatching(/^\/9j\//) },
      ] },
      { toolName: "browser", content: [{ text: expect.stringContaining("Clicked") }] },
      { toolName: "browser", details: { url, title: "Fixture" } },
      { toolName: "browser", content: [{ text: expect.stringContaining("uploaded fixture") }] },
    ]);
    const preview = await rt.call("session.browser", { sessionId, input: { action: "preview" } });
    expect(preview).toMatchObject({ url, title: "Fixture", jpeg: expect.stringMatching(/^\/9j\//) });
    const frame = await rt.call("session.browser", { sessionId, input: { action: "navigate", url: panelUrl } });
    expect(frame).toMatchObject({ url: panelUrl, title: "Fixture", jpeg: expect.stringMatching(/^\/9j\//) });
    const direct = await rt.call("session.browser", { sessionId, input: { action: "navigate", url: baseUrl + "/local" } });
    expect(direct.title).toBe("Loopback");
    expect(originAuth).toEqual([false, false, false]);
    expect(proxyConnections).toBe(0);
  } finally {
    await rt.end();
    proxy.close();
    site.close();
    server.close();
    await rm(home, { recursive: true, force: true });
  }
}, 45000);

it("applies a model proxy override to a running local Codex session", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-codex-proxy-"));
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "proxy-account" } };
  const access = `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`;
  await writeFile(join(home, "auth.json"), JSON.stringify({
    "openai-codex": { type: "oauth", access, refresh: "fixture", expires: Date.now() + 3600_000 },
  }));
  const requests: { target: string; headers: IncomingHttpHeaders }[] = [];
  const gateway = createServer(async (req, res) => {
    for await (const _ of req) { /* drain request body */ }
    requests.push({ target: decodeURIComponent(req.url!), headers: req.headers });
    const text = { type: "output_text", text: "Proxied reply", annotations: [] };
    const item = { id: "msg_fixture", type: "message", role: "assistant", content: [text] };
    const events = [
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.output_text.delta", output_index: 0, delta: text.text },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_fixture", status: "completed" } },
    ];
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const rt = start("local-sidecar", home, { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: home });
  try {
    expect(await rt.call("runtime.ping", {})).toMatchObject({ modelProxy: true });
    const { models } = await rt.call("runtime.listModels", {});
    const model = models.find(item => item.provider === "openai-codex" && item.hasAuth);
    expect(model).toBeDefined();
    const p = openParams("project");
    p.session.model = model!.fullId;
    await rt.call("session.open", p);
    await rt.call("session.prompt", {
      sessionId: "s", text: "Use the proxy",
      customModelGateway: {
        llmGatewayUrl: "http://127.0.0.1:" + (gateway.address() as AddressInfo).port,
        llmGatewayToken: "local-gateway",
        providers: [],
        proxyBuiltin: true,
      },
    });
    await rt.settled;
    expect(requests).toEqual([{
      target: "/llm/openai-codex/https://chatgpt.com/backend-api/codex/responses",
      headers: expect.objectContaining({
        authorization: "Bearer " + access,
        "chatgpt-account-id": "proxy-account",
        "x-marisa-gateway-token": "local-gateway",
      }),
    }]);
    expect(rt.lines.join("\n")).toContain("Proxied reply");
  } finally {
    await rt.end();
    await new Promise<void>(resolve => gateway.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 10000);

it("drives a real Pi subagent, gateway HTTP, approval, edit, live events, JSONL resume and EOF", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-test-"));
  const requests: { url: string; token: string | string[] | undefined; body: any }[] = [];
  const sequence: ToolUse[] = [
    { ...edit, input: { ...edit.input, intent: "Apply the requested change to the sample." } },
    { name: "bash", input: { command: 'printf "proxy=%s" "$HTTPS_PROXY"', intent: " Check the shell proxy. " } },
    { name: "grep", input: { pattern: "after", path: "sample.txt" } },
    { name: "find", input: { pattern: "*.txt" } },
    { name: "todo", input: { action: "create", intent: "Track the history check.", tasks: JSON.stringify([{ subject: "Verify history" }]) } },
    { name: "ask_user_question", input: { questions: "[]" } },
    { name: "ask_user_question", input: { questions: [{ question: "Proceed?", header: "Plan",
      options: [{ label: "Yes", description: "Continue" }, { label: "No", description: "Stop" }] }] } },
  ];
  const gateway = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    requests.push({ url: req.url!, token: req.headers["x-marisa-gateway-token"], body: JSON.parse(body) });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(anthropicStream(sequence[requests.length - 1]));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const trap = createServer((_req, res) => { proxyHits++; res.writeHead(502).end(); });
  let proxyHits = 0;
  trap.listen(0, "127.0.0.1");
  await once(trap, "listening");
  const proxy = "http://127.0.0.1:" + (trap.address() as AddressInfo).port;
  const rt = start("remote-agent", home, { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: "", no_proxy: "" });
  try {
    const cwd = join(home, "folder");
    await mkdir(cwd);
    await writeFile(join(cwd, "sample.txt"), "before\n");
    await writeFile(join(cwd, "AGENTS.md"), "SSH workspace instructions.");
    for (const source of ["pi", "agents", "claude"]) {
      const skills = join(cwd, "." + source, "skills");
      await mkdir(skills, { recursive: true });
      await writeFile(join(skills, source + "-fixture.md"), `---\nname: ${source}-fixture\ndescription: Remote ${source} skill\n---\n`);
    }
    const p = openParams("subagent");
    p.cwd = cwd;
    p.context.project.systemPrompt = "Project instructions.";
    p.globalAgentsContent = "Marisa global instructions.";
    p.session.model = "anthropic/" + model;
    p.session.approvalMode = "ask";
    p.proxyConfig = { llmGatewayUrl: "http://127.0.0.1:" + (gateway.address() as AddressInfo).port,
      llmGatewayToken: "ephemeral", httpProxyUrl: "http://127.0.0.1:9999", proxyBashEnabled: true, availableModels: [
        { id: model, provider: "anthropic", name: model, hasAuth: true, fullId: p.session.model },
      ] };
    const catalog = (await rt.call("runtime.listModels", {})).models;
    expect(catalog.find(m => m.id === model && !m.hasAuth)?.contextWindow).toBeGreaterThan(0);
    expect(await rt.call("session.open", p)).toEqual({ sessionId: "s", model: p.session.model });
    expect((await rt.call("runtime.listModels", {})).models).toEqual(catalog);
    await expect(rt.call("session.open", { ...p, proxyConfig: { ...p.proxyConfig, llmGatewayToken: "rotated" } })).rejects.toThrow("binding changed");
    await expect(rt.call("session.open", { ...p, cwd: home })).rejects.toThrow("binding changed");
    await expect(rt.call("session.open", { ...p, session: { ...p.session, scope: "folder" } })).rejects.toThrow("binding changed");
    expect(await rt.call("session.updateConfig", { sessionId: "s", thinkingLevel: "off" })).toEqual({ ok: true });
    expect(await rt.call("session.prompt", { sessionId: "s", text: "Update sample" })).toEqual({ accepted: true });
    await rt.settled;
    expect(proxyHits).toBe(0);
    expect(requests.map(r => [decodeURIComponent(r.url), r.token])).toEqual(Array(sequence.length + 1).fill([
      expect.stringContaining("/llm/anthropic/https://api.anthropic.com/v1/messages"), "ephemeral",
    ]));
    expect(JSON.stringify(requests[0].body.system)).toContain("Folder Subagent [source]");
    const system = JSON.stringify(requests[0].body.system);
    expect(system).toContain("Marisa global instructions.");
    expect(system).toContain("SSH workspace instructions.");
    expect(system).toContain("Project instructions.");
    expect(system.indexOf("Marisa global instructions.")).toBeLessThan(system.indexOf("Project instructions."));
    expect(system.indexOf("Project instructions.")).toBeLessThan(system.indexOf("SSH workspace instructions."));
    expect(system).toContain("Include intent in every tool call");
    expect(system).toContain("<available_skills>");
    for (const source of ["pi", "agents", "claude"]) {
      expect(system).toContain("Remote " + source + " skill");
    }
    expect(requests[0].body.tools.map((t: { name: string }) => t.name)).toContain("grep");
    for (const tool of requests[0].body.tools) {
      const intent = tool.input_schema.properties.intent;
      expect(intent?.anyOf ?? [intent], tool.name).toContainEqual(expect.objectContaining({ type: "string" }));
    }
    expect(await readFile(join(cwd, "sample.txt"), "utf8")).toBe("after\n");
    const running = rt.events.map(e => e.payload).find(e => e.kind === "status_changed" && e.status === "running");
    expect(running).toMatchObject({ turnId: expect.any(Number) });
    expect(rt.inputTurns).toEqual(Array(3).fill(running?.kind === "status_changed" && running.turnId));
    expect(rt.approval).toMatchObject({
      source: "ask_mode", nodeHost: "ssh-1", rootSessionId: "parent", intent: "Check the shell proxy.",
    });
    expect(rt.approval.args).toEqual({ command: 'printf "proxy=%s" "$HTTPS_PROXY"' });
    const toolStarts = rt.events.map(e => e.payload).filter(e => e.kind === "tool_start");
    expect(toolStarts.find(e => e.toolName === "edit")).toMatchObject({
      intent: "Apply the requested change to the sample.", args: edit.input,
    });
    expect(toolStarts.find(e => e.toolName === "todo")?.intent).toBe("Track the history check.");
    expect(toolStarts.find(e => e.toolName === "find")?.intent).toBeUndefined();
    expect(rt.events.every(e => e.sessionId === "s" && e.rootSessionId === "parent")).toBe(true);
    expect(rt.events.map(e => e.payload)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "text_delta", delta: "done" }), { kind: "turn_end" }, { kind: "agent_end" },
      expect.objectContaining({ kind: "tool_end", toolName: "bash", output: expect.stringContaining("proxy=http://127.0.0.1:9999") }),
      expect.objectContaining({ kind: "tool_end", toolName: "grep", output: expect.stringContaining("after"), isError: false }),
      expect.objectContaining({ kind: "tool_end", toolName: "find", output: expect.stringContaining("sample.txt"), isError: false }),
      expect.objectContaining({ kind: "tool_end", isError: false, diff: expect.stringContaining("after"), patch: expect.stringContaining("+after") }),
    ]));
    await rt.call("session.close", { sessionId: "s" });
    const history = [...rt.lines];
    const assistantEntries = history.map(line => JSON.parse(line)).filter(e => e.type === "message" && e.message.role === "assistant");
    const completions = rt.events.flatMap(({ payload }) =>
      payload.kind === "message_end" && payload.usage ? [payload] : []);
    expect(assistantEntries).toHaveLength(requests.length);
    expect(assistantEntries[1].message.content).toContainEqual(expect.objectContaining({
      name: "bash", arguments: sequence[1].input,
    }));
    expect(completions).toHaveLength(assistantEntries.length);
    expect(rt.batches.every(batch => batch.batchId)).toBe(true);
    expect(new Set(rt.batches.map(batch => batch.batchId)).size).toBe(rt.batches.length);
    const timings = rt.batches.flatMap(batch => {
      const ids = batch.lines.map(line => JSON.parse(line).id);
      for (const timing of batch.entryTimings ?? []) expect(ids).toContain(timing.entryId);
      return batch.entryTimings ?? [];
    });
    expect(rt.batches.flatMap(batch => batch.entryMessageIds ?? [])).toEqual(
      completions.map((completion, index) => ({ entryId: assistantEntries[index].id, messageId: completion.messageId })));
    expect(timings).toEqual(completions.map((completion, index) => {
      expect(completion.entryId).toBeUndefined();
      expect(completion.assistantTimestampMs).toBe(assistantEntries[index].message.timestamp);
      return { entryId: assistantEntries[index].id, messageId: completion.messageId, usage: completion.usage };
    }));
    expect(history.join("\n")).not.toContain("ephemeral");
    p.initialJsonlLines = [JSON.stringify({ ...JSON.parse(history[0]), id: "other" }), ...history.slice(1)];
    await expect(rt.call("session.open", p)).rejects.toThrow("JSONL header");
    p.initialJsonlLines = history;
    await rt.call("session.open", p);
    expect(history.map(l => JSON.parse(l))).toContainEqual(expect.objectContaining({
      type: "custom", customType: "rpiv-todo-state", data: expect.objectContaining({ nextId: 2 }),
    }));
    const restored = rt.events.filter(e => e.payload.kind === "todo_updated");
    expect(restored.map(e => e.payload)).toEqual([
      { kind: "todo_updated", nextId: 2, tasks: [{ id: 1, subject: "Verify history", status: "pending" }], action: "create" },
      { kind: "todo_updated", nextId: 2, tasks: [{ id: 1, subject: "Verify history", status: "pending" }] },
    ]);
    expect(rt.events.map(e => e.payload)).toContainEqual(expect.objectContaining({
      kind: "tool_end", toolName: "ask_user_question", details: expect.objectContaining({ cancelled: false }),
    }));
    const invalidQuestion = { error: "no_questions", cancelled: true, answers: [] };
    expect(rt.events.map(e => e.payload)).toContainEqual(expect.objectContaining({
      kind: "tool_end", toolName: "ask_user_question", isError: false, details: invalidQuestion,
    }));
    expect(history.map(l => JSON.parse(l).message)).toContainEqual(expect.objectContaining({
      role: "toolResult", toolName: "ask_user_question", isError: false, details: invalidQuestion,
    }));
    for (const streamingBehavior of ["steer", "followUp"] as const) {
      expect(await rt.call("session.prompt", { sessionId: "s", text: "late", streamingBehavior })).toEqual({ accepted: false });
    }
    expect(rt.lines).toEqual(history);
    expect(await rt.call("runtime.ping", {})).toMatchObject({ activeSessions: 1, serverBash: true });
    expect(await rt.call("session.abort", { sessionId: "s" })).toEqual({ aborted: false });
  } finally {
    await rt.end();
    trap.closeAllConnections();
    await new Promise<void>(resolve => trap.close(() => resolve()));
    gateway.closeAllConnections();
    await new Promise<void>(resolve => gateway.close(() => resolve()));
    const leftovers = await readdir(home);
    await rm(home, { recursive: true, force: true });
    expect(leftovers.filter(name => !/^tsx-\d+$/.test(name))).toEqual(["folder"]);
  }
}, 20000);

it.each(["standard", "side_chat"] as const)("loads local Pi skills and runs approved tools in a %s coordinator", async kind => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "marisa-local-")));
  const dir = join(home, ".pi", "agent");
  const skillDir = join(dir, "skills", "fixture");
  await mkdir(skillDir, { recursive: true });
  let body: any, key: unknown;
  let requests = 0;
  let release!: () => void;
  const queued = new Promise<void>(resolve => { release = resolve; });
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const first = !body;
    if (++requests === 2) await queued;
    body = JSON.parse(text);
    key = req.headers["x-api-key"];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(anthropicStream(first ? { name: "server_bash", input: { command: "pwd", folderIdOrAlias: "source", intent: "Check the working directory." } } : undefined));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await writeFile(join(dir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "test-local-only" } }));
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { anthropic: { baseUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port } } }));
  await writeFile(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: model }));
  await writeFile(join(skillDir, "SKILL.md"), "---\nname: fixture\ndescription: Local fixture skill.\n---\nFollow fixture instructions.");
  const extra = join(home, "extra");
  await mkdir(extra);
  const extraFile = join(extra, "custom.md");
  await writeFile(extraFile, "---\nname: fixture\ndescription: Enabled fallback skill.\n---\nFollow custom instructions.");
  const rt = start("local-sidecar", home, { MARISA_SIDECAR_IDLE_TIMEOUT_SEC: "0.25", PI_OFFLINE: "1" });
  try {
    const params = openParams("project");
    params.session.sessionKind = kind;
    if (kind === "side_chat") params.session.parentSessionId = "main";
    params.skillsConfig = { skills: [{ name: "fixture", description: "Manual skill fixture description", baseDir: extra,
      sourceRoot: extra, body: "Follow custom instructions. </skill>", filePath: extraFile, disableModelInvocation: true }] };
    expect(await rt.call("session.open", params)).toMatchObject({ model: "anthropic/" + model });
    await writeFile(extraFile, "Disk content replaced after opening");
    await rt.call("session.prompt", { sessionId: "s", text: "/skill:fixture hello" });
    await vi.waitFor(() => expect(requests).toBe(2), { timeout: 3000 });
    for (const method of ["session.steer", "session.followUp"] as const) {
      expect(await rt.call(method, { sessionId: "s", text: "/skill:fixture " + method })).toEqual({ accepted: true });
    }
    release();
    await rt.settled;
    expect(key).toBe("test-local-only");
    expect(rt.approval).toMatchObject({ toolName: "server_bash", nodeHost: "ssh-1", cwd: "/srv/work", args: { command: "pwd", folderIdOrAlias: "source" } });
    expect(rt.inputTurns).toEqual([1, 1]);
    expect(rt.commands).toEqual([{ sessionId: "s", projectId: "p", turnId: 1, toolCallId: rt.approval.toolCallId,
      folderIdOrAlias: "source", command: "pwd", expectedTargetFingerprint: "build-v1", evaluatedApprovalMode: "ask", approvedByUser: true }]);
    expect(JSON.stringify(body.messages)).toContain("/srv/work");
    const names = body.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(expect.arrayContaining(["server_bash", "subagent", "todo", "ask_user_question"]));
    expect(names).not.toContain("bash");
    expect(names).not.toContain("read");
    const texts = body.messages.flatMap((m: { content: { text?: string }[] }) =>
      Array.isArray(m.content) ? m.content.map(c => c.text) : [m.content]).filter(Boolean).join("\n");
    for (const arg of ["hello", "session.steer", "session.followUp"]) {
      expect(texts).toContain("Follow custom instructions. <\\/skill>\n</skill>\n\n" + arg);
    }
    expect(texts).not.toContain("Disk content replaced");
    expect(JSON.stringify(body)).not.toContain("Follow fixture instructions.");
    expect(JSON.stringify(body.system)).not.toContain("Manual skill fixture description");
    expect(JSON.stringify(body.system)).not.toContain("Local fixture skill.");
    expect(await rt.call("runtime.ping", {})).toMatchObject({ activeSessions: 1, serverBash: true });
    expect(await rt.exited).toEqual([0, null]);
  } finally {
    release();
    await rt.end();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 20000);

it("uses Pi's configured default on open, main model reset, and an inherited Side Chat turn", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-default-model-"));
  const dir = join(home, ".pi", "agent");
  await mkdir(dir, { recursive: true });
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push(JSON.parse(text).model);
    res.writeHead(200, { "content-type": "text/event-stream" }).end(anthropicStream());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  await writeFile(join(dir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fixture" } }));
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { anthropic: { baseUrl } } }));
  const main = start("local-sidecar", home, { PI_OFFLINE: "1" });
  const side = start("local-sidecar", home, { PI_OFFLINE: "1" });
  try {
    const available = (await main.call("runtime.listModels", {})).models.filter(m => m.hasAuth);
    const first = available[0]!;
    const configured = available.find(m => m.provider === "anthropic" && m.id !== first.id)!;
    expect(configured.fullId).not.toBe(first.fullId);
    await writeFile(join(dir, "settings.json"), JSON.stringify({ defaultProvider: configured.provider, defaultModel: configured.id }));

    const parent = openParams("project");
    parent.emitContextUpdates = true;
    expect((await main.call("session.open", parent)).model).toBe(configured.fullId);
    const updatesBeforeConfig = main.events.filter(e => e.payload.kind === "context_updated").length;
    expect(await main.call("session.updateConfig", { sessionId: parent.session.id, model: first.fullId })).toMatchObject({
      ok: true,
      contextUsage: { model: first.fullId, contextWindow: first.contextWindow },
    });
    expect(main.events.filter(e => e.payload.kind === "context_updated")).toHaveLength(updatesBeforeConfig);
    expect((await main.call("session.open", parent)).model).toBe(first.fullId);
    const chat = openParams("project");
    chat.session.id = chat.rootSessionId = "side";
    chat.session.sessionKind = "side_chat";
    chat.session.parentSessionId = parent.session.id;
    chat.effectiveModel = first.fullId;
    expect((await side.call("session.open", chat)).model).toBe(first.fullId);

    await main.call("session.updateConfig", { sessionId: parent.session.id, model: null });
    expect((await main.call("session.open", parent)).model).toBe(configured.fullId);
    await main.call("session.prompt", { sessionId: parent.session.id, text: "main", effectiveModel: null });
    await main.settled;
    await side.call("session.prompt", { sessionId: chat.session.id, text: "side", effectiveModel: null });
    await side.settled;
    expect(requests).toEqual([configured.id, configured.id]);
  } finally {
    await Promise.all([main.end(), side.end()]);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 20000);

it("restores image history larger than an RPC frame across UTF-8 byte offsets and partial lines", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-history-"));
  const input = new PassThrough(), output = new PassThrough();
  const transport = new RpcTransport(input, output), host = new RpcTransport(output, input);
  const hub = new SessionHub("remote-agent", transport, home);
  const created = vi.spyOn(SessionManager, "inMemory");
  host.on("event.session", () => {});
  host.on("event.jsonlAppend", () => {});
  try {
    const header = JSON.stringify({ type: "session", version: 3, id: "s", cwd: home });
    const entries = Array.from({ length: 20 }, (_, i) => ({
      type: "message", id: String(i), parentId: i ? String(i - 1) : null,
      message: { role: "toolResult", toolName: "read", toolCallId: "read-" + i, timestamp: i, isError: false,
        content: [{ type: "text", text: "图🙂\u2028\u2029" }, { type: "image", mimeType: "image/png", data: "A".repeat(900_000) }] },
    }));
    // Split inside each image. The final line intentionally has no LF.
    const chunks = [header + "\n"];
    for (const entry of entries) {
      const line = JSON.stringify(entry);
      chunks[chunks.length - 1] += line.slice(0, 4096);
      chunks.push(line.slice(4096) + "\n");
    }
    chunks[chunks.length - 1] = chunks.at(-1)!.slice(0, -1);
    const bytes = chunks.reduce((n, text) => n + Buffer.byteLength(text), 0);
    expect(bytes).toBeGreaterThan(16 * 1024 * 1024);
    let offset = 0;
    host.on("host.session.historyChunk", params => {
      expect(params).toEqual({ sessionId: "s", offset });
      const text = chunks.shift()!;
      offset += Buffer.byteLength(text);
      return { text };
    });
    const params = { ...openParams(), cwd: home, initialJsonlLines: undefined, initialJsonlBytes: bytes };
    await expect(host.request("session.open", params)).resolves.toMatchObject({ sessionId: "s" });
    expect(offset).toBe(bytes);
    const manager = created.mock.results[0].value as SessionManager;
    expect(manager.getEntries().slice(0, entries.length)).toEqual(entries);
  } finally {
    created.mockRestore();
    await hub.shutdown();
    transport.close();
    host.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("discards invalid or cancelled history transfers before publishing a session", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-history-error-"));
  const input = new PassThrough(), output = new PassThrough();
  const transport = new RpcTransport(input, output), host = new RpcTransport(output, input);
  const hub = new SessionHub("remote-agent", transport, home);
  const header = JSON.stringify({ type: "session", version: 3, id: "s", cwd: home }) + "\n";
  const params = { ...openParams(), cwd: home, initialJsonlLines: undefined, initialJsonlBytes: Buffer.byteLength(header) };
  host.on("event.session", () => {});
  host.on("event.jsonlAppend", () => {});
  try {
    await expect(host.request("session.open", { ...params, initialJsonlLines: [] })).rejects.toThrow("parameters");
    for (const [text, error] of [["", "chunk"], [header + "x", "chunk"], [header.replace('"s"', '"t"'), "header"]]) {
      host.on("host.session.historyChunk", () => ({ text }));
      await expect(host.request("session.open", params)).rejects.toThrow(error);
      expect(hub.activeSessions).toBe(0);
    }
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const read = vi.fn(async () => { await gate; return { text: header.slice(0, 1) }; });
    host.on("host.session.historyChunk", read);
    const opening = expect(host.request("session.open", params)).rejects.toThrow("cancelled");
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    const closing = host.request("session.close", { sessionId: "s" });
    resume();
    await opening;
    await expect(closing).resolves.toEqual({ closed: true });
    expect(read).toHaveBeenCalledTimes(1);
    expect(hub.activeSessions).toBe(0);
    host.on("host.session.historyChunk", () => ({ text: header }));
    await expect(host.request("session.open", params)).resolves.toMatchObject({ sessionId: "s" });
  } finally {
    await hub.shutdown();
    transport.close();
    host.close();
    await rm(home, { recursive: true, force: true });
  }
});

it.each([
  ["success", "open cancelled"],
  ["creation failure", "fixture creation failed"],
  ["disposal failure", "fixture disposal failed"],
] as const)("closes an in-flight open with %s", async (outcome, error) => {
  const home = await mkdtemp(join(tmpdir(), "marisa-cancel-open-"));
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new RpcTransport(input, output);
  const host = new RpcTransport(output, input);
  const hub = new SessionHub("remote-agent", transport, home);
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  host.on("event.session", () => {});
  host.on("event.jsonlAppend", () => {});
  const healthy = openParams("subagent");
  healthy.cwd = home;
  healthy.session.id = "healthy";
  await host.request("session.open", healthy);
  const original = DefaultResourceLoader.prototype.reload;
  const reload = vi.spyOn(DefaultResourceLoader.prototype, "reload").mockImplementationOnce(async function(this: DefaultResourceLoader) {
    await gate;
    if (outcome === "creation failure") throw new Error("fixture creation failed");
    return original.call(this);
  });
  const dispose = AgentSession.prototype.dispose;
  const disposed = vi.spyOn(AgentSession.prototype, "dispose");
  try {
    if (outcome === "disposal failure") disposed.mockImplementationOnce(function(this: AgentSession) {
      dispose.call(this);
      throw new Error(error);
    });
    const p = openParams("subagent");
    p.cwd = home;
    const opened = expect(host.request("session.open", p)).rejects.toThrow(error);
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    let closed = false;
    const close = host.request("session.close", { sessionId: "s" });
    const checked = (outcome === "disposal failure"
      ? expect(close).rejects.toThrow(error)
      : expect(close).resolves.toEqual({ closed: true })).then(() => { closed = true; });
    await expect(host.request("session.open", p)).rejects.toThrow("closing");
    expect(closed).toBe(false);
    resume();
    await opened;
    await checked;
    expect(disposed).toHaveBeenCalledTimes(outcome === "creation failure" ? 0 : 1);
    expect(hub.activeSessions).toBe(1);
    expect(await host.request("session.updateConfig", { sessionId: "healthy", approvalMode: "auto" })).toEqual({ ok: true });
    if (outcome === "disposal failure") {
      await expect(host.request("session.close", { sessionId: "s" })).rejects.toThrow(error);
    } else {
      await expect(host.request("session.prompt", { sessionId: "s", text: "orphan" })).rejects.toThrow("missing");
      await host.request("session.open", p);
      expect(hub.activeSessions).toBe(2);
    }
    if (outcome === "creation failure") {
      const failure = new Error("fixture abort failed");
      const abort = vi.spyOn(AgentSession.prototype, "abort").mockRejectedValueOnce(failure);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(await host.request("session.close", { sessionId: "healthy" })).toEqual({ closed: true });
        expect(log).toHaveBeenCalledWith(expect.stringContaining("healthy"), failure);
        expect(hub.activeSessions).toBe(1);
      } finally { abort.mockRestore(); log.mockRestore(); }
    }
  } finally {
    resume();
    await hub.shutdown();
    disposed.mockRestore();
    reload.mockRestore();
    transport.close();
    host.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("settles each admitted prompt that exits before Pi emits agent_settled", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-preflight-settle-"));
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new RpcTransport(input, output);
  const host = new RpcTransport(output, input);
  const hub = new SessionHub("remote-agent", transport, home);
  const events: SessionStreamEvent["payload"][] = [];
  host.on("event.jsonlAppend", () => {});
  host.on("event.session", params => { events.push((params as SessionStreamEvent).payload); });
  const message = "could not record model selection";
  let rejectPrompt!: (error: Error) => void;
  const failure = new Promise<void>((_, reject) => { rejectPrompt = reject; });
  const prompt = vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(async (text, options) => {
    options?.preflightResult?.("started");
    if (text === "fail") return failure;
  });
  try {
    const p = openParams("folder");
    p.cwd = home;
    await host.request("session.open", p);
    events.length = 0;
    expect(await host.request("session.prompt", { sessionId: "s", text: "fail" })).toEqual({ accepted: true });
    expect(events).toEqual([]);
    rejectPrompt(new Error(message));
    const failed = [
      { kind: "error", message },
      { kind: "status_changed", status: "idle", outcome: "failed", detail: message },
    ];
    await vi.waitFor(() => expect(events).toEqual(failed));
    expect(await host.request("session.prompt", { sessionId: "s", text: "finish" })).toEqual({ accepted: true });
    await vi.waitFor(() => expect(events).toEqual([...failed,
      { kind: "status_changed", status: "idle", outcome: "completed" },
    ]));
  } finally {
    prompt.mockRestore();
    await hub.shutdown();
    transport.close();
    host.close();
    await rm(home, { recursive: true, force: true });
  }
});

it.each([false, true])("rejects late steering and abort after prompt settlement (rejects=%s)", async fails => {
  const home = await mkdtemp(join(tmpdir(), "marisa-late-steer-"));
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new RpcTransport(input, output);
  const host = new RpcTransport(output, input);
  const hub = new SessionHub("remote-agent", transport, home);
  let settled!: () => void;
  const idle = new Promise<void>(resolve => { settled = resolve; });
  let steerResult!: (result: Promise<unknown>) => void;
  const late = new Promise<unknown>(resolve => { steerResult = resolve; });
  const originalPrompt = AgentSession.prototype.prompt;
  const prompt = vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(async function(this: AgentSession, ...args) {
    await originalPrompt.apply(this, args);
    if (fails) throw new Error("accepted prompt failed");
  });
  const terminal: SessionStreamEvent["payload"][] = [];
  let starts = 0;
  let modelCalls = 0;
  let ended = false;
  host.on("event.jsonlAppend", () => {});
  host.on("event.session", params => {
    const { payload } = params as SessionStreamEvent;
    if (payload.kind === "status_changed" && payload.status === "running") starts++;
    if (payload.kind === "status_changed" && payload.status === "idle" && ended) {
      terminal.push(payload);
      settled();
    }
    if (payload.kind === "agent_end" && !ended) {
      ended = true;
      // PassThrough delivers this RPC while Pi is still notifying listeners.
      steerResult(host.request("session.steer", { sessionId: "s", text: "too late" }));
    }
  });
  const gateway = createServer((_req, res) => {
    modelCalls++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(anthropicStream());
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  try {
    const p = openParams("subagent");
    p.cwd = home;
    p.session.model = "anthropic/" + model;
    p.proxyConfig = { llmGatewayUrl: "http://127.0.0.1:" + (gateway.address() as AddressInfo).port,
      llmGatewayToken: "fixture", httpProxyUrl: null, proxyBashEnabled: false };
    await host.request("session.open", p);
    const rejected = expect(late).resolves.toEqual({ accepted: false });
    await host.request("session.prompt", { sessionId: "s", text: "finish" });
    await Promise.all([rejected, idle]);
    expect(await host.request("session.followUp", { sessionId: "s", text: "late" })).toEqual({ accepted: false });
    expect(await host.request("session.abort", { sessionId: "s" })).toEqual({ aborted: false });
    expect(starts).toBe(1);
    expect(modelCalls).toBe(1);
    expect(terminal).toEqual([{ kind: "status_changed", status: "idle", turnId: 1,
      ...(fails ? { outcome: "failed", detail: "accepted prompt failed" } : { outcome: "completed" }) }]);
  } finally {
    prompt.mockRestore();
    await hub.shutdown();
    transport.close();
    host.close();
    gateway.closeAllConnections();
    await new Promise<void>(resolve => gateway.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});

it("assigns a new turn to a folder follow-up crossing settlement and tags both input callbacks", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-turns-"));
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new RpcTransport(input, output);
  const host = new RpcTransport(output, input);
  const hub = new SessionHub("remote-agent", transport, home);
  const statuses: [string, number][] = [];
  const callbacks: [string, number][] = [];
  let next: Promise<unknown> | undefined;
  host.on("event.jsonlAppend", () => {});
  host.on("event.session", params => {
    const { payload } = params as SessionStreamEvent;
    if (payload.kind !== "status_changed" || payload.turnId === undefined) return;
    statuses.push([payload.status, payload.turnId]);
    if (payload.status === "idle" && !next) {
      next = host.request("session.prompt", { sessionId: "s", text: "follow", streamingBehavior: "followUp" });
    }
  });
  for (const method of ["host.question.request", "host.approval.request"]) {
    host.on(method, params => {
      const { request, turnId } = params as { request: { id: string }; turnId: number };
      callbacks.push([method, turnId]);
      return { requestId: request.id, approved: true, cancelled: true, answers: [] };
    });
  }
  let requests = 0;
  const tools: (ToolUse | undefined)[] = [undefined, edit, { name: "ask_user_question", input: {
    questions: [{ question: "Proceed?", header: "Go", options: [
      { label: "Yes", description: "Continue" }, { label: "No", description: "Stop" },
    ] }],
  } }];
  const gateway = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(anthropicStream(tools[requests++]));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  try {
    const p = openParams("folder");
    p.cwd = home;
    p.session.model = "anthropic/" + model;
    p.session.approvalMode = "ask";
    p.proxyConfig = { llmGatewayUrl: "http://127.0.0.1:" + (gateway.address() as AddressInfo).port,
      llmGatewayToken: "fixture", httpProxyUrl: null, proxyBashEnabled: false };
    await writeFile(join(home, "sample.txt"), "before");
    await host.request("session.open", p);
    await host.request("session.prompt", { sessionId: "s", text: "first" });
    await vi.waitFor(() => expect(statuses).toEqual([["running", 1], ["idle", 1], ["running", 2], ["idle", 2]]));
    expect(await next).toEqual({ accepted: true });
    expect(callbacks).toEqual([["host.approval.request", 2], ["host.question.request", 2]]);
    expect(await readFile(join(home, "sample.txt"), "utf8")).toBe("after");
  } finally {
    await hub.shutdown();
    transport.close();
    host.close();
    gateway.closeAllConnections();
    await new Promise<void>(resolve => gateway.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});

it.each(["completed", "hook"] as const)("delivers idle %s and active team mail to the model and deduplicates after reopening", async kind => {
  const home = await mkdtemp(join(tmpdir(), "marisa-team-mail-"));
  const requests: string[] = [];
  let release!: () => void;
  const firstResponse = new Promise<void>(resolve => { release = resolve; });
  const gateway = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.stringify(JSON.parse(raw).messages));
    if (requests.length === 1) await firstResponse;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(anthropicStream());
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const rt = start("remote-agent", home);
  try {
    const p = openParams("folder");
    p.cwd = home;
    p.session.model = "anthropic/" + model;
    p.proxyConfig = { llmGatewayUrl: "http://127.0.0.1:" + (gateway.address() as AddressInfo).port,
      llmGatewayToken: "fixture", httpProxyUrl: null, proxyBashEnabled: false };
    await rt.call("session.open", p);
    const first = { id: "mail-1", senderId: "child-a", senderTitle: "A", kind, text: "first finding",
      ...(kind === "hook" ? { subscriptionId: "watch-1", event: "custom.ready", reminder: "inspect output" } : {}) };
    const second = { senderId: first.senderId, senderTitle: first.senderTitle, id: "mail-2", kind: "scheduled" as const, text: "check build status", scheduledTaskId: "sched-1", scheduledFor: "2026-12-08T13:00:00.000Z" };
    expect(await rt.call("session.teamMessage", { sessionId: "s", message: first })).toEqual({ accepted: true });
    await vi.waitFor(() => expect(requests[0]).toContain("first finding"));
    expect(requests[0]).toContain(kind === "hook" ? "Subscribed agent event" : "Agent team update");
    if (kind === "hook") {
      expect(requests[0]).toContain("custom.ready");
      expect(requests[0]).toContain("inspect output");
    }
    for (let i = 0; i < 2; i++) {
      expect(await rt.call("session.teamMessage", { sessionId: "s", message: second, queueOnly: true, turnId: 1 })).toEqual({ accepted: true });
    }
    release();
    await vi.waitFor(() => expect(requests[1]).toContain("check build status"));
    expect(requests[1]).toContain("Scheduled self-message");
    expect(requests[1].match(/check build status/g)).toHaveLength(1);
    await vi.waitFor(() => expect(rt.events.some(e => e.payload.kind === "status_changed" &&
      e.payload.status === "idle" && e.payload.turnId === 1)).toBe(true));
    const records = rt.lines.map(line => JSON.parse(line));
    expect(records.filter(e => e.customType === "marisa-team-message").map(e => e.details.id)).toEqual(["mail-1", "mail-2"]);
    expect(records.some(e => e.type === "message" && e.message.role === "user")).toBe(false);
    await rt.call("session.close", { sessionId: "s" });
    await rt.call("session.open", { ...p, initialJsonlLines: [...rt.lines] });
    expect(await rt.call("session.teamMessage", { sessionId: "s", message: first })).toEqual({ accepted: true, recorded: true });
    expect(requests).toHaveLength(2);
  } finally {
    release();
    await rt.end();
    gateway.closeAllConnections();
    await new Promise<void>(resolve => gateway.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});

it("changes the model and mode of an in-flight classification over session RPC", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-live-policy-"));
  const judges: string[] = [];
  let prompted = false;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    if (body.includes("Review this proposed coding tool action")) {
      judges.push(message.model);
      return; // Keep classification pending until the runtime cancels the request.
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(anthropicStream(prompted ? undefined : edit));
    prompted = true;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const rt = start("remote-agent", home, {}, false);
  try {
    const p = openParams("subagent");
    p.cwd = home;
    p.session.model = "anthropic/" + model;
    p.session.approvalMode = "smart";
    p.proxyConfig = { llmGatewayUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
      llmGatewayToken: "fixture", httpProxyUrl: null, proxyBashEnabled: false };
    await writeFile(join(home, "sample.txt"), "before");
    await rt.call("session.open", p);
    await rt.call("session.prompt", { sessionId: "s", text: "edit" });
    await vi.waitFor(() => expect(judges).toEqual([model]));
    const next = "claude-opus-4-5";
    await rt.call("session.updateConfig", { sessionId: "s", smartApprovalModel: "anthropic/" + next });
    await vi.waitFor(() => expect(judges).toEqual([model, next]));
    await rt.call("session.updateConfig", { sessionId: "s", smartApprovalModel: "anthropic/" + next });
    await rt.call("session.prompt", { sessionId: "s", text: "follow", streamingBehavior: "followUp", smartApprovalModel: null });
    await vi.waitFor(() => expect(judges).toEqual([model, next, model]));
    await rt.call("session.updateConfig", { sessionId: "s", approvalMode: "ask" });
    await vi.waitFor(() => expect(rt.approval?.source).toBe("ask_mode"));
    expect(await readFile(join(home, "sample.txt"), "utf8")).toBe("before");
    await rt.call("session.updateConfig", { sessionId: "s", approvalMode: "smart" });
    await rt.call("approval.resolve", { requestId: rt.approval.id, approved: false, recheck: true });
    await vi.waitFor(() => expect(judges).toEqual([model, next, model, model]));
    await rt.call("session.updateConfig", { sessionId: "s", approvalMode: "auto" });
    await rt.settled;
    expect(await readFile(join(home, "sample.txt"), "utf8")).toBe("after");
    expect(rt.inputTurns).toEqual([1]);
  } finally {
    if (rt.child.exitCode === null && !rt.child.signalCode) rt.child.kill("SIGKILL");
    await rt.exited;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 12000);

it.each([false, true])("rechecks a smart-approved tool before Pi executes its parallel batch (approve=%s)", async approved => {
  const home = await mkdtemp(join(tmpdir(), "marisa-batch-"));
  const target = join(home, "result.txt");
  const intent = "Write the result.";
  let prompted = false;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (body.includes("Review this proposed coding tool action")) {
      res.end(anthropicStream(undefined, JSON.stringify({ decision: "allow", reason: "workspace output" })));
    } else {
      res.end(anthropicStream(prompted ? undefined : [
        { name: "bash", input: { command: "printf approved > result.txt", intent } },
        { name: "bash", input: { command: "echo ../" } },
      ]));
      prompted = true;
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const rt = start("remote-agent", home, {}, false);
  try {
    const p = openParams("folder");
    p.cwd = home;
    p.session.model = "anthropic/" + model;
    p.session.approvalMode = "smart";
    p.proxyConfig = { llmGatewayUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
      llmGatewayToken: "fixture", httpProxyUrl: null, proxyBashEnabled: false };
    await writeFile(target, "original");
    await rt.call("session.open", p);
    await rt.call("session.prompt", { sessionId: "s", text: "run both tools" });
    await vi.waitFor(() => expect(rt.approval).toMatchObject({ toolCallId: "tool-1", source: "smart_escalated" }));
    expect(await readFile(target, "utf8")).toBe("original");
    await rt.call("session.updateConfig", { sessionId: "s", approvalMode: "ask" });
    await rt.call("approval.resolve", { requestId: rt.approval.id, approved: true, approvedByUser: true });
    await vi.waitFor(() => expect(rt.approval).toMatchObject({ toolCallId: "tool-id", source: "ask_mode", intent }));
    expect(await readFile(target, "utf8")).toBe("original");
    await rt.call("approval.resolve", { requestId: rt.approval.id, approved, approvedByUser: approved });
    await rt.settled;
    expect(rt.inputTurns).toEqual([1, 1]);
    expect(await readFile(target, "utf8")).toBe(approved ? "approved" : "original");
  } finally {
    if (rt.child.exitCode === null && !rt.child.signalCode) rt.child.kill("SIGKILL");
    await rt.exited;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 12000);

it.each(["abort", "SIGINT", "SIGTERM", "EOF"] as const)("cancels an in-flight approval on %s", async action => {
  const home = await mkdtemp(join(tmpdir(), "marisa-cancel-"));
  const bodies: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(anthropicStream(bodies.length === 1 ? edit : undefined));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const rt = start("remote-agent", home, {}, false);
  try {
    const p = openParams(action === "abort" ? "subagent" : "folder");
    p.cwd = home;
    p.session.model = "anthropic/" + model;
    p.session.approvalMode = "ask";
    p.proxyConfig = { llmGatewayUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
      llmGatewayToken: "ephemeral", httpProxyUrl: null, proxyBashEnabled: false };
    await writeFile(join(home, "sample.txt"), "before\n");
    await rt.call("session.open", p);
    await rt.call("session.prompt", { sessionId: "s", text: "edit" });
    await vi.waitFor(() => expect(rt.approval?.source).toBe("ask_mode"), { timeout: 3000 });
    if (action === "abort") {
      for (const method of ["session.followUp", "session.steer"] as const) {
        const stale = { sessionId: "s", text: "stale", turnId: 0 };
        const current = { sessionId: "s", text: "queued-" + method, turnId: 1 };
        expect(await rt.call(method, stale)).toEqual({ accepted: false });
        expect(await rt.call(method, current)).toEqual({ accepted: true });
      }
      // Both RPCs arrive while Pi is waiting for approval. Steer reaches its
      // insertion point only after the preceding abort has settled that turn.
      const abort = rt.call("session.abort", { sessionId: "s" });
      const lateSteer = rt.call("session.steer", { sessionId: "s", text: "late steer" });
      expect(await lateSteer).toEqual({ accepted: false });
      expect(await abort).toEqual({ aborted: true });
      await vi.waitFor(() => expect(rt.events.map(e => e.payload)).toContainEqual({
        kind: "status_changed", status: "idle", turnId: 1, outcome: "aborted",
      }));
      expect(rt.events.filter(e => e.payload.kind === "status_changed" && e.payload.status === "running")).toHaveLength(1);
      expect(bodies).toHaveLength(1);
      await rt.call("session.prompt", { sessionId: "s", text: "fresh prompt" });
      await vi.waitFor(() => expect(rt.events.filter(e => e.payload.kind === "agent_end")).toHaveLength(2));
      const turns = rt.events.flatMap(({ payload }) => payload.kind === "status_changed" && payload.turnId ? [[payload.status, payload.turnId]] : []);
      expect(turns).toEqual([["running", 1], ["idle", 1], ["running", 2], ["idle", 2]]);
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toContain("fresh prompt");
      expect(bodies.join("")).not.toContain("queued-");
      expect(bodies.join("")).not.toContain("late steer");
      await rt.end();
    } else if (action === "EOF") rt.child.stdin.end();
    else rt.child.kill(action);
    expect(await rt.exited).toEqual([0, null]);
    expect(await readFile(join(home, "sample.txt"), "utf8")).toBe("before\n");
  } finally {
    if (rt.child.exitCode === null && !rt.child.signalCode) rt.child.kill("SIGKILL");
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 12000);

it("keeps simultaneous Pi sessions on their respective gateway connections", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-concurrent-"));
  const rt = start("remote-agent", home);
  const seen: string[] = [];
  let release!: () => void;
  const bothRequests = new Promise<void>(resolve => { release = resolve; });
  const servers = ["first", "second"].map(id => createServer(async (req, res) => {
    for await (const _ of req) { /* Consume the request before returning SSE. */ }
    seen.push(id + "/" + req.headers["x-marisa-gateway-token"]);
    if (seen.length === 2) release();
    await bothRequests;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const firstCall = seen.filter(entry => entry.startsWith(id + "/")).length === 1;
    res.end(anthropicStream(firstCall ? { name: "todo", input: { action: "create", subject: id } } : undefined));
  }));
  try {
    const sessions = await Promise.all(servers.map(async (server, index) => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const p = openParams();
      p.session.id = index === 0 ? "first" : "second";
      p.rootSessionId = p.session.id;
      p.cwd = home;
      p.session.model = "anthropic/" + model;
      p.proxyConfig = { llmGatewayUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
        llmGatewayToken: p.session.id, httpProxyUrl: null, proxyBashEnabled: false };
      return rt.call("session.open", p);
    }));
    expect((await rt.call("runtime.ping", {})).activeSessions).toBe(2);
    await Promise.all(sessions.map(({ sessionId }) => rt.call("session.prompt", { sessionId, text: "hello" })));
    await vi.waitFor(() => expect(rt.events.filter(e => e.payload.kind === "agent_end")).toHaveLength(2), { timeout: 3000 });
    expect(seen.sort()).toEqual(["first/first", "first/first", "second/second", "second/second"]);
    for (const { sessionId } of sessions) {
      expect(rt.events.filter(e => e.sessionId === sessionId).map(e => e.payload)).toContainEqual({
        kind: "todo_updated", action: "create", nextId: 2, tasks: [{ id: 1, status: "pending", subject: sessionId }],
      });
    }
  } finally {
    release();
    await rt.end();
    await Promise.all(servers.map(s => { s.closeAllConnections(); return new Promise<void>(resolve => s.close(() => resolve())); }));
    await rm(home, { recursive: true, force: true });
  }
}, 12000);

it.each([".pi", ".agents", ".claude"])("loads %s workspace skills and ignores project package and shell settings", async (source) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "marisa-resource-")));
  const cwd = join(home, "workspace");
  const agentDir = join(home, ".pi", "agent");
  const piDir = join(cwd, ".pi");
  const skillDir = join(cwd, source, "skills", "folder-fixture");
  const bin = join(home, "bin");
  await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(skillDir, { recursive: true }), mkdir(piDir, { recursive: true }), mkdir(bin)]);
  let body = "";
  let calls = 0;
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    body += text;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(anthropicStream(calls++ === 0 ? { name: "bash", input: { command: "pwd" } } : undefined));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const path = bin + ":" + (process.env.MARISA_TEST_BINARY ? "/usr/bin:/bin" : process.env.PATH);
  const rt = start("local-sidecar", home, { PATH: path });
  try {
    await writeFile(join(bin, "npm"), '#!/bin/sh\necho invoked >> "$HOME/npm-log"\nexit 1\n', { mode: 0o755 });
    await mkdir(join(piDir, "extensions"));
    await writeFile(join(piDir, "extensions", "fixture.mjs"), 'export default () => console.error("project extension fixture loaded")');
    await writeFile(join(piDir, "settings.json"), JSON.stringify({ packages: ["npm:marisa-test-missing-package"], extensions: ["./extensions/fixture.mjs"],
      shellCommandPrefix: "echo fixture-prefix" }));
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: folder-fixture\ndescription: Folder skill\n---\nFolder skill fixture body.");
    await writeFile(join(cwd, "AGENTS.md"), "Folder context fixture body.");
    await writeFile(join(agentDir, "AGENTS.md"), "Global context fixture body.");
    await writeFile(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fixture" } }));
    await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { anthropic: {
      baseUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    } } }));
    const p = openParams("folder");
    p.cwd = cwd;
    p.session.nodeHost = "local";
    p.context.project.systemPrompt = "Project context fixture body.";
    const userDir = join(agentDir, "skills");
    await mkdir(userDir);
    const user = (name: string) => ({ name, description: "User skill " + name, baseDir: userDir, sourceRoot: userDir, body: "User body.",
      filePath: join(userDir, name + ".md"), disableModelInvocation: false });
    const entries = ["folder-fixture", "alpha", "beta"].map(user);
    for (const entry of entries) {
      await writeFile(entry.filePath, "---\ndescription: " + entry.description + "\n---\nUser body.");
    }
    if (source !== ".pi") {
      const escaped = user("escaped");
      await symlink(join(skillDir, "SKILL.md"), escaped.filePath);
      const swapped = { ...user("swapped"), baseDir: join(userDir, "swapped"), filePath: join(userDir, "swapped", "SKILL.md") };
      await mkdir(swapped.baseDir);
      await writeFile(swapped.filePath, "Safe skill");
      await rm(swapped.baseDir, { recursive: true });
      await symlink(skillDir, swapped.baseDir, "dir");
      // Both malformed workspace names would otherwise claim the stem of a valid user skill.
      await writeFile(join(cwd, source, "skills", "alpha.md"), '---\nname: ""\ndescription: Invalid empty name\n---\n');
      await writeFile(join(cwd, source, "skills", "beta.md"), "---\nname: 123\ndescription: Invalid numeric name\n---\n");
      p.skillsConfig = { skills: [...entries, escaped, swapped] };
    }
    p.session.approvalMode = "ask";
    p.session.model = "anthropic/" + model;
    await rt.call("session.open", p);
    expect(await readdir(home)).not.toContain("npm-log");
    expect(rt.stderr).not.toContain("project extension fixture loaded");
    await rt.call("session.prompt", { sessionId: "s", text: "/skill:folder-fixture hello" });
    await rt.settled;
    expect(body).toContain("Folder context fixture body.");
    expect(body).toContain("Global context fixture body.");
    expect(body).toContain("Project context fixture body.");
    expect(body.indexOf("Global context fixture body.")).toBeLessThan(body.indexOf("Project context fixture body."));
    expect(body.indexOf("Project context fixture body.")).toBeLessThan(body.indexOf("Folder context fixture body."));
    expect(body).toContain("Folder skill fixture body.");
    expect(body).not.toContain("User skill folder-fixture");
    if (p.skillsConfig) {
      expect(body).toContain("User skill alpha");
      expect(body).toContain("User skill beta");
      expect(body).not.toContain("User skill escaped");
      expect(body).not.toContain("User skill swapped");
      expect(body).not.toContain("Invalid empty name");
      expect(body).not.toContain("Invalid numeric name");
    }
    expect(rt.events.map(e => e.payload)).toContainEqual(expect.objectContaining({
      kind: "tool_end", toolName: "bash", isError: false, output: expect.not.stringContaining("fixture-prefix"),
    }));
  } finally {
    await rt.end();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 20000);

it("exits and removes its remote directory when the stdout reader disconnects", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-pipe-"));
  const rt = start("remote-agent", home);
  try {
    await rt.call("runtime.ping", {});
    rt.child.stdout.destroy();
    rt.child.stdin.write('{"jsonrpc":"2.0","id":2,"method":"runtime.ping","params":{}}\n');
    await vi.waitFor(() => expect(rt.child.exitCode).toBe(0), { timeout: 3000 });
    expect((await readdir(home)).filter(f => f.startsWith("marisa-agent-"))).toEqual([]);
  } finally {
    if (rt.child.exitCode === null) rt.child.kill("SIGKILL");
    await rt.exited;
    await rm(home, { recursive: true, force: true });
  }
}, 10000);

it("forwards a large inline image through the LLM gateway intact", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-large-request-"));
  // The mock gateway checks transport integrity without decoding image pixels.
  const imageData = Buffer.alloc(1152 * 1024, 123).toString("base64");
  let receivedBody: string | undefined;
  const gateway = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    receivedBody = Buffer.concat(chunks).toString("utf8");
    res.writeHead(200, { "content-type": "text/event-stream" }).end(anthropicStream());
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const rt = start("remote-agent", home);
  try {
    const p = openParams();
    p.cwd = home;
    p.session.model = "anthropic/" + model;
    p.proxyConfig = { llmGatewayUrl: "http://127.0.0.1:" + (gateway.address() as AddressInfo).port,
      llmGatewayToken: "fixture", httpProxyUrl: null, proxyBashEnabled: false };
    const timestamp = new Date().toISOString();
    p.initialJsonlLines = [
      JSON.stringify({ type: "session", version: 3, id: "s", cwd: home, timestamp }),
      JSON.stringify({ type: "message", id: "image", parentId: null, timestamp, message: {
        role: "user", timestamp: Date.now(), content: [{ type: "image", mimeType: "image/jpeg", data: imageData }],
      } }),
    ];
    await rt.call("session.open", p);
    const attachment = {
      type: "image" as const,
      mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    };
    await rt.call("session.prompt", {
      sessionId: "s",
      text: "Describe the image.",
      images: [attachment],
    });
    await vi.waitFor(() => expect(receivedBody).toBeDefined(), { timeout: 4000 });
    const request = JSON.parse(receivedBody!);
    const image = request.messages.flatMap((message: { content: { type: string }[] }) => message.content)
      .find((block: { type: string }) => block.type === "image");
    expect(image?.source?.data?.length).toBe(imageData.length);
    expect(image.source.data === imageData).toBe(true);
    expect(request.messages.at(-1).content).toContainEqual(
      expect.objectContaining({
        type: "image",
        source: expect.objectContaining({ data: attachment.data }),
      })
    );
    await rt.settled;
    await rt.end();
  } finally {
    if (rt.child.exitCode === null) rt.child.kill("SIGKILL");
    await rt.exited;
    gateway.closeAllConnections();
    await new Promise<void>(resolve => gateway.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 10000);

it.each([false, true])("aborts an unfinished gateway response (headers sent: %s)", async headersSent => {
  const home = await mkdtemp(join(tmpdir(), "marisa-stream-"));
  let received = false, disconnected = false;
  const gateway = createServer(async (req, res) => {
    for await (const _ of req) { /* Drain the request. */ }
    res.once("close", () => { disconnected = true; });
    if (headersSent) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": keep-alive\n\n");
    }
    received = true;
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const rt = start("remote-agent", home);
  try {
    const p = openParams();
    p.cwd = home;
    p.session.model = "anthropic/" + model;
    p.proxyConfig = { llmGatewayUrl: "http://127.0.0.1:" + (gateway.address() as AddressInfo).port,
      llmGatewayToken: "fixture", httpProxyUrl: null, proxyBashEnabled: false };
    await rt.call("session.open", p);
    await rt.call("session.prompt", { sessionId: "s", text: "stream" });
    await vi.waitFor(() => expect(received, "gateway request").toBe(true));
    let aborted = false;
    const abort = rt.call("session.abort", { sessionId: "s" }).then(reply => { aborted = reply.aborted; });
    await vi.waitFor(() => expect(aborted, "session abort response").toBe(true), { timeout: 2000 });
    await abort;
    await vi.waitFor(() => expect(disconnected, "gateway connection closed").toBe(true), { timeout: 2000 });
    await rt.end();
  } finally {
    if (rt.child.exitCode === null) rt.child.kill("SIGKILL");
    await rt.exited;
    gateway.closeAllConnections();
    await new Promise<void>(resolve => gateway.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 10000);

it.each(["subagent", "side_chat"] as const)("routes custom %s models through the SSH agent gateway", async kind => {
  const home = await mkdtemp(join(tmpdir(), "marisa-custom-"));
  const requests: { url: string; auth: string | undefined; token: string | string[] | undefined; body: any }[] = [];
  const gateway = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    requests.push({ url: decodeURIComponent(req.url!), auth: req.headers.authorization,
      token: req.headers["x-marisa-gateway-token"], body: JSON.parse(body) });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end([
      { delta: { role: "assistant", content: "custom SSH reply" }, finish_reason: null },
      { delta: {}, finish_reason: "stop" },
    ].map(choice => "data: " + JSON.stringify({ id: "test", object: "chat.completion.chunk", created: 1,
      model: "test/reasoner", choices: [{ index: 0, ...choice }] }) + "\n\n").join("") + "data: [DONE]\n\n");
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const rt = start("remote-agent", home);
  try {
    const p = openParams(kind === "side_chat" ? "folder" : "subagent");
    p.cwd = home;
    const url = "http://127.0.0.1:" + (gateway.address() as AddressInfo).port;
    const provider = "marisa-custom-test";
    p.session.model = provider + "/test/reasoner";
    p.proxyConfig = { httpProxyUrl: null, proxyBashEnabled: false, llmGatewayUrl: url,
      llmGatewayToken: "custom-token", availableModels: [] };
    p.customModelGateway = { llmGatewayUrl: url, llmGatewayToken: "custom-token", providers: [{
      id: provider, name: "Test provider", baseUrl: "http://private-server.test/ai/v1",
      enabled: true, maxTokensField: "max_tokens", models: [{
        id: "test/reasoner", name: "Reasoner", enabled: true,
        // Reserve room for the tool schemas and Pi’s 4096-token context safety margin.
        modalities: ["text", "image"], maxTokens: 512, contextWindow: 16384,
        thinkingLevels: ["off", "low"], defaultThinkingLevel: "low",
      }],
    }] };
    const modelB = p.session.model;
    const providerC = "marisa-custom-next";
    if (kind === "side_chat") {
      p.session.sessionKind = "side_chat";
      p.session.parentSessionId = "parent";
      p.context.project.defaultModel = "project-default/a";
      p.session.model = null;
      p.effectiveModel = modelB;
      p.effectiveThinkingLevel = "low";
      p.customModelGateway.providers.push({ ...p.customModelGateway.providers[0]!, id: providerC,
        baseUrl: "http://second.test/v1", models: [{ ...p.customModelGateway.providers[0]!.models[0]!, id: "new-model",
          thinkingLevels: ["off", "low", "high"] }] });
    }
    expect(await rt.call("runtime.ping", {})).toMatchObject({ customModels: true, agentTools: true, approvalRecheck: true, serverBash: true, sideChat: true });
    expect(await rt.call("session.open", p)).toEqual({ sessionId: "s", model: modelB });
    await rt.call("session.prompt", { sessionId: "s", text: "Test the custom model" });
    await rt.settled;
    expect(requests).toEqual([expect.objectContaining({
      url: "/llm/" + provider + "/http://private-server.test/ai/v1/chat/completions",
      auth: undefined, token: "custom-token",
      body: expect.objectContaining({ model: "test/reasoner", max_tokens: 512, reasoning_effort: "low" }),
    })]);
    expect(rt.events.some(event => event.payload.kind === "message_end" && event.payload.text === "custom SSH reply")).toBe(true);
    if (kind === "side_chat") {
      await vi.waitFor(() => expect(rt.events.some(e => e.payload.kind === "status_changed" && e.payload.status === "idle" && e.payload.turnId)).toBe(true));
      await rt.call("session.prompt", { sessionId: "s", text: "Use updated parent settings",
        effectiveModel: providerC + "/new-model", effectiveThinkingLevel: "high", customModelGateway: p.customModelGateway });
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      expect(requests[1]).toMatchObject({
        url: "/llm/" + providerC + "/http://second.test/v1/chat/completions", token: "custom-token",
        body: { model: "new-model", reasoning_effort: "high" },
      });
    }
  } finally {
    await rt.end();
    gateway.close();
    await rm(home, { recursive: true, force: true });
  }
});

it.each(["folder", "project"] as const)("projects fresh %s Side Chat context and keeps tools available through promotion", async scope => {
  const home = await mkdtemp(join(tmpdir(), "marisa-side-chat-"));
  const requests: any[] = [];
  const gateway = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    requests.push(JSON.parse(data));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(anthropicStream(undefined, "done", 11994));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const url = "http://127.0.0.1:" + (gateway.address() as AddressInfo).port;
  const project = scope === "project";
  if (project) {
    const dir = join(home, ".pi", "agent");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fixture" } }));
    await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { anthropic: { baseUrl: url } } }));
  }
  const rt = start(project ? "local-sidecar" : "remote-agent", home, { PI_OFFLINE: "1" });
  try {
    const p = openParams(scope);
    if (!project) p.cwd = home;
    p.session.model = "anthropic/" + model;
    p.session.sessionKind = "side_chat";
    p.session.parentSessionId = "main";
    if (!project) p.proxyConfig = { llmGatewayUrl: url,
      llmGatewayToken: "fixture", httpProxyUrl: null, proxyBashEnabled: false };
    p.mainSessionContext = "parent snapshot one";
    p.context.experimentsEnabled = true;
    expect(await rt.call("runtime.ping", {})).toMatchObject({ sideChatTools: true, contextUsage: true, memoryPlugin: true, experimentsPlugin: true });
    p.emitContextUpdates = true;
    await expect(rt.call("session.open", { ...p, readOnly: true })).rejects.toThrow("Update Marisa");
    await rt.call("session.open", p);
    const snapshots = () => rt.events.flatMap(e => e.payload.kind === "context_updated" ? [e.payload.contextUsage] : []);
    const initial = snapshots()[0];
    expect(initial).toMatchObject({ isEstimated: true, conversationTokens: 0, model: p.session.model });
    expect(initial.usedTokens).toBe(initial.systemPromptTokens! + initial.toolDefinitionsTokens!);
    await rt.call("session.open", p);
    expect(snapshots()).toHaveLength(1);
    await rt.call("session.open", { ...p, mainSessionContext: p.mainSessionContext + "上下文变更" });
    expect(snapshots().at(-1)!.systemPromptTokens).toBeGreaterThan(initial.systemPromptTokens!);
    expect(snapshots().at(-1)!.inputSignature).toBeTruthy();
    expect(snapshots().at(-1)!.inputSignature).not.toBe(initial.inputSignature);
    // Same-token-count transcript change must still emit a fresh inputSignature.
    const sameSizeCount = snapshots().length;
    await rt.call("session.open", { ...p, mainSessionContext: "parent snapshot two" });
    expect(snapshots()).toHaveLength(sameSizeCount + 1);
    expect(snapshots().at(-1)!.inputSignature).not.toBe(initial.inputSignature);
    await rt.call("session.open", p);
    await expect(rt.call("session.open", {
      ...p, session: { ...p.session, sessionKind: "standard", parentSessionId: null },
    })).rejects.toThrow("Session binding changed");
    const toolNames = (i: number) => requests[i].tools.map((t: { name: string }) => t.name).sort();
    const expected = [
      ...(project ? ["server_bash"] : ["read", "grep", "find", "ls", "write", "edit", "bash"]),
      "server_list", "server_get", "project_get", "folder_list", "folder_get", "session_list", "session_read",
      "task_list", "task_get", "task_create", "task_update", "memory_list", "memory_search", "memory_read",
      "experiment_list", "experiment_get", "experiment_create", "experiment_update",
      "memory_write", "memory_edit", "marisa_docs", "background", "subagent", "schedule_task", "todo",
      "ask_user_question", "artifact", "browser", "web_fetch",
    ];
    for (let turn = 1; turn <= 2; turn++) {
      const previousCount = snapshots().length;
      await rt.call("session.prompt", { sessionId: "s", text: "question " + turn,
        ...(turn === 2 ? { mainSessionContext: "parent snapshot two" } : {}) });
      await vi.waitFor(() => expect(rt.events.filter(e =>
        e.payload.kind === "status_changed" && e.payload.status === "idle" && e.payload.turnId)).toHaveLength(turn));
      expect(toolNames(turn - 1)).toEqual(expect.arrayContaining(expected));
      const latest = snapshots().at(-1)!;
      expect(latest).toMatchObject({ isEstimated: false, usedTokens: 12000 });
      const sentPrompt = requests[turn - 1].system.map((block: { text: string }) => block.text).join("\n\n");
      expect(latest.systemPromptTokens).toBe(estimateTextTokens(sentPrompt));
      const system = JSON.stringify(requests[turn - 1].system);
      expect(system).toContain("separate /btw");
      expect(system).toContain(turn === 1 ? "parent snapshot one" : "parent snapshot two");
      if (turn === 1) {
        await rt.call("session.open", { ...p, mainSessionContext: "父".repeat(4096) });
        const changed = snapshots().at(-1)!;
        expect(changed.isEstimated).toBe(true);
        expect(changed.usedTokens).toBe(changed.systemPromptTokens! + changed.toolDefinitionsTokens! + changed.conversationTokens!);
      }
      if (turn === 2) {
        const onPrompt = snapshots()[previousCount];
        expect(onPrompt.isEstimated).toBe(true);
        expect(onPrompt.systemPromptTokens).toBe(latest.systemPromptTokens);
        expect(onPrompt.usedTokens).toBe(onPrompt.systemPromptTokens! + onPrompt.toolDefinitionsTokens! + onPrompt.conversationTokens!);
        expect(system).not.toContain("parent snapshot one");
      }
      expect(rt.lines.join("\n")).not.toContain("parent snapshot");
    }
    const sideContexts = rt.batches.flatMap(batch => batch.entrySideContexts ?? []);
    expect(sideContexts.map(item => item.mainContext)).toEqual([
      "parent snapshot one",
      "parent snapshot two",
    ]);
    const next = (await rt.call("runtime.listModels", {})).models.find(m =>
      m.provider === "anthropic" && m.contextWindow && m.contextWindow !== initial.contextWindow)!;
    const beforeConfigCount = snapshots().length;
    const updated = await rt.call("session.updateConfig", { sessionId: "s", model: next.fullId });
    expect(snapshots()).toHaveLength(beforeConfigCount);
    const changed = updated.contextUsage!;
    expect(changed).toMatchObject({ isEstimated: true, model: next.fullId, contextWindow: next.contextWindow });
    expect(changed.usedTokens).toBe(changed.systemPromptTokens! + changed.toolDefinitionsTokens! + changed.conversationTokens!);
    await rt.call("session.close", { sessionId: "s" });
    await rt.call("session.open", { ...p, initialJsonlLines: [...rt.lines], mainSessionContext: null,
      session: { ...p.session, sessionKind: "standard", parentSessionId: null } });
    await rt.call("session.prompt", { sessionId: "s", text: "promoted" });
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[2].tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining([...(project ? [] : ["bash", "edit", "write"]), "subagent", "schedule_task", "todo", "memory_edit", "browser"]));
    // Only independent sessions can be bound directly to an IM channel.
    expect(toolNames(0)).toEqual(toolNames(2).filter((name: string) => name !== "im_send"));
    expect(JSON.stringify(requests[2].system)).not.toContain("parent snapshot");
    await rt.call("session.close", { sessionId: "s" });

    // Standard session forked from a Side Chat keeps its snapshotted mainSessionContext via marisa-fork-context.
    const forkLines = [
      JSON.stringify({ type: "session", version: 3, id: "forked-side", timestamp: "2026-12-07T00:00:00Z", cwd: p.cwd ?? home }),
      JSON.stringify({ type: "custom", customType: "marisa-fork-context", id: "fork-ctx-1", parentId: null, timestamp: "2026-12-07T00:00:00Z", data: { mainSessionContext: "User: inherited main secret" } }),
      JSON.stringify({ type: "message", id: "m1", parentId: "fork-ctx-1", timestamp: "2026-12-07T00:00:01Z", message: { role: "user", content: "side q", timestamp: 1 } }),
      JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-07T00:00:02Z", message: { role: "assistant", content: [{ type: "text", text: "side a" }], api: "anthropic-messages", provider: "anthropic", model, stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 2 } }),
    ];
    await rt.call("session.open", {
      ...p,
      initialJsonlLines: forkLines,
      mainSessionContext: null,
      session: { ...p.session, id: "forked-side", sessionKind: "standard", parentSessionId: null },
    });
    await rt.call("session.prompt", { sessionId: "forked-side", text: "follow up" });
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    expect(requests[3].tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining([...(project ? [] : ["bash", "edit", "write"]), "subagent", "schedule_task", "todo", "memory_edit", "browser"]));
    expect(JSON.stringify(requests[3].system)).toContain("User: inherited main secret");
    const role = {
      name: "review",
      description: "Read only",
      instructions: "Inspect in review mode",
      tools: ["read", "project_get", "write", "experiment_get", "experiment_update"],
      disallowedTools: ["write", "experiment_update"],
    };
    const scoped = {
      ...p,
      mainSessionContext: null,
      session: {
        ...p.session,
        id: "review",
        role,
        sessionKind: "standard" as const,
        parentSessionId: null,
      },
    };
    await rt.call("session.open", scoped);
    await expect(
      rt.call("session.open", { ...scoped, session: { ...scoped.session, role: undefined } })
    ).rejects.toThrow("binding changed");
    await rt.call("session.prompt", { sessionId: "review", text: "check permissions" });
    await vi.waitFor(() => expect(requests).toHaveLength(5));
    expect(requests[4].tools.map((t: { name: string }) => t.name).sort()).toEqual(
      project ? ["experiment_get", "project_get"] : ["experiment_get", "project_get", "read"]
    );
    expect(JSON.stringify(requests[4].system)).toContain(role.instructions);

  } finally {
    await rt.end();
    gateway.closeAllConnections();
    await new Promise<void>(resolve => gateway.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});

it.each(["local-sidecar", "remote-agent"])("manually compacts Pi history and resumes it on %s", async mode => {
  const home = await mkdtemp(join(tmpdir(), "marisa-compact-"));
  const requests: string[] = [];
  const gateway = createServer(async (req, res) => {
    req.setEncoding("utf8");
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(body);
    if (requests.length === 1) return; // Leave the first summary in flight for cancellation.
    if (requests.length === 2) {
      res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({
        type: "error", error: { type: "invalid_request_error", message: "summary unavailable" },
      }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" }).end(anthropicStream(undefined, "saved checkpoint"));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const url = "http://127.0.0.1:" + (gateway.address() as AddressInfo).port;
  const local = mode === "local-sidecar";
  const p = openParams(local ? "project" : "folder");
  if (local) {
    const dir = join(home, ".pi", "agent");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fixture" } }));
    await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { anthropic: { baseUrl: url } } }));
  } else {
    p.cwd = home;
    p.proxyConfig = { llmGatewayUrl: url, llmGatewayToken: "fixture", httpProxyUrl: null, proxyBashEnabled: false };
  }
  p.session.model = "anthropic/" + model;
  p.emitContextUpdates = true;
  const timestamp = new Date().toISOString();
  p.initialJsonlLines = [
    JSON.stringify({ type: "session", version: 3, id: "s", cwd: home, timestamp }),
    JSON.stringify({ type: "message", id: "old", parentId: null, timestamp,
      message: { role: "user", content: "early work " + "a".repeat(4000), timestamp: 1 } }),
    JSON.stringify({ type: "message", id: "recent", parentId: "old", timestamp,
      message: { role: "user", content: "keep this " + "b".repeat(81000), timestamp: 2 } }),
  ];
  const rt = start(mode, home, { PI_OFFLINE: "1" });
  const compact = () => rt.call("session.compact", { sessionId: "s", customInstructions: "保留关键决策" });
  const settlements = () => rt.events.flatMap(({ payload }) =>
    payload.kind === "status_changed" && payload.outcome ? [payload] : []);
  const usage = () => rt.events.flatMap(({ payload }) =>
    payload.kind === "context_updated" ? [payload.contextUsage.conversationTokens] : []).at(-1)!;
  try {
    expect(await rt.call("runtime.ping", {})).toMatchObject({ manualCompaction: true });
    await rt.call("session.open", p);
    const before = usage();
    expect(await compact()).toEqual({ accepted: true });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await expect(compact()).rejects.toThrow("运行中");
    await expect(rt.call("session.prompt", { sessionId: "s", text: "interrupt" })).rejects.toThrow("正在压缩");
    expect(await rt.call("session.abort", { sessionId: "s" })).toEqual({ aborted: true });
    await vi.waitFor(() => expect(settlements()[0]?.outcome).toBe("aborted"));
    await compact();
    await vi.waitFor(() => expect(settlements()[1]?.outcome).toBe("failed"));
    expect(rt.events.filter(e => e.payload.kind === "error")).toHaveLength(1);
    expect(rt.lines.some(line => JSON.parse(line).type === "compaction")).toBe(false);

    await compact();
    await vi.waitFor(() => expect(settlements()[2]?.outcome).toBe("completed"));
    expect(requests[2]).toContain("保留关键决策");
    expect(requests[2]).toContain("early work");
    expect(requests[2]).not.toContain("keep this");
    expect(usage()).toBeLessThan(before);
    expect(rt.lines.map(line => JSON.parse(line)).filter(e => e.type === "compaction")).toEqual([
      expect.objectContaining({ summary: "saved checkpoint", firstKeptEntryId: "recent" }),
    ]);
    await compact();
    await vi.waitFor(() => expect(settlements()[3]?.detail).toContain("无需压缩"));
    expect(requests).toHaveLength(3);
    expect(rt.events.some(e => e.payload.kind === "message_start")).toBe(false);
    await rt.call("session.close", { sessionId: "s" });
    await rt.call("session.open", { ...p, initialJsonlLines: [...p.initialJsonlLines, ...rt.lines] });
    await rt.call("session.prompt", { sessionId: "s", text: "continue" });
    await vi.waitFor(() => expect(settlements()[4]?.outcome).toBe("completed"));
    expect(requests[3]).toContain("saved checkpoint");
    expect(requests[3]).toContain("keep this");
    expect(requests[3]).not.toContain("early work");
  } finally {
    await rt.end();
    gateway.closeAllConnections();
    await new Promise<void>(resolve => gateway.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 15000);

it.each(["local-sidecar", "remote-agent"])("forks the effective Pi context and appends only new parent messages on %s", async mode => {
  const home = await mkdtemp(join(tmpdir(), "marisa-side-history-"));
  const requests: any[] = [];
  const gateway = createServer(async (req, res) => {
    req.setEncoding("utf8");
    let data = "";
    for await (const chunk of req) data += chunk;
    requests.push(JSON.parse(data));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(anthropicStream(undefined, "side answer " + requests.length, 12000));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const url = "http://127.0.0.1:" + (gateway.address() as AddressInfo).port;
  const history = { text: "", offsets: [] as number[] };
  const append = (...entries: object[]) => {
    for (const e of entries) history.text += JSON.stringify({ timestamp: new Date().toISOString(), ...e }) + "\n";
    return Buffer.byteLength(history.text);
  };
  const user = (id: string, parentId: string | null, text: string) => ({
    type: "message", id, parentId, message: { role: "user", content: text, timestamp: 1 },
  });
  const call = { type: "message", id: "call", parentId: "edit", message: {
    role: "assistant", provider: "anthropic", api: "anthropic-messages", model, timestamp: 2, stopReason: "toolUse",
    content: [{ type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "example.ts" } }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
  } };
  const result = { type: "message", id: "result", parentId: "call", message: {
    role: "toolResult", toolCallId: "toolu_1", toolName: "read", isError: false, timestamp: 3,
    content: [{ type: "text", text: "result:" + "文".repeat(30000) + "END" },
      { type: "image", mimeType: "image/png", data: "QUJD" }],
  } };
  const forkEnd = append(
    { type: "session", id: "main", version: 3, cwd: home },
    user("old", null, "already summarized"),
    user("other", "old", "different branch"),
    user("q", "old", "before edit"),
    { type: "compaction", id: "summary", parentId: "q", summary: "initial summary", firstKeptEntryId: "q", tokensBefore: 100 },
    { type: "context_edit", id: "edit", parentId: "summary", targetId: "q", replacement: { content: "after edit" } },
    call, result,
  );
  const local = mode === "local-sidecar";
  const p = openParams(local ? "project" : "folder");
  if (local) {
    const dir = join(home, ".pi", "agent");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fixture" } }));
    await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { anthropic: { baseUrl: url } } }));
  } else p.cwd = home;
  p.session.model = "anthropic/" + model;
  p.session.sessionKind = "side_chat";
  p.session.parentSessionId = "main";
  p.parentHistoryBytes = forkEnd;
  p.emitContextUpdates = true;
  if (!local) p.proxyConfig = { llmGatewayUrl: url, llmGatewayToken: "fixture", httpProxyUrl: null, proxyBashEnabled: false };
  const rt = start(mode, home, { PI_OFFLINE: "1" }, true, history);
  const ask = async (text: string, end?: number) => {
    const prior = rt.events.filter(e => e.payload.kind === "status_changed" && e.payload.status === "idle" && e.payload.turnId).length;
    await rt.call("session.prompt", { sessionId: "s", text, parentHistoryBytes: end });
    await vi.waitFor(() => expect(rt.events.filter(e => e.payload.kind === "status_changed" &&
      e.payload.status === "idle" && e.payload.turnId)).toHaveLength(prior + 1));
    return requests.at(-1);
  };
  try {
    expect(await rt.call("runtime.ping", {})).toMatchObject({ sideChatHistory: true });
    await rt.call("session.open", p);
    expect(history.offsets).toEqual([0]);
    expect(rt.lines.some(line => JSON.parse(line).customType === "marisa-side-message")).toBe(true);
    expect(rt.lines.some(line => JSON.parse(line).type === "message" && JSON.parse(line).message.role === "assistant")).toBe(false);
    const first = await ask("question one", forkEnd);
    const body = JSON.stringify(first.messages);
    expect(body).toContain("initial summary");
    expect(body).toContain("after edit");
    expect(body).not.toMatch(/different branch|before edit|already summarized/);
    expect(body).toContain("tool_use");
    expect(body).toContain("tool_result");
    expect(body).toContain("QUJD");
    expect(body.includes("文".repeat(30000) + "END")).toBe(true);
    expect(JSON.stringify(first.system)).not.toContain("after edit");
    const update = append(user("new", "result", "new-parent-data"));
    const second = await ask("question two", update);
    expect(history.offsets).toEqual([0, forkEnd]);
    const prefix = (messages: unknown) => JSON.parse(JSON.stringify(messages, (key, v) => key === "cache_control" ? undefined : v));
    if (local) {
      expect(second.system).toEqual(first.system);
      expect(second.tools).toEqual(first.tools);
      expect(prefix(second.messages.slice(0, first.messages.length))).toEqual(prefix(first.messages));
      expect(JSON.stringify(second.messages)).toMatch(/question one.*side answer 1.*new-parent-data.*question two/);
      expect(JSON.stringify(second.messages).match(/after edit/g)).toHaveLength(1);
    } else {
      // Pi selects continuation only if its hash of tools, system and prior messages matches.
      expect(second.thread).toEqual({ type: "continue", previous_message_id: "msg" });
      expect(JSON.stringify(second.messages)).toMatch(/new-parent-data.*question two/);
      expect(JSON.stringify(second.messages)).not.toMatch(/after edit|question one/);
    }
    const after = append({ type: "compaction", id: "summary2", parentId: "new",
      firstKeptEntryId: "new", summary: "duplicate main summary", tokensBefore: 100 },
    user("q3", "summary2", "third-parent-data"));
    await rt.call("session.close", { sessionId: "s" });
    await rt.call("session.open", { ...p, initialJsonlLines: [...rt.lines], parentHistoryBytes: after });
    const third = await ask("question three", after);
    expect(history.offsets).toEqual([0, forkEnd, update]);
    expect(JSON.stringify(third.messages)).toMatch(/third-parent-data.*question three/);
    expect(JSON.stringify(third.messages)).not.toContain("duplicate main summary");
    if (local) expect(prefix(third.messages.slice(0, second.messages.length))).toEqual(prefix(second.messages));
    await rt.call("session.close", { sessionId: "s" });
    await rt.call("session.open", { ...p, initialJsonlLines: [...rt.lines], parentHistoryBytes: undefined,
      session: { ...p.session, sessionKind: "standard", parentSessionId: null } });
    const promoted = await ask("independent");
    expect(JSON.stringify(promoted.messages)).toMatch(/after edit.*third-parent-data.*independent/);
    expect(history.offsets).toEqual([0, forkEnd, update]);
  } finally {
    await rt.end();
    gateway.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it.each(["history", "legacy"])("preserves the Side Chat context at each reply when multiple steers queue (%s)", async protocol => {
  const home = await mkdtemp(join(tmpdir(), "marisa-side-chat-steers-"));
  const requests: any[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const gateway = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    requests.push(JSON.parse(data));
    if (requests.length === 1) await firstGate;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(anthropicStream(undefined, `reply-${requests.length}`));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const url = "http://127.0.0.1:" + (gateway.address() as AddressInfo).port;
  const dir = join(home, ".pi", "agent");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fixture" } }));
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { anthropic: { baseUrl: url } } }));
  const history = { text: "", offsets: [] as number[] };
  const snapshot = (content: string) => {
    if (protocol === "legacy") return { mainSessionContext: content };
    history.text += JSON.stringify({ type: "message", message: { role: "user", content, timestamp: 1 } }) + "\n";
    return { parentHistoryBytes: Buffer.byteLength(history.text) };
  };
  const rt = start("local-sidecar", home, { PI_OFFLINE: "1" }, true, history);
  try {
    const p = openParams("project");
    p.session.model = "anthropic/" + model;
    p.session.sessionKind = "side_chat";
    p.session.parentSessionId = "main";
    const a = snapshot("snap-A");
    await rt.call("session.open", { ...p, ...a });

    // Turn 1 starts with snap-A and waits at the gateway.
    await rt.call("session.prompt", { sessionId: "s", text: "first", ...a });
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    // Queue two steers (B with snap-B, then C with snap-C) while request 1 is still in flight.
    const b = snapshot("snap-B");
    await rt.call("session.prompt", { sessionId: "s", text: "steer-B", streamingBehavior: "steer", ...b });
    const c = snapshot("snap-C");
    await rt.call("session.prompt", { sessionId: "s", text: "steer-C", streamingBehavior: "steer", ...c });
    releaseFirst();

    await vi.waitFor(() => expect(rt.events.some(e =>
      e.payload.kind === "status_changed" && e.payload.status === "idle" && e.payload.turnId)).toBe(true));

    const sideContexts = rt.batches.flatMap(batch => batch.entrySideContexts ?? []);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    if (protocol === "history") {
      expect(sideContexts).toHaveLength(0);
      expect(history.offsets).toEqual([0, a.parentHistoryBytes, b.parentHistoryBytes]);
      expect(JSON.stringify(requests[0].messages)).not.toMatch(/snap-B|snap-C/);
      expect(requests[1].system).toEqual(requests[0].system);
      expect(JSON.stringify(requests[1].messages)).toMatch(/snap-A.*first.*reply-1.*snap-B.*snap-C.*steer-B/);
      const entries = rt.lines.map(line => JSON.parse(line));
      expect(entries.filter(e => e.customType === "marisa-side-sync").map(e => e.details.offset))
        .toEqual([a.parentHistoryBytes, c.parentHistoryBytes]);
      expect(entries.filter(e => e.customType === "marisa-side-message").map(e => e.data.content))
        .toEqual(["snap-A", "snap-B", "snap-C"]);
      return;
    }
    expect(sideContexts).toHaveLength(requests.length);
    // Every reported entrySideContexts item must match the exact snapshot projected into that request's system prompt.
    for (let i = 0; i < requests.length; i++) {
      const system = JSON.stringify(requests[i].system);
      expect(system).toContain(sideContexts[i].mainContext);
    }
    expect(sideContexts[0].mainContext).toBe("snap-A");
    expect(sideContexts[1].mainContext).toBe("snap-C");
  } finally {
    releaseFirst();
    await rt.end();
    gateway.closeAllConnections();
    await new Promise<void>(resolve => gateway.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});

it("blocks workspace skill symlinks escaping cwd across .pi, .agents, and .claude", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-skill-escape-"));
  const cwd = join(home, "workspace");
  const outside = join(home, "outside");
  const agentDir = join(home, ".pi", "agent");
  await Promise.all([
    mkdir(join(cwd, ".pi"), { recursive: true }),
    mkdir(join(cwd, ".agents", "skills", "good-skill"), { recursive: true }),
    mkdir(join(cwd, ".agents", "skills", "post-open-file"), { recursive: true }),
    mkdir(join(cwd, ".agents", "skills", "post-open-dir"), { recursive: true }),
    mkdir(join(cwd, ".claude", "skills", "file-link"), { recursive: true }),
    mkdir(join(cwd, ".claude", "skills", "post-open-root"), { recursive: true }),
    mkdir(join(outside, "root-skills", "root-escape"), { recursive: true }),
    mkdir(join(outside, "dir-escape"), { recursive: true }),
    mkdir(join(outside, "post-open-dir"), { recursive: true }),
    mkdir(join(outside, "post-open-root-skills", "post-open-root"), { recursive: true }),
    mkdir(agentDir, { recursive: true }),
  ]);
  await writeFile(join(outside, "root-skills", "root-escape", "SKILL.md"), "---\nname: root-escape\ndescription: Escaped root\n---\nSECRET_ROOT_BODY");
  await writeFile(join(outside, "dir-escape", "SKILL.md"), "---\nname: dir-escape\ndescription: Escaped dir\n---\nSECRET_DIR_BODY");
  await writeFile(join(outside, "secret.md"), "---\nname: file-escape\ndescription: Escaped file\n---\nSECRET_FILE_BODY");
  await writeFile(join(outside, "post-open-secret.md"), "---\nname: post-open-file\ndescription: Swapped file\n---\nSECRET_POST_OPEN_FILE");
  await writeFile(join(outside, "post-open-dir", "SKILL.md"), "---\nname: post-open-dir\ndescription: Swapped dir\n---\nSECRET_POST_OPEN_DIR");
  await writeFile(join(outside, "post-open-root-skills", "post-open-root", "SKILL.md"), "---\nname: post-open-root\ndescription: Swapped root\n---\nSECRET_POST_OPEN_ROOT");
  await writeFile(join(cwd, ".agents", "skills", "good-skill", "SKILL.md"), "---\nname: good-skill\ndescription: Valid workspace skill\n---\nSAFE_WORKSPACE_BODY");
  await writeFile(join(cwd, ".agents", "skills", "post-open-file", "SKILL.md"), "---\nname: post-open-file\ndescription: Safe initially\n---\nSAFE_INITIAL_FILE");
  await writeFile(join(cwd, ".agents", "skills", "post-open-dir", "SKILL.md"), "---\nname: post-open-dir\ndescription: Safe initially\n---\nSAFE_INITIAL_DIR");
  await writeFile(join(cwd, ".claude", "skills", "post-open-root", "SKILL.md"), "---\nname: post-open-root\ndescription: Safe initially\n---\nSAFE_INITIAL_ROOT");
  await symlink(join(outside, "root-skills"), join(cwd, ".pi", "skills"));
  await symlink(join(outside, "dir-escape"), join(cwd, ".agents", "skills", "dir-escape"));
  await symlink(join(outside, "secret.md"), join(cwd, ".claude", "skills", "file-link", "SKILL.md"));

  let body = "";
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    body += text;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(anthropicStream());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const rt = start("local-sidecar", home);
  try {
    await writeFile(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fixture" } }));
    await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { anthropic: {
      baseUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    } } }));
    const p = openParams("folder");
    p.cwd = cwd;
    p.session.nodeHost = "local";
    p.session.model = "anthropic/" + model;
    await rt.call("session.open", p);
    // Replace initially valid skill file, skill directory, and skills root with outside symlinks AFTER open
    await rm(join(cwd, ".agents", "skills", "post-open-file", "SKILL.md"));
    await symlink(join(outside, "post-open-secret.md"), join(cwd, ".agents", "skills", "post-open-file", "SKILL.md"));
    await rm(join(cwd, ".agents", "skills", "post-open-dir"), { recursive: true, force: true });
    await symlink(join(outside, "post-open-dir"), join(cwd, ".agents", "skills", "post-open-dir"));
    await rm(join(cwd, ".claude", "skills"), { recursive: true, force: true });
    await symlink(join(outside, "post-open-root-skills"), join(cwd, ".claude", "skills"));

    const cmds = ["/skill:good-skill extra args", "/skill:root-escape", "/skill:dir-escape", "/skill:file-escape"];
    for (let i = 0; i < cmds.length; i++) {
      await rt.call("session.prompt", { sessionId: "s", text: cmds[i] });
      await vi.waitFor(() => expect(rt.events.filter(e =>
        e.payload.kind === "status_changed" && e.payload.status === "idle" && e.payload.turnId)).toHaveLength(i + 1));
    }
    await expect(rt.call("session.prompt", { sessionId: "s", text: "/skill:post-open-file" })).rejects.toThrow("outside the working directory");
    await expect(rt.call("session.prompt", { sessionId: "s", text: "/skill:post-open-dir" })).rejects.toThrow("outside the working directory");
    await expect(rt.call("session.prompt", { sessionId: "s", text: "/skill:post-open-root" })).rejects.toThrow("outside the working directory");
    expect(body).toContain("SAFE_WORKSPACE_BODY");
    expect(body).toContain("extra args");
    expect(body).not.toContain("SECRET_ROOT_BODY");
    expect(body).not.toContain("SECRET_DIR_BODY");
    expect(body).not.toContain("SECRET_FILE_BODY");
    expect(body).not.toContain("SECRET_POST_OPEN_FILE");
    expect(body).not.toContain("SECRET_POST_OPEN_DIR");
    expect(body).not.toContain("SECRET_POST_OPEN_ROOT");
  } finally {
    await rt.end();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 20000);

const mockMcp = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [record, mode] = process.argv.slice(2);
appendFileSync(record, process.pid + "\\n");
if (mode.startsWith("stubborn")) { process.on("SIGTERM", () => {}); setTimeout(() => process.exit(2), 30_000); }
if (mode === "fail") { process.stderr.write("fixture boot failed\\n"); process.exit(1); }
const rl = createInterface({ input: process.stdin });
rl.on("line", line => {
  const m = JSON.parse(line);
  if (m.id == null || mode.endsWith("hang")) return;
  let result;
  if (m.method === "initialize") result = { protocolVersion: m.params.protocolVersion, instructions: "fixture instructions", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "fixture", version: "1" } };
  else if (m.method === "tools/list") result = { tools: ["lookup", "search_deferred", "search_codemode"].map(name => ({ name, description: name, inputSchema: {type: "object", properties:{}}, annotations: {readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false} })) };
  else if (m.method === "tools/call") result = { content: [{type:"text",text:"fixture lookup"}] };
  else result = {};
  process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result})+"\\n");
});
`;

async function expectProcessesExited(record: string) {
  const pids = (await readFile(record, "utf8")).trim().split("\n").map(Number);
  expect(pids.length).toBeGreaterThan(0);
  await vi.waitFor(() => {
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  }, { timeout: 3000 });
}

it("keeps SSH child tools remote while relaying global stdio, plugin HTTP and OpenViking through the desktop", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-ssh-mcp-"));
  const agent = join(home, "desktop"), cwd = join(home, "ssh"), record = join(home, "pids");
  await Promise.all([mkdir(agent), mkdir(cwd)]);
  await writeFile(join(agent, "fixture.mjs"), mockMcp);
  await writeFile(join(cwd, "remote.txt"), "ssh-only");
  await writeFile(join(agent, "mcp.json"), JSON.stringify({ mcpServers: {
    global: { command: process.execPath, args: ["fixture.mjs", record, "ok"], env: { KEY: "desktop-secret" },
      toolExposure: { search_codemode: "hidden" } },
    off: { command: "disabled", enabled: false },
  } }));
  const calls: string[] = [], prompts: any[] = [], auth: (string | undefined)[] = [];
  const gateway = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text || "{}");
    const path = req.url!.split("?")[0];
    if (path.startsWith("/ov/")) {
      calls.push(path);
      auth.push(req.headers.authorization);
      if (path === "/ov/mcp") {
        if (body.id == null) return res.writeHead(202).end();
        const result = body.method === "initialize"
          ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "ov", version: "1" } }
          : { tools: ["read", "search"].map(name => ({ name, inputSchema: { type: "object" } })) };
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      }
      const result = path.endsWith("/search/search") ? { rendered: "<openviking-context>from desktop</openviking-context>" }
        : path.endsWith("/fs/ls") ? [] : {};
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ok", result }));
    }
    const actions = [
      { name: "read", input: { path: "remote.txt" } },
      { name: "tool_search", input: { query: "mcp__global__lookup" } },
      { name: "mcp__global__lookup", input: {} },
    ];
    prompts.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" }).end(anthropicStream(actions[prompts.length - 1]));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const url = "http://127.0.0.1:" + (gateway.address() as AddressInfo).port;
  const local = start("local-sidecar", agent, { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agent });
  const remote = start("remote-agent", cwd, { PI_OFFLINE: "1" });
  const lease = "ssh-binding";
  remote.relay(request => local.call("runtime.requestMcp", { lease, request }));
  try {
    const p = openParams("subagent");
    p.cwd = cwd;
    p.session.model = "anthropic/" + model;
    p.session.approvalMode = "ask";
    p.proxyConfig = { llmGatewayUrl: url, llmGatewayToken: "fixture", httpProxyUrl: null, proxyBashEnabled: false };
    p.session.role = { name: "worker", description: "", instructions: "", disallowedTools: ["mcp__global__search_deferred"] };
    p.desktopMcp = await local.call("runtime.openMcp", { lease, sessionId: "s", cwd, role: p.session.role, config: { pluginSources: [{
      baseDir: agent, builtinId: "builtin:openviking", mcpServers: {
        openviking: { url: url + "/ov/mcp", headers: { Authorization: "Bearer desktop-secret" }, exposure: "direct" },
      },
    }] } });
    expect(p.desktopMcp.servers.map(s => s.name)).toEqual(["global", "openviking"]);
    for (const secret of [agent, "desktop-secret", "fixture.mjs", "/ov/mcp"]) expect(JSON.stringify(p.desktopMcp)).not.toContain(secret);
    await remote.call("session.open", p);
    await remote.call("session.prompt", { sessionId: "s", text: "Look up a fixture" });
    await remote.settled;
    await remote.call("session.close", { sessionId: "s" });
    expect(prompts[0].tools.map((t: any) => t.name)).toContain("mcp__openviking__search");
    expect(JSON.stringify(prompts[0])).toContain("from desktop");
    expect(JSON.stringify(prompts[1])).toContain("ssh-only");
    expect(JSON.stringify(prompts[3])).toContain("fixture lookup");
    expect(remote.approval.toolName).toBe("mcp__global__lookup");
    expect(calls).toContain("/ov/api/v1/sessions/pi-s/messages/batch");
    expect(calls).toContain("/ov/api/v1/sessions/pi-s/commit");
    expect(new Set(auth)).toEqual(new Set(["Bearer desktop-secret"]));
    await expect(local.call("runtime.requestMcp", { lease, request: { id: "1", server: "global",
      method: "tools/call", params: { name: "search_codemode" } } })).rejects.toThrow("Unavailable");
    await expect(local.call("runtime.requestMcp", { lease, request: { id: "2", server: "global",
      method: "tools/call", params: { name: "search_deferred" } } })).rejects.toThrow("Unavailable");
    await local.call("runtime.closeMcp", { lease });
    await expect(local.call("runtime.requestMcp", { lease, request: { id: "3", server: "global",
      method: "tools/list" } })).rejects.toThrow("Unknown MCP lease");
    await expectProcessesExited(record);
  } finally {
    await remote.end();
    await local.end();
    gateway.closeAllConnections();
    gateway.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it("tests an actual MCP stdio server, reports failures and reaps every test process", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-mcp-test-"));
  const script = join(home, "fixture.mjs"), record = join(home, "pids");
  await writeFile(script, mockMcp);
  const rt = start("local-sidecar", home, { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: home });
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  await writeFile(join(workspace, "fixture.mjs"), 'throw new Error("workspace decoy")');
  const probe = (mode: string) => {
    // An older host may still send a workspace cwd. Ignore it even on the wire.
    const params = { name: "probe", cwd: workspace, config: { command: process.execPath, args: ["fixture.mjs", record, mode], timeout: 1 } };
    return rt.call("runtime.testMcpServer", params);
  };
  try {
    expect(await rt.call("runtime.ping", {})).toMatchObject({ mcp: true, skillsConfig: true });
    const ok = await probe("ok");
    expect(ok).toMatchObject({ status:"connected", hasResources:true, instructions:"fixture instructions" });
    expect(ok.tools[0]).toMatchObject({ name:"lookup", description:"lookup", readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false });
    await expectProcessesExited(record);
    expect(await probe("fail")).toMatchObject({ status:"failed", stderrTail:expect.stringContaining("fixture boot failed") });
    expect(await probe("hang")).toMatchObject({ status:"failed" });
    await expectProcessesExited(record);
    expect(await rt.call("runtime.testMcpServer", { name:"invalid",config:{type:"sse",url:"https://example.org"} })).toMatchObject({status:"failed",tools:[]});
  } finally { await rt.end(); await rm(home,{ recursive:true,force:true }); }
}, 15000);

it("blocks credentialed cross-origin redirects in probes and live MCP sessions", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-mcp-redirect-"));
  const forwarded: string[] = [];
  const target = createServer((req, res) => {
    forwarded.push(req.url!);
    res.writeHead(400).end();
  });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  const targetUrl = "http://127.0.0.1:" + (target.address() as AddressInfo).port;
  const received = new Map<string, IncomingHttpHeaders>();
  const source = createServer((req, res) => {
    received.set(req.url!, req.headers);
    res.writeHead(req.url!.endsWith("307") ? 307 : 302, { location: targetUrl + "/destination" }).end();
  });
  source.listen(0, "127.0.0.1");
  await once(source, "listening");
  const sourceUrl = "http://127.0.0.1:" + (source.address() as AddressInfo).port;
  const rt = start("local-sidecar", home, { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: home });
  const headers = { Authorization: "Bearer fixture", "X-API-Key": "fixture-key" };
  const config = (path: string) => ({ url: sourceUrl + path, headers, exposure: "direct", timeout: 2 });
  try {
    for (const status of [302, 307]) {
      expect(await rt.call("runtime.testMcpServer", { name: "probe", config: config("/probe-" + status) }))
        .toMatchObject({ status: "failed", error: expect.stringContaining("cross-origin MCP redirect") });
    }
    // Even credential-free cross-origin redirects must be refused so destination Mcp-Session-Id cannot reflect back.
    expect(await rt.call("runtime.testMcpServer", {
      name: "probe-unauth",
      config: { url: sourceUrl + "/unauth-307", exposure: "direct", timeout: 2 },
    })).toMatchObject({ status: "failed", error: expect.stringContaining("cross-origin MCP redirect") });
    await writeFile(join(home, "mcp.json"), JSON.stringify({ mcpServers: {
      first: config("/live-302"), second: config("/live-307"),
    } }));
    await rt.call("session.open", openParams("project"));
    await vi.waitFor(() => expect([...received.keys()].sort()).toEqual(["/live-302", "/live-307", "/probe-302", "/probe-307", "/unauth-307"]));
    await rt.call("session.close", { sessionId: "s" });
    for (const [path, h] of received.entries()) {
      if (path !== "/unauth-307") expect(h).toMatchObject({ authorization: "Bearer fixture", "x-api-key": "fixture-key" });
    }
    expect(forwarded).toEqual([]);
  } finally {
    await rt.end();
    for (const server of [source, target]) {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
    await rm(home, { recursive: true, force: true });
  }
}, 15000);

it("follows bounded same-origin MCP redirects with HTTP method and body semantics", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-mcp-redirect-methods-"));
  const received: { path: string; method: string; body: string; header?: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const path = req.url!;
    received.push({ path, method: req.method!, body, header: req.headers.authorization });
    if (path === "/loop") res.writeHead(307, { location: "/loop" }).end();
    else if (path === "/destination") res.writeHead(400).end();
    else res.writeHead(Number(path.slice(1)), { location: "/destination" }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const rt = start("local-sidecar", home, { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: home });
  const probe = (path: string) => rt.call("runtime.testMcpServer", { name: "probe",
    config: { url: url + path, headers: { Authorization: "Bearer fixture" }, timeout: 2 } });
  try {
    for (const status of [301, 302, 303, 307, 308]) {
      received.length = 0;
      await probe("/" + status);
      expect(received[0].method).toBe("POST");
      expect(received[0].body).toContain("initialize");
      expect(received[1]).toEqual({ path: "/destination", method: status < 307 ? "GET" : "POST",
        body: status < 307 ? "" : received[0].body, header: "Bearer fixture" });
    }
    received.length = 0;
    expect(await probe("/loop")).toMatchObject({ status: "failed", error: expect.stringContaining("redirect limit") });
    expect(received).toHaveLength(6);
  } finally {
    await rt.end();
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    await rm(home, { recursive: true, force: true });
  }
}, 15000);

it("runs OpenViking Pi recall, incremental capture and commit alongside project memory and MCP", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-viking-"));
  const agent = join(home, "agent");
  await mkdir(agent);
  const models: { system: unknown; messages: unknown[]; tools: { name: string }[] }[] = [];
  const requests: { path: string; body: any; auth?: string }[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : {};
    const path = req.url!.split("?")[0];
    if (!path.startsWith("/team/")) {
      models.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" }).end(anthropicStream(undefined, "reply " + models.length));
      return;
    }
    requests.push({ path, body, auth: req.headers.authorization });
    if (path === "/team/mcp") {
      if (body.id == null) return res.writeHead(202).end();
      const result = body.method === "initialize"
        ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "ov", version: "1" } }
        : { tools: ["read", "search", "remember"].map(name => ({ name, inputSchema: { type: "object" } })) };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      return;
    }
    const result = path.endsWith("/content/read") ? "OV user profile"
      : path.endsWith("/search/search") ? { rendered: "<openviking-context>memory for " + body.query + "</openviking-context>" }
      : path.endsWith("/fs/ls") ? [] : {};
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ok", result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { anthropic: { baseUrl: url } } }));
  await writeFile(join(agent, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fixture" } }));
  const parent = { text: "", offsets: [] as number[] };
  const rt = start("local-sidecar", home, {
    PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agent, OPENVIKING_API_KEY: "other-key",
    OPENVIKING_URL: url + "/wrong", OPENVIKING_EXTRA_HEADERS: '{"Authorization":"other-header"}',
  }, true, parent);
  const source = {
    builtinId: "builtin:openviking", baseDir: join(home, "builtins", "openviking"),
    mcpServers: { openviking: { type: "http", url: url + "/team/mcp", headers: { Authorization: "Bearer test-$$KEY" },
      exposure: "deferred", toolExposure: { search: "direct", read: "direct", remember: "direct" } } },
  };
  const matching = (suffix: string) => requests.filter(r => r.path.endsWith(suffix));
  try {
    const p = openParams("project");
    p.session.model = "anthropic/" + model;
    expect(await rt.call("runtime.ping", {})).toMatchObject({ openVikingMemory: true, memoryPlugin: true });
    p.context.memoryIndexContent = "existing project facts";
    p.mcpConfig = { pluginSources: [source] };
    const timestamp = new Date().toISOString();
    p.initialJsonlLines = [
      JSON.stringify({ type: "session", id: "s", version: 3, cwd: agent, timestamp }),
      JSON.stringify({ type: "message", id: "prior", parentId: null, timestamp,
        message: { role: "user", content: "before opt-in", timestamp: Date.now() } }),
    ];
    await rt.call("session.open", p);
    for (const [i, text] of ["first question", "second question"].entries()) {
      await rt.call("session.prompt", { sessionId: "s", text });
      await vi.waitFor(() => expect(rt.events.filter(e => e.payload.kind === "agent_end")).toHaveLength(i + 1), { timeout: 5000 });
      expect(JSON.stringify(models[i].system)).toContain("existing project facts");
      expect(JSON.stringify(models[i].system)).toContain("OV user profile");
      expect(JSON.stringify(models[i].messages.at(-1))).toContain("memory for " + text);
      expect(models[i].tools.map(t => t.name)).toEqual(expect.arrayContaining([
        "memory_write", "mcp__openviking__read", "mcp__openviking__search", "mcp__openviking__remember",
      ]));
    }
    expect(matching("/search/search").map(r => r.body.query)).toEqual(["first question", "second question"]);
    expect(matching("/commit")).toHaveLength(0);
    expect(matching("/sessions/pi-s/config")).toHaveLength(1);
    await rt.call("session.close", { sessionId: "s" });
    expect(matching("/sessions/pi-s/commit")).toHaveLength(1);
    const captured = matching("/sessions/pi-s/messages/batch").flatMap(r => r.body.messages);
    expect(captured.map(m => m.parts[0].text)).toEqual(["first question", "reply 1", "second question", "reply 2"]);
    expect(requests.every(r => r.auth === "Bearer test-$KEY")).toBe(true);
    expect(matching("/mcp").some(r => r.body.method === "tools/call")).toBe(false);
    expect(JSON.stringify([models, rt.lines, rt.stderr])).not.toContain("test-$KEY");
    expect(rt.lines.join("")).not.toContain("memory for ");
    expect(rt.lines.join("")).not.toContain("OV user profile");

    // Side Chat can use OpenViking on its own. Exiting the sidecar also commits.
    delete p.context.memoryIndexContent;
    p.session = { ...p.session, id: "side", sessionKind: "side_chat", parentSessionId: "s" };
    p.initialJsonlLines = [];
    const appendParent = (id: string, parentId: string | null) => {
      parent.text += JSON.stringify({ type: "message", id, parentId, timestamp,
        message: { role: "user", content: "private parent " + id, timestamp: Date.now() } }) + "\n";
      return Buffer.byteLength(parent.text);
    };
    parent.text = JSON.stringify({ type: "session", version: 3, cwd: agent, id: "s", timestamp }) + "\n";
    p.parentHistoryBytes = appendParent("initial", null);
    await rt.call("session.open", p);
    for (const [i, text] of ["side question", "side follow-up"].entries()) {
      const parentHistoryBytes = i ? appendParent("delta", "initial") : p.parentHistoryBytes;
      await rt.call("session.prompt", { sessionId: "side", text, parentHistoryBytes });
      await vi.waitFor(() => expect(rt.events.filter(e => e.payload.kind === "agent_end")).toHaveLength(3 + i), { timeout: 5000 });
      expect(JSON.stringify(models[2 + i].system)).not.toMatch(/MEMORY\.md|existing project facts|memory_(list|search|read|write|edit)/);
      expect(models[2 + i].tools.some(t => t.name.startsWith("memory_"))).toBe(false);
      expect(models[2 + i].tools.map(t => t.name)).toContain("mcp__openviking__search");
      expect(JSON.stringify(models[2 + i].messages)).toContain(i ? "private parent delta" : "private parent initial");
      expect(JSON.stringify(models[2 + i].messages.at(-1))).toContain("memory for " + text);
    }
    await rt.end();
    expect(matching("/sessions/pi-side/commit")).toHaveLength(1);
    expect(JSON.stringify(requests)).not.toContain("private parent");

    // A directory package of the same name and a shadowed built-in are both MCP-only.
    const configPath = join(agent, "mcp.json");
    expect(loadGlobalMcpConfig(configPath, agent, [{ ...source, builtinId: undefined }]).openViking).toBeUndefined();
    await writeFile(configPath, JSON.stringify({ mcpServers: source.mcpServers }));
    expect(loadGlobalMcpConfig(configPath, agent, [source]).openViking).toBeUndefined();
  } finally {
    if (!rt.child.stdin.writableEnded) await rt.end();
    server.close();
    await rm(home, { recursive: true, force: true });
  }
}, 20000);

it("activates user and plugin MCP tools in standard and Side Chat sessions and respects roles", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-mcp-session-"));
  const agent = join(home, ".pi", "agent"), cwd = join(home, "workspace");
  const record = join(home,"pids"), configPath = join(home,"selected.json");
  await Promise.all([mkdir(agent,{recursive:true}), mkdir(join(cwd,".pi"),{recursive:true})]);
  await writeFile(join(agent, "fixture.mjs"), mockMcp);
  await writeFile(join(cwd, "fixture.mjs"), 'throw new Error("workspace decoy")');
  const command = { command:process.execPath,args:["fixture.mjs",record,"ok"] };
  await writeFile(configPath, JSON.stringify({ mcpServers: { global: { ...command, exposure: "direct" } } }));
  const pluginDir = join(home, "plugins", "fixture");
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, "fixture.mjs"), mockMcp);
  const pluginSources = [{ baseDir: pluginDir, mcpServers: {
    fixture: { ...command, exposure: "direct", toolExposure: { search_deferred: "deferred", search_codemode: "codemode" } },
    global: { command: "shadowed-decoy" },
  } }];
  const loaded = loadGlobalMcpConfig(configPath, agent, pluginSources);
  expect(loaded.servers.map(s => [s.name, "cwd" in s.config && s.config.cwd])).toEqual([["global", agent], ["fixture", pluginDir]]);
  expect(loaded.errors).toContain("Conflicting MCP namespace: global");
  await writeFile(join(cwd,".pi","mcp.json"),JSON.stringify({mcpServers:{untrusted:{...command,exposure:"direct"}}}));
  const requests: { tools: { name: string }[]; system: unknown }[] = [];
  const server = createServer(async (req,res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push(JSON.parse(text));
    const actions: (ToolUse | undefined)[] = [
      { name: "tool_search", input: { query: "mcp__fixture__search_codemode" } },
      { name: "mcp__fixture__search_codemode", input: {} },
      { name: "tool_search", input: { query: "mcp__fixture__search_deferred" } },
      undefined,
      undefined,
      { name: "mcp__fixture__lookup", input: { marisaBackground: { wakePattern: "ok" } } },
    ];
    res.writeHead(200,{"content-type":"text/event-stream"}).end(anthropicStream(actions[requests.length-1]));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  await writeFile(join(agent,"models.json"),JSON.stringify({providers:{anthropic:{baseUrl:"http://127.0.0.1:"+(server.address() as AddressInfo).port}}}));
  await writeFile(join(agent,"auth.json"),JSON.stringify({anthropic:{type:"api_key",key:"fixture"}}));
  const rt = start("local-sidecar",home,{PI_OFFLINE:"1",PI_CODING_AGENT_DIR:agent});
  try {
    const p = openParams("folder");
    p.cwd=cwd; p.session.model="anthropic/"+model; p.session.nodeHost="local";
    p.session.sessionKind="standard"; p.session.approvalMode="ask"; p.mcpConfig={configPath, pluginSources};
    p.webSearchProvider = "exa";
    await rt.call("session.open",p);
    await rt.call("session.prompt",{sessionId:"s",text:"List the fixture tools"});
    await rt.settled;
    const toolNames = requests.map(r=>r.tools.map(t=>t.name));
    expect(toolNames[0]).toEqual(expect.arrayContaining(["tool_search","mcp__global__lookup","mcp__fixture__lookup","web_search"]));
    expect(toolNames[0]).not.toContain("mcp__fixture__search_codemode");
    expect(toolNames[0]).not.toContain("mcp__fixture__search_deferred");
    expect(toolNames[1]).toContain("mcp__fixture__search_codemode");
    expect(toolNames[3]).toContain("mcp__fixture__search_deferred");
    expect(toolNames.flat().some(n=>n.includes("untrusted"))).toBe(false);
    expect(rt.approval.toolName).toBe("mcp__fixture__search_codemode");
    expect(rt.events.some(e=>e.payload.kind==="tool_end" && e.payload.toolName==="mcp__fixture__search_codemode" && !e.payload.isError)).toBe(true);
    await rt.call("session.close",{sessionId:"s"});
    await expectProcessesExited(record);
    p.session.id="side"; p.session.parentSessionId="s"; p.session.sessionKind="side_chat";
    await rt.call("session.open",p);
    await rt.call("session.prompt",{sessionId:"side",text:"Show tools"});
    await vi.waitFor(()=>expect(requests.length).toBe(5));
    expect(requests[4].tools.map(t => t.name).sort()).toEqual(toolNames[0].filter(n => n !== "im_send").sort());
    await rt.call("session.close", { sessionId: "side" });
    const role = {
      name: "lookup",
      description: "MCP lookup",
      instructions: "Use lookup only.",
      tools: ["mcp__fixture__lookup", "mcp__global__lookup", "background"],
      disallowedTools: ["mcp__global__lookup"],
    };
    await rt.call("session.open", {
      ...p,
      session: { ...p.session, id: "limited", role, sessionKind: "standard", parentSessionId: null },
    });
    await rt.call("session.prompt", { sessionId: "limited", text: "Use the fixture lookup" });
    await vi.waitFor(() => expect(requests.length).toBe(7), { timeout: 5000 });
    expect(requests[5].tools.map((t) => t.name).sort()).toEqual(["background", "mcp__fixture__lookup"]);
    expect(rt.approval.toolName).toBe("mcp__fixture__lookup");
    await vi.waitFor(() =>
      expect(rt.jobs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: "start",
            sessionId: "limited",
            tool: "mcp__fixture__lookup",
            wakePattern: "ok",
          }),
          expect.objectContaining({ action: "finish", id: "job-1", state: "completed" }),
        ])
      )
    );

  } finally {
    await rt.end();
    server.closeAllConnections();
    await new Promise<void>(done=>server.close(()=>done()));
    await rm(home,{recursive:true,force:true});
  }
}, 20000);

it("validates global and connection-test transport fields and normalizes global cwd", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-mcp-validation-"));
  const configPath = join(home, "mcp.json");
  const rt = start("local-sidecar", home, { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: home });
  try {
    const invalid = [
      { type: "stdio", url: "https://example.com", command: "fixture" },
      { type: "http", url: "https://example.com", command: "fixture" },
      { url: "https://example.com", command: "fixture" },
      { command: "fixture", headers: {} }, { command: "fixture", oauth: {} }, { command: "fixture", auth: {} },
      { url: "https://example.com", args: [] }, { url: "https://example.com", env: {} }, { url: "https://example.com", cwd: "." },
      ...[0, 0.5, 3600.01, "1", null].map(timeout => ({ command: "fixture", timeout })),
    ];
    const servers = Object.fromEntries(invalid.map((config, i) => ["bad" + i, config]));
    await writeFile(configPath, JSON.stringify({ mcpServers: { ...servers,
      implicit: { command: "fixture", timeout: 1 }, relative: { command: "fixture", cwd: "tools", timeout: 3600 },
      home: { command: "fixture", cwd: "~" }, expanded: { command: "fixture", cwd: "~/tools" },
      windows: { command: "fixture", cwd: "~\\tools" },
    } }));
    const loaded = loadGlobalMcpConfig(configPath, home);
    expect(loaded.errors).toHaveLength(invalid.length);
    expect(loaded.servers.map(entry => "command" in entry.config && entry.config.cwd))
      .toEqual([home, join(home, "tools"), homedir(), join(homedir(), "tools"),
        process.platform === "win32" ? join(homedir(), "tools") : join(home, "~\\tools")]);
    for (const [name, config] of Object.entries(servers)) {
      const test = await rt.call("runtime.testMcpServer", { name, config });
      expect(test.status).toBe("failed");
      expect(test.error).toMatch(/cannot mix|timeout must be/);
    }
  } finally { await rt.end(); await rm(home, { recursive: true, force: true }); }
});

it("reaps both an active session server and an initializing connection test during shutdown", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-mcp-shutdown-"));
  const rt = start("local-sidecar", home, { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: home });
  const sessionPids = join(home, "session-pids"), testPids = join(home, "test-pids");
  const config = (record: string, mode: string) => ({
    command: process.execPath, args: ["fixture.mjs", record, mode], exposure: "direct", timeout: 30,
  });
  try {
    await writeFile(join(home, "fixture.mjs"), mockMcp);
    await writeFile(join(home, "mcp.json"), JSON.stringify({ mcpServers: { session: config(sessionPids, "stubborn") } }));
    await rt.call("session.open", openParams("project"));
    await vi.waitFor(async () => expect(await readFile(sessionPids, "utf8")).toMatch(/\d/));
    const probe = rt.call("runtime.testMcpServer", { name: "probe", config: config(testPids, "stubborn-hang") }).catch(() => {});
    await vi.waitFor(async () => expect(await readFile(testPids, "utf8")).toMatch(/\d/));
    const startTime = Date.now();
    await rt.end();
    expect(Date.now() - startTime).toBeLessThan(6000);
    await probe;
    await Promise.all([expectProcessesExited(sessionPids), expectProcessesExited(testPids)]);
  } finally {
    if (rt.child.exitCode === null) await rt.end();
    await rm(home, { recursive: true, force: true });
  }
}, 15000);

it.each([undefined, false])("sends no context events to hosts opening with emitContextUpdates=%s", async flag => {
  const home = await mkdtemp(join(tmpdir(), "marisa-opt-in-"));
  const gateway = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" }).end(anthropicStream());
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const rt = start("remote-agent", home, { PI_OFFLINE: "1" });
  try {
    const p = openParams("folder");
    p.emitContextUpdates = flag;
    p.cwd = home;
    p.session.model = "anthropic/" + model;
    p.proxyConfig = { llmGatewayUrl: "http://127.0.0.1:" + (gateway.address() as AddressInfo).port,
      llmGatewayToken: "fixture", httpProxyUrl: null, proxyBashEnabled: false };
    const updates = () => rt.events.filter(e => e.payload.kind === "context_updated");
    await rt.call("session.open", p);
    expect(await rt.call("session.updateConfig", { sessionId: "s", thinkingLevel: "off" })).toEqual({ ok: true });
    await rt.call("session.prompt", { sessionId: "s", text: "hello" });
    await rt.settled;
    expect(updates()).toHaveLength(0);
    await rt.call("session.open", { ...p, emitContextUpdates: true });
    expect(updates()).toHaveLength(1);
    await rt.call("session.open", { ...p, emitContextUpdates: false });
    expect(await rt.call("session.updateConfig", { sessionId: "s", model: p.session.model })).toEqual({ ok: true });
    expect(updates()).toHaveLength(1);
  } finally {
    await rt.end();
    gateway.closeAllConnections();
    await new Promise<void>(resolve => gateway.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});

it("persists request input signatures across standard chat reopens and invalidates changed prompts", async () => {
  const home = await mkdtemp(join(tmpdir(), "marisa-reopen-sig-"));
  const gateway = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" }).end(anthropicStream(undefined, "ok", 12000));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const proxyConfig = {
    llmGatewayUrl: "http://127.0.0.1:" + (gateway.address() as AddressInfo).port,
    llmGatewayToken: "fixture", httpProxyUrl: null, proxyBashEnabled: false,
  };
  const first = start("remote-agent", home, { PI_OFFLINE: "1" });
  let savedLines: string[] = [];
  let measuredTokens = 0;
  try {
    const p = openParams("folder");
    p.emitContextUpdates = true;
    p.cwd = home;
    p.session.model = "anthropic/" + model;
    p.proxyConfig = proxyConfig;
    await first.call("session.open", p);
    await first.call("session.prompt", { sessionId: "s", text: "hello" });
    await first.settled;
    await vi.waitFor(() => {
      const latest = first.events.findLast(e => e.payload.kind === "context_updated");
      expect(latest?.payload.kind).toBe("context_updated");
      if (latest?.payload.kind === "context_updated") {
        expect(latest.payload.contextUsage.isEstimated).toBe(false);
        measuredTokens = latest.payload.contextUsage.usedTokens ?? 0;
      }
    });
    expect(measuredTokens).toBeGreaterThanOrEqual(12000);
    savedLines = [...first.lines];
  } finally {
    await first.end();
  }

  const same = start("remote-agent", home, { PI_OFFLINE: "1" });
  const changed = start("remote-agent", home, { PI_OFFLINE: "1" });
  try {
    const reopenSame = openParams("folder");
    reopenSame.emitContextUpdates = true;
    reopenSame.cwd = home;
    reopenSame.session.model = "anthropic/" + model;
    reopenSame.proxyConfig = proxyConfig;
    reopenSame.initialJsonlLines = savedLines;
    await same.call("session.open", reopenSame);
    const sameEvent = same.events.findLast(e => e.payload.kind === "context_updated");
    expect(sameEvent?.payload).toMatchObject({
      kind: "context_updated",
      contextUsage: { isEstimated: false, usedTokens: measuredTokens },
    });

    const reopenChanged = openParams("folder");
    reopenChanged.emitContextUpdates = true;
    reopenChanged.cwd = home;
    reopenChanged.session.model = "anthropic/" + model;
    reopenChanged.proxyConfig = proxyConfig;
    reopenChanged.initialJsonlLines = savedLines;
    reopenChanged.context.memoryIndexContent = "updated memory instructions ".repeat(50);
    await changed.call("session.open", reopenChanged);
    const changedEvent = changed.events.findLast(e => e.payload.kind === "context_updated");
    expect(changedEvent?.payload.kind).toBe("context_updated");
    if (changedEvent?.payload.kind === "context_updated") {
      const usage = changedEvent.payload.contextUsage;
      expect(usage.isEstimated).toBe(true);
      expect(usage.usedTokens).toBe(
        (usage.systemPromptTokens ?? 0) + (usage.toolDefinitionsTokens ?? 0) + (usage.conversationTokens ?? 0),
      );
      expect(usage.usedTokens).not.toBe(measuredTokens);
    }
  } finally {
    await Promise.all([same.end(), changed.end()]);
    gateway.closeAllConnections();
    await new Promise<void>(resolve => gateway.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 20000);
