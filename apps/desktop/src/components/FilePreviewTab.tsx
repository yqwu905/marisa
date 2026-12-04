import React, { useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronRight,
  Copy,
  FileText,
  Folder,
  Loader2,
  RefreshCw,
} from "lucide-react";
import type { FileContentPreview, FileEntry, ProjectFolder } from "@marisa/shared";
import { invokeCmd } from "../lib/tauri";

interface FilePreviewTabProps {
  folder: ProjectFolder;
}

const FilePreviewTab: React.FC<FilePreviewTabProps> = ({ folder }) => {
  const [relDir, setRelDir] = useState("");
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loadingDir, setLoadingDir] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [preview, setPreview] = useState<FileContentPreview | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirReqSeqRef = React.useRef(0);
  const fileReqSeqRef = React.useRef(0);

  const loadDir = async (path: string) => {
    const seq = ++dirReqSeqRef.current;
    setLoadingDir(true);
    setError(null);
    try {
      const list = await invokeCmd("list_directory", {
        folderId: folder.id,
        relativePath: path || undefined,
      });
      if (seq !== dirReqSeqRef.current) return;
      list.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      setEntries(list);
      setRelDir(path);
    } catch (e) {
      if (seq !== dirReqSeqRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === dirReqSeqRef.current) {
        setLoadingDir(false);
      }
    }
  };

  useEffect(() => {
    dirReqSeqRef.current += 1;
    fileReqSeqRef.current += 1;
    setRelDir("");
    setEntries([]);
    setSelectedFile(null);
    setPreview(null);
    setLoadingFile(false);
    setError(null);
    void loadDir("");
    return () => {
      dirReqSeqRef.current += 1;
      fileReqSeqRef.current += 1;
    };
  }, [folder.id, folder.path, folder.locationType, folder.sshServerId]);

  const openFile = async (filePath: string) => {
    const seq = ++fileReqSeqRef.current;
    setSelectedFile(filePath);
    setPreview(null);
    setCopied(false);
    setLoadingFile(true);
    setError(null);
    try {
      const res = await invokeCmd("read_file_preview", {
        folderId: folder.id,
        relativePath: filePath,
        maxBytes: 256 * 1024,
      });
      if (seq !== fileReqSeqRef.current) return;
      setPreview(res);
    } catch (e) {
      if (seq !== fileReqSeqRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === fileReqSeqRef.current) {
        setLoadingFile(false);
      }
    }
  };

  const breadcrumbs = relDir ? relDir.split("/").filter(Boolean) : [];
  const previewLines = useMemo(
    () => (preview && !preview.isBinary ? preview.content.split("\n") : []),
    [preview]
  );

  const handleCopy = async () => {
    if (!preview || preview.isBinary) return;
    await navigator.clipboard.writeText(preview.content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="flex h-full min-h-0 flex-1 bg-[var(--bg)]">
      {/* Left Directory Listing */}
      <div className="flex w-60 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg-drawer)] xl:w-64">
        <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--border)] px-3">
          <div className="flex min-w-0 items-center gap-1 overflow-x-auto text-[12px] text-[var(--fg-2)]">
            <button
              type="button"
              onClick={() => void loadDir("")}
              className="font-mono-code font-medium text-[var(--fg)] hover:underline"
            >
              {folder.alias}
            </button>
            {breadcrumbs.map((seg, i) => {
              const target = breadcrumbs.slice(0, i + 1).join("/");
              return (
                <React.Fragment key={target}>
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--fg-4)]" />
                  <button
                    type="button"
                    onClick={() => void loadDir(target)}
                    className="font-mono-code truncate hover:text-[var(--fg)] hover:underline"
                  >
                    {seg}
                  </button>
                </React.Fragment>
              );
            })}
          </div>
          <button
            type="button"
            onClick={() => void loadDir(relDir)}
            title="刷新"
            className="orca-icon-btn h-6 w-6 shrink-0"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {loadingDir ? (
            <div className="flex items-center justify-center py-8 text-[var(--fg-3)]">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
          ) : (
            <div className="space-y-0.5">
              {relDir && (
                <button
                  type="button"
                  onClick={() => {
                    const parent = breadcrumbs.slice(0, -1).join("/");
                    void loadDir(parent);
                  }}
                  className="font-mono-code flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-[var(--fg-3)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                >
                  <Folder className="h-3.5 w-3.5" />
                  ..
                </button>
              )}
              {entries.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() =>
                    entry.isDir ? void loadDir(entry.path) : void openFile(entry.path)
                  }
                  className={`font-mono-code flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12px] transition ${
                    selectedFile === entry.path
                      ? "bg-[var(--surface-2)] font-medium text-[var(--fg)]"
                      : "text-[var(--fg-2)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                  }`}
                >
                  {entry.isDir ? (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                  ) : (
                    <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--info)]" />
                  )}
                  <span className="truncate">{entry.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Right Code Preview */}
      <div className="flex min-w-0 flex-1 flex-col bg-[var(--code-bg)]">
        {error && (
          <div className="border-b border-[var(--danger)]/30 bg-[var(--danger-bg)] px-4 py-2 text-[12.5px] text-[var(--danger)]">
            {error}
          </div>
        )}
        {!selectedFile ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-[13px] text-[var(--fg-3)]">
            <FileText className="h-7 w-7 opacity-40" />
            <span>选择文件</span>
          </div>
        ) : loadingFile ? (
          <div className="flex flex-1 items-center justify-center text-[var(--fg-3)]">
            <Loader2 className="h-5 w-5 animate-spin" />
          </div>
        ) : preview ? (
          <>
            <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--bg)] px-4 text-[12px]">
              <div className="flex min-w-0 items-center gap-2">
                <span className="font-mono-code truncate text-[var(--fg)]">
                  {preview.path}
                </span>
                <span className="font-mono-code shrink-0 text-[11px] text-[var(--fg-3)]">
                  {(preview.sizeBytes / 1024).toFixed(1)} KB
                </span>
                {preview.truncated && (
                  <span className="shrink-0 rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10.5px] text-[var(--warning-text)]">
                    已截断
                  </span>
                )}
              </div>
              {!preview.isBinary && (
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="orca-btn-ghost h-6.5 shrink-0 px-2 text-[11.5px]"
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-[var(--success-text)]" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copied ? "已复制" : "复制"}
                </button>
              )}
            </div>
            {preview.isBinary ? (
              <div className="flex flex-1 items-center justify-center text-[13px] text-[var(--fg-3)]">
                二进制文件
              </div>
            ) : (
              <div className="font-mono-code min-h-0 flex-1 overflow-auto py-3 text-[12.5px] leading-[1.65] text-[var(--fg)]">
                {previewLines.map((line, idx) => (
                  <div key={idx} className="flex pr-4 hover:bg-[var(--surface-hover)]">
                    <span className="w-12 shrink-0 pr-4 text-right text-[11.5px] text-[var(--fg-4)] select-none">
                      {idx + 1}
                    </span>
                    <span className="whitespace-pre">{line || " "}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
};

export default FilePreviewTab;
