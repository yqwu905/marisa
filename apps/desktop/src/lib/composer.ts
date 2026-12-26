import { parseTaskText } from "./taskText";
import type {
  AgentSessionRecord,
  FolderLocationType,
  ProjectExperiment,
  ProjectFolder,
  ProjectTask,
  PromptReference,
  PromptSkillInvocation,
  SkillCatalogItem,
  SshServer,
  WorkspacePathCandidate,
} from "@marisa/shared";
import { isSideChatSession, mergeRestoredDraft } from "./rightPanel";

export const MAX_PROMPT_REFERENCES = 20;

export type MentionCategory = "all" | PromptReference["kind"];

export type ComposerTrigger =
  | {
      kind: "mention";
      start: number;
      end: number;
      query: string;
    }
  | {
      kind: "slash";
      start: number;
      end: number;
      query: string;
    };

export interface TrackedPromptReference {
  key: string;
  token: string;
  reference: PromptReference;
}

export interface TrackedSkillInvocation {
  token: string;
  skill: SkillCatalogItem;
}

export interface ComposerDraft {
  images?: import("@marisa/shared").PromptImage[];
  text: string;
  references: TrackedPromptReference[];
  activeSkill: TrackedSkillInvocation | null;
}

export const EMPTY_COMPOSER_DRAFT: ComposerDraft = {
  text: "",
  references: [],
  activeSkill: null,
};

export function createEmptyComposerDraft(): ComposerDraft {
  return { text: "", references: [], activeSkill: null };
}

export function isComposerDraftEmpty(draft: ComposerDraft | undefined): boolean {
  if (!draft) return true;
  return (
    !draft.images?.length &&
    draft.text.length === 0 &&
    draft.references.length === 0 &&
    draft.activeSkill === null
  );
}

export function mergeComposerReferences(
  primary: readonly TrackedPromptReference[],
  secondary: readonly TrackedPromptReference[]
): TrackedPromptReference[] {
  const seen = new Set<string>();
  const out: TrackedPromptReference[] = [];
  for (const item of [...primary, ...secondary]) {
    if (seen.has(item.key)) continue;
    if (out.length >= MAX_PROMPT_REFERENCES) break;
    seen.add(item.key);
    out.push(item);
  }
  return out;
}

export function mergeRestoredComposerDraft(
  current: ComposerDraft | undefined,
  failed: ComposerDraft
): ComposerDraft {
  const existingText = current?.text ?? "";
  const preserveCurrentSkillFirst =
    Boolean(current?.activeSkill) &&
    !failed.activeSkill &&
    existingText.trim().length > 0 &&
    failed.text.trim().length > 0 &&
    existingText.trim() !== failed.text.trim();
  const nextText = preserveCurrentSkillFirst
    ? `${existingText}\n${failed.text}`
    : mergeRestoredDraft(current?.text, failed.text);
  const mergedRefs = mergeComposerReferences(
    failed.references,
    current?.references ?? []
  );
  const reconciledRefs = reconcileTrackedReferences(nextText, mergedRefs);
  const reconciledSkill =
    reconcileTrackedSkill(nextText, failed.activeSkill) ??
    reconcileTrackedSkill(nextText, current?.activeSkill ?? null);
  return {
    ...(failed.images?.length || current?.images?.length
      ? { images: [...(failed.images ?? []), ...(current?.images ?? [])] }
      : {}),
    text: nextText,
    references: reconciledRefs,
    activeSkill: reconciledSkill,
  };
}

export function transferComposerDraft(
  drafts: Map<string, ComposerDraft>,
  fromKey: string,
  toKey: string
): Map<string, ComposerDraft> {
  if (!fromKey || !toKey || fromKey === toKey) return drafts;
  const pending = drafts.get(fromKey);
  if (!pending || isComposerDraftEmpty(pending)) return drafts;
  const next = new Map(drafts);
  next.delete(fromKey);
  next.set(toKey, mergeRestoredComposerDraft(next.get(toKey), pending));
  return next;
}

