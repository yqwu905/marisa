import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type {
  HostCallbackRpcMethods,
  RuntimeRpcMethods,
  SessionStreamEvent,
} from "@marisa/shared";
import { expect, it, vi } from "vitest";
import { openParams } from "./fixtures.js";

const model = "claude-haiku-4-5";

type ToolUse = { name: string; input: Record<string, unknown> };

let toolCallSeq = 0;

function anthropicStream(tool?: ToolUse, text = "Done.") {
  const toolId = `toolu_${++toolCallSeq}`;
  const events: [string, unknown][] = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
    ],
  ];
  if (tool) {
    events.push(
      [
        "content_block_start",
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: toolId, name: tool.name, input: {} },
        },
      ],
      [
        "content_block_delta",
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.input) },
        },
      ],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "message_delta",
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } },
      ],
    );
  } else {
    events.push(
      [
        "content_block_start",
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      ],
      [
        "content_block_delta",
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      ],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "message_delta",
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      ],
    );
  }
  events.push(["message_stop", { type: "message_stop" }]);
  return events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");
}

type CallbackHandler = (
  method: keyof HostCallbackRpcMethods,
  params: any,
) => Promise<unknown> | unknown;

function startRuntime(
  mode: "local-sidecar" | "remote-agent",
  home: string,
  extra: Record<string, string> = {},
  onCallback?: CallbackHandler,
) {
  const bin = process.env.MARISA_TEST_BINARY;
  const child = spawn(
    bin ?? process.execPath,
    [...(bin ? [] : ["--import", "tsx", resolve("src/cli.ts")]), "--mode", mode],
    {
      env: {
        HOME: home,
        PATH: bin ? "/usr/bin:/bin" : process.env.PATH,
        TMPDIR: home,
        ...extra,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", chunk => {
    stderr += chunk.toString();
  });
  const events: SessionStreamEvent[] = [];
  const waiting = new Map<string, { resolve(value: any): void; reject(error: Error): void }>();
  const approvals: any[] = [];
  const send = (frame: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  const frames = createInterface({ input: child.stdout, crlfDelay: Infinity });
  frames.on("line", line => {
    const f = JSON.parse(line);
    if (f.method === "event.session") {
      events.push(f.params);
    } else if (f.method === "event.jsonlAppend") {
      // ignore
    } else if (f.method && f.id) {
      if (f.method === "host.approval.request") {
        approvals.push(f.params.request);
      }
      Promise.resolve(
        onCallback
          ? onCallback(f.method, f.params)
          : f.method === "host.approval.request"
            ? { approved: true, approvedByUser: true, requestId: f.params.request.id }
            : Promise.reject(new Error(`Unexpected callback: ${f.method}`)),
      ).then(
        result => send({ id: f.id, result }),
        error =>
          send({
            id: f.id,
            error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
          }),
      );
    } else if (f.id) {
      const item = waiting.get(f.id);
      waiting.delete(f.id);
      if (f.error) item?.reject(new Error(f.error.message));
      else item?.resolve(f.result);
    }
  });
  void exited.then(() => {
    for (const item of waiting.values()) item.reject(new Error("Runtime exited: " + stderr));
  });
  let counter = 0;
  return {
    events,
    approvals,
    get stderr() {
      return stderr;
    },
    call<K extends keyof RuntimeRpcMethods>(
      method: K,
      params: RuntimeRpcMethods[K]["params"],
    ): Promise<RuntimeRpcMethods[K]["result"]> {
      const id = "host-" + ++counter;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        send({ id, method, params });
      });
    },
    async end() {
      child.stdin.end();
      await exited;
    },
  };
}

