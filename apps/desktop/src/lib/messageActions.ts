import type { ChatMessageView } from "@marisa/shared";

export interface ForkFallbackHint {
  uiMessageId: string;
  assistantOrdinal: number;
  content: string;
  toolCallIds?: string[];
  /** 0-based occurrence index of matching `(content, toolCallIds)` among assistant messages. */
  sameContentOccurrence?: number;
  /**
   * Whether the local UI message list is known to contain the complete history from Turn 1.
   * When `false` (e.g. initial history load was interrupted by a live stream event), ordinal
   * and content-occurrence matching are disabled so earlier identical replies are never chosen.
   */
  historyComplete?: boolean;
}

export interface AssistantMessageActionState {
  canCopy: boolean;
  copyText: string;
  canFork: boolean;
  /**
   * Authoritative persisted JSONL entry ID when known.
   * `null` explicitly indicates a live-streamed message whose persistence mapping
   * has not arrived yet (must be resolved from authoritative history before forking).
   */
  forkTargetId: string | null;
  /** 0-based index among all assistant messages in the current message list. */
  assistantOrdinal: number;
  /** 0-based occurrence index of matching `(content, toolCallIds)` among assistant messages. */
  sameContentOccurrence: number;
  showBar: boolean;
}

export interface ResolveAssistantMessageActionsOptions {
  isRunning: boolean;
  activeStreamingMessageId?: string | null;
  allowFork?: boolean;
}

export interface HistoryLoadGuardState {
  hasStreamingMessage: boolean;
  hasActiveTurnAssistants: boolean;
  isSessionActive: boolean;
  hasLocalMessages: boolean;
}

/**
 * Decide whether a persisted-history reload (`get_session_messages`) must be skipped to avoid
 * wiping an active live reply, in-flight tool call, or queued prompt, and whether a completed
 * reload may mark the session's history as complete.
 */
export function evaluateHistoryLoadGuard(state: HistoryLoadGuardState): {
  skipLoad: boolean;
  markHistoryComplete: boolean;
} {
  const skipLoad =
    state.hasStreamingMessage ||
    state.hasActiveTurnAssistants ||
    (state.isSessionActive && state.hasLocalMessages);
  return {
    skipLoad,
    markHistoryComplete: !skipLoad && !state.isSessionActive,
  };
}

export interface ResyncTurnReconcileInput {
  candidateSessionIds: Iterable<string>;
  resyncSeq: number;
  touchSeqBySession: Readonly<Record<string, number>>;
  /**
   * Returns `true` only when the post-reconnect refresh confirmed that the session is no longer
   * active (or was deleted). Returns `false` when still active or when refresh failed/omitted it.
   */
  isConfirmedInactive: (sessionId: string) => boolean;
}

/**
 * After a WebSocket resync refreshes session statuses, select sessions whose local in-flight turn
 * state predates the reconnect (`touchSeq <= resyncSeq`) and whose refreshed server status is
 * confirmed no longer active. Sessions touched by post-reconnect stream events, still active, or
 * lacking a confirmed refresh snapshot are preserved.
 */
export function selectStaleTurnSessionsAfterResync(
  input: ResyncTurnReconcileInput
): string[] {
  const stale: string[] = [];
  const seen = new Set<string>();
  for (const sid of input.candidateSessionIds) {
    if (!sid || seen.has(sid)) continue;
    seen.add(sid);
    if ((input.touchSeqBySession[sid] ?? 0) > input.resyncSeq) {
      continue;
    }
    if (!input.isConfirmedInactive(sid)) {
      continue;
    }
    stale.push(sid);
  }
  return stale;
}

/**
 * Given per-project `list_sessions` snapshots from the active-project refresh and the
 * all-projects tree refresh, pick strictly one winning snapshot per project (the one with the
 * highest individual `fetchedSeq`) so an older snapshot can neither overwrite a fresher status
 * nor keep a deleted session alive from the losing snapshot.
 */
export function resolveWinningProjectSessionSnapshots<
  T extends { id: string; status: string }
