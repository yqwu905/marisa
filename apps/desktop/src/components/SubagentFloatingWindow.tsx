import React, { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  Laptop,
  Network,
  List,
  Loader2,
  PauseCircle,
  Server,
  ShieldAlert,
} from "lucide-react";
import type {
  AgentSessionRecord,
  ChatMessageView,
  ProjectFolder,
  SessionTokenStats,
  SshServer,
} from "@marisa/shared";
import type { LiveStreamingSpeed } from "../state/useMarisaStore";
import {
  isSubagentActiveStatus,
  resolveSubagentName,
  resolveSubagentTokenUsage,
  resolveSubagentWorkspace,
  subagentStatusMeta,
  type FlattenedSubagentRun,
} from "../lib/subagents";
import { formatTokenCount, formatTokenExact } from "../lib/tokenFormat";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";
import { SessionDisplayStatus } from "../lib/sessionActivity";
import { Topology } from "./panels/Topology";

export interface SubagentStatusIconProps {
  status: AgentSessionRecord["status"];
  isError?: boolean;
  className?: string;
}

export const SubagentStatusIcon: React.FC<SubagentStatusIconProps> = ({
  status,
  isError,
  className = "h-3.5 w-3.5 shrink-0",
}) => {
  if (status === "running" || status === "starting") {
    return <Loader2 className={`${className} animate-spin text-[var(--working)]`} />;
  }
  if (status === "paused") {
    return <PauseCircle className={`${className} text-[var(--fg-2)]`} />;
  }
  if (status === "waiting_input") {
    return <HelpCircle className={`${className} text-[var(--warning-text)]`} />;
  }
  if (status === "waiting_approval") {
    return <ShieldAlert className={`${className} text-[var(--warning-text)]`} />;
  }
  if (status === "closed") {
    return <PauseCircle className={`${className} text-[var(--fg-3)]`} />;
  }
  if (status === "error" || isError) {
    return <AlertCircle className={`${className} text-[var(--danger)]`} />;
  }
  return <CheckCircle2 className={`${className} text-[var(--success)]`} />;
};

export interface SubagentFloatingWindowProps {
  session: AgentSessionRecord;
  runs: FlattenedSubagentRun[];
  selectedSubagentId: string | null;
  folderMap: ReadonlyMap<string, ProjectFolder>;
  serverMap: ReadonlyMap<string, SshServer>;
  sessionStatsBySession: Record<string, SessionTokenStats>;
  messagesBySession: Record<string, ChatMessageView[]>;
  liveSpeedBySession: Record<string, LiveStreamingSpeed>;
  onSelectSubagent: (subSessionId: string) => void;
}

