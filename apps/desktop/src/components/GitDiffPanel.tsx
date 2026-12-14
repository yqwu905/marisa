import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Minus,
  Plus,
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
import { folderCacheKey } from "../lib/rightPanel";
import { invokeCmd } from "../lib/tauri";
import { UnifiedDiffBlock } from "./UnifiedDiffBlock";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";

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
  setStaged: (path: string, staged: boolean) => void;
  busy: boolean;
  folder: ProjectFolder | null;
  summary: GitDiffSummary | null;
  summaryFolderKey: string;
  loading: boolean;
  error: string | null;
  refreshEpoch: number;
  onRefresh: () => void;
  onPopoutFile: (folder: ProjectFolder, path: string) => void;
}

export const GitDiffPanel: React.FC<GitDiffPanelProps> = ({
  setStaged,
  busy,
  folder,
  summary,
  summaryFolderKey,
  loading,
  error,
  refreshEpoch,
  onRefresh,
  onPopoutFile,
}) => {
  const folderKey = folderCacheKey(folder);
  const matchingSummary =
    folder && summary && summaryFolderKey === folderKey ? summary : null;

  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(
    () => new Set()
  );
  const [diffCache, setDiffCache] = useState<{
    folderKey: string;
    diffs: Map<string, GitFileDiff>;
    errors: Map<string, string>;
    loading: Set<string>;
  }>(() => ({
    folderKey: "",
    diffs: new Map(),
    errors: new Map(),
    loading: new Set(),
  }));

  const epochRef = useRef(0);
  const expandedRef = useRef(expandedPaths);
  expandedRef.current = expandedPaths;

  const fetchFileDiff = useCallback(
    async (
      targetFolder: ProjectFolder,
      targetKey: string,
      path: string,
      epoch: number
    ) => {
      setDiffCache((prev) => {
        const base =
          prev.folderKey === targetKey
            ? prev
            : {
                folderKey: targetKey,
                diffs: new Map<string, GitFileDiff>(),
                errors: new Map<string, string>(),
                loading: new Set<string>(),
              };
        const nextLoading = new Set(base.loading);
        nextLoading.add(path);
        const nextErrors = new Map(base.errors);
        nextErrors.delete(path);
        return {
          ...base,
          loading: nextLoading,
          errors: nextErrors,
        };
      });
      try {
        const res = await invokeCmd("get_git_file_diff", {
          folderId: targetFolder.id,
          path,
          maxBytes: 256 * 1024,
        });
        if (epoch !== epochRef.current) return;
        setDiffCache((prev) => {
          if (prev.folderKey !== targetKey) return prev;
          const nextDiffs = new Map(prev.diffs);
          nextDiffs.set(path, res);
          return { ...prev, diffs: nextDiffs };
        });
      } catch (e) {
        if (epoch !== epochRef.current) return;
        const msg = e instanceof Error ? e.message : String(e);
        setDiffCache((prev) => {
          if (prev.folderKey !== targetKey) return prev;
          const nextErrors = new Map(prev.errors);
          nextErrors.set(path, msg);
          return { ...prev, errors: nextErrors };
        });
      } finally {
        if (epoch === epochRef.current) {
          setDiffCache((prev) => {
            if (prev.folderKey !== targetKey || !prev.loading.has(path)) {
              return prev;
            }
            const nextLoading = new Set(prev.loading);
            nextLoading.delete(path);
            return { ...prev, loading: nextLoading };
          });
        }
      }
    },
    []
  );

  // Reset expanded diffs & cache strictly when target folder changes
  useEffect(() => {
    epochRef.current += 1;
    setExpandedPaths(new Set());
    setDiffCache({
      folderKey,
      diffs: new Map(),
      errors: new Map(),
      loading: new Set(),
    });
  }, [folderKey]);

  // Invalidate cached per-file diffs when summary refreshes and reload currently expanded files
  useEffect(() => {
    const epoch = ++epochRef.current;
    setDiffCache({
      folderKey,
      diffs: new Map(),
      errors: new Map(),
      loading: new Set(),
    });
    if (!folder || !matchingSummary) return;
    const validPaths = new Set(matchingSummary.files.map((f) => f.path));
    for (const p of expandedRef.current) {
      if (validPaths.has(p)) {
        void fetchFileDiff(folder, folderKey, p, epoch);
      }
    }
  }, [refreshEpoch, folder, folderKey, matchingSummary, fetchFileDiff]);

  const toggleFile = (entry: GitDiffFileEntry) => {
    if (!folder || !matchingSummary) return;
    const nextOpen = !expandedPaths.has(entry.path);
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (nextOpen) next.add(entry.path);
      else next.delete(entry.path);
      return next;
    });
    const cacheMatches = diffCache.folderKey === folderKey;
    if (
      nextOpen &&
      (!cacheMatches ||
        (!diffCache.diffs.has(entry.path) &&
          !diffCache.loading.has(entry.path)))
    ) {
      void fetchFileDiff(folder, folderKey, entry.path, epochRef.current);
    }
  };

  if (!folder) {
    return (
      <div className="flex h-full items-center justify-center text-[12px] text-[var(--fg-3)]">
        无目录
      </div>
    );
  }

  const cacheMatches = diffCache.folderKey === folderKey;

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-drawer)]">
      {/* Aggregate diff */}
      <div className="font-mono-code flex h-8 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg)] px-2.5 text-[11px]">
        <div className="flex min-w-0 items-center gap-1.5 text-[var(--fg-2)]">
          <span>更改</span>
          {matchingSummary?.isGitRepo && (
            <span className="shrink-0 text-[var(--fg-3)]">
              · {matchingSummary.files.length}
            </span>
          )}
        </div>

        {matchingSummary?.isGitRepo && matchingSummary.files.length > 0 && (
          <div className="flex shrink-0 items-center gap-1.5">
            {matchingSummary.totalAdditions > 0 && (
              <span className="text-[var(--success-text)]">
                +{matchingSummary.totalAdditions}
              </span>
            )}
            {matchingSummary.totalDeletions > 0 && (
              <span className="text-[var(--danger)]">
                -{matchingSummary.totalDeletions}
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
      ) : loading && !matchingSummary ? (
        <div className="flex flex-1 items-center justify-center text-[var(--fg-3)]">
          <Loader2 className="h-4 w-4 animate-spin" />
        </div>
      ) : matchingSummary && !matchingSummary.isGitRepo ? (
        <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--fg-3)]">
          非 Git 仓库
        </div>
      ) : !matchingSummary || matchingSummary.files.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--fg-3)]">
          无变更
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-[var(--border)]">
          {matchingSummary.files.map((entry) => {
            const badge = gitStatusBadge(entry.status);
            const isOpen = expandedPaths.has(entry.path);
            const fileDiff = cacheMatches
              ? diffCache.diffs.get(entry.path)
              : undefined;
            const isLoadingDiff = cacheMatches
              ? diffCache.loading.has(entry.path)
              : false;
            const diffErr = cacheMatches
              ? diffCache.errors.get(entry.path)
              : undefined;

            return (
              <div key={entry.path} className="bg-[var(--bg)]">
                <div
                  onClick={() => toggleFile(entry)}
                  onKeyDown={(e) => {
                    if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                      e.preventDefault();
                      toggleFile(entry);
                    }
                  }}
                  tabIndex={0}
                  onContextMenu={(event) => offerContextMenu(event, [
                    { label: isOpen ? "折叠差异" : "展开差异", run: () => toggleFile(entry) },
                    ...(entry.status !== "deleted" ? [{
                      label: "查看文件", run: () => onPopoutFile(folder, entry.path),
                    }] : []),
                    copyMenuItem("复制相对路径", entry.path),
                  ])}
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
                    {([false, true] as const).map((stage) => {
                      if (!(stage ? entry.unstaged : entry.staged)) return null;
                      const label = stage ? "暂存" : "取消暂存";
                      const Icon = stage ? Plus : Minus;
                      return (
                        <button
                          key={label}
                          type="button"
                          aria-label={label}
                          title={label}
                          disabled={busy}
                          className="orca-icon-btn h-5 w-5"
                          onClick={(e) => {
                            e.stopPropagation();
                            setStaged(entry.path, stage);
                          }}
                        >
                          <Icon size={14} />
                        </button>
                      );
                    })}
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
