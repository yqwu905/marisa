import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  FilePen,
  Folder,
  FolderOpen,
  Loader2,
  Maximize2,
  Search,
} from "lucide-react";
import type { FileContentPreview, FileEntry, ProjectFolder } from "@marisa/shared";
import { folderCacheKey } from "../lib/rightPanel";
import { invokeCmd } from "../lib/tauri";
import { copyText } from "../lib/browserCompat";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";

import { FilePreview } from "./FilePreview";
import { previewKind, readPreview } from "../lib/filePreview";

interface FileTreePanelProps {
  folder: ProjectFolder | null;
  refreshNonce: number;
  onPopoutFile: (folder: ProjectFolder, path: string, edit?: boolean) => void;
}

export function entryMatchesFileTreeFilter(
  entry: FileEntry,
  entriesByDir: ReadonlyMap<string, FileEntry[]>,
  normalizedFilter: string
): boolean {
  if (!normalizedFilter) return true;
  if (
    entry.name.toLowerCase().includes(normalizedFilter) ||
    entry.path.toLowerCase().includes(normalizedFilter)
  ) {
    return true;
  }
  if (!entry.isDir) return false;
  const children = entriesByDir.get(entry.path);
  return Boolean(
    children &&
      children.some((child) =>
        entryMatchesFileTreeFilter(child, entriesByDir, normalizedFilter)
      )
  );
}

