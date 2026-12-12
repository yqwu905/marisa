import { randomUUID } from "node:crypto";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { MessageTokenUsage, SessionEventPayload, TurnOutcome } from "@marisa/shared";
import { isRecord } from "./rpc-transport.js";
import { splitToolArguments } from "./tools/intent.js";

function textOf(value: unknown, kind = "text"): string {
  if (typeof value === "string") return kind === "text" ? value : "";
  if (!Array.isArray(value)) return "";
  return value.flatMap(block => isRecord(block) && block.type === kind && typeof block[kind] === "string" ? [block[kind]] : []).join("");
}

function count(n: number | undefined): number {
  return n !== undefined && Number.isFinite(n) && n > 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n)) : 0;
}

function rate(tokens: number, ms: number | null): number | null {
  return tokens > 0 && ms !== null && ms > 0 ? Math.round(tokens * 10_000 / ms) / 10 : null;
}

function messageUsage(m: AssistantMessage, startedAt: number | null, firstTokenAt: number | null,
  lastTokenAt: number | null, deltaCount: number): MessageTokenUsage {
  const now = performance.now();
  const inputTokens = count(m.usage.input);
  const outputTokens = count(m.usage.output);
  const cacheReadTokens = count(m.usage.cacheRead);
  const cacheWriteTokens = count(m.usage.cacheWrite);
  const model = m.responseModel ?? m.model ?? null;
  const durationMs = m.durationMs !== undefined && Number.isSafeInteger(m.durationMs) && m.durationMs > 0
    ? m.durationMs : startedAt === null ? null : Math.round(now - startedAt);
  const ttftMs = startedAt !== null && firstTokenAt !== null
    ? Math.max(0, Math.round(firstTokenAt - startedAt)) : null;
  const rawOutputSpanMs = firstTokenAt !== null && lastTokenAt !== null && deltaCount >= 2
    ? lastTokenAt - firstTokenAt : 0;
  const generationDurationMs = rawOutputSpanMs >= 50 ? Math.round(rawOutputSpanMs) : null;
  const cost = m.usage.cost?.total;
  return {
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens: count(m.usage.reasoning),
    totalTokens: count(m.usage.totalTokens) || count(inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens),
    costUsd: Number.isFinite(cost) && cost >= 0 ? cost : 0,
    provider: m.provider ?? null, model: m.provider && model && !model.startsWith(`${m.provider}/`) ? `${m.provider}/${model}` : model,
    durationMs, ttftMs, generationDurationMs,
    outputTokensPerSec: rate(outputTokens, generationDurationMs ?? durationMs),
  };
}

