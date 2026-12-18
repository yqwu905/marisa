import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import type { HostClient } from "../host-client.js";
import { restoreSideMessage, SideHistory } from "../side-history.js";

function setup() {
  const manager = SessionManager.inMemory(process.cwd());
  let history = "";
  const offsets: number[] = [];
  const host = {
    call: vi.fn(async (_method: string, { offset, end }: { offset: number; end: number }) => {
      offsets.push(offset);
      return { text: Buffer.from(history).subarray(offset, end).toString() };
    }),
  } as unknown as HostClient;
  const side = new SideHistory(host, "s", manager);
  const append = (message: object) => {
    history += JSON.stringify({ type: "message", message }) + "\n";
    return Buffer.byteLength(history);
  };
  const messages = () => manager.buildSessionContext().messages.filter(m => m.role !== "custom");
  return { manager, host, side, append, offsets, messages };
}

const call = { role: "assistant", content: [
  { type: "thinking", thinking: "plan", thinkingSignature: "sig" },
  { type: "toolCall", name: "read", id: "a", arguments: { path: "one" } },
  { type: "toolCall", name: "read", id: "b", arguments: { path: "two" } },
], usage: { totalTokens: 4000 } };
const result = (id: string) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: id }] });

it("defers a partial tool group and restores the exact committed messages and offset", async () => {
  const { manager, host, side, append, offsets, messages } = setup();
  const before = append({ role: "user", content: "看文件" });
  append(call);
  const half = append(result("a"));
  await side.fork(half);
  expect(messages().map(m => m.role)).toEqual(["user"]);
  await side.stage(half);
  expect(side.apply()).toBe(false);
  const complete = append(result("b"));
  await side.stage(complete);
  expect(side.apply()).toBe(true);
  expect(offsets).toEqual([0, before]);
  expect(messages().map(m => m.role)).toEqual(["user", "assistant", "toolResult", "toolResult"]);
  expect(messages()[1]).toMatchObject({ content: call.content, usage: { totalTokens: 0 } });
  const stored = manager.getEntries().map(e => side.hide(e));
  expect(stored.some(e => e.type === "message")).toBe(false);
  const restored = SessionManager.inMemory(process.cwd(), undefined, [manager.getHeader()!, ...stored.map(restoreSideMessage)]);
  const reopened = new SideHistory(host, "s", restored);
  await reopened.fork(complete);
  await reopened.stage(complete);
  expect(reopened.apply()).toBe(false);
  expect(restored.buildSessionContext().messages).toEqual(manager.buildSessionContext().messages);
  expect(offsets).toEqual([0, before]);
});

it("keeps later turns when a parent tool was interrupted and coalesces queued updates once", async () => {
  const { side, append, offsets, messages } = setup();
  await side.fork(0);
  append(call);
  append(result("a"));
  const first = append({ role: "user", content: "after abort" });
  await side.stage(first);
  const next = append({ role: "user", content: "next" });
  await side.stage(next);
  expect(messages()).toHaveLength(0);
  side.apply();
  expect(messages()).toMatchObject([
    { role: "assistant", content: call.content.slice(0, 2) },
    result("a"), { content: "after abort" }, { content: "next" },
  ]);
  expect(side.apply()).toBe(false);
  expect(offsets).toEqual([0, first]);
  await expect(side.stage(first)).rejects.toThrow("Invalid parent history range");
});
