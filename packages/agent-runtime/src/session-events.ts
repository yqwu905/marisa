import { randomUUID } from "node:crypto";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { SessionEventPayload } from "@marisa/shared";
import { isRecord } from "./rpc-transport.js";

function textOf(value: unknown, kind = "text"): string {
  if (typeof value === "string") return kind === "text" ? value : "";
  if (!Array.isArray(value)) return "";
  return value.flatMap(block => isRecord(block) && block.type === kind && typeof block[kind] === "string" ? [block[kind]] : []).join("");
}

export function eventTranslator(emit: (event: SessionEventPayload) => void) {
  const ids = { user: "", assistant: "" };
  const toolOutputs = new Map<string, string>();
  return (event: AgentSessionEvent) => {
    switch (event.type) {
      case "agent_start": return emit({ kind: "status_changed", status: "running" });
      case "message_start": {
        const role = event.message.role;
        if (role === "assistant" || role === "user") {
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
        return;
      }
      case "message_end": {
        const m = event.message;
        if (m.role === "assistant" || m.role === "user") {
          emit({ kind: "message_end", messageId: ids[m.role], text: textOf(m.content), thinking: textOf(m.content, "thinking") || null });
          if (m.role === "assistant" && m.stopReason === "error") emit({ kind: "error", message: m.errorMessage || "Model request failed" });
        }
        return;
      }
      case "tool_execution_start":
        return emit({ kind: "tool_start", toolCallId: event.toolCallId, toolName: event.toolName, args: event.args });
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
          output: textOf(content), isError: event.isError, diff: details?.diff, patch: details?.patch });
      }
      case "turn_end": return emit({ kind: "turn_end" });
      case "agent_end": if (!event.willRetry) emit({ kind: "agent_end" }); return;
      case "agent_settled": return emit({ kind: "status_changed", status: "idle" });
      case "compaction_end": if (event.errorMessage) emit({ kind: "error", message: event.errorMessage }); return;
    }
  };
}
