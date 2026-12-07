import React, { useCallback, useEffect, useRef, useState } from "react";
import { FileText, GitBranch, Loader2, RefreshCw } from "lucide-react";
import type {
  GitDiffSummary,
  GitFileDiff,
  ProjectFolder,
} from "@marisa/shared";
import { folderCacheKey } from "../lib/rightPanel";
import { invokeCmd } from "../lib/tauri";
import { gitStatusBadge } from "./GitDiffPanel";
import { UnifiedDiffBlock } from "./UnifiedDiffBlock";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";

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
  const folderKey = folderCacheKey(folder);

  const [summaryState, setSummaryState] = useState<{
    folderKey: string;
    summary: GitDiffSummary | null;
    loading: boolean;
    error: string | null;
  }>({
    folderKey: "",
    summary: null,
    loading: true,
    error: null,
  });
  const [selectedState, setSelectedState] = useState<{
    folderKey: string;
    path: string | null;
  }>({
    folderKey,
    path: initialFilePath ?? null,
  });
  const [diffState, setDiffState] = useState<{
    folderKey: string;
    path: string | null;
    diff: GitFileDiff | null;
    loading: boolean;
    error: string | null;
  }>({
    folderKey: "",
    path: null,
    diff: null,
    loading: false,
    error: null,
  });

  const summarySeqRef = useRef(0);
  const diffSeqRef = useRef(0);

  const summary =
    summaryState.folderKey === folderKey ? summaryState.summary : null;
  const loadingSummary =
    summaryState.folderKey === folderKey ? summaryState.loading : true;
  const summaryError =
    summaryState.folderKey === folderKey ? summaryState.error : null;
  const selectedPath =
    selectedState.folderKey === folderKey ? selectedState.path : null;

  const loadSummary = useCallback(async () => {
    const seq = ++summarySeqRef.current;
    const reqKey = folderKey;
    setSummaryState((prev) =>
      prev.folderKey === reqKey
        ? { ...prev, loading: true, error: null }
        : { folderKey: reqKey, summary: null, loading: true, error: null }
    );
    try {
      const res = await invokeCmd("get_git_diff_summary", {
        folderId: folder.id,
      });
      if (seq !== summarySeqRef.current) return;
      setSummaryState({
        folderKey: reqKey,
        summary: res,
        loading: false,
        error: null,
      });
      setSelectedState((prev) => {
        const prevPath = prev.folderKey === reqKey ? prev.path : null;
        if (prevPath && res.files.some((f) => f.path === prevPath)) {
          return { folderKey: reqKey, path: prevPath };
        }
        if (
          initialFilePath &&
          res.files.some((f) => f.path === initialFilePath)
        ) {
          return { folderKey: reqKey, path: initialFilePath };
        }
        return { folderKey: reqKey, path: res.files[0]?.path ?? null };
      });
    } catch (e) {
      if (seq !== summarySeqRef.current) return;
      setSummaryState({
        folderKey: reqKey,
        summary: null,
        loading: false,
        error: e instanceof Error ? e.message : String(e),
      });
      setSelectedState({ folderKey: reqKey, path: null });
      setDiffState({
        folderKey: reqKey,
        path: null,
        diff: null,
        loading: false,
        error: null,
      });
    }
  }, [folder.id, folderKey, initialFilePath]);

  // Immediately invalidate cached summary/selection/diff whenever folder path/host changes
  useEffect(() => {
    diffSeqRef.current += 1;
    setSelectedState({ folderKey, path: initialFilePath ?? null });
    setDiffState({
      folderKey,
      path: null,
      diff: null,
      loading: false,
      error: null,
    });
    void loadSummary();
    return () => {
      summarySeqRef.current += 1;
    };
  }, [folderKey, initialFilePath, loadSummary]);

  useEffect(() => {
    if (!selectedPath || !summary) {
      diffSeqRef.current += 1;
      setDiffState({
        folderKey,
        path: null,
        diff: null,
        loading: false,
        error: null,
      });
      return;
    }
    const seq = ++diffSeqRef.current;
    const reqKey = folderKey;
    const reqPath = selectedPath;
    setDiffState({
      folderKey: reqKey,
      path: reqPath,
      diff: null,
      loading: true,
      error: null,
    });
    void invokeCmd("get_git_file_diff", {
      folderId: folder.id,
      path: reqPath,
      maxBytes: 512 * 1024,
    })
      .then((res) => {
        if (seq !== diffSeqRef.current) return;
        setDiffState({
          folderKey: reqKey,
          path: reqPath,
          diff: res,
          loading: false,
          error: null,
        });
      })
      .catch((e) => {
        if (seq !== diffSeqRef.current) return;
        setDiffState({
          folderKey: reqKey,
          path: reqPath,
          diff: null,
          loading: false,
          error: e instanceof Error ? e.message : String(e),
        });
      });

    return () => {
      diffSeqRef.current += 1;
    };
  }, [folder.id, folderKey, selectedPath, summary]);

  const selectedEntry =
    summary?.files.find((f) => f.path === selectedPath) ?? null;
  const diffMatches =
    diffState.folderKey === folderKey && diffState.path === selectedPath;
  const fileDiff = diffMatches ? diffState.diff : null;
  const loadingDiff = diffMatches ? diffState.loading : Boolean(selectedEntry);
  const diffError = diffMatches ? diffState.error : null;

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
                    onContextMenu={(event) => offerContextMenu(event, [
                      { label: "查看差异", run: () => setSelectedState({ folderKey, path: entry.path }) },
                      ...(onOpenFile && entry.status !== "deleted" ? [{
                        label: "查看文件", run: () => onOpenFile(folder, entry.path),
                      }] : []),
                      copyMenuItem("复制相对路径", entry.path),
                    ])}
                    onClick={() =>
                      setSelectedState({ folderKey, path: entry.path })
                    }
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