export const SubagentFloatingWindow: React.FC<SubagentFloatingWindowProps> = ({
  session,
  runs,
  selectedSubagentId,
  folderMap,
  serverMap,
  sessionStatsBySession,
  messagesBySession,
  liveSpeedBySession,
  onSelectSubagent,
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const [tree, showTree] = useState(false);

  useEffect(() => {
    setCollapsed(false);
  }, [session.id]);

  const displayStatus = React.useContext(SessionDisplayStatus);
  if (runs.length === 0) {
    return null;
  }

  const activeCount = runs.filter(({ run }) => isSubagentActiveStatus(run.subSession.status)).length;
  const hasError = runs.some(({ run }) => run.subSession.status === "error" || run.isError);
  const countLabel = activeCount > 0 ? `${activeCount}/${runs.length}` : `${runs.length}`;

  const headerIndicator =
    activeCount > 0 ? (
      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--working)]" />
    ) : hasError ? (
      <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--danger)]" />
    ) : (
      <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--success)]" />
    );

  return (
    <div className="subagent-float pointer-events-none absolute inset-x-3 top-3 z-20 flex justify-end">
      {collapsed ? (
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          aria-expanded={false}
          className="pointer-events-auto inline-flex items-center gap-2 rounded-[10px] border border-[var(--border-strong)] bg-[var(--popover)]/95 px-2.5 py-1.5 text-[12px] font-medium text-[var(--fg)] shadow-[var(--shadow-popover)] backdrop-blur-md transition hover:bg-[var(--surface-hover)]"
        >
          {headerIndicator}
          <span>子 Agent</span>
          <span className="font-mono-code text-[11px] text-[var(--fg-3)]">{countLabel}</span>
          <ChevronDown className="h-3.5 w-3.5 text-[var(--fg-3)]" />
        </button>
      ) : (
        <section
          aria-label="子 Agent"
          className="pointer-events-auto flex w-[280px] max-w-full flex-col overflow-hidden rounded-[11px] border border-[var(--border-strong)] bg-[var(--popover)]/95 shadow-[var(--shadow-popover)] backdrop-blur-md"
        >
          <div className="flex items-center gap-1 px-2 py-1">
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-2 px-1 py-1 text-left"
              onClick={() => setCollapsed(true)}
              aria-expanded={true}
            >
              {headerIndicator}
              <span className="text-[12px] font-semibold text-[var(--fg)]">子 Agent</span>
              <span className="font-mono-code text-[11px] text-[var(--fg-3)]">{countLabel}</span>
            </button>
            <button
              type="button"
              className="orca-icon-btn h-6 w-6"
              onClick={() => showTree(!tree)}
              title={tree ? "切换到列表" : "切换到拓扑"}
              aria-label={tree ? "切换到列表" : "切换到拓扑"}
            >
              {tree ? <List size={14} /> : <Network size={14} />}
            </button>
            <button
              type="button"
              className="orca-icon-btn h-6 w-6"
              onClick={() => setCollapsed(true)}
              aria-label="收起子 Agent"
              aria-expanded={true}
            >
              <ChevronUp size={14} />
            </button>
          </div>
          {tree ? (
            <div className="pane max-h-[min(340px,46vh)] overflow-auto border-t border-[var(--border)] p-2">
              <Topology
                compact
                key={session.id}
                selectedId={selectedSubagentId}
                ctx={{
                  session,
                  sessions: [
                    session,
                    ...runs.map(({ run, parentSessionId }) => ({
                      ...run.subSession,
                      parentSessionId,
                      title: resolveSubagentName(run),
                    })),
                  ],
                  folders: Array.from(folderMap.values()),
                  servers: Array.from(serverMap.values()),
                  openSession: (_, id) => onSelectSubagent(id),
                }}
              />
            </div>
          ) : (
            <div className="max-h-[280px] divide-y divide-[var(--border)] overflow-y-auto border-t border-[var(--border)]">
              {runs.map(({ run, depth }) => {
                const { subSession, isError } = run;
                const isSelected = selectedSubagentId === subSession.id;
                const name = resolveSubagentName(run);
                const meta = subagentStatusMeta(displayStatus(subSession), isError);
                const workspace = resolveSubagentWorkspace(run, folderMap, serverMap);
                const tokenUsage = resolveSubagentTokenUsage(
                  subSession.id,
                  sessionStatsBySession,
                  messagesBySession,
                  liveSpeedBySession
                );
                const tokenLabel = `${tokenUsage.estimated ? "~" : ""}${formatTokenCount(tokenUsage.totalTokens)} tok`;
                const indentPx = depth > 0 ? Math.min(depth, 3) * 12 : 0;

                return (
                  <button
                    key={subSession.id}
                    type="button"
                    onClick={() => onSelectSubagent(subSession.id)}
                    onContextMenu={(event) =>
                      offerContextMenu(event, [
                        { label: "查看子 Agent", run: () => onSelectSubagent(subSession.id) },
                        copyMenuItem("复制子 Agent 名称", name),
                      ])
                    }
                    aria-pressed={isSelected}
                    style={indentPx > 0 ? { paddingLeft: `${12 + indentPx}px` } : undefined}
                    className={`flex w-full flex-col gap-1 px-3 py-2 text-left transition ${
                      isSelected ? "bg-[var(--surface-2)]" : "hover:bg-[var(--surface-hover)]"
                    }`}
                  >
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <SubagentStatusIcon status={displayStatus(subSession)} isError={isError} />
                        <span
                          className="truncate text-[12.5px] font-medium text-[var(--fg)]"
                          title={name}
                        >
                          {name}
                        </span>
                      </span>
                      <span
                        className={`shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10.5px] font-medium ${meta.badgeClass}`}
                      >
                        {meta.label}
                      </span>
                    </div>

                    <div className="flex min-w-0 items-center justify-between gap-2 pl-5">
                      <span
                        className="font-mono-code flex min-w-0 items-center gap-1 text-[11px] text-[var(--fg-3)]"
                        title={workspace.tooltip}
                      >
                        {workspace.isRemote ? (
                          <Server className="h-3 w-3 shrink-0 text-[var(--info)]" />
                        ) : (
                          <Laptop className="h-3 w-3 shrink-0 text-[var(--success)]" />
                        )}
                        <span className="truncate">{workspace.label}</span>
                      </span>
                      <span
                        className="font-mono-code shrink-0 text-[11px] text-[var(--fg-3)]"
                        title={`${formatTokenExact(tokenUsage.totalTokens)} tok`}
                      >
                        {tokenLabel}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
};
