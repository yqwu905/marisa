import type { AgentSessionRecord } from "@marisa/shared";

export interface SubagentLinkLike {
  subSession: AgentSessionRecord;
}

export interface SessionGraphSources<T extends SubagentLinkLike = SubagentLinkLike> {
  sessions: AgentSessionRecord[];
  sessionsByProject: Record<string, AgentSessionRecord[]>;
  subagentsByParent: Record<string, T[]>;
}

const MAX_TRACKER_ENTRIES = 1000;

function trimMap<K, V>(map: Map<K, V>, maxEntries = MAX_TRACKER_ENTRIES): void {
  if (map.size <= maxEntries) return;
  const dropCount = map.size - maxEntries;
  let dropped = 0;
  for (const key of map.keys()) {
    map.delete(key);
    dropped += 1;
    if (dropped >= dropCount) break;
  }
}

function trimSet<K>(set: Set<K>, maxEntries = MAX_TRACKER_ENTRIES): void {
  if (set.size <= maxEntries) return;
  const dropCount = set.size - maxEntries;
  let dropped = 0;
  for (const key of set) {
    set.delete(key);
    dropped += 1;
    if (dropped >= dropCount) break;
  }
}

/**
 * Collect seed session IDs and all transitive descendant subagent IDs across
 * sessions, sessionsByProject, and subagentsByParent (including cross-folder trees).
 */
export function collectCascadeSessionIds<T extends SubagentLinkLike>(
  seedIds: Iterable<string>,
  sources: SessionGraphSources<T>
): Set<string> {
  const removed = new Set<string>();
  for (const id of seedIds) {
    if (id) removed.add(id);
  }
  if (removed.size === 0) return removed;

  const childrenByParent = new Map<string, Set<string>>();
  const link = (parentId: string | null | undefined, childId: string) => {
    if (!parentId || !childId) return;
    let set = childrenByParent.get(parentId);
    if (!set) {
      set = new Set<string>();
      childrenByParent.set(parentId, set);
    }
    set.add(childId);
  };

  for (const s of sources.sessions) {
    link(s.parentSessionId, s.id);
  }
  for (const list of Object.values(sources.sessionsByProject)) {
    for (const s of list) {
      link(s.parentSessionId, s.id);
    }
  }
  for (const [parentId, list] of Object.entries(sources.subagentsByParent)) {
    for (const item of list) {
      link(parentId, item.subSession.id);
      link(item.subSession.parentSessionId, item.subSession.id);
    }
  }

  const queue = [...removed];
  while (queue.length > 0) {
    const curr = queue.pop()!;
    const children = childrenByParent.get(curr);
    if (!children) continue;
    for (const childId of children) {
      if (!removed.has(childId)) {
        removed.add(childId);
        queue.push(childId);
      }
    }
  }

  return removed;
}

export function collectFolderSeedSessionIds<T extends SubagentLinkLike>(
  folderId: string,
  sources: SessionGraphSources<T>
): Set<string> {
  const seeds = new Set<string>();
  for (const s of sources.sessions) {
    if (s.folderId === folderId) seeds.add(s.id);
  }
  for (const list of Object.values(sources.sessionsByProject)) {
    for (const s of list) {
      if (s.folderId === folderId) seeds.add(s.id);
    }
  }
  for (const list of Object.values(sources.subagentsByParent)) {
    for (const item of list) {
      if (item.subSession.folderId === folderId) seeds.add(item.subSession.id);
    }
  }
  return seeds;
}

export function collectProjectSeedSessionIds<T extends SubagentLinkLike>(
  projectId: string,
  sources: SessionGraphSources<T>
): Set<string> {
  const seeds = new Set<string>();
  for (const s of sources.sessions) {
    if (s.projectId === projectId) seeds.add(s.id);
  }
  for (const s of sources.sessionsByProject[projectId] ?? []) {
    seeds.add(s.id);
  }
  for (const list of Object.values(sources.subagentsByParent)) {
    for (const item of list) {
      if (item.subSession.projectId === projectId) seeds.add(item.subSession.id);
    }
  }
  return seeds;
}

