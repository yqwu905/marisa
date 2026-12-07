import React, { useEffect, useState } from "react";
import { FilePlus2, Save, Trash2 } from "lucide-react";
import type { MemoryFileEntry } from "@marisa/shared";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";

interface MemoryPanelProps {
  projectId: string;
  files: MemoryFileEntry[];
  hideTitle?: boolean;
  onReadFile: (projectId: string, path: string) => Promise<string>;
  onWriteFile: (projectId: string, path: string, content: string) => Promise<void>;
  onDeleteFile: (projectId: string, path: string) => Promise<void>;
}

export const MemoryPanel: React.FC<MemoryPanelProps> = ({
  projectId,
  files,
  hideTitle = false,
  onReadFile,
  onWriteFile,
  onDeleteFile,
}) => {
  const [selectedPath, setSelectedPath] = useState<string>("MEMORY.md");
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  const [loadedPath, setLoadedPath] = useState<string | null>(null);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [content, setContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [newFileName, setNewFileName] = useState("");
  const [creating, setCreating] = useState(false);

  const sortedFiles = React.useMemo(() => {
    const copy = [...files];
    copy.sort((a, b) => {
      if (a.path === "MEMORY.md") return -1;
      if (b.path === "MEMORY.md") return 1;
      return a.path.localeCompare(b.path);
    });
    return copy;
  }, [files]);

  useEffect(() => {
    setSelectedPath("MEMORY.md");
    setLoadedProjectId(null);
    setLoadedPath(null);
    setContent("");
    setSavedContent("");
    setCreating(false);
    setNewFileName("");
  }, [projectId]);

  useEffect(() => {
    let active = true;
    const target = sortedFiles.some((f) => f.path === selectedPath)
      ? selectedPath
      : sortedFiles[0]?.path ?? "MEMORY.md";
    if (target !== selectedPath) {
      setSelectedPath(target);
      return;
    }
    setLoadingDoc(true);
    setLoadedProjectId(null);
    setLoadedPath(null);
    void onReadFile(projectId, target)
      .then((txt) => {
        if (!active) return;
        setContent(txt);
        setSavedContent(txt);
        setLoadedProjectId(projectId);
        setLoadedPath(target);
      })
      .finally(() => {
        if (active) setLoadingDoc(false);
      });
    return () => {
      active = false;
    };
  }, [onReadFile, projectId, selectedPath, sortedFiles]);

  const docReadyForSave =
    !loadingDoc && loadedProjectId === projectId && loadedPath === selectedPath;
  const dirty = docReadyForSave && content !== savedContent;

  const handleSave = async () => {
    if (!docReadyForSave) return;
    setSaving(true);
    try {
      await onWriteFile(projectId, selectedPath, content);
      setSavedContent(content);
    } finally {
      setSaving(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    let name = newFileName.trim();
    if (!name) return;
    if (!name.endsWith(".md")) name += ".md";
    await onWriteFile(projectId, name, `# ${name.replace(/\.md$/, "")}\n\n`);
    setNewFileName("");
    setCreating(false);
    setSelectedPath(name);
  };

  return (
    <div className="flex h-full flex-col bg-[var(--bg-drawer)]">
      {!hideTitle && (
        <div className="flex items-center justify-between border-b border-[var(--border)] px-3 py-2">
          <span className="text-[12px] font-medium text-[var(--fg-2)]">Memory</span>
          <button
            type="button"
            onClick={() => setCreating((v) => !v)}
            className="orca-icon-btn h-6.5 gap-1 px-2 text-[11.5px]"
          >
            <FilePlus2 className="h-3.5 w-3.5" />
            新建
          </button>
        </div>
      )}

      {creating && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="flex items-center gap-1.5 border-b border-[var(--border)] bg-[var(--surface)] p-2.5"
        >
          <input
            type="text"
            value={newFileName}
            onChange={(e) => setNewFileName(e.target.value)}
            placeholder="architecture.md"
            className="orca-input font-mono-code h-7 flex-1 px-2 text-[12px]"
          />
          <button type="submit" className="orca-btn-primary h-7 px-2.5 text-[11.5px]">
            创建
          </button>
        </form>
      )}

      {/* Memory file chips */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border)] p-2.5">
        {sortedFiles.length === 0 ? (
          <button
            type="button"
            onClick={() =>
              void onWriteFile(projectId, "MEMORY.md", "# Project Memory\n\n")
            }
            className="orca-btn-ghost font-mono-code h-7 px-2.5 text-[11.5px]"
          >
            MEMORY.md
          </button>
        ) : (
          sortedFiles.map((f) => {
            const active = f.path === selectedPath;
            return (
              <div
                key={f.path}
                className={`font-mono-code inline-flex items-center gap-1.5 rounded-[6px] border px-2 py-0.5 text-[11.5px] transition ${
                  active
                    ? "border-[var(--border-strong)] bg-[var(--surface-2)] font-medium text-[var(--fg)]"
                    : "border-[var(--border)] bg-[var(--surface)] text-[var(--fg-3)] hover:text-[var(--fg)]"
                }`}
              >
                <button
                  type="button"
                  onClick={() => setSelectedPath(f.path)}
                  onContextMenu={(event) => offerContextMenu(event, [
                    { label: "打开记忆文件", run: () => setSelectedPath(f.path) },
                    copyMenuItem("复制相对路径", f.path),
                    ...(f.path !== "MEMORY.md" ? [{
                      label: "删除记忆文件", danger: true, run: () => void onDeleteFile(projectId, f.path),
                    }] : []),
                  ])}
                >
                  {f.path}
                </button>
                {f.path !== "MEMORY.md" && (
                  <button
                    type="button"
                    onClick={() => void onDeleteFile(projectId, f.path)}
                    title="删除"
                    className="text-[var(--fg-4)] hover:text-[var(--danger)]"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })
        )}
        {hideTitle && (
          <button
            type="button"
            onClick={() => setCreating((v) => !v)}
            title="新建 Memory"
            aria-label="新建 Memory"
            className="orca-icon-btn ml-auto h-6 w-6"
          >
            <FilePlus2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {/* Editor */}
      <div className="flex min-h-0 flex-1 flex-col p-2.5">
        <div className="mb-2 flex items-center justify-between text-[11.5px] text-[var(--fg-3)]">
          <span className="font-mono-code truncate">
            {selectedPath}
            {loadingDoc ? " …" : ""}
          </span>
          <button
            type="button"
            disabled={!dirty || saving || !docReadyForSave}
            onClick={() => void handleSave()}
            className="orca-btn-primary h-7 px-2.5 text-[11.5px]"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? "保存中" : dirty ? "保存" : "已保存"}
          </button>
        </div>
        <textarea
          value={content}
          disabled={loadingDoc}
          onChange={(e) => setContent(e.target.value)}
          placeholder="Markdown"
          className="orca-input font-mono-code flex-1 resize-none p-2.5 text-[12px] leading-relaxed disabled:opacity-50"
        />
      </div>
    </div>
  );
};
