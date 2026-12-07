import { createHash } from "node:crypto";
import { toToolDeclaration } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { calculateContextTokens, estimateTokens, type AgentSession, type SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionContextUsage } from "@marisa/shared";

export const CONTEXT_INPUTS_ENTRY_TYPE = "marisa-context-inputs";

export function recordContextInputs(manager: SessionManager, entryId: string, signature: string) {
  manager.appendCustomEntry(CONTEXT_INPUTS_ENTRY_TYPE, { entryId, signature });
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let quarters = 0;
  for (const char of text) {
    const cjk = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/u.test(char);
    quarters += cjk ? 3 : 1;
  }
  return Math.max(1, Math.round(quarters / 4));
}

function messageTokens(message: AgentMessage): number {
  switch (message.role) {
    case "system": return 0;
    case "compactionSummary":
    case "branchSummary": return estimateTextTokens(message.summary);
    case "bashExecution": return message.excludeFromContext ? 0 : estimateTextTokens(message.command + message.output);
    default: {
      const content = message.content;
      if (typeof content === "string") return estimateTextTokens(content);
      let images = 0;
      let text = "";
      for (const block of content ?? []) {
        switch (block.type) {
          case "image": images++; break;
          case "text": text += block.text; break;
          case "thinking": text += block.thinking; break;
          case "toolCall": text += block.name + JSON.stringify(block.arguments); break;
        }
      }
      return estimateTextTokens(text) + images * 1200;
    }
  }
}

export function modelContextWindow(size?: number): number | null {
  return size !== undefined && Number.isFinite(size) && Math.floor(size) > 0 ? Math.floor(size) : null;
}

export function modelId(provider: string | undefined, id: string | undefined) {
  if (!id) return null;
  return provider && !id.startsWith(provider + "/") ? provider + "/" + id : id;
}

export function contextInputs(pi: AgentSession, systemPrompt: string) {
  const definitions = pi.agent.state.tools.map(tool => JSON.stringify(toToolDeclaration(tool)));
  return {
    signature: createHash("sha256").update(JSON.stringify([systemPrompt, definitions])).digest("hex"),
    systemPromptTokens: estimateTextTokens(systemPrompt),
    toolDefinitionsTokens: definitions.reduce((sum, definition) => sum + estimateTextTokens(definition), 0),
  };
}

export function measureContextUsage(pi: AgentSession, systemPrompt: string,
  responseInputs?: WeakMap<object, string>): SessionContextUsage {
  const inputs = contextInputs(pi, systemPrompt);
  const { systemPromptTokens, toolDefinitionsTokens } = inputs;
  const model = modelId(pi.model?.provider, pi.model?.id);
  const projection = pi.sessionManager.buildSessionProjection();
  const conversationTokens = projection.messages.reduce((sum, message) => sum + messageTokens(message), 0);
  const branch = pi.sessionManager.getBranch();
  const persistedSignatures = new Map<string, string>();
  for (const entry of branch) {
    if (entry.type === "custom" && entry.customType === CONTEXT_INPUTS_ENTRY_TYPE && entry.data && typeof entry.data === "object") {
      const data = entry.data as { entryId?: unknown; signature?: unknown };
      if (typeof data.entryId === "string" && typeof data.signature === "string") {
        persistedSignatures.set(data.entryId, data.signature);
      }
    }
  }
  const boundary = branch.findLastIndex(entry => entry.type === "compaction" || entry.type === "context_edit" || entry.type === "model_change");
  // Retained messages can appear after the summary in the projection despite preceding it on disk.
  const validIds = new Set(branch.slice(boundary + 1).map(entry => entry.id));
  let measured: number | null = null;
  for (const { sourceEntry, messages } of projection.entries) {
    for (const message of messages) {
      if (message.role === "assistant" && validIds.has(sourceEntry.id) && message.usage &&
          message.stopReason !== "error" && message.stopReason !== "aborted") {
        const usage = calculateContextTokens(message.usage);
        if (Number.isFinite(usage) && usage > 0) {
          const signature = responseInputs?.get(message) ?? persistedSignatures.get(sourceEntry.id);
          const modelMatches = !model || modelId(message.provider, message.model) === model;
          const inputsMatch = signature === inputs.signature;
          measured = modelMatches && inputsMatch && usage >= systemPromptTokens + toolDefinitionsTokens ? usage : null;
          continue;
        }
      }
      if (measured !== null) {
        // Pi estimates the tail of a provider measurement with its own chars/4 rounding.
        measured += estimateTokens(message) ?? 0;
      }
    }
  }
  return {
    usedTokens: Math.min(Number.MAX_SAFE_INTEGER, measured ?? systemPromptTokens + toolDefinitionsTokens + conversationTokens),
    contextWindow: modelContextWindow(pi.model?.contextWindow), systemPromptTokens, toolDefinitionsTokens, conversationTokens,
    model, isEstimated: measured === null,
    inputSignature: inputs.signature,
    updatedAt: new Date().toISOString(),
  };
}
