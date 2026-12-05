import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileText,
  GitBranch,
  Loader2,
  RefreshCw,
} from "lucide-react";
import type {
  GitDiffFileEntry,
  GitDiffSummary,
  GitFileDiff,
  GitFileStatus,
  ProjectFolder,
} from "@marisa/shared";
import { invokeCmd } from "../lib/tauri";
import { UnifiedDiffBlock } from "./UnifiedDiffBlock";

export function gitStatusBadge(status: GitFileStatus): {
  code: string;
  cls: string;
} {
  switch (status) {
    case "modified":
      return {
        code: "M",
        cls: "bg-[var(--warning-bg)] text-[var(--warning-text)]",
      };
    case "added":
      return {
        code: "A",
        cls: "bg-[var(--success-bg)] text-[var(--success-text)]",
      };
    case "deleted":
      return {
        code: "D",
        cls: "bg-[var(--danger-bg)] text-[var(--danger)]",
      };
    case "renamed":
      return {
        code: "R",
        cls: "bg-[var(--info-bg)] text-[var(--info)]",
      };
    case "copied":
      return {
        code: "C",
        cls: "bg-[var(--info-bg)] text-[var(--info)]",
      };
    case "conflicted":
      return {
        code: "U",
        cls: "bg-[var(--danger-bg)] text-[var(--danger)] font-bold",
      };
    case "untracked":
      return {
        code: "?",
        cls: "bg-[var(--info-bg)] text-[var(--info)]",
      };
  }
}

interface GitDiffPanelProps {
  folder: ProjectFolder | null;
  summary: GitDiffSummary | null;
  loading: boolean;
  error: string | null;
  refreshEpoch: number;
  onRefresh: () => void;
  onPopoutFile: (folder: ProjectFolder, path: string) => void;
}

