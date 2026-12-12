import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Loader2, RefreshCw } from "lucide-react";
import type { FileContentPreview, ProjectFolder } from "@marisa/shared";
import { invokeCmd } from "../lib/tauri";
import { copyText } from "../lib/browserCompat";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";

import { HtmlPreview } from "./HtmlPreview";
const CodeEditor = React.lazy(() => import("./CodeEditor"));

interface FileViewerTabProps {
  editRequest?: number;
  active?: boolean;
  onDirty?: (dirty: boolean) => void;
  onSaved?: () => void;
  folder: ProjectFolder;
  path: string;
}

const FileViewerTab: React.FC<FileViewerTabProps> = ({
  folder,
  path,
  active = true,
  editRequest = 0,
  onDirty,
  onSaved,
}) => {
  const [preview, setPreview] = useState<FileContentPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const reqSeqRef = useRef(0);
  const [interactive, showHtml] = useState(false);
  const [savedArtifact, markSaved] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [changed, setChanged] = useState(false);
  const [editError, report] = useState("");
  const [saving, setSaving] = useState(false);
  const [discard, askDiscard] = useState(false);
  const dirty = editing && preview?.content !== draft;
  const dirtyCallback = useRef(onDirty);
  dirtyCallback.current = onDirty;
  useEffect(() => {
    dirtyCallback.current?.(dirty);
  }, [dirty]);
  const opened = useRef(0);
  useEffect(() => {
    if (!active || !preview || loading || !editRequest || opened.current === editRequest) return;
    opened.current = editRequest;
    if (editing || changed || preview.isBinary || preview.truncated) return;
    setDraft(preview.content);
    showHtml(false);
    setEditing(true);
  }, [active, preview, loading, editRequest, editing, changed]);
  useEffect(() => {
    if (!active || !preview || preview.truncated || preview.isBinary || saving) return;
    let cancelled = false;
    const check = async () => {
      try {
        const res = await invokeCmd("read_file_preview", {
          folderId: folder.id,
          relativePath: path,
          maxBytes: 1024 * 1024,
        });
        if (!cancelled) setChanged(res.isBinary || res.truncated || res.content !== preview.content);
      } catch {
        if (!cancelled) setChanged(true);
      }
    };
    const timer = setInterval(check, 4000);
    window.addEventListener("focus", check);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [active, folder.id, path, preview, saving]);
  const save = async () => {
    if (!dirty || !preview || saving || changed) return;
    setSaving(true);
    report("");
    try {
      await invokeCmd("save_text_file", {
        input: {
          folderId: folder.id,
          folderPath: folder.path,
          serverId: folder.sshServerId,
          path,
          expected: preview.content,
          content: draft,
        },
      });
      setPreview({ ...preview, content: draft, sizeBytes: new TextEncoder().encode(draft).length });
      setChanged(false);
      markSaved(false);
      onSaved?.();
    } catch (e) {
      report(String(e));
    } finally {
      setSaving(false);
    }
  };

  const loadFile = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    setCopied(false);
    try {
      const res = await invokeCmd("read_file_preview", {
        folderId: folder.id,
        relativePath: path,
        maxBytes: 1024 * 1024,
      });
      if (seq !== reqSeqRef.current) return;
      setChanged(false);
      report("");
      showHtml(false);
      markSaved(false);
      setEditing(false);
      askDiscard(false);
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
    if (await copyText(editing ? draft : preview.content)) {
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
          {preview && !preview.truncated && !preview.isBinary && !editing && (
            <>
              {/\.html?$/i.test(path) && (
                <button className="orca-btn-ghost h-7 px-2" onClick={() => showHtml((v) => !v)}>
                  {interactive ? "源码" : "交互预览"}
                </button>
              )}
              <button
                className="orca-btn-ghost h-7 px-2"
                disabled={saving || savedArtifact}
                onClick={async () => {
                  setSaving(true);
                  report("");
                  try {
                    await invokeCmd("manage_artifacts", {
                      input: {
                        action: "create",
                        title: path.split("/").pop() || path,
                        content: preview.content,
                        projectId: folder.projectId,
                        kind: /\.html?$/i.test(path)
                          ? "html"
                          : /\.md$/i.test(path)
                            ? "markdown"
                            : /\.svg$/i.test(path)
                              ? "svg"
                              : "code",
                      },
                    });
                    markSaved(true);
                  } catch (e) {
                    report(String(e));
                  } finally {
                    setSaving(false);
                  }
                }}
              >
                {savedArtifact ? "已存为产物" : "存为产物"}
              </button>
            </>
          )}
          {preview &&
            !preview.truncated &&
            !preview.isBinary &&
            (editing ? (
              <>
                <button
                  className="orca-btn-primary h-7 px-2"
                  disabled={!dirty || saving || changed}
                  onClick={save}
                >
                  保存{dirty ? " *" : ""}
                </button>
                <button
                  className="orca-btn-ghost h-7 px-2"
                  disabled={saving}
                  onClick={() => {
                    if (dirty && !discard) {
                      askDiscard(true);
                      return;
                    }
                    setEditing(false);
                    report("");
                    askDiscard(false);
                    if (changed) void loadFile();
                  }}
                >
                  {discard ? "放弃更改" : "退出编辑"}
                </button>
              </>
            ) : (
              <button
                className="orca-btn-ghost h-7 px-2"
                disabled={loading || changed}
                onClick={() => {
                  setDraft(preview.content);
                  showHtml(false);
                  setEditing(true);
                }}
              >
                编辑
              </button>
            ))}
          <button
            type="button"
            onClick={() => void loadFile()}
            disabled={dirty || saving}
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

      {changed && (
        <div className="bg-[var(--warning-bg)] px-3 py-2 text-xs text-[var(--warning-text)]">
          磁盘文件已变更
        </div>
      )}
      {editError && (
        <div role="alert" className="bg-[var(--danger-bg)] px-3 py-2 text-xs text-[var(--danger)]">
          {editError}
        </div>
      )}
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
      ) : interactive && preview ? (
        <HtmlPreview content={preview.content} />
      ) : editing && preview ? (
        <React.Suspense fallback={<Loader2 className="animate-spin" />}>
          <CodeEditor
            initial={preview.content}
            path={path}
            onChange={(text) => {
              setDraft(text);
              askDiscard(false);
            }}
            save={() => void save()}
          />
        </React.Suspense>
      ) : preview ? (
        <div
          className="font-mono-code min-h-0 flex-1 overflow-auto py-3 text-[12.5px] leading-[1.65] text-[var(--fg)]"
          onContextMenu={(event) =>
            offerContextMenu(event, [
              { label: "复制文件内容", run: () => void handleCopy() },
              copyMenuItem("复制相对路径", path),
            ])
          }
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
