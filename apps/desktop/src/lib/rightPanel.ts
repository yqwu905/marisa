import type { AgentSessionRecord, ProjectFolder } from "@marisa/shared";

export type RightPanelId =
  | "tasks"
  | "terminal"
  | "files"
  | "diff"
  | "sidechat"
  | "memory"
  | "schedules"
  | "artifacts"
  | "browser"
  | "subagent";

export const RIGHT_PANEL_IDS: readonly RightPanelId[] = [
  "tasks",
  "terminal",
  "files",
  "diff",
  "sidechat",
  "memory",
  "schedules",
  "artifacts",
  "browser",
] as const;

export type CenterPopoutTab =
  | { id: string; kind: "file"; folder: ProjectFolder; path: string; editRequest?: number }
  | {
      id: string;
      kind: "diff";
      folder: ProjectFolder;
      initialFilePath?: string | null;
    };

export interface TerminalInstance {
  restoredId?: string;
  id: string;
  folder: ProjectFolder;
  label: string;
}

export interface RightPanelVisibilityState {
  open: boolean;
  panel: RightPanelId;
}

export const RIGHT_PANEL_STORAGE_KEYS = {
  open: "marisa.rightPanel.open",
  active: "marisa.rightPanel.active",
} as const;

const BLOCKED_CENTER_TABS = new Set(["tasks", "experiments", "settings", "token-stats"]);

export function isRightPanelId(value: unknown): value is RightPanelId {
  return (
    typeof value === "string" &&
    (RIGHT_PANEL_IDS as readonly string[]).includes(value)
  );
}

export function isSideChatSession(
  session: Pick<AgentSessionRecord, "sessionKind"> | null | undefined
): boolean {
  return Boolean(session && session.sessionKind === "side_chat");
}

export function isStandardSession(
  session: Pick<AgentSessionRecord, "scope" | "sessionKind"> | null | undefined
): boolean {
  return Boolean(
    session && session.scope !== "subagent" && session.sessionKind !== "side_chat"
  );
}

export function parseBtwCommand(input: string): {
  isBtw: boolean;
  prompt: string;
} {
  const trimmed = input.trim();
  const match = /^\/btw(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) {
    return { isBtw: false, prompt: "" };
  }
  return {
    isBtw: true,
    prompt: (match[1] ?? "").trim(),
  };
}

export function deriveSideChatTitle(prompt: string): string {
  const singleLine = prompt.replace(/\s+/g, " ").trim();
  if (!singleLine) return "Side Chat";
  const chars = Array.from(singleLine);
  if (chars.length <= 32) return singleLine;
  return `${chars.slice(0, 32).join("")}…`;
}

export function sideChatDraftKey(
  mainSessionId: string | null | undefined,
  sideChatId: string | null | undefined
): string {
  if (!mainSessionId) return "";
  return sideChatId
    ? `side:${mainSessionId}:${sideChatId}`
    : `new:${mainSessionId}`;
}

export function mergeRestoredDraft(
  currentDraft: string | undefined,
  failedText: string
): string {
  const existing = currentDraft ?? "";
  if (!existing.trim()) return failedText;
  if (existing.trim() === failedText.trim()) return existing;
  return `${failedText}\n${existing}`;
}

export function clearDraftIfUnchanged(
  drafts: Map<string, string>,
  key: string,
  expectedRaw: string
): Map<string, string> {
  if (!key) return drafts;
  const current = drafts.get(key) ?? "";
  if (current !== expectedRaw) return drafts;
  const next = new Map(drafts);
  next.delete(key);
  return next;
}

export function transferDraft(
  drafts: Map<string, string>,
  fromKey: string,
  toKey: string
): Map<string, string> {
  if (!fromKey || !toKey || fromKey === toKey) return drafts;
  const pending = drafts.get(fromKey);
  if (!pending) return drafts;
  const next = new Map(drafts);
  next.delete(fromKey);
  next.set(toKey, mergeRestoredDraft(next.get(toKey), pending));
  return next;
}

export function isSideChatDetachedError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /role changed|expected a side chat|not a side chat|record not found|session not found|deleted/i.test(
    msg
  );
}