export function eventTranslator(emit: (event: SessionEventPayload) => void,
  entryIdFor?: (message: AssistantMessage) => string | undefined,
  onUnpersistedUsage?: (message: AssistantMessage, messageId: string, usage: MessageTokenUsage) => void,
  onAssistantMessageEnd?: (message: AssistantMessage, messageId: string) => void) {
  const ids = { user: "", assistant: "" };
  let startedAt: number | null = null;
  let lastTokenAt: number | null = null;
  let firstTokenAt: number | null = null;
  let outputDeltaCount = 0;
  let lastProgressAt = 0;
  const toolOutputs = new Map<string, string>();
  let outcome: TurnOutcome = "completed";
  let detail: string | undefined;
  const fail = (message: string) => {
    outcome = "failed";
    detail = message;
    emit({ kind: "error", message });
  };
  return (event: AgentSessionEvent | { type: "prompt_error"; message: string }) => {
    switch (event.type) {
      case "prompt_error": return fail(event.message);
      case "agent_start":
        outcome = "completed";
        detail = undefined;
        return emit({ kind: "status_changed", status: "running" });
      case "turn_start":
        startedAt = performance.now();
        return;
      case "message_start": {
        const role = event.message.role;
        if (role === "assistant" || role === "user") {
          if (role === "assistant") {
            startedAt ??= performance.now();
            lastTokenAt = firstTokenAt = null;
            outputDeltaCount = 0;
            lastProgressAt = 0;
          }
          ids[role] = randomUUID();
          emit({ kind: "message_start", messageId: ids[role], role });
        }
        return;
      }
      case "message_update": {
        const update = event.assistantMessageEvent;
        if (update.type === "thinking_delta" || update.type === "text_delta") {
          emit({ kind: update.type, messageId: ids.assistant, delta: update.delta });
        }
        if (update.type === "thinking_delta" || update.type === "text_delta" || update.type === "toolcall_delta") {
          const now = performance.now();
          firstTokenAt ??= now;
          lastTokenAt = now;
          outputDeltaCount++;
          const outputTokens = count(update.partial?.usage?.output);
          if (outputTokens > 0 && now - lastProgressAt >= 250) {
            lastProgressAt = now;
            const elapsed = now - firstTokenAt;
            emit({ kind: "usage_progress", messageId: ids.assistant, outputTokens, elapsedMs: Math.round(elapsed),
              outputTokensPerSec: elapsed >= 50 ? rate(outputTokens, elapsed) : null, estimated: false });
          }
        }
        return;
      }
      case "message_end": {
        const m = event.message;
        if (m.role === "assistant" || m.role === "user") {
          const entryId = m.role === "assistant" ? entryIdFor?.(m) : undefined;
          const usage = m.role === "assistant" && m.usage
            ? messageUsage(m, startedAt, firstTokenAt, lastTokenAt, outputDeltaCount) : undefined;
          if (m.role === "assistant" && !entryId) {
            onAssistantMessageEnd?.(m, ids.assistant);
            if (usage) onUnpersistedUsage?.(m, ids.assistant, usage);
          }
          const images =
            m.role === "user" && Array.isArray(m.content)
              ? m.content.filter((i) => i.type === "image")
              : [];
          emit({
            kind: "message_end",
            messageId: ids[m.role],
            text: textOf(m.content),
            thinking: textOf(m.content, "thinking") || null,
            ...(images.length ? { images } : {}),
            ...(entryId ? { entryId } : {}),
            ...(m.role === "assistant" &&
            (m.usage || entryId) &&
            Number.isSafeInteger(m.timestamp) &&
            m.timestamp > 0
              ? { assistantTimestampMs: m.timestamp }
              : {}),
            ...(m.role === "assistant" && m.stopReason ? { stopReason: m.stopReason } : {}),
            ...(usage ? { usage } : {}),
          });
          if (m.role === "assistant") {
            startedAt = lastTokenAt = firstTokenAt = null;
            outputDeltaCount = 0;
            if (m.stopReason === "error") return fail(m.errorMessage || "Model request failed");
            outcome = m.stopReason === "aborted" ? "aborted" : "completed";
            detail = undefined;
          }
        }
        return;
      }
      case "tool_execution_start":
        return emit({ kind: "tool_start", toolCallId: event.toolCallId, toolName: event.toolName,
          ...splitToolArguments(isRecord(event.args) ? event.args : {}) });
      case "tool_execution_update": {
        const output = textOf(event.partialResult?.content);
        const previous = toolOutputs.get(event.toolCallId) ?? "";
        toolOutputs.set(event.toolCallId, output);
        return emit({ kind: "tool_update", toolCallId: event.toolCallId, outputDelta: output.startsWith(previous) ? output.slice(previous.length) : output });
      }
      case "tool_execution_end": {
        toolOutputs.delete(event.toolCallId);
        const { content, details } = event.result ?? {};
        return emit({ kind: "tool_end", toolCallId: event.toolCallId, toolName: event.toolName,
          ...(typeof event.durationMs === "number" && Number.isFinite(event.durationMs) && event.durationMs >= 0
            ? { durationMs: Math.min(Number.MAX_SAFE_INTEGER, Math.round(event.durationMs)) } : {}),
          output: textOf(content), isError: event.isError, diff: details?.diff, patch: details?.patch,
          ...(isRecord(details) && [null, Object.prototype].includes(Object.getPrototypeOf(details)) ? { details } : {}) });
      }
      case "turn_end": return emit({ kind: "turn_end" });
      case "agent_end": if (!event.willRetry) emit({ kind: "agent_end" }); return;
      case "agent_settled": {
        const settledOutcome = event.aborted ? "aborted" : outcome;
        const settledDetail = detail;
        // An admitted prompt can finish before its first agent_start.
        outcome = "completed";
        detail = undefined;
        return emit({ kind: "status_changed", status: "idle", outcome: settledOutcome,
          ...(settledOutcome === "failed" && settledDetail ? { detail: settledDetail } : {}) });
      }
      case "compaction_end": if (event.errorMessage) fail(event.errorMessage); return;
    }
  };
}