export function pruneSessionList(
  prev: AgentSessionRecord[],
  removedIds: ReadonlySet<string>
): AgentSessionRecord[] {
  if (removedIds.size === 0 || prev.length === 0) return prev;
  const expanded = collectCascadeSessionIds(removedIds, {
    sessions: prev,
    sessionsByProject: {},
    subagentsByParent: {},
  });
  const filtered = prev.filter((s) => !expanded.has(s.id));
  return filtered.length === prev.length ? prev : filtered;
}

export function pruneSubagentsByParent<T extends SubagentLinkLike>(
  prev: Record<string, T[]>,
  removedIds: ReadonlySet<string>
): Record<string, T[]> {
  if (removedIds.size === 0) return prev;
  const expanded = collectCascadeSessionIds(removedIds, {
    sessions: [],
    sessionsByProject: {},
    subagentsByParent: prev,
  });
  let changed = false;
  const next: Record<string, T[]> = {};
  for (const [parentId, list] of Object.entries(prev)) {
    if (expanded.has(parentId)) {
      changed = true;
      continue;
    }
    const filtered = list.filter(
      (item) =>
        !expanded.has(item.subSession.id) &&
        (!item.subSession.parentSessionId ||
          !expanded.has(item.subSession.parentSessionId))
    );
    if (filtered.length !== list.length) {
      changed = true;
    }
    if (filtered.length > 0) {
      next[parentId] = filtered;
    } else if (list.length > 0) {
      changed = true;
    }
  }
  return changed ? next : prev;
}

export interface PendingItemLike {
  id: string;
  sessionId: string;
  rootSessionId: string;
}

export interface PendingReconcileTracker {
  seq: number;
  arrivedSeqById: Map<string, number>;
  resolvedSeqById: Map<string, number>;
  evictedSessionSeqById: Map<string, number>;
}

export function createPendingReconcileTracker(): PendingReconcileTracker {
  return {
    seq: 0,
    arrivedSeqById: new Map(),
    resolvedSeqById: new Map(),
    evictedSessionSeqById: new Map(),
  };
}

export function beginPendingSnapshot(tracker: PendingReconcileTracker): number {
  return ++tracker.seq;
}

/**
 * Records a live arrival for a pending question/approval.
 * Returns false if the request was already resolved or belongs to an evicted session.
 */
export function recordPendingArrived(
  tracker: PendingReconcileTracker,
  item: PendingItemLike
): boolean {
  if (tracker.resolvedSeqById.has(item.id)) {
    return false;
  }
  if (
    tracker.evictedSessionSeqById.has(item.sessionId) ||
    tracker.evictedSessionSeqById.has(item.rootSessionId)
  ) {
    return false;
  }
  if (!tracker.arrivedSeqById.has(item.id)) {
    tracker.arrivedSeqById.set(item.id, ++tracker.seq);
    trimMap(tracker.arrivedSeqById);
  }
  return true;
}

export function recordPendingResolved(
  tracker: PendingReconcileTracker,
  requestId: string
): void {
  tracker.resolvedSeqById.set(requestId, ++tracker.seq);
  trimMap(tracker.resolvedSeqById);
}

export function recordPendingSessionsEvicted(
  tracker: PendingReconcileTracker,
  sessionIds: Iterable<string>
): void {
  const seq = ++tracker.seq;
  for (const sid of sessionIds) {
    tracker.evictedSessionSeqById.set(sid, seq);
  }
  trimMap(tracker.evictedSessionSeqById);
}

/**
 * Purely merges an async snapshot (e.g. from refreshAll) with current state:
 * - Drops items resolved or belonging to sessions evicted before/during snapshot fetch
 * - Preserves live items that arrived after `startSeq` even if absent from snapshot
 * - Drops stale items from `prev` that are absent from snapshot and predate `startSeq`
 */
