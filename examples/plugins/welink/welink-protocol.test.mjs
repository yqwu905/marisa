import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  MAX_TEXT_BYTES,
  authSubprotocol,
  contactOf,
  directReplyFrames,
  groupIdOf,
  groupReplyFrame,
  heartbeatFrame,
  inboundMessage,
  parseContact,
  registerFrame,
  sessionCreatedFrame,
  stripMentionPrefix,
  truncateText,
} from "./welink-protocol.mjs";

test("auth subprotocol carries an HMAC-SHA256 signature", () => {
  const subprotocol = authSubprotocol("AK1", "SK1", { now: 1_700_000_000_000, nonce: "n-1" });
  assert.ok(subprotocol.startsWith("auth."));
  const payload = JSON.parse(
    Buffer.from(subprotocol.slice("auth.".length), "base64url").toString("utf8")
  );
  assert.deepEqual(Object.keys(payload).sort(), ["ak", "nonce", "sign", "ts"]);
  assert.equal(payload.ak, "AK1");
  assert.equal(payload.ts, "1700000000");
  assert.equal(payload.nonce, "n-1");
  assert.equal(
    payload.sign,
    createHmac("sha256", "SK1").update("AK11700000000n-1").digest("base64")
  );
});

test("register and heartbeat frames match the gateway vocabulary", () => {
  assert.deepEqual(registerFrame({ deviceName: "host", os: "win32", toolType: "marisa", toolVersion: "1.0.0" }), {
    type: "register",
    deviceName: "host",
    os: "win32",
    toolType: "marisa",
    toolVersion: "1.0.0",
    macAddress: "",
  });
  assert.deepEqual(heartbeatFrame(new Date("2026-01-02T03:04:05.000Z")), {
    type: "heartbeat",
    timestamp: "2026-01-02T03:04:05.000Z",
  });
  assert.deepEqual(sessionCreatedFrame("wl-1", "tool-1"), {
    type: "session_created",
    welinkSessionId: "wl-1",
    toolSessionId: "tool-1",
    session: { sessionId: "tool-1" },
  });
});

test("group ids drop the bot suffix and contacts stay reversible", () => {
  assert.equal(groupIdOf("995918#dig_00519331"), "995918");
  assert.equal(groupIdOf("995918"), "995918");
  assert.equal(groupIdOf(undefined), "");
  assert.equal(contactOf("w1", "995918"), "w1#995918");
  assert.equal(contactOf("w1", ""), "w1");
  assert.deepEqual(parseContact("w1#995918"), { account: "w1", groupId: "995918" });
  assert.deepEqual(parseContact("w1"), { account: "w1" });
});

test("group text loses its leading mention and keeps inner @", () => {
  assert.equal(stripMentionPrefix("@Marisa 请看这里", "995918"), "请看这里");
  assert.equal(stripMentionPrefix("@Marisa", "995918"), "@Marisa");
  assert.equal(stripMentionPrefix("@Marisa 请看 @w2", "995918"), "请看 @w2");
  assert.equal(stripMentionPrefix("@Marisa 私聊保留", ""), "@Marisa 私聊保留");
});

test("direct chat maps to one Marisa message", () => {
  const inbound = inboundMessage({
    text: "  帮我看看日志 ",
    sendUserAccount: "w1",
    messageId: "m-1",
    toolSessionId: "tool-1",
  });
  assert.deepEqual(inbound, {
    id: "m-1",
    account: "w1",
    groupId: "",
    contact: "w1",
    text: "帮我看看日志",
    toolSessionId: "tool-1",
  });
  assert.equal(inboundMessage({ text: "  ", sendUserAccount: "w1" }), null);
  assert.equal(inboundMessage({ text: "hi" }), null);
});

test("group chat encodes the group into the sender and keeps platform ids", () => {
  const inbound = inboundMessage({
    text: "@Marisa 这次构建挂了",
    sendUserAccount: "w1",
    imGroupId: "995918#dig_00519331_mqrnttko",
    toolSessionId: "tool-9",
    extParameters: { businessExtParam: '{"businessMessageId":"biz-7"}' },
  });
  assert.equal(inbound.contact, "w1#995918");
  assert.equal(inbound.groupId, "995918");
  assert.equal(inbound.text, "这次构建挂了");
  assert.equal(inbound.id, "biz-7");
});

test("long text is truncated on character boundaries", () => {
  const text = "好".repeat(MAX_TEXT_BYTES);
  const cut = truncateText(text);
  assert.ok(Buffer.byteLength(cut, "utf8") <= MAX_TEXT_BYTES);
  assert.ok(cut.endsWith("…"));
  assert.ok(!cut.includes("\uFFFD"));
});

test("group replies use one active_push frame with the asker in atList", () => {
  const frame = groupReplyFrame({
    toolSessionId: "tool-1",
    text: "构建已修复",
    groupId: "995918",
    account: "w1",
  });
  assert.equal(frame.type, "tool_event");
  assert.equal(frame.businessPushType, "active_push");
  assert.equal(frame.businessSessionDomain, "im");
  assert.equal(frame.businessType, "group");
  assert.equal(frame.businessId, "995918");
  assert.equal(frame.toolSessionId, "tool-1");
  assert.equal(frame.event.protocol, "cloud");
  assert.equal(frame.event.type, "text.done");
  assert.equal(frame.event.properties.content, "@w1 构建已修复");
  assert.deepEqual(frame.event.properties.extParameters.businessExtParam.atList, ["w1"]);
  assert.match(frame.event.properties.messageId, /^msg_/);
  assert.match(frame.event.properties.partId, /^prt_/);
});

test("direct replies replay the streaming vocabulary in order", () => {
  const frames = directReplyFrames("tool-1", "完成", { now: 1 });
  assert.deepEqual(
    frames.map((frame) => frame.event.type),
    [
      "message.updated",
      "message.part.updated",
      "message.part.updated",
      "session.status",
      "message.part.delta",
      "message.part.updated",
      "message.part.updated",
      "session.status",
      "session.idle",
    ]
  );
  assert.ok(frames.every((frame) => frame.toolSessionId === "tool-1"));
  const delta = frames.find((frame) => frame.event.type === "message.part.delta");
  assert.equal(delta.event.properties.delta, "完成");
  assert.equal(delta.event.properties.field, "text");
  const finish = frames.at(-3).event.properties.part;
  assert.equal(finish.type, "step-finish");
  assert.ok(finish.tokens.output > 0);
  assert.equal(frames.at(-3).event.properties.part.sessionID, "tool-1");
  assert.equal(frames.at(-1).event.properties.sessionID, "tool-1");
});