>(params: {
  activeProjectId: string;
  activeProjectSnapshot: { sessions: readonly T[]; fetchedSeq: number } | null;
  treeSnapshotsByProject: Readonly<
    Record<string, { sessions: readonly T[]; fetchedSeq: number }>
  >;
}): {
  winningByProject: Map<string, readonly T[]>;
  confirmedStatuses: Map<string, T["status"]>;
  confirmedProjectIds: Set<string>;
  activeProjectWinner: readonly T[] | null;
  activeProjectWonByTree: boolean;
} {
  const winningByProject = new Map<string, readonly T[]>();
  let activeProjectWinner: readonly T[] | null = null;
  let activeProjectWonByTree = false;

  const projectIds = new Set<string>(Object.keys(params.treeSnapshotsByProject));
  if (params.activeProjectSnapshot) {
    projectIds.add(params.activeProjectId);
  }

  for (const pid of projectIds) {
    const treeSnap = params.treeSnapshotsByProject[pid] ?? null;
    if (pid !== params.activeProjectId) {
      if (treeSnap) {
        winningByProject.set(pid, treeSnap.sessions);
      }
      continue;
    }
    const projSnap = params.activeProjectSnapshot;
    if (projSnap && treeSnap) {
      if (treeSnap.fetchedSeq > projSnap.fetchedSeq) {
        winningByProject.set(pid, treeSnap.sessions);
        activeProjectWinner = treeSnap.sessions;
        activeProjectWonByTree = true;
      } else {
        winningByProject.set(pid, projSnap.sessions);
        activeProjectWinner = projSnap.sessions;
        activeProjectWonByTree = false;
      }
    } else if (projSnap) {
      winningByProject.set(pid, projSnap.sessions);
      activeProjectWinner = projSnap.sessions;
      activeProjectWonByTree = false;
    } else if (treeSnap) {
      winningByProject.set(pid, treeSnap.sessions);
      activeProjectWinner = treeSnap.sessions;
      activeProjectWonByTree = true;
    }
  }

  const confirmedStatuses = new Map<string, T["status"]>();
  const confirmedProjectIds = new Set<string>();
  for (const [pid, sessions] of winningByProject.entries()) {
    confirmedProjectIds.add(pid);
    for (const s of sessions) {
      confirmedStatuses.set(s.id, s.status);
    }
  }

  return {
    winningByProject,
    confirmedStatuses,
    confirmedProjectIds,
    activeProjectWinner,
    activeProjectWonByTree,
  };
}

export function isOptimisticUserMessage(msg: ChatMessageView): boolean {
  return msg.role === "user" && msg.id.startsWith("optimistic-user-");
}

export function isIncompleteAssistantMessage(msg: ChatMessageView): boolean {
  return (
    msg.role === "assistant" &&
    (msg.stopReason === "error" ||
      msg.stopReason === "aborted" ||
      msg.stopReason === "toolUse" ||
      Boolean(msg.toolCalls && msg.toolCalls.length > 0))
  );
}

export function hasMeaningfulAssistantOutput(msg: ChatMessageView): boolean {
  if (msg.content.trim().length > 0) return true;
  if (msg.thinking && msg.thinking.trim().length > 0) return true;
  return false;
}

export function isCompletedAssistantCandidate(msg: ChatMessageView): boolean {
  return (
    msg.role === "assistant" &&
    !isIncompleteAssistantMessage(msg) &&
    hasMeaningfulAssistantOutput(msg)
  );
}

function assistantContentKey(msg: ChatMessageView): string {
  const toolIds = (msg.toolCalls ?? []).map((tc) => tc.toolCallId).join(",");
  return `${msg.content}\0${toolIds}`;
}

/**
 * Determine which assistant messages have completed model output and should display
 * copy / fork actions.
 *
 * Actions appear only on the final meaningful assistant message of each completed turn:
 * - Unconfirmed optimistic user messages (`optimistic-user-*`) do not close an active turn.
 * - Incomplete, failed, or aborted assistant messages (`stopReason: "toolUse" | "error" | "aborted"`)
 *   and empty assistant stubs (even if carrying zeroed usage metadata) do not receive actions and do
 *   not shadow an earlier completed assistant message in the same turn.
 * - Past turns (followed by a confirmed user message) are already finished.
 * - The latest turn is finished once the session is no longer running and the message is
 *   not actively streaming or executing a tool call.
 */
export function resolveAssistantMessageActions(
  messages: readonly ChatMessageView[],
  options: ResolveAssistantMessageActionsOptions
): Map<string, AssistantMessageActionState> {
  const { isRunning, activeStreamingMessageId = null, allowFork = true } = options;
  const result = new Map<string, AssistantMessageActionState>();
  const occurrenceCounts = new Map<string, number>();

  let assistantOrdinal = -1;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    assistantOrdinal += 1;
    const key = assistantContentKey(msg);
    const sameContentOccurrence = occurrenceCounts.get(key) ?? 0;
    occurrenceCounts.set(key, sameContentOccurrence + 1);

    // Look ahead until the next confirmed user message (turn boundary).
    let hasLaterAssistantInTurn = false;
    let hasLaterAssistantOrErrorInTurn = false;
    let hasLaterConfirmedUser = false;
    for (let j = i + 1; j < messages.length; j += 1) {
      const next = messages[j];
      if (next.role === "user") {
        if (isOptimisticUserMessage(next)) {
          continue;
        }
        hasLaterConfirmedUser = true;
        break;
      }
      if (next.role === "assistant" && isCompletedAssistantCandidate(next)) {
        hasLaterAssistantInTurn = true;
        hasLaterAssistantOrErrorInTurn = true;
        break;
      }
      if (next.role === "assistant" || next.role === "system") {
        hasLaterAssistantOrErrorInTurn = true;
      }
    }

    // Intermediate assistant step within a multi-step tool loop: wait for the turn's final output.
    if (hasLaterAssistantInTurn) continue;

    // A tool-calling assistant step followed by a failed/aborted assistant reply or error in the
    // same turn is an intermediate step (even on older runtimes omitting `stopReason`).
    if (hasLaterAssistantOrErrorInTurn && Boolean(msg.toolCalls?.length)) continue;

    // Latest turn is still in progress.
    if (!hasLaterConfirmedUser && isRunning) continue;

    // Active streaming before message_end arrives.
    if (activeStreamingMessageId && msg.id === activeStreamingMessageId) continue;

    if (!isCompletedAssistantCandidate(msg)) continue;

    const hasRunningTool = Boolean(
      msg.toolCalls?.some((tc) => tc.status === "running")
    );
    if (hasRunningTool) continue;

    const canCopy = msg.content.trim().length > 0;
    // `entryId === null` marks an unmapped live-streamed message (never submit its ephemeral UUID).
    // `typeof entryId === "string"` is an explicit persisted ID.
    // `entryId === undefined` represents a history-loaded message whose `id` is already persisted.
    const forkTargetId =
      msg.entryId === null
        ? null
        : typeof msg.entryId === "string"
        ? msg.entryId.trim() || null
        : msg.id.trim() || null;
    const canFork = Boolean(allowFork);

    if (!canCopy && !canFork) continue;

    result.set(msg.id, {
      canCopy,
      copyText: msg.content,
      canFork,
      forkTargetId,
      assistantOrdinal,
      sameContentOccurrence,
      showBar: true,
    });
  }

  return result;
}