export function resolveNotificationSessionTarget(
  sessions: readonly AgentSessionRecord[],
  sessionId: string
): { mainSessionId: string; sideChatId: string | null } {
  const target = sessions.find((s) => s.id === sessionId);
  if (target && isSideChatSession(target) && target.parentSessionId) {
    return { mainSessionId: target.parentSessionId, sideChatId: target.id };
  }
  return { mainSessionId: sessionId, sideChatId: null };
}

export function folderCacheKey(
  folder: Pick<
    ProjectFolder,
    "id" | "locationType" | "sshServerId" | "path"
  > | null | undefined
): string {
  if (!folder) return "";
  return `${folder.id}:${folder.locationType}:${folder.sshServerId ?? ""}:${folder.path}`;
}

export function resolveTargetFolder(
  folders: readonly ProjectFolder[],
  activeSession: Pick<AgentSessionRecord, "folderId"> | null | undefined,
  overrideFolderId: string | null
): ProjectFolder | null {
  if (folders.length === 0) return null;
  if (overrideFolderId) {
    const manual = folders.find((f) => f.id === overrideFolderId);
    if (manual) return manual;
  }
  if (activeSession?.folderId) {
    const bound = folders.find((f) => f.id === activeSession.folderId);
    if (bound) return bound;
  }
  return folders[0] ?? null;
}

export function isBlockedRightPanelCenterTab(activeTabId: string): boolean {
  return BLOCKED_CENTER_TABS.has(activeTabId);
}

export function shouldShowRightPanel(
  open: boolean,
  hasActiveProject: boolean,
  activeTabId: string
): boolean {
  return open && hasActiveProject && !isBlockedRightPanelCenterTab(activeTabId);
}

export function toggleRightPanelState(
  prev: RightPanelVisibilityState,
  target: RightPanelId,
  activeTabId: string
): RightPanelVisibilityState & { switchToChat: boolean } {
  if (isBlockedRightPanelCenterTab(activeTabId)) {
    return { open: true, panel: target, switchToChat: true };
  }
  if (prev.open && prev.panel === target) {
    return { open: false, panel: prev.panel, switchToChat: false };
  }
  return { open: true, panel: target, switchToChat: false };
}

export function nextTerminalLabel(
  existing: readonly TerminalInstance[],
  folder: Pick<ProjectFolder, "id" | "alias">
): string {
  const used = new Set<number>();
  const prefix = `${folder.alias} #`;
  for (const term of existing) {
    if (term.folder.id !== folder.id) continue;
    if (term.label.startsWith(prefix)) {
      const n = Number(term.label.slice(prefix.length));
      if (Number.isInteger(n) && n > 0) {
        used.add(n);
      }
    }
  }
  let ordinal = 1;
  while (used.has(ordinal)) ordinal += 1;
  return `${prefix}${ordinal}`;
}

export function makeFilePopoutId(folderId: string, path: string): string {
  return `popout-file:${folderId}:${path}`;
}

export function makeDiffPopoutId(folderId: string): string {
  return `popout-diff:${folderId}`;
}

function getDefaultStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function readStoredRightPanelState(
  storage?: Pick<Storage, "getItem"> | null
): RightPanelVisibilityState {
  const target = storage === undefined ? getDefaultStorage() : storage;
  if (!target) {
    return { open: true, panel: "tasks" };
  }
  try {
    const rawOpen = target.getItem(RIGHT_PANEL_STORAGE_KEYS.open);
    const rawPanel = target.getItem(RIGHT_PANEL_STORAGE_KEYS.active);
    const open = rawOpen === null ? true : rawOpen !== "false";
    const panel: RightPanelId = isRightPanelId(rawPanel) ? rawPanel : "tasks";
    return { open, panel };
  } catch {
    return { open: true, panel: "tasks" };
  }
}

export function writeStoredRightPanelState(
  state: RightPanelVisibilityState,
  storage?: Pick<Storage, "setItem"> | null
): void {
  const target = storage === undefined ? getDefaultStorage() : storage;
  if (!target) return;
  try {
    target.setItem(RIGHT_PANEL_STORAGE_KEYS.open, String(state.open));
    const persistedPanel =
      state.panel === "subagent" ? "tasks" : state.panel;
    target.setItem(RIGHT_PANEL_STORAGE_KEYS.active, persistedPanel);
  } catch {
    // Ignore storage quota / private mode failures
  }
}
