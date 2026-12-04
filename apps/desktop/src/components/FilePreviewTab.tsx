import React, { useEffect, useState } from "react";
import {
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

  return (
    <div className="flex h-full min-h-0 flex-1 bg-zinc-950">
      {/* Left Directory Listing */}
      <div className="flex w-56 shrink-0 flex-col border-r border-zinc-800/80 bg-[#0d0d10] xl:w-64">
        <div className="flex items-center justify-between border-b border-zinc-800/80 px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-1 overflow-x-auto text-[12.5px] text-zinc-200">
            <button
              type="button"
              onClick={() => void loadDir("")}
              className="font-mono-code font-medium text-indigo-300 hover:underline"
            >
              {folder.alias}
            </button>
            {breadcrumbs.map((seg, i) => {
              const target = breadcrumbs.slice(0, i + 1).join("/");
              return (
                <React.Fragment key={target}>
                  <ChevronRight className="h-4 w-4 shrink-0 text-zinc-500" />
                  <button
                    type="button"
                    onClick={() => void loadDir(target)}
                    className="truncate font-mono-code hover:underline"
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
            title="刷新目录"
            className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-2">
          {loadingDir ? (
            <div className="flex items-center justify-center py-8 text-zinc-400">
              <Loader2 className="h-5 w-5 animate-spin" />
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
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left font-mono-code text-[13px] text-zinc-400 hover:bg-zinc-800/60"
                >
                  <Folder className="h-4 w-4 text-zinc-400" />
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
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left font-mono-code text-[13px] transition ${
                    selectedFile === entry.path
                      ? "bg-indigo-500/20 text-indigo-200"
                      : "text-zinc-200 hover:bg-zinc-800/60"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {entry.isDir ? (
                      <Folder className="h-4 w-4 shrink-0 text-amber-400/90" />
                    ) : (
                      <FileText className="h-4 w-4 shrink-0 text-zinc-400" />
                    )}
                    <span className="truncate">{entry.name}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Right Read-Only File Content */}
      <div className="flex min-w-0 flex-1 flex-col">
        {error && (
          <div className="border-b border-rose-500/30 bg-rose-950/30 px-4 py-2 text-[13px] text-rose-200">
            {error}
          </div>
        )}
        {!selectedFile ? (
          <div className="flex flex-1 items-center justify-center text-[13.5px] text-zinc-400">
            选择左侧文件进行按需只读预览（低内存，无重型编辑器驻留）
          </div>
        ) : loadingFile ? (
          <div className="flex flex-1 items-center justify-center text-zinc-400">
            <Loader2 className="h-6 w-6 animate-spin" />
          </div>
        ) : preview ? (
          <>
            <div className="flex items-center justify-between border-b border-zinc-800/80 bg-[#0d0d10] px-4 py-2.5 text-[13px]">
              <div className="flex items-center gap-2 font-mono-code text-zinc-200">
                <span>{preview.path}</span>
                <span className="text-[12px] text-zinc-400">
                  ({(preview.sizeBytes / 1024).toFixed(1)} KB)
                </span>
                {preview.truncated && (
                  <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[11.5px] text-amber-300">
                    已截断预览
                  </span>
                )}
              </div>
              {!preview.isBinary && (
                <button
                  type="button"
                  onClick={() => void navigator.clipboard.writeText(preview.content)}
                  className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[12px] font-medium text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
                >
                  <Copy className="h-4 w-4" />
                  复制
                </button>
              )}
            </div>
            {preview.isBinary ? (
              <div className="flex flex-1 items-center justify-center text-[13.5px] text-zinc-400">
                检测到二进制文件，暂不支持文本预览。
              </div>
            ) : (
              <pre className="font-mono-code flex-1 overflow-auto p-4 text-[13px] leading-relaxed text-zinc-200">
                {preview.content}
              </pre>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
};

export default FilePreviewTab;
