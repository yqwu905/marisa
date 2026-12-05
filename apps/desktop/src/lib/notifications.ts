import type {
  AgentSessionRecord,
  NotificationClickedEvent,
  Project,
} from "@marisa/shared";

let modalBlockCount = 0;
const modalBlockListeners = new Set<(count: number) => void>();

function notifyModalBlockListeners() {
  for (const listener of modalBlockListeners) {
    listener(modalBlockCount);
  }
}

export function getNotificationModalBlockCount(): number {
  return modalBlockCount;
}

/**
 * Mark an imperative modal (e.g. a native `<dialog>` inside Settings) as active
 * so desktop notification clicks defer navigation until the dialog closes.
 */
export function acquireNotificationModalBlock(): () => void {
  let released = false;
  modalBlockCount += 1;
  notifyModalBlockListeners();
  return () => {
    if (released) return;
    released = true;
    modalBlockCount = Math.max(0, modalBlockCount - 1);
    notifyModalBlockListeners();
  };
}

export function subscribeNotificationModalBlock(
  listener: (count: number) => void
): () => void {
  modalBlockListeners.add(listener);
  listener(modalBlockCount);
  return () => {
    modalBlockListeners.delete(listener);
  };
}

export interface NotificationNavigationContext {
  loading: boolean;
  modalBlocking: boolean;
  projects: Project[];
  activeProjectId: string | null;
  projectDataLoading: boolean;
  sessions: AgentSessionRecord[];
  sessionsByProject: Record<string, AgentSessionRecord[]>;
}

export type NotificationNavigationDecision =
  | {
      kind: "navigate";
      projectId: string;
      sessionId: string;
      verifyWithServer: boolean;
    }
  | { kind: "defer" }
  | { kind: "ignore" };

export function isNewerNotificationClick(
  incoming: NotificationClickedEvent,
  lastHandledId: number | null,
  pending: NotificationClickedEvent | null
): boolean {
  if (incoming.id !== undefined) {
    if (lastHandledId !== null && incoming.id <= lastHandledId) {
      return false;
    }
    if (pending?.id !== undefined && incoming.id <= pending.id) {
      return false;
    }
  }
  return true;
}

/**
 * Determine whether a failed session verification should retry immediately
 * because fresh session data already arrived while the failed check was in flight.
 */
export function shouldRetryFailedNotificationClick(
  startSessionRevision: number,
  currentSessionRevision: number
): boolean {
  return currentSessionRevision > startSessionRevision;
}

/**
 * Decide how to handle a desktop notification click:
 * - `defer` while initial workspace data is loading or a modal overlays the chat.
 * - `ignore` when IDs are blank, the project does not exist, or the session is a subagent.
 * - `navigate` immediately when found in local root sessions, or with `verifyWithServer: true`
 *   when the project's sessions are uncached (e.g. prefetch failed) or stale.
 */
export function evaluateNotificationNavigation(
  event: NotificationClickedEvent,
  ctx: NotificationNavigationContext
): NotificationNavigationDecision {
  const projectId = event.projectId?.trim();
  const sessionId = event.sessionId?.trim();
  if (!projectId || !sessionId) {
    return { kind: "ignore" };
  }

  if (ctx.loading || ctx.modalBlocking) {
    return { kind: "defer" };
  }

  if (!ctx.projects.some((p) => p.id === projectId)) {
    return { kind: "ignore" };
  }

  const cachedForProject = ctx.sessionsByProject[projectId];
  const knownSessions =
    cachedForProject !== undefined
      ? cachedForProject
      : !ctx.projectDataLoading && ctx.activeProjectId === projectId
      ? ctx.sessions
      : undefined;

  if (knownSessions !== undefined) {
    const match = knownSessions.find((s) => s.id === sessionId);
    if (match) {
      return match.scope === "subagent"
        ? { kind: "ignore" }
        : {
            kind: "navigate",
            projectId,
            sessionId,
            verifyWithServer: false,
          };
    }
    return {
      kind: "navigate",
      projectId,
      sessionId,
      verifyWithServer: true,
    };
  }

  return {
    kind: "navigate",
    projectId,
    sessionId,
    verifyWithServer: true,
  };
}

export type NotificationNavigationOutcome =
  | "navigated"
  | "deferred"
  | "failed"
  | "ignored"
  | "superseded";

export interface NotificationNavigationDeps {
  fetchProjectSessions: (projectId: string) => Promise<AgentSessionRecord[]>;
  selectProjectSession: (projectId: string, sessionId: string) => void;
  openChatTab: () => void;
  isCurrentRequest: () => boolean;
  isModalBlocking: () => boolean;
}

export async function executeVerifiedNotificationNavigation(
  decision: Extract<NotificationNavigationDecision, { kind: "navigate" }>,
  deps: NotificationNavigationDeps
): Promise<NotificationNavigationOutcome> {
  const { projectId, sessionId, verifyWithServer } = decision;

  if (verifyWithServer) {
    try {
      const latest = await deps.fetchProjectSessions(projectId);
      if (!deps.isCurrentRequest()) {
        return "superseded";
      }
      const match = latest.find((s) => s.id === sessionId);
      if (!match || match.scope === "subagent") {
        return "ignored";
      }
    } catch {
      if (!deps.isCurrentRequest()) {
        return "superseded";
      }
      // Keep the click unacknowledged so it can retry once session loading recovers
      // or after a WebView reload instead of dropping an unopened notification.
      return "failed";
    }
  }

  if (!deps.isCurrentRequest()) {
    return "superseded";
  }

  // Re-check modal state immediately before committing navigation so a modal
  // opened while verification was in flight keeps the pending click deferred.
  if (deps.isModalBlocking()) {
    return "deferred";
  }

  deps.selectProjectSession(projectId, sessionId);
  deps.openChatTab();
  return "navigated";
}
