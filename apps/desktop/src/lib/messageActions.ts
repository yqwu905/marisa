import type { ChatMessageView } from "@marisa/shared";

export interface AssistantMessageActionState {
  canCopy: boolean;
  copyText: string;
  canFork: boolean;
  forkTargetId: string;
  showBar: boolean;
}

export interface ResolveAssistantMessageActionsOptions {
  isRunning: boolean;
  activeStreamingMessageId?: string | null;
  allowFork?: boolean;
}

function hasMeaningfulAssistantOutput(msg: ChatMessageView): boolean {
  if (msg.content.trim().length > 0) return true;
  if (msg.thinking && msg.thinking.trim().length > 0) return true;
  if (msg.toolCalls && msg.toolCalls.length > 0) return true;
  if (msg.usage != null) return true;
  return false;
}

/**
 * Determine which assistant messages have completed model output and should display
 * copy / fork actions.
 *
 * Actions appear only on the final assistant message of each completed turn:
 * - Past turns (any assistant turn followed by a later user message) are already finished.
 * - The latest turn is finished once the session is no longer running and the message is
 *   not actively streaming or executing a tool call.
 */
export function resolveAssistantMessageActions(
  messages: readonly ChatMessageView[],
  options: ResolveAssistantMessageActionsOptions
): Map<string, AssistantMessageActionState> {
  const { isRunning, activeStreamingMessageId = null, allowFork = true } = options;
  const result = new Map<string, AssistantMessageActionState>();

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;

    // Look ahead until the next user message (turn boundary).
    let hasLaterAssistantInTurn = false;
    let hasLaterUserMessage = false;
    for (let j = i + 1; j < messages.length; j += 1) {
      const next = messages[j];
      if (next.role === "user") {
        hasLaterUserMessage = true;
        break;
      }
      if (next.role === "assistant" && hasMeaningfulAssistantOutput(next)) {
        hasLaterAssistantInTurn = true;
        break;
      }
    }

    // Intermediate assistant step within a multi-step tool loop: wait for the turn's final output.
    if (hasLaterAssistantInTurn) continue;

    // Latest turn is still in progress.
    if (!hasLaterUserMessage && isRunning) continue;

    // Active delta streaming on this message.
    if (activeStreamingMessageId && msg.id === activeStreamingMessageId) continue;

    if (!hasMeaningfulAssistantOutput(msg)) continue;

    const hasRunningTool = Boolean(
      msg.toolCalls?.some((tc) => tc.status === "running")
    );
    if (hasRunningTool) continue;

    const canCopy = msg.content.trim().length > 0;
    const forkTargetId = msg.entryId?.trim() || msg.id;
    const canFork = Boolean(allowFork && forkTargetId);

    if (!canCopy && !canFork) continue;

    result.set(msg.id, {
      canCopy,
      copyText: msg.content,
      canFork,
      forkTargetId,
      showBar: true,
    });
  }

  return result;
}