export type ComposerMentionOption = {
  key: string;
  label: string;
  subtitle: string;
  badge?: string;
  locationType?: FolderLocationType;
  isRootFolder?: boolean;
  reference: PromptReference;
  score: number;
} & (
  | { category: "task"; status: ProjectTask["status"] }
  | { category: "experiment" }
  | { category: "session"; status: AgentSessionRecord["status"] }
  | { category: "file" }
  | { category: "folder" }
);

export type ComposerSlashOption =
  | {
      key: string;
      kind: "btw" | "recap" | "compact";
      command: string;
      label: string;
    }
  | {
      key: string;
      kind: "skill";
      command: string;
      label: string;
      description: string;
      scopeLabel: string;
      skill: SkillCatalogItem;
    };

/** An empty focus is a bare /compact. A non-command returns null. */
export function parseCompactCommand(input: string): string | null {
  const match = /^\/compact(?:\s+([\s\S]*))?$/i.exec(input.trim());
  return match ? (match[1] ?? "").trim() : null;
}

export function parseRecapCommand(input: string): {
  isRecap: boolean;
  hint: string;
} {
  const trimmed = input.trim();
  const match = /^\/recap(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) {
    return { isRecap: false, hint: "" };
  }
  return {
    isRecap: true,
    hint: (match[1] ?? "").trim(),
  };
}

export interface ParsedUserMessage {
  skill: { name: string; location: string } | null;
  references: PromptReference[];
  body: string;
}

const ASCII_EMAIL_LOCAL_CHAR = /[A-Za-z0-9._%+-]/;
const TOKEN_END_BOUNDARY_CHAR = /[\s,;:!?()[\]{}"'，。、；：！？（）【】「」『』]/;

function isTokenStartBoundary(prevChar: string | undefined): boolean {
  return !prevChar || !ASCII_EMAIL_LOCAL_CHAR.test(prevChar);
}

function isTokenEndBoundary(nextChar: string | undefined): boolean {
  return !nextChar || TOKEN_END_BOUNDARY_CHAR.test(nextChar);
}

/**
 * Find the first occurrence of `token` in `text` that sits on valid mention boundaries
 * (so `@TASK-1` does NOT match inside `@TASK-10`, and `@src/App.ts` does NOT match `@src/App.tsx`).
 */
export function findTokenBoundarySpan(
  text: string,
  token: string
): { start: number; end: number } | null {
  if (!token) return null;
  let offset = 0;
  while (offset <= text.length - token.length) {
    const idx = text.indexOf(token, offset);
    if (idx < 0) return null;
    const prev = idx > 0 ? text[idx - 1] : undefined;
    const next = idx + token.length < text.length ? text[idx + token.length] : undefined;
    if (isTokenStartBoundary(prev) && isTokenEndBoundary(next)) {
      return { start: idx, end: idx + token.length };
    }
    offset = idx + 1;
  }
  return null;
}

/** The first token after /btw belongs to the new Side Chat. */
export function btwPrefixLength(text: string): number {
  return /^\s*\/btw\s+/i.exec(text)?.[0].length ?? 0;
}

/**
 * Detect active `/` (leading command/skill) or `@` (inline mention) trigger at the caret.
 * - `/` activates at the start of a prompt, including the prompt after `/btw`.
 * - `@` activates anywhere except mid-ASCII-word (so email addresses like `user@example.com`
 *   do not trigger, while CJK text immediately before `@` like `看看@App.tsx` does trigger).
 */
export function detectComposerTrigger(
  text: string,
  rawCaret: number,
  allowBtw = false
): ComposerTrigger | null {
  const caret = Math.max(0, Math.min(rawCaret, text.length));

  // 1. Check leading `/` slash command/skill
  const prefix = allowBtw ? btwPrefixLength(text) : 0;
  let firstNonWs = caret > prefix ? prefix : 0;
  while (firstNonWs < text.length && /\s/.test(text[firstNonWs]!)) {
    firstNonWs += 1;
  }
  if (text[firstNonWs] === "/" && caret > firstNonWs) {
    const beforeCaret = text.slice(firstNonWs + 1, caret);
    if (!/\s/.test(beforeCaret)) {
      let end = caret;
      while (end < text.length && !/\s/.test(text[end]!)) {
        end += 1;
      }
      return {
        kind: "slash",
        start: firstNonWs,
        end,
        query: text.slice(firstNonWs + 1, caret),
      };
    }
  }

  // 2. Check inline `@` mention token containing the caret
  let scan = caret;
  while (scan > 0 && !/\s/.test(text[scan - 1]!)) {
    scan -= 1;
  }
  // Find the rightmost `@` within [scan, caret) that starts an eligible mention
  for (let i = caret - 1; i >= scan; i -= 1) {
    if (text[i] !== "@") continue;
    const prev = i > 0 ? text[i - 1] : undefined;
    if (!isTokenStartBoundary(prev)) {
      continue;
    }
    const query = text.slice(i + 1, caret);
    let end = caret;
    while (end < text.length && !/\s/.test(text[end]!)) {
      end += 1;
    }
    return {
      kind: "mention",
      start: i,
      end,
      query,
    };
  }

  return null;
}

export function promptReferenceKey(ref: PromptReference): string {
  switch (ref.kind) {
    case "file":
      return `file:${ref.folderId}:${ref.path}`;
    case "folder":
      return `folder:${ref.folderId}:${ref.path}`;
    case "session":
      return `session:${ref.sessionId}`;
    case "task":
      return `task:${ref.taskId}`;
    case "experiment":
      return `experiment:${ref.experimentId}`;
  }
}

function sanitizeInlineLabel(raw: string, maxChars = 28): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "会话";
  const chars = Array.from(collapsed);
  const clipped =
    chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : collapsed;
  return clipped.replace(/\s+/g, "_");
}

