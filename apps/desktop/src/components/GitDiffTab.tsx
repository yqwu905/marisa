import React, { useCallback, useEffect, useRef, useState } from "react";
import { FileText, GitBranch, Loader2, RefreshCw } from "lucide-react";
import type {
  GitDiffSummary,
  GitFileDiff,
  ProjectFolder,
} from "@marisa/shared";
import { invokeCmd } from "../lib/tauri";
import { gitStatusBadge } from "./GitDiffPanel";
import { UnifiedDiffBlock } from "./UnifiedDiffBlock";

interface GitDiffTabProps {
  folder: ProjectFolder;
  initialFilePath?: string | null;
  onOpenFile?: (folder: ProjectFolder, path: string) => void;
}

const GitDiffTab: React.FC<GitDiffTabProps> = ({
  folder,
  initialFilePath,
  onOpenFile,
}) => {
  const [summary, setSummary] = useState<GitDiffSummary | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(true);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(
    initialFilePath ?? null
  );
  const [fileDiff, setFileDiff] = useState<GitFileDiff | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);

  const summarySeqRef = useRef(0);
  const diffSeqRef = useRef(0);

  const loadSummary = useCallback(async () => {
    const seq = ++summarySeqRef.current;
    setLoadingSummary(true);
    setSummaryError(null);
    try {
      const res = await invokeCmd("get_git_diff_summary", {
        folderId: folder.id,
      });
      if (seq !== summarySeqRef.current) return;
      setSummary(res);
      setSelectedPath((prev) => {
        if (prev && res.files.some((f) => f.path === prev)) return prev;
        if (
          initialFilePath &&
          res.files.some((f) => f.path === initialFilePath)
        ) {
          return initialFilePath;
        }
        return res.files[0]?.path ?? null;
      });
    } catch (e) {
      if (seq !== summarySeqRef.current) return;
      setSummaryError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === summarySeqRef.current) {
        setLoadingSummary(false);
      }
    }
  }, [folder.id, initialFilePath]);

  useEffect(() => {
    void loadSummary();
    return () => {
      summarySeqRef.current += 1;
    };
  }, [loadSummary, folder.path, folder.locationType, folder.sshServerId]);

  useEffect(() => {
    if (!selectedPath) {
      setFileDiff(null);
      setDiffError(null);
      return;
    }
    const seq = ++diffSeqRef.current;
    setLoadingDiff(true);
    setDiffError(null);
    setFileDiff(null);
    void invokeCmd("get_git_file_diff", {
      folderId: folder.id,
      path: selectedPath,
      maxBytes: 512 * 1024,
    })
      .then((res) => {
        if (seq !== diffSeqRef.current) return;
        setFileDiff(res);
      })
      .catch((e) => {
        if (seq !== diffSeqRef.current) return;
        setDiffError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (seq === diffSeqRef.current) {
          setLoadingDiff(false);
        }
      });

    return () => {
      diffSeqRef.current += 1;
    };
  }, [folder.id, selectedPath, summary]);

  const selectedEntry =
    summary?.files.find((f) => f.path === selectedPath) ?? null;

  return (
    <div className="flex h-full min-h-0 flex-1 bg-[var(--bg)]">
      {/* Left Changed Files List */}
      <div className="flex w-60 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg-drawer)] xl:w-64">
        <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-3 text-[12px]">
          <div className="font-mono-code flex min-w-0 items-center gap-1.5">
            <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
            <span className="truncate font-medium text-[var(--fg)]">
              {folder.alias}
            </span>
            {summary?.branch && (
              <span className="truncate text-[11px] text-[var(--fg-3)]">
                · {summary.branch}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => void loadSummary()}
            title="刷新"
            aria-label="刷新"
            className="orca-icon-btn h-6 w-6 shrink-0"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loadingSummary ? "animate-spin" : ""}`}
            />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {summaryError ? (
            <div className="p-2.5 text-[12px] text-[var(--danger)]">
              {summaryError}
            </div>
          ) : loadingSummary && !summary ? (
            <div className="flex items-center justify-center py-8 text-[var(--fg-3)]">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
          ) : summary && !summary.isGitRepo ? (
            <div className="py-8 text-center text-[12px] text-[var(--fg-3)]">
              非 Git 仓库
            </div>
          ) : !summary || summary.files.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-[var(--fg-3)]">
              无变更
            </div>
          ) : (
            <div className="space-y-0.5">
              {summary.files.map((entry) => {
                const badge = gitStatusBadge(entry.status);
                const active = entry.path === selectedPath;
                return (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => setSelectedPath(entry.path)}
                    className={`flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] transition ${
                      active
                        ? "bg-[var(--surface-2)] font-medium text-[var(--fg)]"
                        : "text-[var(--fg-2)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={`font-mono-code inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] text-[10px] font-semibold ${badge.cls}`}
                      >
                        {badge.code}
                      </span>
                      <span
                        className="font-mono-code truncate"
                        title={entry.path}
                      >
                        {entry.path}
                      </span>
                    </span>
                    <span className="font-mono-code flex shrink-0 items-center gap-1 text-[10.5px]">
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
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Right Full-Width Unified Diff */}
      <div className="flex min-w-0 flex-1 flex-col bg-[var(--code-bg)]">
        {selectedEntry ? (
          <>
            <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--bg)] px-4 text-[12px]">
              <div className="font-mono-code flex min-w-0 items-center gap-2">
                <span className="truncate text-[var(--fg)]">
                  {selectedEntry.oldPath
                    ? `${selectedEntry.oldPath} → ${selectedEntry.path}`
                    : selectedEntry.path}
                </span>
                {fileDiff?.truncated && (
                  <span className="shrink-0 rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10.5px] text-[var(--warning-text)]">
                    已截断
                  </span>
                )}
              </div>

              {onOpenFile && selectedEntry.status !== "deleted" && (
                <button
                  type="button"
                  onClick={() => onOpenFile(folder, selectedEntry.path)}
                  className="orca-btn-ghost h-6.5 shrink-0 px-2 text-[11.5px]"
                >
                  <FileText className="h-3.5 w-3.5" />
                  查看文件
                </button>
              )}
            </div>

            {diffError ? (
              <div className="p-4 text-[12.5px] text-[var(--danger)]">
                {diffError}
              </div>
            ) : loadingDiff ? (
              <div className="flex flex-1 items-center justify-center text-[var(--fg-3)]">
                <Loader2 className="h-5 w-5 animate-spin" />
              </div>
            ) : fileDiff?.isBinary ? (
              <div className="flex flex-1 items-center justify-center text-[13px] text-[var(--fg-3)]">
                二进制文件
              </div>
            ) : fileDiff?.diff ? (
              <UnifiedDiffBlock
                diff={fileDiff.diff}
                className="min-h-0 flex-1 overflow-auto py-2"
              />
            ) : (
              <div className="flex flex-1 items-center justify-center text-[13px] text-[var(--fg-3)]">
                无差异
              </div>
            )}
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center text-[13px] text-[var(--fg-3)]">
            选择文件
          </div>
        )}
      </div>
    </div>
  );
};

export default GitDiffTab;
