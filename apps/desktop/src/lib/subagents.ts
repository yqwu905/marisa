import type {
  AgentSessionRecord,
  ChatMessageView,
  ProjectFolder,
  SessionTokenStats,
  SshServer,
} from "@marisa/shared";
import type {
  LiveStreamingSpeed,
  SubagentRunSummary,
} from "../state/useMarisaStore";

export interface FlattenedSubagentRun {
  run: SubagentRunSummary;
  depth: number;
  parentSessionId: string;
}

export interface SubagentStatusMeta {
  label: string;
  badgeClass: string;
}

export interface SubagentWorkspaceInfo {
  label: string;
  dirAlias: string;
  hostLabel: string;
  path: string | null;
  isRemote: boolean;
  tooltip: string;
}

export interface SubagentTokenUsageInfo {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  estimated: boolean;
}

export function isSubagentActiveStatus(
  status: AgentSessionRecord["status"]
): boolean {
  return (
    status === "starting" ||
    status === "running" ||
    status === "waiting_approval" ||
    status === "waiting_input"
  );
}

export function subagentStatusMeta(
  status: AgentSessionRecord["status"],
  isError?: boolean
): SubagentStatusMeta {
  if (status === "starting") {
    return {
      label: "启动中",
      badgeClass: "bg-[var(--warning-bg)] text-[var(--warning-text)]",
    };
  }
  if (status === "running") {
    return {
      label: "运行中",
      badgeClass: "bg-[var(--warning-bg)] text-[var(--warning-text)]",
    };
  }
  if (status === "paused") {
    return {
      label: "已暂停",
      badgeClass:
        "border border-[var(--border)] bg-[var(--surface-2)] text-[var(--fg-2)]",
    };
  }
  if (status === "waiting_input") {
    return {
      label: "待确认",
      badgeClass: "bg-[var(--warning-bg)] text-[var(--warning-text)]",
    };
  }
  if (status === "waiting_approval") {
    return {
      label: "待审批",
      badgeClass: "bg-[var(--warning-bg)] text-[var(--warning-text)]",
    };
  }
  if (status === "closed") {
    return {
      label: "已关闭",
      badgeClass:
        "border border-[var(--border)] bg-[var(--surface-2)] text-[var(--fg-3)]",
    };
  }
  if (status === "error" || isError) {
    return {
      label: "失败",
      badgeClass: "bg-[var(--danger-bg)] text-[var(--danger)]",
    };
  }
  return {
    label: "已完成",
    badgeClass: "bg-[var(--success-bg)] text-[var(--success-text)]",
  };
}

export function collectDescendantSubagents(
  rootSessionId: string | null | undefined,
  subagentsByParent: Record<string, SubagentRunSummary[]>
): FlattenedSubagentRun[] {
  if (!rootSessionId) return [];
  const result: FlattenedSubagentRun[] = [];
  const visited = new Set<string>([rootSessionId]);

  const walk = (parentId: string, depth: number) => {
    const children = subagentsByParent[parentId];
    if (!children || children.length === 0) return;
    for (const run of children) {
      const id = run.subSession.id;
      if (!id || visited.has(id)) continue;
      visited.add(id);
      result.push({ run, depth, parentSessionId: parentId });
      walk(id, depth + 1);
    }
  };

  walk(rootSessionId, 0);
  return result;
}

export function collectAncestorSessionIds(
  sessionId: string,
  sessions: readonly AgentSessionRecord[],
  subagentsByParent: Record<string, SubagentRunSummary[]>
): string[] {
  if (!sessionId) return [];
  const parentById = new Map<string, string>();
  for (const s of sessions) {
    if (s.parentSessionId) {
      parentById.set(s.id, s.parentSessionId);
    }
  }
  for (const [parentId, list] of Object.entries(subagentsByParent)) {
    for (const item of list) {
      const pid = item.subSession.parentSessionId ?? parentId;
      if (pid) {
        parentById.set(item.subSession.id, pid);
      }
    }
  }

  const ancestors: string[] = [];
  const visited = new Set<string>([sessionId]);
  let current = parentById.get(sessionId);
  while (current && !visited.has(current)) {
    visited.add(current);
    ancestors.push(current);
    current = parentById.get(current);
  }
  return ancestors;
}

export function resolveSubagentName(run: SubagentRunSummary): string {
  const title = run.subSession.title?.trim();
  if (title) return title;
  const alias = run.folderAlias?.trim();
  if (alias) return alias;
  return `#${run.subSession.id.slice(0, 6)}`;
}

export function resolveSubagentWorkspace(
  run: SubagentRunSummary,
  folderMap: ReadonlyMap<string, ProjectFolder>,
  serverMap: ReadonlyMap<string, SshServer>
): SubagentWorkspaceInfo {
  const { subSession } = run;
  const folder = subSession.folderId
    ? folderMap.get(subSession.folderId)
    : undefined;
  const isRemote = subSession.nodeHost !== "local";
  const hostLabel = isRemote
    ? serverMap.get(subSession.nodeHost)?.name ?? subSession.nodeHost
    : "local";
  const dirAlias =
    folder?.alias?.trim() ||
    run.folderAlias?.trim() ||
    (isRemote ? "ssh" : "local");
  const path = folder?.path ?? null;
  const label = `${hostLabel} · ${dirAlias}`;
  const tooltip = path
    ? isRemote
      ? `${hostLabel}: ${path}`
      : path
    : label;
  return {
    label,
    dirAlias,
    hostLabel,
    path,
    isRemote,
    tooltip,
  };
}

export function resolveSubagentTokenUsage(
  sessionId: string,
  sessionStatsBySession: Record<string, SessionTokenStats>,
  messagesBySession: Record<string, ChatMessageView[]>,
  liveSpeedBySession: Record<string, LiveStreamingSpeed>
): SubagentTokenUsageInfo {
  const stats = sessionStatsBySession[sessionId];
  const messages = messagesBySession[sessionId] ?? [];
  const live = liveSpeedBySession[sessionId];

  let msgTotal = 0;
  let msgInput = 0;
  let msgOutput = 0;
  for (const m of messages) {
    if (m.role === "assistant" && m.usage) {
      msgTotal += m.usage.totalTokens;
      msgInput += m.usage.inputTokens;
      msgOutput += m.usage.outputTokens;
    }
  }

  const statsDirect = stats?.direct;
  const useStats =
    statsDirect !== undefined && statsDirect.totalTokens >= msgTotal;
  const baseTotal = useStats ? statsDirect.totalTokens : msgTotal;
  const baseInput = useStats ? statsDirect.inputTokens : msgInput;
  const baseOutput = useStats ? statsDirect.outputTokens : msgOutput;

  const liveAlreadyCounted = live
    ? Boolean(messages.find((m) => m.id === live.messageId)?.usage)
    : false;
  const liveOutputDelta =
    live && !liveAlreadyCounted && live.outputTokens > 0
      ? live.outputTokens
      : 0;

  return {
    totalTokens: baseTotal + liveOutputDelta,
    inputTokens: baseInput,
    outputTokens: baseOutput + liveOutputDelta,
    estimated: liveOutputDelta > 0 && Boolean(live?.estimated),
  };
}
