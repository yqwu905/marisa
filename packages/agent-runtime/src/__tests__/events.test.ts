import { expect, it } from "vitest";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { SessionEventPayload } from "@marisa/shared";
import { eventTranslator } from "../session-events.js";

it("correlates thinking and text, converts cumulative tool output to deltas and surfaces errors", () => {
  const events: SessionEventPayload[] = [];
  const translate = eventTranslator(e => events.push(e));
  const msg = { role: "assistant", timestamp: 1, content: [{ type: "thinking", thinking: "think" }, { type: "text", text: "say" }],
    stopReason: "error", errorMessage: "fixture error" };
  for (const frame of [
    { type: "message_start", message: msg },
    { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "think" } },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "say" } },
    { type: "message_end", message: msg },
    ...["one", "one two"].map(text => ({ type: "tool_execution_update", toolCallId: "tool", partialResult: { content: [{ type: "text", text }] } })),
  ]) translate(frame as AgentSessionEvent);
  const first = events[0];
  expect(first.kind).toBe("message_start");
  const id = first.kind === "message_start" && first.messageId;
  expect(events.slice(1)).toEqual([
    { kind: "thinking_delta", messageId: id, delta: "think" }, { kind: "text_delta", messageId: id, delta: "say" },
    { kind: "message_end", messageId: id, text: "say", thinking: "think" }, { kind: "error", message: "fixture error" },
    { kind: "tool_update", toolCallId: "tool", outputDelta: "one" }, { kind: "tool_update", toolCallId: "tool", outputDelta: " two" },
  ]);
});