export function formatReferenceToken(
  ref: PromptReference,
  singleFolder: boolean
): string {
  switch (ref.kind) {
    case "file":
      return singleFolder ? `@${ref.path}` : `@${ref.folderAlias}/${ref.path}`;
    case "folder":
      if (!ref.path) return `@${ref.folderAlias}/`;
      return singleFolder
        ? `@${ref.path}/`
        : `@${ref.folderAlias}/${ref.path}/`;
    case "experiment":
    case "task":
      return `@${ref.key}`;
    case "session":
      return `@${sanitizeInlineLabel(ref.title)}`;
  }
}

export function formatReferenceChipLabel(
  ref: PromptReference,
  singleFolder: boolean
): string {
  switch (ref.kind) {
    case "file":
      return singleFolder ? ref.path : `${ref.folderAlias}/${ref.path}`;
    case "folder":
      if (!ref.path) return ref.folderAlias;
      return singleFolder ? `${ref.path}/` : `${ref.folderAlias}/${ref.path}/`;
    case "experiment":
    case "task":
      return `${ref.key} ${ref.title}`;
    case "session":
      return ref.title;
  }
}

export function formatReferenceTitle(ref: PromptReference): string {
  switch (ref.kind) {
    case "file":
      return `${ref.folderAlias}/${ref.path}`;
    case "folder":
      return ref.path ? `${ref.folderAlias}/${ref.path}/` : `${ref.folderAlias}/`;
    case "experiment":
    case "task":
      return `${ref.key}: ${ref.title}`;
    case "session":
      return ref.title;
  }
}

/**
 * Replace `[start, end]` with `token` and always place the caret AFTER a trailing separator
 * so the completed trigger closes cleanly and never immediately re-opens on Enter.
 */
function replaceTriggerToken(
  text: string,
  trigger: { start: number; end: number },
  token: string
): { nextText: string; nextCaret: number } {
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  if (after.startsWith(" ") || after.startsWith("\t")) {
    return {
      nextText: `${before}${token}${after}`,
      nextCaret: before.length + token.length + 1,
    };
  }
  const inserted = `${token} `;
  return {
    nextText: `${before}${inserted}${after}`,
    nextCaret: before.length + inserted.length,
  };
}

