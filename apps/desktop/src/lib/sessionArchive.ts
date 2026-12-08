import type {
  AgentSessionRecord,
  ApprovalRequest,
  AskUserQuestionRequest,
  Project,
  ProjectFolder,
  SidebarProjectMode,
} from "@marisa/shared";
import { isStandardSession } from "./rightPanel";

export function isArchivedSession(
  session: Pick<AgentSessionRecord, "archivedAt"> | null | undefined
): boolean {
  return Boolean(session?.archivedAt);
}

export function isSessionActiveStatus(
  status: AgentSessionRecord["status"] | null | undefined
): boolean {
  return (
    status === "starting" ||
    status === "running" ||
    status === "waiting_approval" ||
    status === "waiting_input"
  );
}

export function collectSessionTreeIds(
  rootSessionId: string,
  sessions: readonly Pick<AgentSessionRecord, "id" | "parentSessionId">[]
): Set<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const s of sessions) {
    if (!s.parentSessionId) continue;
    const list = childrenByParent.get(s.parentSessionId);
    if (list) list.push(s.id);
    else childrenByParent.set(s.parentSessionId, [s.id]);
  }
  const visited = new Set<string>([rootSessionId]);
  const queue = [rootSessionId];
  while (queue.length > 0) {
    const curr = queue.pop()!;
    const children = childrenByParent.get(curr);
    if (!children) continue;
    for (const childId of children) {
      if (!visited.has(childId)) {
        visited.add(childId);
        queue.push(childId);
      }
    }
  }
  return visited;
}

export function hasActiveWorkInSessionTree(
  rootSessionId: string,
  projectSessions: readonly Pick<
    AgentSessionRecord,
    "id" | "parentSessionId" | "status"
  >[],
  pendingApprovals: readonly Pick<ApprovalRequest, "sessionId" | "rootSessionId">[] = [],
  pendingQuestions: readonly Pick<
    AskUserQuestionRequest,
    "sessionId" | "rootSessionId"
  >[] = []
): boolean {
  const treeIds = collectSessionTreeIds(rootSessionId, projectSessions);
  for (const s of projectSessions) {
    if (treeIds.has(s.id) && isSessionActiveStatus(s.status)) {
      return true;
    }
  }
  for (const a of pendingApprovals) {
    if (treeIds.has(a.sessionId) || treeIds.has(a.rootSessionId)) {
      return true;
    }
  }
  for (const q of pendingQuestions) {
    if (treeIds.has(q.sessionId) || treeIds.has(q.rootSessionId)) {
      return true;
    }
  }
  return false;
}

export function collectBusyRootSessionIds(
  projectSessions: readonly Pick<
    AgentSessionRecord,
    "id" | "scope" | "sessionKind" | "parentSessionId" | "status"
  >[],
  pendingApprovals: readonly Pick<ApprovalRequest, "sessionId" | "rootSessionId">[] = [],
  pendingQuestions: readonly Pick<
    AskUserQuestionRequest,
    "sessionId" | "rootSessionId"
  >[] = []
): Set<string> {
  const byId = new Map(projectSessions.map((s) => [s.id, s]));
  const ownerCache = new Map<string, string | null>();
  const resolveOwner = (sessionId: string): string | null => {
    if (ownerCache.has(sessionId)) {
      return ownerCache.get(sessionId) ?? null;
    }
    const path: string[] = [];
    const visited = new Set<string>();
    let currId: string | null | undefined = sessionId;
    let found: string | null = null;
    while (currId && !visited.has(currId)) {
      if (ownerCache.has(currId)) {
        found = ownerCache.get(currId) ?? null;
        break;
      }
      visited.add(currId);
      path.push(currId);
      const curr = byId.get(currId);
      if (!curr) break;
      if (isStandardSession(curr)) {
        found = curr.id;
        break;
      }
      currId = curr.parentSessionId;
    }
    for (const id of path) {
      ownerCache.set(id, found);
    }
    return found;
  };

  const busyRoots = new Set<string>();
  for (const s of projectSessions) {
    if (!isSessionActiveStatus(s.status)) continue;
    const owner = resolveOwner(s.id);
    if (owner) busyRoots.add(owner);
  }
  for (const a of pendingApprovals) {
    const ownerFromSession = resolveOwner(a.sessionId);
    if (ownerFromSession) busyRoots.add(ownerFromSession);
    const ownerFromRoot = resolveOwner(a.rootSessionId) ?? a.rootSessionId;
    if (ownerFromRoot) busyRoots.add(ownerFromRoot);
  }
  for (const q of pendingQuestions) {
    const ownerFromSession = resolveOwner(q.sessionId);
    if (ownerFromSession) busyRoots.add(ownerFromSession);
    const ownerFromRoot = resolveOwner(q.rootSessionId) ?? q.rootSessionId;
    if (ownerFromRoot) busyRoots.add(ownerFromRoot);
  }
  return busyRoots;
}