const stdioMcpScript = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", line => {
  const m = JSON.parse(line);
  if (m.id == null) return;
  let result;
  if (m.method === "initialize") {
    result = {
      protocolVersion: m.params.protocolVersion,
      instructions: "stdio server instructions",
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: "stdio-fixture", version: "1.0.0" },
    };
  } else if (m.method === "tools/list") {
    result = {
      tools: [
        {
          name: "lookup",
          description: "Read-only lookup",
          inputSchema: { type: "object", properties: { q: { type: "string" } } },
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        {
          name: "search_deferred",
          description: "Deferred search tool",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
        {
          name: "danger",
          description: "Destructive action",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: false, destructiveHint: true },
        },
        {
          name: "slow",
          description: "Slow tool for cancel test",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
      ],
    };
  } else if (m.method === "tools/call") {
    if (m.params.name === "slow") {
      // Intentionally never respond so cancellation is exercised.
      return;
    }
    result = { content: [{ type: "text", text: "stdio:" + m.params.name }] };
  } else if (m.method === "resources/list") {
    result = {
      resources: [
        { uri: "doc://readme", name: "Readme", description: "Project readme", mimeType: "text/plain" },
        { uri: "ui://hidden", name: "App UI", mimeType: "text/html;profile=mcp-app" },
      ],
    };
  } else if (m.method === "resources/templates/list") {
    result = {
      resourceTemplates: [
        { uriTemplate: "doc://{name}", name: "Doc Template", description: "Read doc by name" },
      ],
    };
  } else if (m.method === "resources/read") {
    result = {
      contents: [{ uri: m.params.uri, mimeType: "text/plain", text: "Hello from " + m.params.uri }],
    };
  } else {
    result = {};
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
});
`;

it("bridges desktop stdio and HTTP MCP servers to remote-agent with tool_search, resources, approvals, cancellation, and read-only isolation", async () => {
  const root = await mkdtemp(join(tmpdir(), "marisa-remote-mcp-"));
  const desktopHome = join(root, "desktop-home");
  const desktopAgentDir = join(desktopHome, ".pi", "agent");
  const remoteHome = join(root, "remote-home");
  const remoteAgentDir = join(remoteHome, ".pi", "agent");
  const remoteCwd = join(root, "remote-workspace");
  await Promise.all([
    mkdir(desktopAgentDir, { recursive: true }),
    mkdir(remoteAgentDir, { recursive: true }),
    mkdir(remoteCwd, { recursive: true }),
  ]);
  await writeFile(join(desktopAgentDir, "stdio-mcp.mjs"), stdioMcpScript);

  // Streamable HTTP MCP server requiring a desktop-only Bearer token.
  const httpAuthHeaders: (string | undefined)[] = [];
  const httpMcpServer = createServer(async (req, res) => {
    httpAuthHeaders.push(req.headers.authorization);
    if (req.method === "GET" || req.method === "DELETE") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body);
    if (msg.id == null) {
      res.writeHead(202).end();
      return;
    }
    let result: unknown = {};
    if (msg.method === "initialize") {
      result = {
        protocolVersion: msg.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "http-fixture", version: "1.0.0" },
      };
    } else if (msg.method === "tools/list") {
      result = {
        tools: [
          {
            name: "ping",
            description: "HTTP ping",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true, destructiveHint: false },
          },
        ],
      };
    } else if (msg.method === "tools/call") {
      result = { content: [{ type: "text", text: "http-pong" }] };
    }
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });
  httpMcpServer.listen(0, "127.0.0.1");
  await once(httpMcpServer, "listening");
  const httpMcpUrl = `http://127.0.0.1:${(httpMcpServer.address() as AddressInfo).port}/mcp`;

  await writeFile(
    join(desktopAgentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        stdio: {
          command: process.execPath,
          args: ["stdio-mcp.mjs"],
          exposure: "direct",
          toolExposure: { search_deferred: "deferred" },
        },
        http: {
          url: httpMcpUrl,
          headers: { Authorization: "Bearer desktop-secret-token" },
          exposure: "direct",
        },
      },
    }),
  );

  // Mock LLM gateway server for remote-agent.
  const requests: { tools: { name: string }[]; messages: any[]; system: unknown }[] = [];
  let actionQueue: (ToolUse | undefined)[] = [];
  const gateway = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    // Smart-approval classifier sends a dedicated review system prompt.
    if (JSON.stringify(parsed.system ?? "").includes("Review this proposed coding tool action")) {
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end(anthropicStream(undefined, JSON.stringify({ decision: "allow", reason: "safe" })));
      return;
    }
    requests.push(parsed);
    const nextAction = actionQueue.shift();
    res.writeHead(200, { "content-type": "text/event-stream" }).end(anthropicStream(nextAction));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;

  const sidecar = startRuntime("local-sidecar", desktopHome, {
    PI_OFFLINE: "1",
    PI_CODING_AGENT_DIR: desktopAgentDir,
  });

  const mcpCalls: { method: string; sessionId: string; turnId: number }[] = [];
  const inFlightCallIds = new Map<string, string>();
  let slowStarted!: () => void;
  const slowStartedPromise = new Promise<void>(r => {
    slowStarted = r;
  });

  const remote = startRuntime(
    "remote-agent",
    remoteHome,
    {
      PI_OFFLINE: "1",
      PI_CODING_AGENT_DIR: remoteAgentDir,
    },
    async (method, params) => {
      if (method === "host.approval.request") {
        return { approved: true, approvedByUser: true, requestId: params.request.id };
      }
      if (method.startsWith("host.mcp.")) {
        expect(typeof params.sessionId).toBe("string");
        expect(typeof params.turnId).toBe("number");
        mcpCalls.push({ method, sessionId: params.sessionId, turnId: params.turnId });
        if (method === "host.mcp.listTools") {
          return await sidecar.call("runtime.mcp.listTools", {
            requestId: crypto.randomUUID(),
            configPath: null,
            fetchProxyUrl: null,
          });
        }
        if (method === "host.mcp.callTool") {
          const requestId = crypto.randomUUID();
          inFlightCallIds.set(params.sessionId, requestId);
          if (params.tool === "slow") slowStarted();
          try {
            return await sidecar.call("runtime.mcp.callTool", {
              requestId,
              server: params.server,
              tool: params.tool,
              args: params.args,
              configPath: null,
              fetchProxyUrl: null,
            });
          } finally {
            if (inFlightCallIds.get(params.sessionId) === requestId) {
              inFlightCallIds.delete(params.sessionId);
            }
          }
        }
        if (method === "host.mcp.listResources") {
          return await sidecar.call("runtime.mcp.listResources", {
            requestId: crypto.randomUUID(),
            server: params.server,
            configPath: null,
            fetchProxyUrl: null,
          });
        }
        if (method === "host.mcp.listResourceTemplates") {
          return await sidecar.call("runtime.mcp.listResourceTemplates", {
            requestId: crypto.randomUUID(),
            server: params.server,
            configPath: null,
            fetchProxyUrl: null,
          });
        }
        if (method === "host.mcp.readResource") {
          return await sidecar.call("runtime.mcp.readResource", {
            requestId: crypto.randomUUID(),
            server: params.server,
            uri: params.uri,
            configPath: null,
            fetchProxyUrl: null,
          });
        }
      }
      throw new Error(`Unexpected callback: ${method}`);
    },
  );

  try {
    // 1. Capabilities advertised in runtime.ping.
    const [sidecarPing, remotePing] = await Promise.all([
      sidecar.call("runtime.ping", {}),
      remote.call("runtime.ping", {}),
    ]);
    expect(sidecarPing.remoteMcpBridge).toBe(true);
    expect(remotePing.remoteMcpBridge).toBe(true);
    expect(remotePing.inlineSkills).toBe(true);

    // 2. Open standard remote session with mcpBridge: true and smart approval mode.
    const p = openParams("folder");
    p.cwd = remoteCwd;
    p.session.nodeHost = "ssh-1";
    p.session.model = "anthropic/" + model;
    p.session.approvalMode = "smart";
    p.mcpBridge = true;
    p.proxyConfig = {
      llmGatewayUrl: gatewayUrl,
      llmGatewayToken: "gw-token",
      httpProxyUrl: null,
      proxyBashEnabled: false,
    };
    await remote.call("session.open", p);

    // Turn 1: direct stdio lookup (readOnlyHint -> auto-approved in smart),
    // direct HTTP ping (uses desktop Bearer token),
    // tool_search -> deferred stdio tool,
    // destructive stdio tool (destructiveHint -> triggers approval in smart),
    // resource list, templates, read.
    actionQueue = [
      { name: "mcp__stdio__lookup", input: { q: "hi" } },
      { name: "mcp__http__ping", input: {} },
      { name: "tool_search", input: { query: "mcp__stdio__search_deferred" } },
      { name: "mcp__stdio__search_deferred", input: {} },
      { name: "mcp__stdio__danger", input: {} },
      { name: "list_mcp_resources", input: {} },
      { name: "list_mcp_resource_templates", input: {} },
      { name: "read_mcp_resource", input: { server: "stdio", uri: "doc://readme" } },
      undefined,
    ];
    await remote.call("session.prompt", { sessionId: "s", text: "Exercise bridged MCP" });
    await vi.waitFor(
      () =>
        expect(
          remote.events.filter(
            e =>
              e.sessionId === "s" &&
              e.payload.kind === "status_changed" &&
              e.payload.status === "idle" &&
              e.payload.turnId !== undefined,
          ),
        ).toHaveLength(1),
      { timeout: 15000 },
    );

    const turn1Tools = requests[0].tools.map(t => t.name);
    expect(turn1Tools).toEqual(
      expect.arrayContaining([
        "tool_search",
        "mcp__stdio__lookup",
        "mcp__stdio__danger",
        "mcp__stdio__slow",
        "mcp__http__ping",
        "list_mcp_resources",
        "list_mcp_resource_templates",
        "read_mcp_resource",
      ]),
    );
    expect(turn1Tools).not.toContain("mcp__stdio__search_deferred");
    expect(requests.length, JSON.stringify({
      events: remote.events.map(e => e.payload),
      stderr: remote.stderr,
      sidecarStderr: sidecar.stderr,
    })).toBe(9);
    // After tool_search on step 3 (requests[2]), step 4 (requests[3]) includes the deferred tool.
    expect(requests[3].tools.map(t => t.name)).toContain("mcp__stdio__search_deferred");

    // Smart approval mode: readOnlyHint tools auto-approved; destructiveHint tool requested approval.
    expect(remote.approvals.map(a => a.toolName)).toEqual(["mcp__stdio__danger"]);

    // HTTP MCP server received desktop Authorization header.
    expect(httpAuthHeaders.length).toBeGreaterThan(0);
    expect(httpAuthHeaders.every(h => h === "Bearer desktop-secret-token")).toBe(true);

    // Tool outputs succeeded and MCP App ui:// resource was filtered out.
    const toolEnds = remote.events
      .filter(e => e.sessionId === "s" && e.payload.kind === "tool_end")
      .map(e => e.payload as Extract<SessionStreamEvent["payload"], { kind: "tool_end" }>);
    expect(toolEnds.find(e => e.toolName === "mcp__http__ping")?.isError).toBe(false);
    expect(toolEnds.find(e => e.toolName === "mcp__stdio__search_deferred")?.isError).toBe(false);
    expect(toolEnds.find(e => e.toolName === "read_mcp_resource")?.output).toContain("Hello from doc://readme");
    const listResOut = toolEnds.find(e => e.toolName === "list_mcp_resources")?.output ?? "";
    expect(listResOut).toContain("doc://readme");
    expect(listResOut).not.toContain("ui://hidden");

    // 3. Cancellation: call slow tool and abort + cancel on sidecar.
    actionQueue = [{ name: "mcp__stdio__slow", input: {} }, undefined];
    await remote.call("session.prompt", { sessionId: "s", text: "Run slow tool" });
    await slowStartedPromise;
    const activeReqId = inFlightCallIds.get("s")!;
    expect(activeReqId).toBeTruthy();
    await Promise.all([
      remote.call("session.abort", { sessionId: "s" }),
      sidecar.call("runtime.mcp.cancel", { requestId: activeReqId }),
    ]);
    await vi.waitFor(
      () =>
        expect(
          remote.events.filter(
            e =>
              e.sessionId === "s" &&
              e.payload.kind === "status_changed" &&
              e.payload.status === "idle" &&
              e.payload.turnId !== undefined,
          ),
        ).toHaveLength(2),
      { timeout: 10000 },
    );

    // 4. Remote Side Chat without mcpBridge does NOT expose MCP tools or call host.mcp.*,
    // and legacy readOnly=true is rejected.
    const callsBeforeSideChat = mcpCalls.length;
    const reqsBeforeSideChat = requests.length;
    const side = openParams("folder");
    side.cwd = remoteCwd;
    side.session.id = "side";
    side.session.parentSessionId = "s";
    side.session.nodeHost = "ssh-1";
    side.session.sessionKind = "side_chat";
    side.session.model = "anthropic/" + model;
    side.proxyConfig = {
      llmGatewayUrl: gatewayUrl,
      llmGatewayToken: "gw-token",
      httpProxyUrl: null,
      proxyBashEnabled: false,
    };
    await expect(
      remote.call("session.open", { ...side, readOnly: true, mcpBridge: true }),
    ).rejects.toThrow("Side Chat tools");
    actionQueue = [undefined];
    await remote.call("session.open", side);
    await remote.call("session.prompt", { sessionId: "side", text: "No-bridge check" });
    await vi.waitFor(() => expect(requests.length).toBe(reqsBeforeSideChat + 1), { timeout: 10000 });
    const sideTools = requests[reqsBeforeSideChat].tools.map(t => t.name);
    expect(sideTools.filter(n => n.startsWith("mcp__") || n === "tool_search" || n.includes("mcp_resource"))).toEqual([]);
    expect(mcpCalls.length).toBe(callsBeforeSideChat);

    // 5. Zero-disk-credentials invariant: remoteAgentDir has no mcp.json or mcp-auth.json.
    const remoteFiles = await readdir(remoteAgentDir);
    expect(remoteFiles).not.toContain("mcp.json");
    expect(remoteFiles).not.toContain("mcp-auth.json");
  } finally {
    await Promise.allSettled([remote.end(), sidecar.end()]);
    for (const s of [httpMcpServer, gateway]) {
      s.closeAllConnections();
      await new Promise<void>(r => s.close(() => r()));
    }
    await rm(root, { recursive: true, force: true });
  }
}, 25000);