export function applyMentionSelection(
  text: string,
  trigger: { start: number; end: number },
  reference: PromptReference,
  singleFolder: boolean,
  existing: readonly TrackedPromptReference[]
): {
  nextText: string;
  nextCaret: number;
  nextReferences: TrackedPromptReference[];
  limitReached: boolean;
} {
  const key = promptReferenceKey(reference);
  const existingIdx = existing.findIndex((item) => item.key === key);
  if (existingIdx < 0 && existing.length >= MAX_PROMPT_REFERENCES) {
    return {
      nextText: text,
      nextCaret: trigger.end,
      nextReferences: [...existing],
      limitReached: true,
    };
  }

  const token = formatReferenceToken(reference, singleFolder);
  const { nextText, nextCaret } = replaceTriggerToken(text, trigger, token);
  const entry: TrackedPromptReference = { key, token, reference };
  const nextReferences =
    existingIdx >= 0
      ? existing.map((item, i) => (i === existingIdx ? entry : item))
      : [...existing, entry];

  return {
    nextText,
    nextCaret,
    nextReferences: reconcileTrackedReferences(nextText, nextReferences),
    limitReached: false,
  };
}

export function applySlashSelection(
  text: string,
  trigger: { start: number; end: number },
  option: ComposerSlashOption
): {
  nextText: string;
  nextCaret: number;
  nextSkill: TrackedSkillInvocation | null;
} {
  const token = option.command;
  const { nextText, nextCaret } = replaceTriggerToken(text, trigger, token);
  const nextSkill: TrackedSkillInvocation | null =
    option.kind === "skill" ? { token, skill: option.skill } : null;
  return { nextText, nextCaret, nextSkill };
}

export function reconcileTrackedReferences(
  text: string,
  refs: readonly TrackedPromptReference[]
): TrackedPromptReference[] {
  if (refs.length === 0) return [];
  if (!text.trim()) return [];
  return refs.filter((item) => findTokenBoundarySpan(text, item.token) !== null);
}

export function reconcileTrackedSkill(
  text: string,
  tracked: TrackedSkillInvocation | null
): TrackedSkillInvocation | null {
  if (!tracked) return null;
  const trimmed = text.slice(btwPrefixLength(text)).trimStart();
  const candidates = [tracked.token, `/skill:${tracked.skill.name}`];
  for (const prefix of candidates) {
    if (!trimmed.startsWith(prefix)) continue;
    const nextChar = trimmed[prefix.length];
    if (nextChar === undefined || /\s/.test(nextChar)) {
      return tracked;
    }
  }
  return null;
}

export function removeTrackedReference(
  text: string,
  refs: readonly TrackedPromptReference[],
  key: string
): {
  nextText: string;
  nextReferences: TrackedPromptReference[];
} {
  const target = refs.find((item) => item.key === key);
  const remaining = refs.filter((item) => item.key !== key);
  if (!target) {
    return { nextText: text, nextReferences: remaining };
  }
  const sharedToken = remaining.some((item) => item.token === target.token);
  if (sharedToken) {
    return { nextText: text, nextReferences: remaining };
  }
  const span = findTokenBoundarySpan(text, target.token);
  if (!span) {
    return { nextText: text, nextReferences: remaining };
  }
  const removeTrailingSpace = text[span.end] === " ";
  const before = text.slice(0, span.start);
  const after = text.slice(span.end + (removeTrailingSpace ? 1 : 0));
  const nextText =
    before.endsWith(" ") && after.startsWith(" ")
      ? `${before}${after.slice(1)}`
      : `${before}${after}`;
  return {
    nextText,
    nextReferences: reconcileTrackedReferences(nextText, remaining),
  };
}

export function removeTrackedSkill(
  text: string,
  tracked: TrackedSkillInvocation | null
): {
  nextText: string;
  nextSkill: TrackedSkillInvocation | null;
} {
  if (!tracked) return { nextText: text, nextSkill: null };
  const start = btwPrefixLength(text) || text.length - text.trimStart().length;
  const rest = text.slice(start);
  const candidates = [tracked.token, `/skill:${tracked.skill.name}`];
  for (const prefix of candidates) {
    if (!rest.startsWith(prefix)) continue;
    const nextChar = rest[prefix.length];
    if (nextChar === undefined || /\s/.test(nextChar)) {
      const after = rest.slice(prefix.length).replace(/^[ \t]+/, "");
      return {
        nextText: `${text.slice(0, start)}${after}`,
        nextSkill: null,
      };
    }
  }
  return { nextText: text, nextSkill: null };
}