export const FileTreePanel: React.FC<FileTreePanelProps> = ({
  folder,
  refreshNonce,
  onPopoutFile,
}) => {
  const [entriesByDir, setEntriesByDir] = useState<Map<string, FileEntry[]>>(
    () => new Map()
  );
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [treeError, setTreeError] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState("");

  const [showSource, setShowSource] = useState(false);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [preview, setPreview] = useState<FileContentPreview | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const epochRef = useRef(0);
  const fileReqSeqRef = useRef(0);
  const expandedRef = useRef(expandedDirs);
  expandedRef.current = expandedDirs;

  const folderKey = folderCacheKey(folder);

  const fetchDir = useCallback(
    async (targetFolder: ProjectFolder, relPath: string, epoch: number) => {
      setLoadingDirs((prev) => {
        const next = new Set(prev);
        next.add(relPath);
        return next;
      });
      try {
        const list = await invokeCmd("list_directory", {
          folderId: targetFolder.id,
          relativePath: relPath || undefined,
        });
        if (epoch !== epochRef.current) return;
        list.sort((a, b) => {
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        setEntriesByDir((prev) => {
          const next = new Map(prev);
          next.set(relPath, list);
          return next;
        });
        setTreeError(null);
      } catch (e) {
        if (epoch !== epochRef.current) return;
        setTreeError(e instanceof Error ? e.message : String(e));
      } finally {
        if (epoch === epochRef.current) {
          setLoadingDirs((prev) => {
            if (!prev.has(relPath)) return prev;
            const next = new Set(prev);
            next.delete(relPath);
            return next;
          });
        }
      }
    },
    []
  );

  // Reset tree & preview when target folder changes
  useEffect(() => {
    const epoch = ++epochRef.current;
    fileReqSeqRef.current += 1;
    setEntriesByDir(new Map());
    setExpandedDirs(new Set());
    setLoadingDirs(new Set());
    setTreeError(null);
    setFilterQuery("");
    setSelectedFilePath(null);
    setPreview(null);
    setLoadingFile(false);
    setFileError(null);
    setCopied(false);

    if (folder) {
      void fetchDir(folder, "", epoch);
    }
    return () => {
      epochRef.current += 1;
      fileReqSeqRef.current += 1;
    };
  }, [folderKey, fetchDir]);

  const openFile = useCallback(
    async (filePath: string) => {
      if (!folder) return;
      const seq = ++fileReqSeqRef.current;
      setShowSource(false);
      setSelectedFilePath(filePath);
      setPreview(null);
      setFileError(null);
      setCopied(false);
      setLoadingFile(true);
      try {
        const res = await readPreview(folder.id, filePath);
        if (seq !== fileReqSeqRef.current) return;
        setPreview(res);
      } catch (e) {
        if (seq !== fileReqSeqRef.current) return;
        setFileError(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === fileReqSeqRef.current) {
          setLoadingFile(false);
        }
      }
    },
    [folder]
  );

  // Refresh root + currently expanded directories on explicit refreshNonce
  const lastRefreshRef = useRef(refreshNonce);
  useEffect(() => {
    if (refreshNonce === lastRefreshRef.current) return;
    lastRefreshRef.current = refreshNonce;
    if (!folder) return;
    const epoch = ++epochRef.current;
    const dirsToReload = ["", ...expandedRef.current];
    for (const dir of dirsToReload) {
      void fetchDir(folder, dir, epoch);
    }
    if (selectedFilePath) {
      void openFile(selectedFilePath);
    }
  }, [refreshNonce, folder, fetchDir, openFile, selectedFilePath]);

  const toggleDir = (dirPath: string) => {
    if (!folder) return;
    const willExpand = !expandedDirs.has(dirPath);
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (willExpand) next.add(dirPath);
      else next.delete(dirPath);
      return next;
    });
    if (willExpand && !entriesByDir.has(dirPath) && !loadingDirs.has(dirPath)) {
      void fetchDir(folder, dirPath, epochRef.current);
    }
  };

  const normalizedFilter = filterQuery.trim().toLowerCase();

  const previewLines = useMemo(
    () => (preview && !preview.isBinary ? preview.content.split("\n") : []),
    [preview]
  );

  const handleCopy = async () => {
    if (!preview || preview.isBinary) return;
    if (await copyText(preview.content)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  };

  if (!folder) {
    return (
      <div className="flex h-full items-center justify-center text-[12px] text-[var(--fg-3)]">
        无目录
      </div>
    );
  }

  /* Inline Read-Only Code Preview Mode */
  if (selectedFilePath) {
    const fileName = selectedFilePath.split("/").pop() ?? selectedFilePath;
    return (
      <div className="flex h-full min-h-0 flex-col bg-[var(--code-bg)]">
        <div className="flex h-8 shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border)] bg-[var(--bg)] px-2 text-[11.5px]">
          <div className="flex min-w-0 items-center gap-1">
            <button
              type="button"
              onClick={() => {
                fileReqSeqRef.current += 1;
                setSelectedFilePath(null);
                setPreview(null);
                setFileError(null);
              }}
              title="返回目录"
              aria-label="返回目录"
              className="orca-icon-btn h-6 w-6 shrink-0"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </button>
            <span
              className="font-mono-code truncate font-medium text-[var(--fg)]"
              title={selectedFilePath}
              onContextMenu={(event) => offerContextMenu(event, [
                { label: "在标签页打开", run: () => onPopoutFile(folder, selectedFilePath) },
                copyMenuItem("复制相对路径", selectedFilePath),
              ])}
            >
              {fileName}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {preview && (
              <span className="font-mono-code text-[10.5px] text-[var(--fg-3)]">
                {(preview.sizeBytes / 1024).toFixed(1)} KB
              </span>
            )}
            {preview?.truncated && (
              <span className="rounded bg-[var(--warning-bg)] px-1 py-0.5 text-[10px] text-[var(--warning-text)]">
                已截断
              </span>
            )}
            {preview && !preview.isBinary && previewKind(preview) && (
              <button
                type="button"
                className="orca-btn-ghost h-6 px-1"
                onClick={() => setShowSource((value) => !value)}
              >
                {showSource ? "预览" : "源码"}
              </button>
            )}
            {preview && !preview.isBinary && preview.sizeBytes <= 1024 * 1024 && (
              <button
                type="button"
                onClick={() => onPopoutFile(folder, selectedFilePath, true)}
                title="在编辑器中打开"
                aria-label="在编辑器中打开"
                className="orca-icon-btn h-6 w-6"
              >
                <FilePen className="h-3.5 w-3.5" />
              </button>
            )}
            {preview && !preview.isBinary && (
              <button
                type="button"
                onClick={() => void handleCopy()}
                title={copied ? "已复制" : "复制"}
                aria-label="复制"
                className="orca-icon-btn h-6 w-6"
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5 text-[var(--success-text)]" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => onPopoutFile(folder, selectedFilePath)}
              title="宽屏打开"
              aria-label="宽屏打开"
              className="orca-icon-btn h-6 w-6"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="border-b border-[var(--border)] bg-[var(--bg-drawer)] px-2.5 py-1 text-[10.5px] text-[var(--fg-3)]">
          <span className="font-mono-code block truncate" title={selectedFilePath}>
            {selectedFilePath}
          </span>
        </div>

        {fileError ? (
          <div className="p-3 text-[12px] text-[var(--danger)]">{fileError}</div>
        ) : loadingFile ? (
          <div className="flex flex-1 items-center justify-center text-[var(--fg-3)]">
            <Loader2 className="h-4 w-4 animate-spin" />
          </div>
        ) : preview && !showSource && previewKind(preview) ? (
          <FilePreview folderId={folder.id} preview={preview} />
        ) : preview?.isBinary ? (
          <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--fg-3)]">
            二进制文件
          </div>
        ) : preview ? (
          <div
            className="font-mono-code min-h-0 flex-1 overflow-auto py-2 text-[11.5px] leading-[1.6] text-[var(--fg)]"
            onContextMenu={(event) => offerContextMenu(event, [
              { label: "复制文件内容", run: () => void handleCopy() },
              copyMenuItem("复制相对路径", selectedFilePath),
            ])}
          >
            {previewLines.map((line, idx) => (
              <div key={idx} className="flex pr-3 hover:bg-[var(--surface-hover)]">
                <span className="w-9 shrink-0 pr-2.5 text-right text-[10.5px] text-[var(--fg-4)] select-none">
                  {idx + 1}
                </span>
                <span className="whitespace-pre">{line || " "}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    );
  }

  /* Collapsible Directory Tree Mode */
  const renderBranch = (dirPath: string, depth: number): React.ReactNode => {
    const entries = entriesByDir.get(dirPath);
    if (!entries) {
      if (loadingDirs.has(dirPath)) {
        return (
          <div
            className="flex items-center gap-1.5 py-1 text-[11.5px] text-[var(--fg-3)]"
            style={{ paddingLeft: `${depth * 14 + 8}px` }}
          >
            <Loader2 className="h-3 w-3 animate-spin" />
          </div>
        );
      }
      return null;
    }

    const visible = entries.filter((entry) =>
      entryMatchesFileTreeFilter(entry, entriesByDir, normalizedFilter)
    );
    return visible.map((entry) => {
      const isExpanded = expandedDirs.has(entry.path);
      const isLoading = loadingDirs.has(entry.path);
      const indent = depth * 14 + 6;

      if (entry.isDir) {
        return (
          <React.Fragment key={entry.path}>
            <button
              type="button"
              onClick={() => toggleDir(entry.path)}
              onContextMenu={(event) => offerContextMenu(event, [
                { label: isExpanded ? "折叠目录" : "展开目录", run: () => toggleDir(entry.path) },
                copyMenuItem("复制相对路径", entry.path),
              ])}
              style={{ paddingLeft: `${indent}px` }}
              className="font-mono-code flex w-full items-center gap-1.5 rounded-[6px] py-1 pr-2 text-left text-[12px] text-[var(--fg-2)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
            >
              {isLoading ? (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--fg-3)]" />
              ) : isExpanded ? (
                <ChevronDown className="h-3 w-3 shrink-0 text-[var(--fg-3)]" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0 text-[var(--fg-3)]" />
              )}
              {isExpanded ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
              )}
              <span className="truncate">{entry.name}</span>
            </button>
            {isExpanded && renderBranch(entry.path, depth + 1)}
          </React.Fragment>
        );
      }

      return (
        <button
          key={entry.path}
          type="button"
          onClick={() => void openFile(entry.path)}
          onContextMenu={(event) => offerContextMenu(event, [
            { label: "预览文件", run: () => void openFile(entry.path) },
            { label: "在标签页打开", run: () => onPopoutFile(folder, entry.path) },
            copyMenuItem("复制相对路径", entry.path),
          ])}
          style={{ paddingLeft: `${indent + 16}px` }}
          className="font-mono-code flex w-full items-center gap-1.5 rounded-[6px] py-1 pr-2 text-left text-[12px] text-[var(--fg-2)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
        >
          <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--info)]" />
          <span className="truncate">{entry.name}</span>
        </button>
      );
    });
  };

  const rootEntries = entriesByDir.get("");
  const rootLoading = loadingDirs.has("") && !rootEntries;

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-drawer)]">
      <div className="shrink-0 border-b border-[var(--border)] px-2.5 py-2">
        <div className="flex h-7 items-center gap-1.5 rounded-[7px] border border-[var(--border)] bg-[var(--code-bg)] px-2 text-[11.5px] text-[var(--fg-3)]">
          <Search className="h-3.5 w-3.5 shrink-0" />
          <input
            type="text"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder="筛选文件"
            aria-label="筛选文件"
            className="w-full min-w-0 bg-transparent text-[11.5px] text-[var(--fg)] placeholder-[var(--fg-4)] outline-none"
          />
        </div>
      </div>

      {treeError && (
        <div className="border-b border-[var(--danger)]/30 bg-[var(--danger-bg)] px-2.5 py-1.5 text-[11.5px] text-[var(--danger)]">
          {treeError}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {rootLoading ? (
          <div className="flex items-center justify-center py-8 text-[var(--fg-3)]">
            <Loader2 className="h-4 w-4 animate-spin" />
          </div>
        ) : rootEntries && rootEntries.length === 0 ? (
          <div className="py-8 text-center text-[12px] text-[var(--fg-3)]">
            空目录
          </div>
        ) : (
          <div className="space-y-0.5">{renderBranch("", 0)}</div>
        )}
      </div>
    </div>
  );
};