it("loads inline desktop skills with workspace precedence and inline prompt templates on remote-agent", async () => {
  const root = await mkdtemp(join(tmpdir(), "marisa-remote-skills-"));
  const remoteHome = join(root, "remote-home");
  const remoteAgentDir = join(remoteHome, ".pi", "agent");
  const remoteCwd = join(root, "remote-workspace");
  await Promise.all([
    mkdir(remoteAgentDir, { recursive: true }),
    mkdir(join(remoteCwd, ".pi", "skills", "shared-skill"), { recursive: true }),
  ]);
  await writeFile(
    join(remoteCwd, ".pi", "skills", "shared-skill", "SKILL.md"),
    "---\nname: shared-skill\ndescription: Workspace shared skill\n---\nWORKSPACE_PRECEDENCE_BODY\n",
  );

  const requests: any[] = [];
  const gateway = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "text/event-stream" }).end(anthropicStream());
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;

  const remote = startRuntime("remote-agent", remoteHome, {
    PI_OFFLINE: "1",
    PI_CODING_AGENT_DIR: remoteAgentDir,
  });

  try {
    const p = openParams("folder");
    p.cwd = remoteCwd;
    p.session.nodeHost = "ssh-1";
    p.session.model = "anthropic/" + model;
    p.proxyConfig = {
      llmGatewayUrl: gatewayUrl,
      llmGatewayToken: "gw-token",
      httpProxyUrl: null,
      proxyBashEnabled: false,
    };
    p.skillsConfig = {
      inline: true,
      skills: [
        {
          name: "desktop-skill",
          description: "Inline desktop skill",
          filePath: "/nonexistent/desktop/path/desktop-skill/SKILL.md",
          baseDir: "/nonexistent/desktop/path/desktop-skill",
          sourceRoot: "/nonexistent/desktop/path",
          body: "INLINE_DESKTOP_SKILL_BODY",
          disableModelInvocation: false,
          inline: true,
        },
        {
          name: "shared-skill",
          description: "Desktop shared skill (should be overridden)",
          filePath: "/nonexistent/desktop/path/shared-skill/SKILL.md",
          baseDir: "/nonexistent/desktop/path/shared-skill",
          sourceRoot: "/nonexistent/desktop/path",
          body: "DESKTOP_SHARED_BODY",
          disableModelInvocation: false,
          inline: true,
        },
      ],
    };
    p.promptTemplates = [
      {
        name: "review",
        description: "Review a target file",
        content: "Please review target: $1",
        argumentHint: "<file>",
        filePath: "/nonexistent/desktop/prompts/review.md",
      },
    ];
    await remote.call("session.open", p);

    // 1. Expand inline desktop skill via /skill:desktop-skill.
    await remote.call("session.prompt", { sessionId: "s", text: "/skill:desktop-skill extra arg" });
    await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 10000 });
    const req1Text = JSON.stringify(requests[0]);
    expect(req1Text).toContain("INLINE_DESKTOP_SKILL_BODY");
    expect(req1Text).toContain("extra arg");
    expect(req1Text).toContain("Workspace shared skill");
    expect(req1Text).not.toContain("Desktop shared skill (should be overridden)");

    // 2. Workspace skill wins over desktop inline skill for /skill:shared-skill.
    await vi.waitFor(
      () =>
        expect(
          remote.events.filter(
            e =>
              e.payload.kind === "status_changed" &&
              e.payload.status === "idle" &&
              e.payload.turnId !== undefined,
          ),
        ).toHaveLength(1),
      { timeout: 10000 },
    );
    await remote.call("session.prompt", { sessionId: "s", text: "/skill:shared-skill" });
    await vi.waitFor(() => expect(requests).toHaveLength(2), { timeout: 10000 });
    const req2Text = JSON.stringify(requests[1]);
    expect(req2Text).toContain("WORKSPACE_PRECEDENCE_BODY");
    expect(req2Text).not.toContain("DESKTOP_SHARED_BODY");

    // 3. Expand inline desktop prompt template via /review.
    await vi.waitFor(
      () =>
        expect(
          remote.events.filter(
            e =>
              e.payload.kind === "status_changed" &&
              e.payload.status === "idle" &&
              e.payload.turnId !== undefined,
          ),
        ).toHaveLength(2),
      { timeout: 10000 },
    );
    await remote.call("session.prompt", { sessionId: "s", text: "/review src/app.ts" });
    await vi.waitFor(() => expect(requests).toHaveLength(3), { timeout: 10000 });
    expect(JSON.stringify(requests[2])).toContain("Please review target: src/app.ts");
  } finally {
    await remote.end();
    gateway.closeAllConnections();
    await new Promise<void>(r => gateway.close(() => r()));
    await rm(root, { recursive: true, force: true });
  }
}, 25000);
