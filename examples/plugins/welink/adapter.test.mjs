/**
 * 端到端测试：用最小 WebSocket 网关模拟 WeLink AI 网关，真实拉起适配器进程，
 * 校验 Marisa IM 通道协议（JSON Lines）与 WeLink 帧的双向映射。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const ADAPTER = fileURLToPath(new URL("./adapter.mjs", import.meta.url));

function encodeFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const head =
    payload.length < 126
      ? Buffer.from([0x81, payload.length])
      : (() => {
          const buffer = Buffer.alloc(4);
          buffer[0] = 0x81;
          buffer[1] = 126;
          buffer.writeUInt16BE(payload.length, 2);
          return buffer;
        })();
  return Buffer.concat([head, payload]);
}

function decodeFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let length = buffer[offset + 1] & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (cursor + 2 > buffer.length) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (cursor + 8 > buffer.length) break;
      length = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    let mask;
    if (masked) {
      if (cursor + 4 > buffer.length) break;
      mask = buffer.subarray(cursor, cursor + 4);
      cursor += 4;
    }
    if (cursor + length > buffer.length) break;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + length));
    if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    frames.push({ opcode, payload });
    offset = cursor + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

/** 等待条件成立，附带超时。 */
function until(check, label, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const value = check();
      if (value) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error(`超时: ${label}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

/** 最小 WeLink 网关：完成握手、注册、下行 invoke，记录上行帧。 */
function startGateway(options = {}) {
  const gateway = {
    frames: [],
    headers: undefined,
    socket: undefined,
    registers: 0,
    send(frame) {
      gateway.socket.write(encodeFrame(JSON.stringify(frame)));
    },
    next(type) {
      return until(() => gateway.frames.find((frame) => frame.type === type), `网关收到 ${type}`);
    },
    all(type) {
      return gateway.frames.filter((frame) => frame.type === type);
    },
  };
  const server = createServer();
  server.on("upgrade", (request, socket) => {
    gateway.headers = request.headers;
    const accept = createHash("sha1")
      .update(request.headers["sec-websocket-key"] + GUID)
      .digest("base64");
    const protocol = String(request.headers["sec-websocket-protocol"] ?? "")
      .split(",")[0]
      .trim();
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        `Sec-WebSocket-Protocol: ${protocol}`,
        "",
        "",
      ].join("\r\n")
    );
    gateway.socket = socket;
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      const { frames, rest } = decodeFrames(Buffer.concat([pending, chunk]));
      pending = rest;
      for (const frame of frames) {
        if (frame.opcode === 0x9) {
          socket.write(Buffer.from([0x8a, frame.payload.length, ...frame.payload]));
          continue;
        }
        if (frame.opcode === 0x8) {
          socket.end();
          continue;
        }
        if (frame.opcode === 0x1) {
          const parsed = JSON.parse(frame.payload.toString("utf8"));
          gateway.frames.push(parsed);
          if (parsed.type === "register") {
            gateway.registers += 1;
            options.onRegister?.(gateway, parsed);
          }
        }
      }
    });
    socket.on("error", () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      gateway.port = server.address().port;
      gateway.close = () => {
        gateway.socket?.destroy();
        server.close();
      };
      resolve(gateway);
    });
  });
}

function startAdapter(configPath, logPath) {
  const child = spawn(process.execPath, [ADAPTER], {
    env: { ...process.env, MARISA_WELINK_CONFIG: configPath, MARISA_WELINK_LOG: logPath },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const frames = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line.trim()) frames.push(JSON.parse(line));
  });
  const errors = [];
  createInterface({ input: child.stderr }).on("line", (line) => errors.push(line));
  return {
    child,
    frames,
    errors,
    write: (frame) => child.stdin.write(`${JSON.stringify(frame)}\n`),
    next(type, predicate = () => true, timeoutMs = 5000) {
      return until(
        () => frames.find((frame) => frame.type === type && predicate(frame)),
        `Marisa 收到 ${type}`,
        timeoutMs
      );
    },
    stop() {
      child.kill();
    },
  };
}

test("adapter bridges WeLink gateway frames to the Marisa IM protocol", async (t) => {
  const gateway = await startGateway();
  const dir = mkdtempSync(join(tmpdir(), "marisa-welink-"));
  const configPath = join(dir, "welink.json");
  const logPath = join(dir, "welink.log");
  writeFileSync(
    configPath,
    JSON.stringify({
      ak: "test-ak",
      sk: "test-sk",
      url: `ws://127.0.0.1:${gateway.port}/appstore-gateway/ws/agent`,
      deviceName: "test-host",
      heartbeatMs: 600000,
    })
  );
  const adapter = startAdapter(configPath, logPath);
  try {
    adapter.write({ type: "start", protocol: 1, channel: "welink/assistant" });
    const register = await gateway.next("register");
    assert.equal(register.deviceName, "test-host");
    assert.equal(register.toolType, "marisa");
    assert.match(String(gateway.headers["sec-websocket-protocol"]), /^auth\./);

    gateway.send({ type: "register_ok" });
    assert.deepEqual(await adapter.next("ready"), { type: "ready", protocol: 1 });

    gateway.send({ type: "invoke", action: "create_session", welinkSessionId: "wl-1", payload: { title: "t" } });
    const created = await gateway.next("session_created");
    assert.equal(created.welinkSessionId, "wl-1");
    const toolSessionId = created.toolSessionId;

    gateway.send({
      type: "invoke",
      action: "chat",
      payload: {
        text: "构建为什么挂了",
        sendUserAccount: "w1",
        messageId: "m-1",
        toolSessionId,
      },
    });
    assert.deepEqual(await adapter.next("message"), {
      type: "message",
      id: "m-1",
      sender: "w1",
      text: "构建为什么挂了",
    });

    adapter.write({ type: "send", id: "out-1", recipient: "w1", text: "构建已修复" });
    await until(() => gateway.all("tool_event").length >= 9, "私聊回复帧");
    const direct = gateway.all("tool_event");
    assert.equal(direct[0].event.type, "message.updated");
    assert.equal(direct.at(-1).event.type, "session.idle");
    assert.ok(direct.every((frame) => frame.toolSessionId === toolSessionId));
    const delta = direct.find((frame) => frame.event.type === "message.part.delta");
    assert.equal(delta.event.properties.delta, "构建已修复");

    gateway.frames.length = 0;
    gateway.send({
      type: "invoke",
      action: "chat",
      payload: {
        text: "@Marisa 群里也看一下",
        sendUserAccount: "w1",
        imGroupId: "995918#dig_00519331",
        messageId: "m-2",
        toolSessionId,
      },
    });
    const groupInbound = await adapter.next("message", (frame) => frame.id === "m-2");
    assert.equal(groupInbound.sender, "w1#995918");
    assert.equal(groupInbound.text, "群里也看一下");

    adapter.write({ type: "send", id: "out-2", recipient: "w1#995918", text: "已在群里回复" });
    const groupFrame = await gateway.next("tool_event");
    assert.equal(groupFrame.businessPushType, "active_push");
    assert.equal(groupFrame.businessId, "995918");
    assert.equal(groupFrame.event.protocol, "cloud");
    assert.equal(groupFrame.event.type, "text.done");
    assert.equal(groupFrame.event.properties.content, "@w1 已在群里回复");
    assert.deepEqual(groupFrame.event.properties.extParameters.businessExtParam.atList, ["w1"]);
  } finally {
    t.diagnostic(adapter.errors.join("\n"));
    adapter.stop();
    gateway.close();
  }
});

