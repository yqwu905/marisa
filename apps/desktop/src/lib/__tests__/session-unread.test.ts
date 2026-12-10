import type { SessionStreamEvent } from "@marisa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearUnreadSessionIds,
  isUnreadSessionEvent,
  readUnreadSessionIds,
  writeUnreadSessionIds,
} from "../sessionUnread";

function rootEvent(payload: SessionStreamEvent["payload"]): SessionStreamEvent {
  return {
    sessionId: "root",
    rootSessionId: "root",
    timestamp: "2026-12-10T00:00:00.000Z",
    payload,
  };
}

describe("unread sessions", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("marks assistant replies and errors, including replies received after reconnecting", () => {
    const reply = rootEvent({ kind: "message_end", messageId: "reply", text: "Answer" });
    expect(isUnreadSessionEvent(reply, ["reply"])).toBe(true);
    expect(isUnreadSessionEvent(rootEvent({
      kind: "message_end",
      messageId: "reply",
      text: "Answer",
      stopReason: "stop",
    }))).toBe(true);
    expect(isUnreadSessionEvent(rootEvent({ kind: "error", message: "Failed" }))).toBe(true);
  });

  it("ignores user prompts, empty replies, child replies and idle snapshots", () => {
    const reply = rootEvent({ kind: "message_end", messageId: "user", text: "Prompt" });
    expect(isUnreadSessionEvent(reply, ["reply"])).toBe(false);
    expect(isUnreadSessionEvent(rootEvent({
      kind: "message_end",
      messageId: "reply",
      text: " ",
      stopReason: "toolUse",
    }), ["reply"])).toBe(false);
    expect(isUnreadSessionEvent({ ...reply, sessionId: "child" }, ["user"])).toBe(false);
    expect(isUnreadSessionEvent(rootEvent({ kind: "status_changed", status: "idle" }))).toBe(false);
  });

  it("persists unread IDs and only clears the sessions that were read or removed", () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    const unread = new Set(["root", "other", "deleted"]);
    writeUnreadSessionIds(unread);
    expect(readUnreadSessionIds()).toEqual(unread);

    const remaining = clearUnreadSessionIds(unread, new Set(["root", "deleted"]));
    expect(remaining).toEqual(new Set(["other"]));
    expect(clearUnreadSessionIds(remaining, new Set(["root"]))).toBe(remaining);
  });
});
