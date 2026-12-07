import { expect, it, vi } from "vitest";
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
    { kind: "message_end", messageId: id, text: "say", thinking: "think", stopReason: "error" }, { kind: "error", message: "fixture error" },
    { kind: "tool_update", toolCallId: "tool", outputDelta: "one" }, { kind: "tool_update", toolCallId: "tool", outputDelta: " two" },
  ]);
});

it("settles with the last assistant result, compaction failure, or cancellation", () => {
  const events: SessionEventPayload[] = [];
  const translate = eventTranslator(e => events.push(e));
  const end = (stopReason: string, errorMessage?: string) => translate({ type: "message_end",
    message: { role: "assistant", content: [], stopReason, errorMessage } } as unknown as AgentSessionEvent);
  const compactError = () => translate({ type: "compaction_end", errorMessage: "compaction failed" } as AgentSessionEvent);
  const settle = (expected: object) => {
    translate({ type: "agent_settled", aborted: false });
    expect(events.at(-1)).toEqual({ kind: "status_changed", status: "idle", ...expected });
  };

  translate({ type: "agent_start" });
  end("error", "provider failed");
  settle({ outcome: "failed", detail: "provider failed" });
  translate({ type: "agent_start" });
  settle({ outcome: "completed" });
  translate({ type: "agent_start" });
  end("error");
  settle({ outcome: "failed", detail: "Model request failed" });
  translate({ type: "agent_start" });
  end("error", "transient");
  compactError();
  translate({ type: "prompt_error", message: "accepted prompt failed" });
  end("stop");
  settle({ outcome: "completed" });
  translate({ type: "agent_start" });
  compactError();
  settle({ outcome: "failed", detail: "compaction failed" });
  translate({ type: "agent_start" });
  end("aborted");
  settle({ outcome: "aborted" });
});

it("measures the first output delta, throttles provider counts, and keeps reasoning within output", () => {
  let now = 1000;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    const events: SessionEventPayload[] = [];
    const translate = eventTranslator(e => events.push(e), () => "persisted-id");
    const send = (event: unknown) => translate(event as AgentSessionEvent);
    const message = { role: "assistant", timestamp: 123, content: [], provider: "openai", model: "alias", responseModel: "actual",
      usage: { input: 12, output: 30, reasoning: 10, cacheRead: 5, cacheWrite: 3, totalTokens: 0, cost: { total: 0.12 } } };
    send({ type: "turn_start" });
    now = 1060;
    send({ type: "message_start", message });
    const delta = (ms: number, type: string, output: number) => {
      now = ms;
      send({ type: "message_update", assistantMessageEvent: { type, delta: "x", partial: { usage: { output } } } });
    };
    delta(1100, "thinking_delta", 1);
    delta(1250, "text_delta", 7);
    delta(1350, "toolcall_delta", 15);
    now = 1600;
    send({ type: "message_end", message });
    expect(events.filter(e => e.kind === "usage_progress")).toEqual([
      { kind: "usage_progress", messageId: expect.any(String), elapsedMs: 0, outputTokens: 1, outputTokensPerSec: null, estimated: false },
      { kind: "usage_progress", messageId: expect.any(String), elapsedMs: 250, outputTokens: 15, outputTokensPerSec: 60, estimated: false },
    ]);
    expect(events.at(-1)).toMatchObject({ kind: "message_end", entryId: "persisted-id", assistantTimestampMs: 123, usage: {
      model: "openai/actual", provider: "openai", inputTokens: 12, outputTokens: 30, reasoningTokens: 10,
      cacheReadTokens: 5, cacheWriteTokens: 3, totalTokens: 50, costUsd: 0.12,
      durationMs: 600, ttftMs: 100, generationDurationMs: 250, outputTokensPerSec: 120,
    } });
    send({ type: "message_start", message });
    delta(1650, "toolcall_delta", 0);
    now = 2800;
    send({ type: "message_end", message: { ...message, responseModel: "other/full", durationMs: 25,
      usage: { output: 20, input: -1, totalTokens: 99, cost: { total: -1 } } } });
    expect(events.at(-1)).toMatchObject({ usage: { model: "openai/other/full", inputTokens: 0, totalTokens: 99,
      costUsd: 0, durationMs: 25, ttftMs: 50, generationDurationMs: null, outputTokensPerSec: 800 } });
  } finally {
    clock.mockRestore();
  }
});

it("measures TTFT from turn start and falls back to provider duration for closely spaced chunks", () => {
  let now = 1000;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    const events: SessionEventPayload[] = [];
    const translate = eventTranslator(e => events.push(e));
    const send = (event: unknown) => translate(event as AgentSessionEvent);
    const message = { role: "assistant", content: [], durationMs: 200, usage: { output: 10 } };
    send({ type: "turn_start" });
    now = 1500;
    send({ type: "message_start", message });
    for (now of [1550, 1599.6]) {
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } });
    }
    send({ type: "message_end", message });
    expect(events.at(-1)).toMatchObject({ kind: "message_end", usage: {
      ttftMs: 550, durationMs: 200, generationDurationMs: null, outputTokensPerSec: 50,
    } });
  } finally {
    clock.mockRestore();
  }
});

it("leaves unavailable output rates null for usage-only completions", () => {
  const events: SessionEventPayload[] = [];
  const translate = eventTranslator(e => events.push(e));
  for (const [output, durationMs] of [[2, undefined], [0, 50]] as const) {
    translate({ type: "message_end", message: { role: "assistant", content: [], durationMs,
      usage: { input: 2, output } } } as unknown as AgentSessionEvent);
  }
  expect(events).toMatchObject([
    { kind: "message_end", usage: { provider: null, model: null, durationMs: null, ttftMs: null,
      generationDurationMs: null, outputTokensPerSec: null, totalTokens: 4 } },
    { kind: "message_end", usage: { durationMs: 50, outputTokensPerSec: null, totalTokens: 2 } },
  ]);
});


it("keeps provider-qualified models distinct and caps counts at the JS safe integer", () => {
  const events: SessionEventPayload[] = [];
  const translate = eventTranslator(e => events.push(e));
  for (const provider of ["openrouter", "anthropic"]) {
    translate({ type: "message_end", message: { role: "assistant", provider, model: "anthropic/claude-sonnet-4-5",
      usage: { input: 1e25, output: 5 } } } as unknown as AgentSessionEvent);
  }
  expect(events).toMatchObject(["openrouter/anthropic/claude-sonnet-4-5", "anthropic/claude-sonnet-4-5"]
    .map(model => ({ usage: { model, inputTokens: Number.MAX_SAFE_INTEGER, totalTokens: Number.MAX_SAFE_INTEGER } })));
});

it("rounds and caps tool durations, omitting missing or invalid observations", () => {
  const events: SessionEventPayload[] = [];
  const send = eventTranslator(e => events.push(e));
  for (const durationMs of [0, 1.5, Infinity, NaN, -1, undefined, 1e30]) {
    send({ type: "tool_execution_end", toolName: "read", toolCallId: "t", result: {}, isError: false, durationMs } as AgentSessionEvent);
  }
  expect(events.map(e => e.kind === "tool_end" && e.durationMs)).toEqual([0, 2, undefined, undefined, undefined, undefined, Number.MAX_SAFE_INTEGER]);
});