export function toPromptSkillInvocation(
  tracked: TrackedSkillInvocation | null
): PromptSkillInvocation | null {
  if (!tracked) return null;
  return {
    id: tracked.skill.id,
    name: tracked.skill.name,
  };
}

export function scoreFuzzyMatch(text: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const target = text.toLowerCase();
  if (target === q) return 1000;
  if (target.startsWith(q)) return 850 - Math.min(target.length, 200);
  const subIdx = target.indexOf(q);
  if (subIdx >= 0) {
    const boundary =
      subIdx === 0 || "/\\-_ .:·".includes(target[subIdx - 1]!);
    return (boundary ? 700 : 520) - Math.min(subIdx * 2, 160);
  }
  // Subsequence fuzzy match
  let qi = 0;
  let consecutive = 0;
  let maxConsecutive = 0;
  let firstHit = -1;
  for (let i = 0; i < target.length && qi < q.length; i += 1) {
    if (target[i] === q[qi]) {
      if (firstHit < 0) firstHit = i;
      qi += 1;
      consecutive += 1;
      if (consecutive > maxConsecutive) maxConsecutive = consecutive;
    } else {
      consecutive = 0;
    }
  }
  if (qi < q.length) return -1;
  return (
    260 +
    maxConsecutive * 14 -
    Math.min(firstHit, 100) -
    Math.min(target.length, 150) * 0.25
  );
}

function adjustMatchScore(score: number, delta: number): number {
  return score < 0 ? -1 : score + delta;
}

function scoreKeyAndTitle(key: string, title: string, query: string): number {
  return Math.max(
    adjustMatchScore(scoreFuzzyMatch(key, query), 40),
    scoreFuzzyMatch(title, query),
    adjustMatchScore(scoreFuzzyMatch(`${key} ${title}`, query), -20)
  );
}

export interface BuildMentionOptionsParams {
  query: string;
  category: MentionCategory;
  folders: readonly ProjectFolder[];
  servers: readonly SshServer[];
  sessions: readonly AgentSessionRecord[];
  tasks: readonly ProjectTask[];
  experiments?: readonly ProjectExperiment[] | null;
  currentSessionId: string | null;
  preferredFolderId: string | null;
  remotePaths: readonly WorkspacePathCandidate[];
}