/**
 * Resolve an authoritative persisted JSONL entry ID from `get_session_messages` output
 * when a live-streamed assistant reply did not receive a `message_persisted` mapping
 * (e.g. an older remote agent binary on a usage-less reply).
 */
export function resolvePersistedForkTarget(
  persistedMessages: readonly ChatMessageView[],
  fallback?: ForkFallbackHint | null,
  claimedEntryIds?: ReadonlySet<string>
): string | null {
  if (!fallback) return null;
  const persistedAssistants = persistedMessages.filter(
    (m) => m.role === "assistant"
  );
  if (persistedAssistants.length === 0) return null;

  const entryIdOf = (candidate: ChatMessageView): string =>
    candidate.entryId?.trim() || candidate.id.trim();
  const isAvailable = (candidate: ChatMessageView): boolean => {
    const id = entryIdOf(candidate);
    return Boolean(id) && !(claimedEntryIds?.has(id));
  };

  const targetToolIds = (fallback.toolCallIds ?? []).filter(Boolean);
  const matchesToolIds = (candidate: ChatMessageView): boolean => {
    const candidateIds = (candidate.toolCalls ?? []).map((tc) => tc.toolCallId);
    if (targetToolIds.length === 0) return candidateIds.length === 0;
    if (candidateIds.length !== targetToolIds.length) return false;
    return targetToolIds.every((id) => candidateIds.includes(id));
  };

  if (targetToolIds.length > 0) {
    const toolMatches = persistedAssistants.filter(matchesToolIds);
    if (toolMatches.length === 1 && isAvailable(toolMatches[0])) {
      return entryIdOf(toolMatches[0]);
    }
  }

  // If the UI only holds a partial live suffix (initial history load was interrupted),
  // local ordinal / content occurrence indices are not global and must not match earlier turns.
  if (fallback.historyComplete === false) {
    return null;
  }

  const byOrdinal = persistedAssistants[fallback.assistantOrdinal];
  if (
    byOrdinal &&
    byOrdinal.content === fallback.content &&
    matchesToolIds(byOrdinal) &&
    isAvailable(byOrdinal)
  ) {
    return entryIdOf(byOrdinal);
  }

  if (fallback.content.trim().length > 0) {
    const contentMatches = persistedAssistants.filter(
      (m) => m.content === fallback.content && matchesToolIds(m)
    );
    if (fallback.sameContentOccurrence !== undefined) {
      const matched = contentMatches[fallback.sameContentOccurrence];
      if (matched && isAvailable(matched)) {
        return entryIdOf(matched);
      }
    } else if (contentMatches.length === 1 && isAvailable(contentMatches[0])) {
      return entryIdOf(contentMatches[0]);
    }
  }

  return null;
}

/**
 * Pure helper to apply a `message_persisted` or `message_end` entryId binding to a session's
 * live messages without allowing overwrites, non-assistant bindings, or duplicate entryId claims.
 */
export function bindMessageEntryId(
  messages: readonly ChatMessageView[],
  messageId: string,
  entryId: string
): ChatMessageView[] | null {
  const cleanEntryId = entryId.trim();
  if (!messageId || !cleanEntryId) return null;

  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx < 0) return null;
  const target = messages[idx];
  if (target.role !== "assistant") return null;

  // Never overwrite an already-bound entryId (idempotent when equal, reject conflicts).
  if (typeof target.entryId === "string" && target.entryId.length > 0) {
    return null;
  }

  // Enforce 1-to-1 bijection within the session: reject if another message already owns this entryId.
  if (
    messages.some(
      (m, i) =>
        i !== idx &&
        ((typeof m.entryId === "string" && m.entryId === cleanEntryId) ||
          (m.entryId === undefined && m.id === cleanEntryId))
    )
  ) {
    return null;
  }

  const next = [...messages];
  next[idx] = {
    ...target,
    entryId: cleanEntryId,
  };
  return next;
}
