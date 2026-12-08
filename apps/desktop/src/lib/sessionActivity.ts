import { createContext } from "react";
import type { AgentSessionRecord } from "@marisa/shared";
import { isSessionActiveStatus } from "./sessionArchive";

type Session = Pick<AgentSessionRecord, "id" | "parentSessionId" | "scope" | "sessionKind" | "status">;
type DisplayStatus = (session: Session) => Session["status"];

export const SessionDisplayStatus = createContext<DisplayStatus>((session) => session.status);

export function sessionDisplayStatus(sessions: readonly Session[]): DisplayStatus {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const activeParents = new Set<string>();
  for (const session of byId.values()) {
    if (!isSessionActiveStatus(session.status)) continue;
    let child: Session | undefined = session;
    while (child?.scope === "subagent" && child.sessionKind !== "side_chat" && child.parentSessionId) {
      const parentId: string = child.parentSessionId;
      if (activeParents.has(parentId)) break;
      activeParents.add(parentId);
      child = byId.get(parentId);
    }
  }
  return (session) => activeParents.has(session.id) ? "running" : session.status;
}
