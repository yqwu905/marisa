import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Loader2, RefreshCw } from "lucide-react";
import type { FileContentPreview, ProjectFolder } from "@marisa/shared";
import { invokeCmd } from "../lib/tauri";
import { copyText } from "../lib/browserCompat";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";

interface FileViewerTabProps {
  folder: ProjectFolder;
  path: string;
}

const FileViewerTab: React.FC<FileViewerTabProps> = ({ folder, path }) => {
  const [preview, setPreview] = useState<FileContentPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const reqSeqRef = useRef(0);

  const loadFile = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    setCopied(false);
    try {
      const res = await invokeCmd("read_file_preview", {
        folderId: folder.id,
        relativePath: path,
        maxBytes: 512 * 1024,
      });
      if (seq !== reqSeqRef.current) return;
      setPreview(res);
    } catch (e) {
      if (seq !== reqSeqRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [folder.id, path]);

  useEffect(() => {
    void loadFile();
    return () => {
      reqSeqRef.current += 1;
    };
  }, [loadFile, folder.path, folder.locationType, folder.sshServerId]);

  const lines = useMemo(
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

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-[var(--code-bg)]">
      <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--bg)] px-4 text-[12px]">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-mono-code shrink-0 rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--fg-2)]">
            {folder.alias}
          </span>
          <span
            className="font-mono-code truncate text-[var(--fg)]"
            title={path}
            onContextMenu={(event) => offerContextMenu(event, [copyMenuItem("复制相对路径", path)])}
          >
            {path}
          </span>
          {preview && (
            <span className="font-mono-code shrink-0 text-[11px] text-[var(--fg-3)]">
              {(preview.sizeBytes / 1024).toFixed(1)} KB
            </span>
          )}
          {preview?.truncated && (
            <span className="shrink-0 rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10.5px] text-[var(--warning-text)]">
              已截断
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => void loadFile()}
            title="刷新"
            aria-label="刷新"
            className="orca-icon-btn h-6.5 w-6.5"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
          {preview && !preview.isBinary && (
            <button
              type="button"
              onClick={() => void handleCopy()}
              aria-label="复制文件内容"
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
      </div>

      {error ? (
        <div className="border-b border-[var(--danger)]/30 bg-[var(--danger-bg)] px-4 py-2 text-[12.5px] text-[var(--danger)]">
          {error}
        </div>
      ) : loading && !preview ? (
        <div className="flex flex-1 items-center justify-center text-[var(--fg-3)]">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
      ) : preview?.isBinary ? (
        <div className="flex flex-1 items-center justify-center text-[13px] text-[var(--fg-3)]">
          二进制文件
        </div>
      ) : preview ? (
        <div
          className="font-mono-code min-h-0 flex-1 overflow-auto py-3 text-[12.5px] leading-[1.65] text-[var(--fg)]"
          onContextMenu={(event) => offerContextMenu(event, [
            { label: "复制文件内容", run: () => void handleCopy() },
            copyMenuItem("复制相对路径", path),
          ])}
        >
          {lines.map((line, idx) => (
            <div key={idx} className="flex pr-4 hover:bg-[var(--surface-hover)]">
              <span className="w-12 shrink-0 pr-4 text-right text-[11.5px] text-[var(--fg-4)] select-none">
                {idx + 1}
              </span>
              <span className="whitespace-pre">{line || " "}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};

export default FileViewerTab;