export function buildMentionOptions({
  query,
  category,
  folders,
  servers,
  sessions,
  tasks,
  experiments,
  currentSessionId,
  preferredFolderId,
  remotePaths,
}: BuildMentionOptionsParams): ComposerMentionOption[] {
  const q = query.trim();
  const singleFolder = folders.length <= 1;
  const folderById = new Map(folders.map((f) => [f.id, f]));
  const serverById = new Map(servers.map((s) => [s.id, s]));

  const folderItems: ComposerMentionOption[] = [];
  const fileItems: ComposerMentionOption[] = [];
  const sessionItems: ComposerMentionOption[] = [];
  const taskItems: ComposerMentionOption[] = [];
  const experimentItems: ComposerMentionOption[] = [];

  // 1. Project root folders (always instant from local store)
  if (category === "all" || category === "folder") {
    for (const folder of folders) {
      const serverName = folder.sshServerId
        ? serverById.get(folder.sshServerId)?.name
        : undefined;
      const aliasScore = scoreFuzzyMatch(folder.alias, q);
      const pathScore = adjustMatchScore(scoreFuzzyMatch(folder.path, q), -80);
      const best = Math.max(aliasScore, pathScore);
      if (q && best < 0) continue;
      const preferredBoost = folder.id === preferredFolderId ? 90 : 0;
      const ref: PromptReference = {
        kind: "folder",
        folderId: folder.id,
        folderAlias: folder.alias,
        path: "",
      };
      folderItems.push({
        key: promptReferenceKey(ref),
        category: "folder",
        label: folder.alias,
        subtitle: serverName ? `${serverName}:${folder.path}` : folder.path,
        badge: "文件夹",
        locationType: folder.locationType,
        isRootFolder: true,
        reference: ref,
        score: (q ? best : 500) + preferredBoost,
      });
    }
  }

  // 2. Subdirectories & files from backend workspace path search
  const seenKeys = new Set(folderItems.map((i) => i.key));
  for (const item of remotePaths) {
    if (item.isDir && category !== "all" && category !== "folder") continue;
    if (!item.isDir && category !== "all" && category !== "file") continue;

    const ref: PromptReference = item.isDir
      ? {
          kind: "folder",
          folderId: item.folderId,
          folderAlias: item.folderAlias,
          path: item.path,
        }
      : {
          kind: "file",
          folderId: item.folderId,
          folderAlias: item.folderAlias,
          path: item.path,
        };
    const key = promptReferenceKey(ref);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const displayPath = singleFolder
      ? item.path
      : `${item.folderAlias}/${item.path}`;
    const nameScore = scoreFuzzyMatch(item.name, q);
    const fullScore = adjustMatchScore(scoreFuzzyMatch(displayPath, q), -40);
    const best = Math.max(nameScore, fullScore);
    if (q && best < 0) continue;
    const preferredBoost = item.folderId === preferredFolderId ? 65 : 0;
    const depthPenalty = item.path.split("/").length * 4;

    const option: ComposerMentionOption = {
      key,
      category: item.isDir ? "folder" : "file",
      label: item.isDir ? `${item.name}/` : item.name,
      subtitle: item.isDir ? `${displayPath}/` : displayPath,
      badge: item.isDir ? "文件夹" : "文件",
      locationType: item.locationType,
      reference: ref,
      score: (q ? best : 420) + preferredBoost - depthPenalty,
    };
    if (item.isDir) folderItems.push(option);
    else fileItems.push(option);
  }

  // 3. Same-project conversations (excluding current session and internal subagents)
  if (category === "all" || category === "session") {
    const eligible = sessions
      .filter((s) => s.id !== currentSessionId && s.scope !== "subagent")
      .sort((a, b) => {
        const aSide = isSideChatSession(a) ? 1 : 0;
        const bSide = isSideChatSession(b) ? 1 : 0;
        if (aSide !== bSide) return aSide - bSide;
        return b.updatedAt.localeCompare(a.updatedAt);
      });

    for (let idx = 0; idx < eligible.length; idx += 1) {
      const s = eligible[idx]!;
      const folderAlias = s.folderId ? folderById.get(s.folderId)?.alias : null;
      const scopeSubtitle = isSideChatSession(s)
        ? "Side Chat"
        : s.scope === "project"
        ? "项目主协调"
        : folderAlias ?? "目录会话";
      const titleScore = scoreFuzzyMatch(s.title, q);
      const scopeScore = adjustMatchScore(scoreFuzzyMatch(scopeSubtitle, q), -120);
      const best = Math.max(titleScore, scopeScore);
      if (q && best < 0) continue;
      const ref: PromptReference = {
        kind: "session",
        sessionId: s.id,
        title: s.title,
      };
      sessionItems.push({
        key: promptReferenceKey(ref),
        category: "session",
        label: s.title,
        subtitle: scopeSubtitle,
        badge: "对话",
        status: s.status,
        reference: ref,
        score:
          (q ? best : 400 - Math.min(idx * 5, 120)) -
          (isSideChatSession(s) ? 30 : 0),
      });
    }
  }

  // 4. Same-project tasks
  if (category === "all" || category === "task") {
    for (let idx = 0; idx < tasks.length; idx += 1) {
      const t = tasks[idx]!;
      const title = parseTaskText(t.title).text;
      const best = scoreKeyAndTitle(t.key, title, q);
      if (q && best < 0) continue;
      const ref: PromptReference = {
        kind: "task",
        taskId: t.id,
        key: t.key,
        title,
      };
      taskItems.push({
        key: promptReferenceKey(ref),
        category: "task",
        label: `${t.key} ${title}`,
        subtitle: t.status,
        badge: "任务",
        status: t.status,
        reference: ref,
        score: q ? best : 430 - Math.min(idx * 4, 100),
      });
    }
  }

  if (experiments && (category === "all" || category === "experiment")) {
    for (const [idx, experiment] of experiments.entries()) {
      const { id, key, name, machine } = experiment;
      const best = scoreKeyAndTitle(key, name, q);
      if (q && best < 0) continue;
      const ref: PromptReference = {
        kind: "experiment",
        experimentId: id,
        key,
        title: name,
      };
      experimentItems.push({
        key: promptReferenceKey(ref),
        category: "experiment",
        label: formatReferenceChipLabel(ref, singleFolder),
        subtitle: machine,
        badge: "实验",
        reference: ref,
        score: q ? best : 430 - Math.min(idx * 4, 100),
      });
    }
  }

  const isDone = (item: ComposerMentionOption) =>
    item.category === "task" && item.status === "done";
  const byScore = (a: ComposerMentionOption, b: ComposerMentionOption) =>
    Number(isDone(a)) - Number(isDone(b)) ||
    b.score - a.score ||
    a.label.localeCompare(b.label);

  if (category === "file") return fileItems.sort(byScore).slice(0, 40);
  if (category === "folder") return folderItems.sort(byScore).slice(0, 40);
  if (category === "session") return sessionItems.sort(byScore).slice(0, 40);
  if (category === "task") return taskItems.sort(byScore).slice(0, 40);
  if (category === "experiment") return experimentItems.sort(byScore).slice(0, 40);

  if (!q) {
    // Keep the task quota on bare `@`, with completed tasks after sessions.
    const visibleTasks = taskItems.sort(byScore).slice(0, 6);
    return [
      ...fileItems.sort(byScore).slice(0, 8),
      ...folderItems.sort(byScore).slice(0, 6),
      ...visibleTasks.filter((item) => !isDone(item)),
      ...experimentItems.sort(byScore).slice(0, 6),
      ...sessionItems.sort(byScore).slice(0, 6),
      ...visibleTasks.filter(isDone),
    ];
  }

  return [...fileItems, ...folderItems, ...taskItems, ...experimentItems, ...sessionItems]
    .sort(byScore)
    .slice(0, 40);
}

