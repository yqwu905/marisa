#!/usr/bin/env node
/**
 * Marisa ↔ WeLink 适配器。
 *
 * 协议两端：
 *   - 上游：WeLink AI 网关（WebSocket + AK/SK 子协议认证），帧格式见 welink-protocol.mjs
 *   - 下游：Marisa IM 通道协议 v1（stdin/stdout JSON Lines）
 *
 * 只需要 Node.js 21+（用内置 WebSocket），无第三方依赖。
 */

import { appendFileSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  DEFAULT_GATEWAY_URL,
  authSubprotocol,
  directReplyFrames,
  groupReplyFrame,
  heartbeatFrame,
  inboundMessage,
  parseContact,
  registerFrame,
  sessionCreatedFrame,
  truncateText,
} from "./welink-protocol.mjs";

const CONFIG_PATH = process.env.MARISA_WELINK_CONFIG || join(homedir(), ".marisa", "welink.json");
const LOG_PATH = process.env.MARISA_WELINK_LOG || join(homedir(), ".marisa", "welink.log");
const READY_DEADLINE_MS = 8000;
const MAX_QUEUE = 50;
const DUPLICATE_DELAYS_MS = [15_000, 30_000, 60_000];

function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.join(" ")}\n`;
  process.stderr.write(line);
  try {
    appendFileSync(LOG_PATH, line);
  } catch {
    // 日志不可写不影响接入
  }
}

const emit = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);

function loadConfig() {
  let file = {};
  try {
    const text = readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, "");
    file = JSON.parse(text);
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error(`无法读取 ${CONFIG_PATH}: ${error.message}`);
  }
  const ak = process.env.WELINK_AK || file.ak || "";
  const sk = process.env.WELINK_SK || file.sk || "";
  if (!ak || !sk) throw new Error(`缺少 WeLink AK/SK，请在 ${CONFIG_PATH} 写入 {"ak":"...","sk":"..."}`);
  return {
    ak,
    sk,
    url: process.env.WELINK_GATEWAY_URL || file.url || DEFAULT_GATEWAY_URL,
    deviceName: file.deviceName || hostname(),
    os: file.os || process.platform,
    toolType: file.toolType || "marisa",
    toolVersion: file.toolVersion || "1.0.0",
    macAddress: file.macAddress || "",
    heartbeatMs: Number(file.heartbeatMs || 20000) || 20000,
    duplicateRetryMs: Array.isArray(file.duplicateRetryMs)
      ? file.duplicateRetryMs.map(Number).filter((ms) => Number.isFinite(ms) && ms > 0)
      : DUPLICATE_DELAYS_MS,
  };
}

/** contact → toolSessionId；私聊回复必须带上它。 */
const toolSessions = new Map();
const welinkSessions = new Map();
const outbox = [];
let config;
let socket;
let registered = false;
let ready = false;
let stopping = false;
let readyTimer;
let heartbeatTimer;
let reconnectTimer;
let reconnectAttempts = 0;
let duplicateAttempts = 0;

function emitReady() {
  if (ready) return;
  ready = true;
  clearTimeout(readyTimer);
  emit({ type: "ready", protocol: 1 });
  log("Marisa 握手完成");
}

function fatal(message) {
  log(`致命错误: ${message}`);
  shutdown(1);
}

function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  clearTimeout(readyTimer);
  clearTimeout(reconnectTimer);
  clearInterval(heartbeatTimer);
  try {
    socket?.close(1000, "Bye");
  } catch {
    // 已断开
  }
  log("适配器退出");
  process.exit(code);
}

function startHeartbeat() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    if (registered) send([heartbeatFrame()]);
  }, config.heartbeatMs);
}

function writeFrames(frames) {
  for (const frame of frames) {
    try {
      socket.send(JSON.stringify(frame));
    } catch (error) {
      log(`发送失败: ${error.message}`);
    }
  }
}

function send(frames) {
  if (!registered) {
    for (const frame of frames) {
      if (outbox.length >= MAX_QUEUE) {
        log("注册未完成，待发队列已满，丢弃最旧一条");
        outbox.shift();
      }
      outbox.push(frame);
    }
    return;
  }
  writeFrames(frames);
}

function flushOutbox() {
  const pending = outbox.splice(0, outbox.length);
  if (pending.length) log(`补发 ${pending.length} 帧`);
  writeFrames(pending);
}

function scheduleReconnect(delayMs) {
  if (stopping || reconnectTimer) return;
  const delay = delayMs ?? Math.min(3000 * 2 ** reconnectAttempts, 60_000);
  reconnectAttempts += 1;
  log(`将在 ${Math.round(delay / 1000)}s 后重连（第 ${reconnectAttempts} 次）`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connect();
  }, delay);
}

function handleChat(payload) {
  const inbound = inboundMessage(payload);
  if (!inbound) {
    log("忽略无法解析的 chat 帧（缺 sendUserAccount 或正文为空）");
    return;
  }
  if (inbound.toolSessionId) toolSessions.set(inbound.contact, inbound.toolSessionId);
  log(`收到 ${inbound.contact} 的消息（${inbound.text.length} 字符）`);
  emit({ type: "message", id: inbound.id, sender: inbound.contact, text: inbound.text });
}

function handleInvoke(frame) {
  const action = frame.action;
  const payload = frame.payload ?? {};
  if (action === "create_session") {
    const welinkSessionId = frame.welinkSessionId ?? "";
    let toolSessionId = welinkSessions.get(welinkSessionId);
    if (!toolSessionId) {
      toolSessionId = `marisa_${randomUUID()}`;
      welinkSessions.set(welinkSessionId, toolSessionId);
    }
    send([sessionCreatedFrame(welinkSessionId, toolSessionId)]);
    log(`创建工具会话 ${toolSessionId}`);
    return;
  }
  if (action === "chat") {
    handleChat(payload);
    return;
  }
  log(`忽略 invoke 动作 ${action}`);
}

function handleGateway(frame) {
  switch (frame.type) {
    case "register_ok":
      registered = true;
      reconnectAttempts = 0;
      duplicateAttempts = 0;
      log("WeLink 网关注册成功");
      startHeartbeat();
      flushOutbox();
      emitReady();
      return;
    case "register_rejected": {
      registered = false;
      const reason = frame.reason || "未知原因";
      log(`注册被拒绝: ${reason}`);
      if (reason !== "duplicate_connection") {
        fatal(`WeLink 网关拒绝注册: ${reason}`);
        return;
      }
      const delays = config.duplicateRetryMs;
      const delay = delays[duplicateAttempts];
      duplicateAttempts += 1;
      try {
        socket?.close(4409, "duplicate_backoff");
      } catch {
        // 已关闭
      }
      if (delay === undefined) {
        fatal("AK 已被其他实例占用（duplicate_connection），退避重试已用尽");
        return;
      }
      log(`AK 被其他进程占用，${Math.round(delay / 1000)}s 后重试注册`);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        connect();
      }, delay);
      return;
    }
    case "invoke":
      handleInvoke(frame);
      return;
    default:
      log(`忽略未知帧 ${frame.type}`);
  }
}

function connect() {
  if (stopping) return;
  let url;
  try {
    url = new URL(config.url);
  } catch {
    fatal(`网关地址无效: ${config.url}`);
    return;
  }
  log(`连接 WeLink 网关 ${url.href}`);
  try {
    socket = new WebSocket(url, [authSubprotocol(config.ak, config.sk)]);
  } catch (error) {
    fatal(`WebSocket 创建失败: ${error.message}`);
    return;
  }
  socket.addEventListener("open", () => {
    log("WebSocket 已建立，发送注册帧");
    writeFrames([registerFrame(config)]);
  });
  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    try {
      handleGateway(JSON.parse(event.data));
    } catch (error) {
      log(`帧解析失败: ${error.message}`);
    }
  });
  socket.addEventListener("error", () => {
    // close 事件随后到达，重连在 close 里处理
  });
  socket.addEventListener("close", (event) => {
    registered = false;
    clearInterval(heartbeatTimer);
    // toolSessionId 与连接绑定，断连后旧映射在服务端已失效
    toolSessions.clear();
    welinkSessions.clear();
    if (stopping) return;
    log(`连接关闭 code=${event.code} reason=${event.reason || "-"}`);
    if (event.code !== 4409) scheduleReconnect();
  });
}

function deliver(recipient, text) {
  const body = truncateText(text ?? "");
  if (!body.trim()) return;
  const { account, groupId } = parseContact(recipient);
  if (groupId) {
    send([groupReplyFrame({ toolSessionId: toolSessions.get(recipient), text: body, groupId, account })]);
    log(`回复群 ${groupId}（@${account}，${body.length} 字符）`);
    return;
  }
  const toolSessionId = toolSessions.get(recipient);
  if (!toolSessionId) {
    log(`私聊 ${recipient} 缺少会话映射（需对方先在 WeLink 里发来一条消息），已跳过`);
    return;
  }
  send(directReplyFrames(toolSessionId, body));
  log(`回复 ${recipient}（${body.length} 字符）`);
}

function begin() {
  if (typeof WebSocket === "undefined") {
    fatal("需要 Node.js 21 及以上（使用内置 WebSocket）");
    return;
  }
  try {
    config = loadConfig();
  } catch (error) {
    fatal(error.message);
    return;
  }
  readyTimer = setTimeout(() => {
    log("等待注册超时，先完成 Marisa 握手，后台继续重连");
    emitReady();
  }, READY_DEADLINE_MS);
  connect();
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.on("uncaughtException", (error) => fatal(error.message));
process.on("unhandledRejection", (error) => fatal(String(error)));

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    log("忽略无法解析的 Marisa 帧");
    continue;
  }
  if (frame.type === "start") {
    if (!config) begin();
  } else if (frame.type === "send") {
    deliver(frame.recipient, frame.text);
  } else if (frame.type === "ping") {
    emit({ type: "pong" });
  } else {
    log(`忽略未知 Marisa 帧 ${frame.type}`);
  }
}
shutdown(0);
