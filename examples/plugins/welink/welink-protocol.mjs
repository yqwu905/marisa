/**
 * WeLink AI 网关协议（Marisa 插件版）。
 *
 * 帧格式移植自 agent-welink 的 src/services/welink-gateway/protocol.ts：
 *   - 认证：AK/SK 经 HMAC-SHA256 签名，放进 WebSocket 子协议 auth.<base64url>
 *   - 注册：register → register_ok
 *   - 入站：invoke → create_session / chat
 *   - 出站私聊：tool_event 流式帧（message.updated / message.part.* / session.*）
 *   - 出站群聊：单帧 active_push + cloud text.done（带 atList，网关只对这种形态认 @）
 */

import { createHmac, randomUUID } from "node:crypto";

export const DEFAULT_GATEWAY_URL = "ws://api.inner.welink.huawei.com/appstore-gateway/ws/agent";
/** Marisa 单条文本上限 16384 字节，留出余量。 */
export const MAX_TEXT_BYTES = 16000;

/** AK/SK → WebSocket 子协议字符串。 */
export function authSubprotocol(ak, sk, options = {}) {
  const ts = String(Math.floor((options.now ?? Date.now()) / 1000));
  const nonce = options.nonce ?? randomUUID();
  const sign = createHmac("sha256", sk).update(`${ak}${ts}${nonce}`).digest("base64");
  return `auth.${Buffer.from(JSON.stringify({ ak, ts, nonce, sign }), "utf8").toString("base64url")}`;
}

export function registerFrame(config) {
  return {
    type: "register",
    deviceName: config.deviceName,
    os: config.os,
    toolType: config.toolType,
    toolVersion: config.toolVersion,
    macAddress: config.macAddress ?? "",
  };
}

export function heartbeatFrame(now = new Date()) {
  return { type: "heartbeat", timestamp: now.toISOString() };
}

export function sessionCreatedFrame(welinkSessionId, toolSessionId) {
  return {
    type: "session_created",
    welinkSessionId,
    toolSessionId,
    session: { sessionId: toolSessionId },
  };
}

/** imGroupId 可能是 `<群号>#<机器人账号>`，协议里只认纯群号。 */
export function groupIdOf(imGroupId) {
  if (!imGroupId) return "";
  const text = String(imGroupId);
  const cut = text.indexOf("#");
  return cut === -1 ? text : text.slice(0, cut);
}

/** 群聊正文常带 `@助手名 ` 前缀，去掉首段 mention 才是用户输入。 */
export function stripMentionPrefix(text, groupId) {
  if (!groupId || !text) return text;
  const matched = text.match(/^@\S+\s+(.*)$/s);
  return matched ? matched[1] : text;
}

/** 联系人编码：私聊 = 账号，群聊 = `账号#群号`（回写时据此还原路由）。 */
export function contactOf(account, groupId) {
  return groupId ? `${account}#${groupId}` : account;
}

export function parseContact(contact) {
  const cut = contact.lastIndexOf("#");
  if (cut <= 0) return { account: contact };
  return { account: contact.slice(0, cut), groupId: contact.slice(cut + 1) };
}

/** 按 UTF-8 字节截断，避免切断多字节字符。 */
export function truncateText(text, limit = MAX_TEXT_BYTES) {
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let out = "";
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > limit - 3) break;
    out += char;
    bytes += size;
  }
  return `${out}…`;
}

function extParam(extParameters) {
  const value = extParameters?.businessExtParam;
  if (!value) return undefined;
  if (typeof value === "object") return value;
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * chat 帧 → Marisa 入站消息。
 * @returns {{id: string, account: string, groupId: string, contact: string, text: string, toolSessionId: string} | null}
 */
export function inboundMessage(payload) {
  if (!payload || typeof payload !== "object") return null;
  const account = typeof payload.sendUserAccount === "string" ? payload.sendUserAccount.trim() : "";
  if (!account) return null;
  const groupId = groupIdOf(payload.imGroupId);
  const text = truncateText(
    stripMentionPrefix(typeof payload.text === "string" ? payload.text : "", groupId)
  ).trim();
  if (!text) return null;
  const ext = extParam(payload.extParameters);
  const externalId =
    (typeof payload.messageId === "string" && payload.messageId) ||
    (typeof ext?.businessMessageId === "string" && ext.businessMessageId) ||
    `wl_${randomUUID()}`;
  return {
    id: externalId,
    account,
    groupId,
    contact: contactOf(account, groupId),
    text,
    toolSessionId: typeof payload.toolSessionId === "string" ? payload.toolSessionId : "",
  };
}

function toolEvent(toolSessionId, type, properties) {
  return { type: "tool_event", toolSessionId, event: { type, properties } };
}

/** 私聊回复：流式词汇帧序列，与 agent-welink pushToSession 同序，末尾不发 tool_done。 */
export function directReplyFrames(toolSessionId, text, options = {}) {
  const created = options.now ?? Date.now();
  const messageId = `msg_${randomUUID()}`;
  const partId = `prt_${randomUUID()}`;
  const tokens = Math.ceil(text.length * 1.5);
  const part = (extra) => ({
    part: { id: partId, sessionID: toolSessionId, messageID: messageId, ...extra },
  });
  return [
    toolEvent(toolSessionId, "message.updated", {
      info: { id: messageId, sessionID: toolSessionId, role: "assistant", time: { created } },
    }),
    toolEvent(toolSessionId, "message.part.updated", part({ type: "step-start" })),
    toolEvent(toolSessionId, "message.part.updated", part({ type: "text", text: "" })),
    toolEvent(toolSessionId, "session.status", {
      sessionID: toolSessionId,
      status: { type: "busy" },
    }),
    toolEvent(toolSessionId, "message.part.delta", {
      sessionID: toolSessionId,
      messageID: messageId,
      partID: partId,
      field: "text",
      delta: text,
    }),
    toolEvent(toolSessionId, "message.part.updated", part({ type: "text", text })),
    toolEvent(toolSessionId, "message.part.updated", {
      part: {
        id: partId,
        sessionID: toolSessionId,
        messageID: messageId,
        type: "step-finish",
        tokens: {
          total: tokens,
          input: 0,
          output: tokens,
          reasoning: 0,
          cache: { write: 0, read: 0 },
        },
        cost: 0,
        reason: "stop",
      },
    }),
    toolEvent(toolSessionId, "session.status", {
      sessionID: toolSessionId,
      status: { type: "idle" },
    }),
    toolEvent(toolSessionId, "session.idle", { sessionID: toolSessionId }),
  ];
}

/** 群聊回复：单帧 active_push + cloud text.done，@ 提问方。 */
export function groupReplyFrame({ toolSessionId, text, groupId, account }) {
  const at = account ? `@${account} ` : "";
  return {
    type: "tool_event",
    ...(toolSessionId ? { toolSessionId } : {}),
    businessPushType: "active_push",
    businessSessionDomain: "im",
    businessType: "group",
    businessId: groupId,
    event: {
      protocol: "cloud",
      type: "text.done",
      properties: {
        messageId: `msg_${randomUUID()}`,
        partId: `prt_${randomUUID()}`,
        content: `${at}${text}`,
        ...(account ? { extParameters: { businessExtParam: { atList: [account] } } } : {}),
      },
    },
  };
}