export function buildSlashOptions({
  query,
  skills,
  allowBtw,
  allowRecap = false,
  allowCompact = false,
}: {
  query: string;
  skills: readonly SkillCatalogItem[];
  allowBtw: boolean;
  allowRecap?: boolean;
  allowCompact?: boolean;
}): ComposerSlashOption[] {
  const q = query.trim();
  const normalizedSkillQuery = q.toLowerCase().startsWith("skill:")
    ? q.slice(6)
    : q;

  const scored: Array<{ score: number; option: ComposerSlashOption }> = [];

  for (const [kind, enabled, rank] of [
    ["btw", allowBtw, 1200],
    ["recap", allowRecap, 1190],
    ["compact", allowCompact, 1180],
  ] as const) {
    if (!enabled) continue;
    const score = scoreFuzzyMatch(kind, q);
    if (score < 0) continue;
    const command = "/" + kind;
    scored.push({
      score: q ? score + 20 : rank,
      option: { key: "cmd:" + kind, kind, command, label: command },
    });
  }

  for (const skill of skills) {
    const command = (skill.name.toLowerCase() === "compact" ? "/skill:" : "/") + skill.name;
    const nameScore = scoreFuzzyMatch(command.slice(1), normalizedSkillQuery);
    const prefixedScore = adjustMatchScore(
      scoreFuzzyMatch(`skill:${skill.name}`, q),
      -10
    );
    const descScore = adjustMatchScore(
      scoreFuzzyMatch(skill.description, normalizedSkillQuery),
      -220
    );
    const best = Math.max(nameScore, prefixedScore, descScore);
    if (q && best < 0) continue;
    const scopeRank =
      skill.scope === "folder" ? 30 : skill.scope === "project" ? 15 : 0;
    const scopeLabel =
      skill.scope === "user"
        ? "全局"
        : skill.folderAlias || (skill.scope === "folder" ? "目录" : "项目");
    scored.push({
      score: (q ? best : 500) + scopeRank,
      option: {
        key: `skill:${skill.id}`,
        kind: "skill",
        command,
        label: command,
        description: skill.description,
        scopeLabel,
        skill,
      },
    });
  }

  scored.sort(
    (a, b) => b.score - a.score || a.option.label.localeCompare(b.option.label)
  );
  return scored.map((item) => item.option);
}

function unescapeXmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function isValidPromptReference(value: unknown): value is PromptReference {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  switch (r.kind) {
    case "file":
    case "folder":
      return (
        typeof r.folderId === "string" &&
        typeof r.folderAlias === "string" &&
        typeof r.path === "string"
      );
    case "session":
      return typeof r.sessionId === "string" && typeof r.title === "string";
    case "task":
    case "experiment":
      return (
        typeof (r.kind === "task" ? r.taskId : r.experimentId) === "string" &&
        typeof r.key === "string" &&
        typeof r.title === "string"
      );
    default:
      return false;
  }
}

function wireSeparatorLength(text: string, offset: number): number {
  if (text.startsWith("\n\n", offset)) return 2;
  if (text.startsWith("\r\n\r\n", offset)) return 4;
  return 0;
}

/**
 * Parse expanded leading `<skill name="..." location="...">...</skill>` and
 * `<marisa_context>\n<!--marisa_refs:{"refs":[...]}-->\n...\n</marisa_context>` blocks.
 * Plain user text that happens to start with `<skill>` or `<marisa_context>` without the
 * exact generated header/manifest is left completely untouched.
 */
export function parseUserMessageDecorations(content: string): ParsedUserMessage {
  let remaining = content;
  let skill: { name: string; location: string } | null = null;
  let references: PromptReference[] = [];

  // 1. Optional leading Pi/Marisa <skill name="..." location="...">\nReferences are relative to ...
  const skillOpen =
    /^<skill\s+name="([^"]+)"\s+location="([^"]+)">\r?\nReferences are relative to [^\r\n]*\r?\n/.exec(
      remaining
    );
  if (skillOpen) {
    const closeIdx = remaining.indexOf("\n</skill>", skillOpen[0].length - 1);
    if (closeIdx >= 0) {
      const afterClose = closeIdx + "\n</skill>".length;
      const sepLen = wireSeparatorLength(remaining, afterClose);
      if (afterClose === remaining.length || sepLen > 0) {
        skill = {
          name: unescapeXmlAttr(skillOpen[1] ?? ""),
          location: unescapeXmlAttr(skillOpen[2] ?? ""),
        };
        remaining = remaining.slice(afterClose + sepLen);
      }
    }
  }

  // 2. Optional leading <marisa_context>\n<!--marisa_refs:{"refs":[...]}-->\n...\n</marisa_context>
  const ctxOpen =
    /^<marisa_context>\r?\n<!--marisa_refs:(\{[^\r\n]*?\})-->\r?\n/.exec(
      remaining
    );
  if (ctxOpen) {
    const closeIdx = remaining.indexOf(
      "\n</marisa_context>",
      ctxOpen[0].length - 1
    );
    if (closeIdx >= 0) {
      const afterClose = closeIdx + "\n</marisa_context>".length;
      const sepLen = wireSeparatorLength(remaining, afterClose);
      if (afterClose === remaining.length || sepLen > 0) {
        try {
          const parsed = JSON.parse(ctxOpen[1]!) as { refs?: unknown };
          if (
            Array.isArray(parsed.refs) &&
            parsed.refs.every(isValidPromptReference)
          ) {
            references = parsed.refs;
            remaining = remaining.slice(afterClose + sepLen);
          }
        } catch {
          // Malformed manifest: treat as ordinary user prose without stripping.
        }
      }
    }
  }

  return {
    skill,
    references,
    body: remaining,
  };
}

export function stripMessageDecorationsForTitle(content: string): string {
  const parsed = parseUserMessageDecorations(content);
  const body = parsed.body.trim();
  if (body) {
    const pureSkillMatch = /^\/skill:([^\s]+)$/.exec(body);
    if (pureSkillMatch) return `/${pureSkillMatch[1]}`;
    return body;
  }
  if (parsed.skill) return `/${parsed.skill.name}`;
  if (parsed.references.length > 0) {
    return formatReferenceChipLabel(parsed.references[0]!, false);
  }
  return content.trim();
}
