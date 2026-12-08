import type { AgentSessionRecord, Project, ProjectFolder } from "@marisa/shared";

export interface SubagentLinkLike {
  subSession: AgentSessionRecord;
}

export interface SessionGraphSources<T extends SubagentLinkLike = SubagentLinkLike> {
  sessions: AgentSessionRecord[];
  sessionsByProject: Record<string, AgentSessionRecord[]>;
  subagentsByParent: Record<string, T[]>;
}

const MAX_TRACKER_ENTRIES = 1000;
const HARD_MAX_TRACKER_ENTRIES = 50000;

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

function oldestActiveStartSeq(activeSnapshots: Map<number, number>): number {
  let min = Number.POSITIVE_INFINITY;
  for (const startSeq of activeSnapshots.values()) {
    if (startSeq < min) min = startSeq;
  }
  return min;
}

/**
 * Prunes sequence-tagged markers while strictly preserving:
 * - Any marker with seq >= oldest in-flight snapshot's startSeq (so no older
 *   snapshot can ever resurrect a deleted/resolved item), and
 * - The latest deletion/resolution batch (seq === currentSeq) up to the hard cap
 *   so a bulk operation > 1,000 items never immediately discards its own markers.
 */
function pruneSeqMap(
  map: Map<string, number>,
  activeSnapshots: Map<number, number>,
  currentSeq: number,
  maxEntries = MAX_TRACKER_ENTRIES
): void {
  if (map.size <= maxEntries) return;
  const protectedFromSeq = Math.min(oldestActiveStartSeq(activeSnapshots), currentSeq);
  let over = map.size - maxEntries;
  for (const [key, seq] of map.entries()) {
    if (over <= 0) break;
    if (seq < protectedFromSeq) {
      map.delete(key);
      over -= 1;
    }
  }
  if (activeSnapshots.size === 0 && map.size > HARD_MAX_TRACKER_ENTRIES) {
    trimMap(map, HARD_MAX_TRACKER_ENTRIES);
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

export function resolveDeletedSessionIds<T extends SubagentLinkLike>(
  seedIds: Iterable<string>,
  sources: SessionGraphSources<T>,
  exactIds = false
): Set<string> {
  if (exactIds) {
    const exact = new Set<string>();
    for (const id of seedIds) {
      if (id) exact.add(id);
    }
    return exact;
  }
  return collectCascadeSessionIds(seedIds, sources);
}

export function pruneSessionList(
  prev: AgentSessionRecord[],
  removedIds: ReadonlySet<string>,
  exactIds = false
): AgentSessionRecord[] {
  if (removedIds.size === 0 || prev.length === 0) return prev;
  const expanded = exactIds
    ? removedIds
    : collectCascadeSessionIds(removedIds, {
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

export interface SnapshotLease {
  token: number;
  startSeq: number;
}

export interface PendingItemLike {
  id: string;
  sessionId: string;
  rootSessionId: string;
}

export interface PendingReconcileTracker {
  seq: number;
  nextToken: number;
  activeSnapshots: Map<number, number>;
  arrivedSeqById: Map<string, number>;
  resolvedSeqById: Map<string, number>;
  evictedSessionSeqById: Map<string, number>;
}

export function createPendingReconcileTracker(): PendingReconcileTracker {
  return {
    seq: 0,
    nextToken: 0,
    activeSnapshots: new Map(),
    arrivedSeqById: new Map(),
    resolvedSeqById: new Map(),
    evictedSessionSeqById: new Map(),
  };
}

export function beginPendingSnapshot(
  tracker: PendingReconcileTracker
): SnapshotLease {
  const token = ++tracker.nextToken;
  const startSeq = ++tracker.seq;
  tracker.activeSnapshots.set(token, startSeq);
  return { token, startSeq };
}

export function endPendingSnapshot(
  tracker: PendingReconcileTracker,
  token: number
): void {
  tracker.activeSnapshots.delete(token);
  pruneSeqMap(tracker.resolvedSeqById, tracker.activeSnapshots, tracker.seq);
  pruneSeqMap(
    tracker.evictedSessionSeqById,
    tracker.activeSnapshots,
    tracker.seq
  );
  pruneSeqMap(tracker.arrivedSeqById, tracker.activeSnapshots, tracker.seq);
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
    pruneSeqMap(tracker.arrivedSeqById, tracker.activeSnapshots, tracker.seq);
  }
  return true;
}

export function recordPendingResolved(
  tracker: PendingReconcileTracker,
  requestId: string
): void {
  tracker.resolvedSeqById.set(requestId, ++tracker.seq);
  pruneSeqMap(tracker.resolvedSeqById, tracker.activeSnapshots, tracker.seq);
}

export function recordPendingSessionsEvicted(
  tracker: PendingReconcileTracker,
  sessionIds: Iterable<string>
): void {
  const seq = ++tracker.seq;
  for (const sid of sessionIds) {
    tracker.evictedSessionSeqById.set(sid, seq);
  }
  pruneSeqMap(tracker.evictedSessionSeqById, tracker.activeSnapshots, seq);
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

export interface TrackedArchiveState {
  archivedAt: string | null;
  archiveRevision: number;
}

export interface SessionStatusTracker {
  seq: number;
  nextToken: number;
  activeSnapshots: Map<number, number>;
  lastStatusSeqBySession: Map<string, number>;
  lastConfigSeqBySession: Map<string, number>;
  lastTitleSeqBySession: Map<string, number>;
  lastArchiveSeqBySession: Map<string, number>;
  latestArchiveBySession: Map<string, TrackedArchiveState>;
  deletedSeqBySession: Map<string, number>;
  deletedSeqByFolder: Map<string, number>;
  deletedSeqByProject: Map<string, number>;
}

export function createSessionStatusTracker(): SessionStatusTracker {
  return {
    seq: 0,
    nextToken: 0,
    activeSnapshots: new Map(),
    lastStatusSeqBySession: new Map(),
    lastConfigSeqBySession: new Map(),
    lastTitleSeqBySession: new Map(),
    lastArchiveSeqBySession: new Map(),
    latestArchiveBySession: new Map(),
    deletedSeqBySession: new Map(),
    deletedSeqByFolder: new Map(),
    deletedSeqByProject: new Map(),
  };
}

export function captureStatusSeq(tracker: SessionStatusTracker): number {
  return tracker.seq;
}

export function beginSessionSnapshot(
  tracker: SessionStatusTracker
): SnapshotLease {
  const token = ++tracker.nextToken;
  const startSeq = tracker.seq;
  tracker.activeSnapshots.set(token, startSeq);
  return { token, startSeq };
}

export function endSessionSnapshot(
  tracker: SessionStatusTracker,
  token: number
): void {
  tracker.activeSnapshots.delete(token);
  pruneSeqMap(tracker.deletedSeqBySession, tracker.activeSnapshots, tracker.seq);
  pruneSeqMap(tracker.deletedSeqByFolder, tracker.activeSnapshots, tracker.seq);
  pruneSeqMap(tracker.deletedSeqByProject, tracker.activeSnapshots, tracker.seq);
  pruneSeqMap(tracker.lastStatusSeqBySession, tracker.activeSnapshots, tracker.seq);
  pruneSeqMap(tracker.lastConfigSeqBySession, tracker.activeSnapshots, tracker.seq);
  pruneSeqMap(tracker.lastTitleSeqBySession, tracker.activeSnapshots, tracker.seq);
  pruneSeqMap(tracker.lastArchiveSeqBySession, tracker.activeSnapshots, tracker.seq);
}

export function isSessionDeleted(
  tracker: SessionStatusTracker,
  sessionId: string
): boolean {
  return tracker.deletedSeqBySession.has(sessionId);
}

export function isSessionRecordDeleted(
  tracker: SessionStatusTracker,
  session: Pick<AgentSessionRecord, "id" | "folderId" | "projectId" | "parentSessionId">
): boolean {
  if (tracker.deletedSeqBySession.has(session.id)) return true;
  if (session.parentSessionId && tracker.deletedSeqBySession.has(session.parentSessionId)) {
    return true;
  }
  if (session.folderId && tracker.deletedSeqByFolder.has(session.folderId)) return true;
  if (tracker.deletedSeqByProject.has(session.projectId)) return true;
  return false;
}

export function recordSessionStatusEvent(
  tracker: SessionStatusTracker,
  sessionId: string,
  includeConfig = false
): number {
  const next = ++tracker.seq;
  tracker.lastStatusSeqBySession.set(sessionId, next);
  if (includeConfig) {
    tracker.lastConfigSeqBySession.set(sessionId, next);
  }
  pruneSeqMap(tracker.lastStatusSeqBySession, tracker.activeSnapshots, next);
  if (includeConfig) {
    pruneSeqMap(tracker.lastConfigSeqBySession, tracker.activeSnapshots, next);
  }
  return next;
}

export function recordSessionConfigEvent(
  tracker: SessionStatusTracker,
  sessionId: string
): number {
  const next = ++tracker.seq;
  tracker.lastConfigSeqBySession.set(sessionId, next);
  pruneSeqMap(tracker.lastConfigSeqBySession, tracker.activeSnapshots, next);
  return next;
}

export function recordSessionTitleEvent(
  tracker: SessionStatusTracker,
  sessionId: string
): number {
  const next = ++tracker.seq;
  tracker.lastTitleSeqBySession.set(sessionId, next);
  pruneSeqMap(tracker.lastTitleSeqBySession, tracker.activeSnapshots, next);
  return next;
}

export function sessionArchiveRevision(
  session: Pick<AgentSessionRecord, "archiveRevision"> | null | undefined
): number {
  const rev = session?.archiveRevision;
  return typeof rev === "number" && Number.isFinite(rev) && rev >= 0 ? rev : 0;
}

export function observeSessionArchiveRevisions(
  tracker: SessionStatusTracker,
  sessions: readonly Pick<
    AgentSessionRecord,
    "id" | "archivedAt" | "archiveRevision"
  >[]
): void {
  for (const s of sessions) {
    const rev = sessionArchiveRevision(s);
    const prev = tracker.latestArchiveBySession.get(s.id);
    if (!prev) {
      if (rev > 0 || s.archivedAt) {
        tracker.latestArchiveBySession.set(s.id, {
          archivedAt: s.archivedAt ?? null,
          archiveRevision: rev,
        });
      }
      continue;
    }
    if (rev > prev.archiveRevision) {
      tracker.latestArchiveBySession.set(s.id, {
        archivedAt: s.archivedAt ?? null,
        archiveRevision: rev,
      });
    }
  }
  trimMap(tracker.latestArchiveBySession, HARD_MAX_TRACKER_ENTRIES);
}

export function recordSessionArchiveEvent(
  tracker: SessionStatusTracker,
  sessionId: string,
  archiveRevision?: number | null,
  archivedAt?: string | null
): number {
  const next = ++tracker.seq;
  tracker.lastArchiveSeqBySession.set(sessionId, next);
  const rev =
    typeof archiveRevision === "number" &&
    Number.isFinite(archiveRevision) &&
    archiveRevision >= 0
      ? archiveRevision
      : 0;
  const prev = tracker.latestArchiveBySession.get(sessionId);
  if (archivedAt !== undefined && (!prev || rev >= prev.archiveRevision)) {
    tracker.latestArchiveBySession.set(sessionId, {
      archivedAt: archivedAt ?? null,
      archiveRevision: rev,
    });
    trimMap(tracker.latestArchiveBySession, HARD_MAX_TRACKER_ENTRIES);
  }
  pruneSeqMap(tracker.lastArchiveSeqBySession, tracker.activeSnapshots, next);
  return next;
}

export function shouldApplySessionArchiveResult(
  tracker: SessionStatusTracker,
  incoming: Pick<
    AgentSessionRecord,
    "id" | "folderId" | "projectId" | "parentSessionId" | "archiveRevision"
  >,
  live?: Pick<AgentSessionRecord, "archiveRevision"> | null
): boolean {
  if (isSessionRecordDeleted(tracker, incoming)) {
    return false;
  }
  const incomingRev = sessionArchiveRevision(incoming);
  const knownRev = Math.max(
    tracker.latestArchiveBySession.get(incoming.id)?.archiveRevision ?? 0,
    sessionArchiveRevision(live)
  );
  return incomingRev >= knownRev;
}

export function preserveNewerArchiveState(
  tracker: SessionStatusTracker,
  incoming: AgentSessionRecord,
  current?: Pick<AgentSessionRecord, "archivedAt" | "archiveRevision"> | null
): AgentSessionRecord {
  const incomingRev = sessionArchiveRevision(incoming);
  const currentRev = sessionArchiveRevision(current);
  const tracked = tracker.latestArchiveBySession.get(incoming.id);
  const trackedRev = tracked?.archiveRevision ?? 0;

  let bestRev = incomingRev;
  let bestArchivedAt: string | null | undefined = incoming.archivedAt;
  let override = false;

  if (current && currentRev > bestRev) {
    bestRev = currentRev;
    bestArchivedAt = current.archivedAt ?? null;
    override = true;
  }
  if (tracked && trackedRev > bestRev) {
    bestRev = trackedRev;
    bestArchivedAt = tracked.archivedAt;
    override = true;
  }
  if (!override) return incoming;
  return {
    ...incoming,
    archivedAt: bestArchivedAt ?? null,
    archiveRevision: bestRev,
  };
}

export function recordSessionsDeleted(
  tracker: SessionStatusTracker,
  sessionIds: Iterable<string>,
  options?: { folderId?: string; projectId?: string }
): number {
  const next = ++tracker.seq;
  for (const sid of sessionIds) {
    if (!sid) continue;
    tracker.lastStatusSeqBySession.set(sid, next);
    tracker.lastConfigSeqBySession.set(sid, next);
    tracker.lastTitleSeqBySession.set(sid, next);
    tracker.lastArchiveSeqBySession.set(sid, next);
    tracker.latestArchiveBySession.delete(sid);
    tracker.deletedSeqBySession.set(sid, next);
  }
  if (options?.folderId) {
    tracker.deletedSeqByFolder.set(options.folderId, next);
  }
  if (options?.projectId) {
    tracker.deletedSeqByProject.set(options.projectId, next);
  }
  pruneSeqMap(tracker.deletedSeqBySession, tracker.activeSnapshots, next);
  pruneSeqMap(tracker.deletedSeqByFolder, tracker.activeSnapshots, next);
  pruneSeqMap(tracker.deletedSeqByProject, tracker.activeSnapshots, next);
  pruneSeqMap(tracker.lastStatusSeqBySession, tracker.activeSnapshots, next);
  pruneSeqMap(tracker.lastConfigSeqBySession, tracker.activeSnapshots, next);
  pruneSeqMap(tracker.lastTitleSeqBySession, tracker.activeSnapshots, next);
  pruneSeqMap(tracker.lastArchiveSeqBySession, tracker.activeSnapshots, next);
  return next;
}

export function shouldApplySessionCommandResult(
  tracker: SessionStatusTracker,
  sessionId: string,
  startSeq: number
): boolean {
  if (tracker.deletedSeqBySession.has(sessionId)) {
    return false;
  }
  return (tracker.lastStatusSeqBySession.get(sessionId) ?? 0) <= startSeq;
}

export function shouldApplySessionConfigResult(
  tracker: SessionStatusTracker,
  sessionId: string,
  startSeq: number
): boolean {
  if (tracker.deletedSeqBySession.has(sessionId)) {
    return false;
  }
  return (tracker.lastConfigSeqBySession.get(sessionId) ?? 0) <= startSeq;
}

function collectDeletedIdsInRecords(
  tracker: SessionStatusTracker,
  records: AgentSessionRecord[]
): Set<string> {
  const seeds = new Set<string>();
  for (const rec of records) {
    if (isSessionRecordDeleted(tracker, rec)) {
      seeds.add(rec.id);
    }
  }
  if (seeds.size === 0) return seeds;
  return collectCascadeSessionIds(seeds, {
    sessions: records,
    sessionsByProject: {},
    subagentsByParent: {},
  });
}

function mergeSessionRecordWithLive(
  tracker: SessionStatusTracker,
  snap: AgentSessionRecord,
  live: AgentSessionRecord | undefined,
  startSeq: number
): AgentSessionRecord {
  const archiveMergedSnap = preserveNewerArchiveState(tracker, snap, live);
  if (!live) return archiveMergedSnap;
  const keepLiveStatus =
    (tracker.lastStatusSeqBySession.get(snap.id) ?? 0) > startSeq;
  const keepLiveConfig =
    (tracker.lastConfigSeqBySession.get(snap.id) ?? 0) > startSeq;
  const keepLiveTitle =
    (tracker.lastTitleSeqBySession.get(snap.id) ?? 0) > startSeq;
  const keepLegacyLiveArchive =
    sessionArchiveRevision(archiveMergedSnap) === 0 &&
    sessionArchiveRevision(live) === 0 &&
    (tracker.lastArchiveSeqBySession.get(snap.id) ?? 0) > startSeq;
  if (
    !keepLiveStatus &&
    !keepLiveConfig &&
    !keepLiveTitle &&
    !keepLegacyLiveArchive
  ) {
    return archiveMergedSnap;
  }
  return {
    ...archiveMergedSnap,
    ...(keepLiveStatus
      ? {
          status: live.status,
          title: live.title,
          titleSource: live.titleSource,
          sessionKind: live.sessionKind,
          parentSessionId: live.parentSessionId,
        }
      : {}),
    ...(keepLiveTitle
      ? {
          title: live.title,
          titleSource: live.titleSource,
        }
      : {}),
    ...(keepLegacyLiveArchive
      ? {
          archivedAt: live.archivedAt ?? null,
        }
      : {}),
    ...(keepLiveConfig
      ? {
          model: live.model,
          thinkingLevel: live.thinkingLevel,
          approvalMode: live.approvalMode,
          requestedApprovalMode: live.requestedApprovalMode,
        }
      : {}),
  };
}

export function reconcileSessionSnapshot(
  tracker: SessionStatusTracker,
  prev: AgentSessionRecord[],
  snapshot: AgentSessionRecord[],
  projectId: string,
  startSeq: number
): AgentSessionRecord[] {
  const prevById = new Map(prev.map((s) => [s.id, s]));
  // Merge authoritative live fields (including promoted sessionKind / detached parentSessionId)
  // BEFORE computing cascade exclusions so deleting a former parent cannot hide a promoted session.
  const mergedSnapshot = snapshot.map((snap) =>
    mergeSessionRecordWithLive(tracker, snap, prevById.get(snap.id), startSeq)
  );
  // Deduplicate by session id so a fresh promoted snapshot record supersedes any stale
  // cached row that still points at a deleted former parent.
  const authoritativeById = new Map<string, AgentSessionRecord>();
  for (const live of prev) {
    authoritativeById.set(live.id, live);
  }
  for (const rec of mergedSnapshot) {
    authoritativeById.set(rec.id, rec);
  }
  const excluded = collectDeletedIdsInRecords(
    tracker,
    Array.from(authoritativeById.values())
  );
  const seen = new Set<string>();
  const result: AgentSessionRecord[] = [];

  for (const rec of mergedSnapshot) {
    if (excluded.has(rec.id)) continue;
    seen.add(rec.id);
    result.push(rec);
  }

  for (const live of prev) {
    if (seen.has(live.id)) continue;
    if (live.projectId !== projectId) continue;
    if (excluded.has(live.id)) continue;
    const liveSeq = Math.max(
      tracker.lastStatusSeqBySession.get(live.id) ?? 0,
      tracker.lastConfigSeqBySession.get(live.id) ?? 0
    );
    if (liveSeq > startSeq) {
      seen.add(live.id);
      result.unshift(live);
    }
  }

  return result;
}

export interface SubagentSummaryReconcileLike extends SubagentLinkLike {
  folderAlias: string;
  prompt: string;
  summary?: string;
  isError?: boolean;
  completed: boolean;
  steers?: Array<{ text: string; timestamp: string }>;
}

export function reconcileSubagentsByParentSnapshot<
  T extends SubagentSummaryReconcileLike,
>(
  tracker: SessionStatusTracker,
  prev: Record<string, T[]>,
  snapshotSessions: AgentSessionRecord[],
  folderAliasById: ReadonlyMap<string, string>,
  projectId: string,
  startSeq: number,
  isActiveStatus: (status: AgentSessionRecord["status"]) => boolean,
  createSummary: (
    subSession: AgentSessionRecord,
    folderAlias: string,
    completed: boolean
  ) => T
): Record<string, T[]> {
  const allPrevSessions = Object.values(prev)
    .flat()
    .map((item) => item.subSession);
  const excluded = collectDeletedIdsInRecords(tracker, [
    ...snapshotSessions,
    ...allPrevSessions,
  ]);
  const merged: Record<string, T[]> = {};

  for (const s of snapshotSessions) {
    if (s.scope !== "subagent" || !s.parentSessionId) continue;
    if (excluded.has(s.id) || excluded.has(s.parentSessionId)) continue;
    if (tracker.deletedSeqBySession.has(s.parentSessionId)) continue;
    const alias = (s.folderId && folderAliasById.get(s.folderId)) || "folder";
    merged[s.parentSessionId] = merged[s.parentSessionId] ?? [];
    merged[s.parentSessionId].push(
      createSummary(s, alias, !isActiveStatus(s.status))
    );
  }

  for (const [parentId, existingList] of Object.entries(prev)) {
    if (excluded.has(parentId) || tracker.deletedSeqBySession.has(parentId)) {
      continue;
    }
    const current = merged[parentId] ?? [];
    for (const item of existingList) {
      const sid = item.subSession.id;
      if (excluded.has(sid) || tracker.deletedSeqBySession.has(sid)) continue;
      const statusSeq = tracker.lastStatusSeqBySession.get(sid) ?? 0;
      const configSeq = tracker.lastConfigSeqBySession.get(sid) ?? 0;
      const matchIdx = current.findIndex((x) => x.subSession.id === sid);
      if (matchIdx >= 0) {
        const mergedSession = mergeSessionRecordWithLive(
          tracker,
          current[matchIdx].subSession,
          item.subSession,
          startSeq
        );
        current[matchIdx] = {
          ...current[matchIdx],
          subSession: mergedSession,
          completed:
            statusSeq > startSeq ? item.completed : !isActiveStatus(mergedSession.status),
          prompt: item.prompt || current[matchIdx].prompt,
          summary: item.summary ?? current[matchIdx].summary,
          isError: item.isError ?? current[matchIdx].isError,
          steers: item.steers ?? current[matchIdx].steers,
        };
      } else if (
        Math.max(statusSeq, configSeq) > startSeq &&
        item.subSession.projectId === projectId
      ) {
        current.push(item);
      }
    }
    if (current.length > 0) {
      merged[parentId] = current;
    }
  }

  return merged;
}

export function reconcileFolderSnapshot(
  tracker: SessionStatusTracker,
  snapshotFolders: ProjectFolder[]
): ProjectFolder[] {
  return snapshotFolders.filter(
    (f) =>
      !tracker.deletedSeqByFolder.has(f.id) &&
      !tracker.deletedSeqByProject.has(f.projectId)
  );
}

export function reconcileProjectSnapshot(
  tracker: SessionStatusTracker,
  snapshotProjects: Project[]
): Project[] {
  return snapshotProjects.filter((p) => !tracker.deletedSeqByProject.has(p.id));
}

export interface KeyedSerialQueue {
  enqueue<T>(key: string, task: () => Promise<T>): Promise<T>;
  size(): number;
}

/**
 * Serializes asynchronous tasks per key (e.g. sessionId) so overlapping writes
 * execute and apply projections in strict submission order, cleaning up idle keys.
 */
export function createKeyedSerialQueue(): KeyedSerialQueue {
  const tails = new Map<string, Promise<void>>();
  return {
    enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
      const prev = tails.get(key) ?? Promise.resolve();
      const run = prev.then(task, task);
      const tail = run.then(
        () => undefined,
        () => undefined
      );
      tails.set(key, tail);
      void tail.finally(() => {
        if (tails.get(key) === tail) {
          tails.delete(key);
        }
      });
      return run;
    },
    size() {
      return tails.size;
    },
  };
}

export interface InFlightEpochGuard {
  begin(key: string, supersedePrevious?: boolean): number;
  isCurrent(key: string, startEpoch: number): boolean;
  invalidate(key: string): void;
  invalidateMany(keys: Iterable<string>): void;
  end(key: string): void;
  size(): number;
}

/**
 * Tracks invalidation epochs ONLY while at least one request for `key` is in flight.
 * Reclaims map entries immediately when the last in-flight request finishes,
 * preventing permanent memory retention during bulk session evictions.
 */
export function createInFlightEpochGuard(): InFlightEpochGuard {
  const inFlightCount = new Map<string, number>();
  const epochByKey = new Map<string, number>();
  return {
    begin(key: string, supersedePrevious = false): number {
      const nextCount = (inFlightCount.get(key) ?? 0) + 1;
      inFlightCount.set(key, nextCount);
      const prevEpoch = epochByKey.get(key) ?? 0;
      const startEpoch = supersedePrevious ? prevEpoch + 1 : prevEpoch;
      epochByKey.set(key, startEpoch);
      return startEpoch;
    },
    isCurrent(key: string, startEpoch: number): boolean {
      return inFlightCount.has(key) && epochByKey.get(key) === startEpoch;
    },
    invalidate(key: string): void {
      if (!inFlightCount.has(key)) return;
      epochByKey.set(key, (epochByKey.get(key) ?? 0) + 1);
    },
    invalidateMany(keys: Iterable<string>): void {
      for (const key of keys) {
        if (!inFlightCount.has(key)) continue;
        epochByKey.set(key, (epochByKey.get(key) ?? 0) + 1);
      }
    },
    end(key: string): void {
      const count = inFlightCount.get(key);
      if (count === undefined) return;
      if (count <= 1) {
        inFlightCount.delete(key);
        epochByKey.delete(key);
      } else {
        inFlightCount.set(key, count - 1);
      }
    },
    size(): number {
      return Math.max(inFlightCount.size, epochByKey.size);
    },
  };
}

export interface CommitBoundReleaseQueue {
  schedule(commitGen: number, release: () => void): void;
  drainCommitted(committedGen: number): void;
  drainAll(): void;
  pendingCount(): number;
}

/**
 * Binds snapshot lease releases to the specific React commit generation that
 * applied their queued state updaters, preventing an unrelated earlier commit
 * from releasing a newer snapshot's lease before its updater runs.
 */
export function createCommitBoundReleaseQueue(): CommitBoundReleaseQueue {
  let entries: Array<{ gen: number; release: () => void }> = [];
  return {
    schedule(commitGen: number, release: () => void): void {
      entries.push({ gen: commitGen, release });
    },
    drainCommitted(committedGen: number): void {
      if (entries.length === 0) return;
      const remaining: Array<{ gen: number; release: () => void }> = [];
      const ready: Array<() => void> = [];
      for (const item of entries) {
        if (item.gen <= committedGen) {
          ready.push(item.release);
        } else {
          remaining.push(item);
        }
      }
      entries = remaining;
      for (const release of ready) {
        release();
      }
    },
    drainAll(): void {
      if (entries.length === 0) return;
      const all = entries;
      entries = [];
      for (const item of all) {
        item.release();
      }
    },
    pendingCount(): number {
      return entries.length;
    },
  };
}

export interface SettingsSyncTracker {
  beginWrite(): number;
  endWrite(): void;
  failWrite(seq: number): void;
  beginRead(): { seq: number; writeSeq: number; hadInFlightWrite: boolean };
  canApplyRead(snapshot: { seq: number; writeSeq: number; hadInFlightWrite: boolean }): boolean;
  tryApplyWrite(seq: number): boolean;
  applied(): number;
}

/**
 * Coordinates concurrent settings reads (`refreshAll`) and writes (`updateSettings`):
 * - A read (`get_settings`) that overlapped any in-flight or newer write never overwrites
 *   freshly saved settings even if its promise resolves later.
 * - A failed write advances `appliedSeq` so an older in-flight write cannot overwrite
 *   partial persistence from the newer write when it resolves later.
 * - When overlapping writes drain to zero, the final completion reconciles from backend.
 */
export function createSettingsSyncTracker(): SettingsSyncTracker {
  let issued = 0;
  let appliedSeq = 0;
  let writeSeq = 0;
  let inFlightWrites = 0;
  let hadConcurrentWrites = false;
  return {
    beginWrite(): number {
      if (inFlightWrites > 0) {
        hadConcurrentWrites = true;
      }
      issued += 1;
      writeSeq += 1;
      inFlightWrites += 1;
      return issued;
    },
    endWrite(): void {
      if (inFlightWrites > 0) {
        inFlightWrites -= 1;
      }
    },
    failWrite(seq: number): void {
      if (inFlightWrites > 0) {
        inFlightWrites -= 1;
      }
      if (seq > appliedSeq) {
        appliedSeq = seq;
      }
      if (inFlightWrites === 0) {
        hadConcurrentWrites = false;
      }
    },
    beginRead() {
      issued += 1;
      return {
        seq: issued,
        writeSeq,
        hadInFlightWrite: inFlightWrites > 0,
      };
    },
    canApplyRead(snapshot): boolean {
      if (snapshot.hadInFlightWrite) return false;
      if (inFlightWrites > 0 || writeSeq !== snapshot.writeSeq) return false;
      if (snapshot.seq <= appliedSeq) return false;
      appliedSeq = snapshot.seq;
      return true;
    },
    tryApplyWrite(seq: number): boolean {
      if (hadConcurrentWrites && inFlightWrites === 0) {
        hadConcurrentWrites = false;
        if (seq > appliedSeq) {
          appliedSeq = seq;
        }
        return false;
      }
      if (seq > appliedSeq) {
        appliedSeq = seq;
        return true;
      }
      return false;
    },
    applied(): number {
      return appliedSeq;
    },
  };
}

export interface ProjectSessionsSnapshotResult {
  applied: boolean;
  sessions: AgentSessionRecord[];
  clearActiveSession: boolean;
}

export function applyProjectSessionsSnapshot(params: {
  guard: InFlightEpochGuard;
  tracker: SessionStatusTracker;
  projectId: string;
  sessionEpoch: number;
  startSeq: number;
  incoming: AgentSessionRecord[];
  currentSessions: AgentSessionRecord[];
  activeProjectId: string | null;
  activeSessionId: string | null;
}): ProjectSessionsSnapshotResult {
  if (params.tracker.deletedSeqByProject.has(params.projectId)) {
    return {
      applied: false,
      sessions: [],
      clearActiveSession: false,
    };
  }
  if (!params.guard.isCurrent(params.projectId, params.sessionEpoch)) {
    return {
      applied: false,
      sessions: params.currentSessions,
      clearActiveSession: false,
    };
  }
  const reconciled = reconcileSessionSnapshot(
    params.tracker,
    params.currentSessions,
    params.incoming,
    params.projectId,
    params.startSeq
  );
  observeSessionArchiveRevisions(params.tracker, reconciled);
  const clearActiveSession =
    params.activeProjectId === params.projectId &&
    params.activeSessionId !== null &&
    !reconciled.some((s) => s.id === params.activeSessionId);
  return {
    applied: true,
    sessions: reconciled,
    clearActiveSession,
  };
}