export function canArchiveSession(
  session: AgentSessionRecord | null | undefined,
  projectSessions: readonly AgentSessionRecord[],
  pendingApprovals: readonly Pick<ApprovalRequest, "sessionId" | "rootSessionId">[] = [],
  pendingQuestions: readonly Pick<
    AskUserQuestionRequest,
    "sessionId" | "rootSessionId"
  >[] = [],
  busyRootSessionIds?: ReadonlySet<string>
): boolean {
  if (!session || !isStandardSession(session) || isArchivedSession(session)) {
    return false;
  }
  if (isSessionActiveStatus(session.status)) {
    return false;
  }
  if (busyRootSessionIds) {
    return !busyRootSessionIds.has(session.id);
  }
  return !hasActiveWorkInSessionTree(
    session.id,
    projectSessions,
    pendingApprovals,
    pendingQuestions
  );
}

export function findOwningStandardSessionId(
  sessionId: string,
  sessions: readonly Pick<
    AgentSessionRecord,
    "id" | "scope" | "sessionKind" | "parentSessionId"
  >[]
): string | null {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const visited = new Set<string>();
  let currId: string | null | undefined = sessionId;
  while (currId && !visited.has(currId)) {
    visited.add(currId);
    const curr = byId.get(currId);
    if (!curr) return null;
    if (isStandardSession(curr)) return curr.id;
    currId = curr.parentSessionId;
  }
  return null;
}

export function sortArchivedSessions<
  T extends Pick<AgentSessionRecord, "id" | "archivedAt" | "updatedAt">
>(sessions: readonly T[]): T[] {
  return [...sessions].sort((a, b) => {
    const aTime = a.archivedAt ?? a.updatedAt;
    const bTime = b.archivedAt ?? b.updatedAt;
    const cmp = bTime.localeCompare(aTime);
    if (cmp !== 0) return cmp;
    const updCmp = b.updatedAt.localeCompare(a.updatedAt);
    if (updCmp !== 0) return updCmp;
    return a.id.localeCompare(b.id);
  });
}

export interface SidebarArchivedSessionItem {
  project: Project;
  session: AgentSessionRecord;
  folder: ProjectFolder | null;
}

export function collectSidebarArchivedSessions(params: {
  projects: readonly Project[];
  activeProjectId: string | null;
  sidebarProjectMode: SidebarProjectMode;
  folders: readonly ProjectFolder[];
  foldersByProject: Record<string, ProjectFolder[]>;
  sessions: readonly AgentSessionRecord[];
  sessionsByProject: Record<string, AgentSessionRecord[]>;
  query?: string;
}): SidebarArchivedSessionItem[] {
  const {
    projects,
    activeProjectId,
    sidebarProjectMode,
    folders,
    foldersByProject,
    sessions,
    sessionsByProject,
    query = "",
  } = params;
  const normalizedQuery = query.trim().toLowerCase();
  const targetProjects =
    sidebarProjectMode === "all"
      ? projects
      : projects.filter((p) => p.id === activeProjectId);

  const items: SidebarArchivedSessionItem[] = [];
  for (const project of targetProjects) {
    const pFolders =
      project.id === activeProjectId && folders.length > 0
        ? folders
        : foldersByProject[project.id] ??
          (project.id === activeProjectId ? folders : []);
    const folderById = new Map(pFolders.map((f) => [f.id, f]));
    const pSessions =
      project.id === activeProjectId && sessions.length > 0
        ? sessions
        : sessionsByProject[project.id] ??
          (project.id === activeProjectId ? sessions : []);

    for (const session of pSessions) {
      if (!isStandardSession(session) || !isArchivedSession(session)) continue;
      const folder = session.folderId
        ? folderById.get(session.folderId) ?? null
        : null;
      if (normalizedQuery) {
        const matches =
          session.title.toLowerCase().includes(normalizedQuery) ||
          project.name.toLowerCase().includes(normalizedQuery) ||
          Boolean(folder?.alias.toLowerCase().includes(normalizedQuery)) ||
          Boolean(folder?.path.toLowerCase().includes(normalizedQuery));
        if (!matches) continue;
      }
      items.push({ project, session, folder });
    }
  }

  return items.sort((a, b) => {
    const aTime = a.session.archivedAt ?? a.session.updatedAt;
    const bTime = b.session.archivedAt ?? b.session.updatedAt;
    const cmp = bTime.localeCompare(aTime);
    if (cmp !== 0) return cmp;
    const updCmp = b.session.updatedAt.localeCompare(a.session.updatedAt);
    if (updCmp !== 0) return updCmp;
    return a.session.id.localeCompare(b.session.id);
  });
}
