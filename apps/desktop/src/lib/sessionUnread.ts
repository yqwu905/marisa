import type { SessionStreamEvent } from "@marisa/shared";

const STORAGE_KEY = "marisa.unreadSessionIds";

export function readUnreadSessionIds(): ReadonlySet<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (Array.isArray(ids)) {
      return new Set(ids.filter((id): id is string => typeof id === "string"));
    }
  } catch {
    // Unread indicators can still work in memory when storage is unavailable.
  }
  return new Set();
}

export function writeUnreadSessionIds(ids: ReadonlySet<string>): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // Unread indicators can still work in memory when storage is unavailable.
  }
}

export function isUnreadSessionEvent(
  { sessionId, rootSessionId, payload }: SessionStreamEvent,
  assistantMessageIds: readonly string[] = []
): boolean {
  if (sessionId !== rootSessionId) return false;
  if (payload.kind === "error") return true;
  if (payload.kind !== "message_end" || !payload.text.trim()) return false;
  return (
    assistantMessageIds.includes(payload.messageId) ||
    payload.assistantTimestampMs != null ||
    payload.stopReason != null ||
    payload.usage != null
  );
}

export function clearUnreadSessionIds(
  current: ReadonlySet<string>,
  ids: ReadonlySet<string>
): ReadonlySet<string> {
  return [...ids].some((id) => current.has(id))
    ? new Set([...current].filter((id) => !ids.has(id)))
    : current;
}
