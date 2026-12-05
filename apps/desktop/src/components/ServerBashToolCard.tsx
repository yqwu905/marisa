import React from "react";
import { Laptop, Server, Terminal } from "lucide-react";
import type { ChatToolCallView, ProjectFolder, SshServer } from "@marisa/shared";
import { ToolCallIntent } from "./ToolCallIntent";

interface ServerBashToolCardProps {
  toolCall: ChatToolCallView;
  serverMap?: ReadonlyMap<string, SshServer>;
  folderMap?: ReadonlyMap<string, ProjectFolder>;
  compact?: boolean;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isAbsoluteOrHomePath(path: string): boolean {
  return (
    path.startsWith("/") ||
    path === "~" ||
    path.startsWith("~/") ||
    /^[a-zA-Z]:[\\/]/.test(path)
  );
}

function resolveDisplayCwd(
  rawCwd: string | undefined,
  folderPath: string | undefined
): string | undefined {
  if (!rawCwd) return folderPath;
  if (isAbsoluteOrHomePath(rawCwd) || !folderPath) return rawCwd;
  const trimmedBase = folderPath.replace(/\/+$/, "");
  return trimmedBase ? `${trimmedBase}/${rawCwd}` : `/${rawCwd}`;
}

export const ServerBashToolCard: React.FC<ServerBashToolCardProps> = ({
  toolCall,
  serverMap,
  folderMap,
  compact = false,
}) => {
  const details =
    toolCall.details && typeof toolCall.details === "object"
      ? (toolCall.details as Record<string, unknown>)
      : undefined;
  const args = toolCall.args ?? {};

  const nodeHost = asNonEmptyString(details?.nodeHost);
  const rawServerArg = asNonEmptyString(args.serverIdOrName);
  const rawFolderArg = asNonEmptyString(args.folderIdOrAlias);
  const matchedFolder = (() => {
    if (!rawFolderArg || !folderMap) return undefined;
    const byId = folderMap.get(rawFolderArg);
    if (byId) return byId;
    for (const folder of folderMap.values()) {
      if (folder.alias === rawFolderArg) return folder;
    }
    return undefined;
  })();

  const folderAlias =
    asNonEmptyString(details?.folderAlias) ??
    matchedFolder?.alias ??
    rawFolderArg;
  const cwd =
    asNonEmptyString(details?.cwd) ??
    resolveDisplayCwd(asNonEmptyString(args.cwd), matchedFolder?.path);
  const command = asNonEmptyString(args.command);
  const timedOut = details?.timedOut === true;
  const truncated = details?.truncated === true;
  const exitCode =
    typeof details?.exitCode === "number" ? details.exitCode : null;

  const inferredNodeHost =
    nodeHost ??
    (rawServerArg === "local"
      ? "local"
      : matchedFolder
      ? matchedFolder.sshServerId ?? "local"
      : undefined);

  const isLocal = inferredNodeHost === "local";

  const resolvedServerName = (() => {
    if (isLocal) return undefined;
    const fromDetails = asNonEmptyString(details?.serverName);
    if (fromDetails) return fromDetails;
    if (inferredNodeHost) {
      return serverMap?.get(inferredNodeHost)?.name ?? inferredNodeHost;
    }
    if (rawServerArg) {
      if (serverMap) {
        const byId = serverMap.get(rawServerArg);
        if (byId) return byId.name;
        for (const server of serverMap.values()) {
          if (server.name === rawServerArg) return server.name;
        }
      }
      return rawServerArg;
    }
    return undefined;
  })();

  const targetLabel = isLocal
    ? folderAlias
      ? `local · ${folderAlias}`
      : "local"
    : resolvedServerName && folderAlias
    ? `${resolvedServerName} · ${folderAlias}`
    : resolvedServerName ?? folderAlias;

  const statusText =
    toolCall.status === "running"
      ? "运行中"
      : timedOut
      ? "超时"
      : toolCall.isError
      ? "失败"
      : "完成";

  const statusClass =
    toolCall.status === "running"
      ? "text-[var(--working)]"
      : toolCall.isError || timedOut
      ? "text-[var(--danger)]"
      : "text-[var(--success-text)]";

  const displayOutput =
    typeof details?.output === "string"
      ? details.output
      : toolCall.output || "";

  return (
    <div
      className={
        compact
          ? "rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-2"
          : "rounded-[9px] border border-[var(--border-card)] bg-[var(--surface)] p-2.5"
      }
    >
      <div className="flex items-center justify-between gap-2 text-[12px]">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-mono-code inline-flex shrink-0 items-center gap-1.5 font-medium text-[var(--fg)]">
            <Terminal className="h-3.5 w-3.5 text-[var(--fg-3)]" />
            server_bash
          </span>
          {targetLabel && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--fg-2)]">
              {isLocal ? (
                <Laptop className="h-3 w-3 text-[var(--success)]" />
              ) : (
                <Server className="h-3 w-3 text-[var(--info)]" />
              )}
              <span>{targetLabel}</span>
            </span>
          )}
          {cwd && (
            <span
              className="font-mono-code hidden max-w-[180px] shrink-0 truncate text-[11px] text-[var(--fg-3)] sm:inline"
              title={cwd}
            >
              {cwd}
            </span>
          )}
          <ToolCallIntent intent={toolCall.intent} />
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {truncated && (
            <span className="rounded-[4px] border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--fg-3)]">
              已截断
            </span>
          )}
          {exitCode !== null && exitCode !== 0 && !timedOut && (
            <span className="font-mono-code rounded-[4px] bg-[var(--danger-bg)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--danger)]">
              exit {exitCode}
            </span>
          )}
          <span className={`text-[11.5px] font-medium ${statusClass}`}>
            {statusText}
          </span>
        </div>
      </div>

      {command && (
        <pre className="font-mono-code mt-2 max-h-24 overflow-auto rounded-[6px] bg-[var(--code-bg)] px-2.5 py-1.5 text-[11.5px] text-[var(--fg)]">
          $ {command}
        </pre>
      )}

      {displayOutput && (
        <pre
          className={`font-mono-code mt-2 overflow-auto rounded-[6px] bg-[var(--code-bg)] p-2.5 text-[11.5px] text-[var(--fg-2)] ${
            compact ? "max-h-36" : "max-h-48"
          }`}
        >
          {displayOutput}
        </pre>
      )}
    </div>
  );
};