export const GitDiffPanel: React.FC<GitDiffPanelProps> = ({
  folder,
  summary,
  loading,
  error,
  refreshEpoch,
  onRefresh,
  onPopoutFile,
}) => {
  const [expandedPaths, setExpandedPaths] = useState<Record<string, boolean>>({});
  const [diffByPath, setDiffByPath] = useState<Record<string, GitFileDiff>>({});
  const [loadingDiffByPath, setLoadingDiffByPath] = useState<
    Record<string, boolean>
  >({});
  const [diffErrorByPath, setDiffErrorByPath] = useState<
    Record<string, string | null>
  >({});
  const epochRef = useRef(0);
  const expandedRef = useRef(expandedPaths);
  expandedRef.current = expandedPaths;

  const folderKey = folder
    ? `${folder.id}:${folder.locationType}:${folder.sshServerId ?? ""}:${folder.path}`
    : "";

  const fetchFileDiff = useCallback(
    async (targetFolder: ProjectFolder, path: string, epoch: number) => {
      setLoadingDiffByPath((prev) => ({ ...prev, [path]: true }));
      setDiffErrorByPath((prev) => ({ ...prev, [path]: null }));
      try {
        const res = await invokeCmd("get_git_file_diff", {
          folderId: targetFolder.id,
          path,
          maxBytes: 256 * 1024,
        });
        if (epoch !== epochRef.current) return;
        setDiffByPath((prev) => ({ ...prev, [path]: res }));
      } catch (e) {
        if (epoch !== epochRef.current) return;
        setDiffErrorByPath((prev) => ({
          ...prev,
          [path]: e instanceof Error ? e.message : String(e),
        }));
      } finally {
        if (epoch === epochRef.current) {
          setLoadingDiffByPath((prev) => ({ ...prev, [path]: false }));
        }
      }
    },
    []
  );

  // Reset expanded diffs on folder change
  useEffect(() => {
    epochRef.current += 1;
    setExpandedPaths({});
    setDiffByPath({});
    setLoadingDiffByPath({});
    setDiffErrorByPath({});
  }, [folderKey]);

  // Invalidate cached per-file diffs when summary refreshes and reload currently expanded files
  useEffect(() => {
    const epoch = ++epochRef.current;
    setDiffByPath({});
    setDiffErrorByPath({});
    if (!folder || !summary) return;
    const validPaths = new Set(summary.files.map((f) => f.path));
    const openPaths = Object.keys(expandedRef.current).filter(
      (p) => expandedRef.current[p] && validPaths.has(p)
    );
    for (const p of openPaths) {
      void fetchFileDiff(folder, p, epoch);
    }
  }, [refreshEpoch, folder, summary, fetchFileDiff]);

  const toggleFile = (entry: GitDiffFileEntry) => {
    if (!folder) return;
    const nextOpen = !expandedPaths[entry.path];
    setExpandedPaths((prev) => ({ ...prev, [entry.path]: nextOpen }));
    if (
      nextOpen &&
      !diffByPath[entry.path] &&
      !loadingDiffByPath[entry.path]
    ) {
      void fetchFileDiff(folder, entry.path, epochRef.current);
    }
  };

  if (!folder) {
    return (
      <div className="flex h-full items-center justify-center text-[12px] text-[var(--fg-3)]">
        无目录
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-drawer)]">
      {/* Branch & Aggregate Diff Strip */}
      <div className="font-mono-code flex h-8 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg)] px-2.5 text-[11px]">
        <div className="flex min-w-0 items-center gap-1.5 text-[var(--fg-2)]">
          <GitBranch className="h-3 w-3 shrink-0 text-[var(--fg-3)]" />
          <span className="truncate font-medium text-[var(--fg)]">
            {summary?.isGitRepo
              ? summary.branch ?? summary.headShortSha ?? "HEAD"
              : "Git"}
          </span>
          {summary?.isGitRepo && (
            <span className="shrink-0 text-[var(--fg-3)]">
              · {summary.files.length}
            </span>
          )}
        </div>

        {summary?.isGitRepo && summary.files.length > 0 && (
          <div className="flex shrink-0 items-center gap-1.5">
            {summary.totalAdditions > 0 && (
              <span className="text-[var(--success-text)]">
                +{summary.totalAdditions}
              </span>
            )}
            {summary.totalDeletions > 0 && (
              <span className="text-[var(--danger)]">
                -{summary.totalDeletions}
              </span>
            )}
          </div>
        )}
      </div>

      {error ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-[12px] text-[var(--danger)]">
          <span className="break-words">{error}</span>
          <button
            type="button"
            onClick={onRefresh}
            className="orca-btn-ghost h-7 px-2.5 text-[11.5px]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            重试
          </button>
        </div>
      ) : loading && !summary ? (
        <div className="flex flex-1 items-center justify-center text-[var(--fg-3)]">
          <Loader2 className="h-4 w-4 animate-spin" />
        </div>
      ) : summary && !summary.isGitRepo ? (
        <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--fg-3)]">
          非 Git 仓库
        </div>
      ) : !summary || summary.files.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--fg-3)]">
          无变更
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-[var(--border)]">
          {summary.files.map((entry) => {
            const badge = gitStatusBadge(entry.status);
            const isOpen = Boolean(expandedPaths[entry.path]);
            const fileDiff = diffByPath[entry.path];
            const isLoadingDiff = Boolean(loadingDiffByPath[entry.path]);
            const diffErr = diffErrorByPath[entry.path];

            return (
              <div key={entry.path} className="bg-[var(--bg)]">
                <div
                  onClick={() => toggleFile(entry)}
                  className="group flex cursor-pointer items-center justify-between gap-1.5 px-2.5 py-1.5 transition hover:bg-[var(--surface-hover)]"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    {isOpen ? (
                      <ChevronDown className="h-3 w-3 shrink-0 text-[var(--fg-3)]" />
                    ) : (
                      <ChevronRight className="h-3 w-3 shrink-0 text-[var(--fg-3)]" />
                    )}
                    <span
                      className={`font-mono-code inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] text-[10px] font-semibold ${badge.cls}`}
                    >
                      {badge.code}
                    </span>
                    <span
                      className="font-mono-code truncate text-[11.5px] text-[var(--fg)]"
                      title={
                        entry.oldPath
                          ? `${entry.oldPath} → ${entry.path}`
                          : entry.path
                      }
                    >
                      {entry.path}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {entry.staged && (
                      <span className="rounded bg-[var(--surface-2)] px-1 py-0.5 text-[9.5px] text-[var(--fg-3)]">
                        S
                      </span>
                    )}
                    {entry.isBinary ? (
                      <span className="font-mono-code text-[10px] text-[var(--fg-3)]">
                        BIN
                      </span>
                    ) : (
                      <span className="font-mono-code flex items-center gap-1 text-[10.5px]">
                        {entry.additions > 0 && (
                          <span className="text-[var(--success-text)]">
                            +{entry.additions}
                          </span>
                        )}
                        {entry.deletions > 0 && (
                          <span className="text-[var(--danger)]">
                            -{entry.deletions}
                          </span>
                        )}
                      </span>
                    )}
                    {entry.status !== "deleted" && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onPopoutFile(folder, entry.path);
                        }}
                        title="查看文件"
                        aria-label="查看文件"
                        className="orca-icon-btn hidden h-5 w-5 group-hover:inline-flex"
                      >
                        <FileText className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>

                {isOpen && (
                  <div className="border-t border-[var(--border)] bg-[var(--code-bg)]">
                    {isLoadingDiff ? (
                      <div className="flex items-center justify-center py-4 text-[var(--fg-3)]">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      </div>
                    ) : diffErr ? (
                      <div className="px-3 py-2 text-[11.5px] text-[var(--danger)]">
                        {diffErr}
                      </div>
                    ) : fileDiff?.isBinary ? (
                      <div className="px-3 py-2.5 text-[11.5px] text-[var(--fg-3)]">
                        二进制文件
                      </div>
                    ) : fileDiff?.diff ? (
                      <>
                        {fileDiff.truncated && (
                          <div className="border-b border-[var(--border)] bg-[var(--warning-bg)] px-2.5 py-1 text-[10.5px] text-[var(--warning-text)]">
                            已截断
                          </div>
                        )}
                        <UnifiedDiffBlock
                          diff={fileDiff.diff}
                          compact
                          className="max-h-72 overflow-y-auto py-1"
                        />
                      </>
                    ) : (
                      <div className="px-3 py-2 text-[11.5px] text-[var(--fg-3)]">
                        无差异
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