export function reconcilePendingSnapshot<T extends PendingItemLike>(
  tracker: PendingReconcileTracker,
  prev: T[],
  snapshot: T[],
  startSeq: number
): T[] {
  const result: T[] = [];
  const seen = new Set<string>();

  for (const item of snapshot) {
    if (seen.has(item.id)) continue;
    if (tracker.resolvedSeqById.has(item.id)) continue;
    if (
      tracker.evictedSessionSeqById.has(item.sessionId) ||
      tracker.evictedSessionSeqById.has(item.rootSessionId)
    ) {
      continue;
    }
    seen.add(item.id);
    result.push(item);
  }

  for (const item of prev) {
    if (seen.has(item.id)) continue;
    if (tracker.resolvedSeqById.has(item.id)) continue;
    if (
      tracker.evictedSessionSeqById.has(item.sessionId) ||
      tracker.evictedSessionSeqById.has(item.rootSessionId)
    ) {
      continue;
    }
    const arrivedSeq = tracker.arrivedSeqById.get(item.id) ?? 0;
    if (arrivedSeq > startSeq) {
      seen.add(item.id);
      result.push(item);
    }
  }

  return result;
}

export interface SessionStatusTracker {
  seq: number;
  lastEventSeqBySession: Map<string, number>;
  deletedSessions: Set<string>;
}

export function createSessionStatusTracker(): SessionStatusTracker {
  return {
    seq: 0,
    lastEventSeqBySession: new Map(),
    deletedSessions: new Set(),
  };
}

export function captureStatusSeq(tracker: SessionStatusTracker): number {
  return tracker.seq;
}

export function recordSessionStatusEvent(
  tracker: SessionStatusTracker,
  sessionId: string
): number {
  const next = ++tracker.seq;
  tracker.lastEventSeqBySession.set(sessionId, next);
  trimMap(tracker.lastEventSeqBySession);
  return next;
}

export function recordSessionsDeleted(
  tracker: SessionStatusTracker,
  sessionIds: Iterable<string>
): number {
  const next = ++tracker.seq;
  for (const sid of sessionIds) {
    tracker.lastEventSeqBySession.set(sid, next);
    tracker.deletedSessions.add(sid);
  }
  trimMap(tracker.lastEventSeqBySession);
  trimSet(tracker.deletedSessions);
  return next;
}

export function shouldApplySessionCommandResult(
  tracker: SessionStatusTracker,
  sessionId: string,
  startSeq: number
): boolean {
  if (tracker.deletedSessions.has(sessionId)) {
    return false;
  }
  return (tracker.lastEventSeqBySession.get(sessionId) ?? 0) <= startSeq;
}

export function reconcileSessionSnapshot(
  tracker: SessionStatusTracker,
  prev: AgentSessionRecord[],
  snapshot: AgentSessionRecord[],
  projectId: string,
  startSeq: number
): AgentSessionRecord[] {
  const prevById = new Map(prev.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const result: AgentSessionRecord[] = [];

  for (const snap of snapshot) {
    if (tracker.deletedSessions.has(snap.id)) continue;
    seen.add(snap.id);
    const live = prevById.get(snap.id);
    const liveSeq = tracker.lastEventSeqBySession.get(snap.id) ?? 0;
    if (live && liveSeq > startSeq) {
      result.push({
        ...snap,
        status: live.status,
        model: live.model,
        thinkingLevel: live.thinkingLevel,
        title: live.title,
      });
    } else {
      result.push(snap);
    }
  }

  for (const live of prev) {
    if (seen.has(live.id)) continue;
    if (live.projectId !== projectId) continue;
    if (tracker.deletedSessions.has(live.id)) continue;
    const liveSeq = tracker.lastEventSeqBySession.get(live.id) ?? 0;
    if (liveSeq > startSeq) {
      seen.add(live.id);
      result.unshift(live);
    }
  }

  return result;
}