test("adapter backs off and re-registers when the gateway reports a duplicate connection", async () => {
  const gateway = await startGateway({
    onRegister: (conn, frame) => {
      if (conn.registers === 1) conn.send({ type: "register_rejected", reason: "duplicate_connection" });
      else conn.send({ type: "register_ok" });
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "marisa-welink-"));
  const configPath = join(dir, "welink.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      ak: "a",
      sk: "b",
      url: `ws://127.0.0.1:${gateway.port}/x`,
      duplicateRetryMs: [40, 40],
    })
  );
  const adapter = startAdapter(configPath, join(dir, "welink.log"));
  try {
    adapter.write({ type: "start", protocol: 1, channel: "welink/assistant" });
    await until(() => gateway.registers >= 2, "第二次注册", 8000);
    assert.deepEqual(await adapter.next("ready"), { type: "ready", protocol: 1 });
    assert.match(adapter.errors.join("\n"), /duplicate_connection/);
  } finally {
    adapter.stop();
    gateway.close();
  }
});

test("adapter reports a clean Marisa handshake even when the gateway is unreachable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "marisa-welink-"));
  const configPath = join(dir, "welink.json");
  writeFileSync(
    configPath,
    JSON.stringify({ ak: "a", sk: "b", url: "ws://127.0.0.1:1/appstore-gateway/ws/agent" })
  );
  const adapter = startAdapter(configPath, join(dir, "welink.log"));
  try {
    adapter.write({ type: "start", protocol: 1, channel: "welink/assistant" });
    assert.deepEqual(await adapter.next("ready", () => true, 12_000), {
      type: "ready",
      protocol: 1,
    });
    adapter.write({ type: "ping" });
    assert.deepEqual(await adapter.next("pong"), { type: "pong" });
  } finally {
    adapter.stop();
  }
});

test("adapter exits instead of handshaking when credentials are missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "marisa-welink-"));
  const configPath = join(dir, "welink.json");
  writeFileSync(configPath, JSON.stringify({ url: "ws://127.0.0.1:1/x" }));
  const adapter = startAdapter(configPath, join(dir, "welink.log"));
  const exited = new Promise((resolve) => adapter.child.on("exit", resolve));
  adapter.write({ type: "start", protocol: 1, channel: "welink/assistant" });
  assert.equal(await exited, 1);
  assert.equal(adapter.frames.length, 0);
  assert.match(adapter.errors.join("\n"), /缺少 WeLink AK\/SK/);
});
