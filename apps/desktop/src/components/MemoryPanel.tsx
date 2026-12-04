import React, { useEffect, useState } from "react";
import { BookOpen, FilePlus2, Save, Trash2 } from "lucide-react";
import type { MemoryFileEntry } from "@marisa/shared";

interface MemoryPanelProps {
  projectId: string;
  files: MemoryFileEntry[];
  onReadFile: (projectId: string, path: string) => Promise<string>;
  onWriteFile: (projectId: string, path: string, content: string) => Promise<void>;
  onDeleteFile: (projectId: string, path: string) => Promise<void>;
}

export const MemoryPanel: React.FC<MemoryPanelProps> = ({
  projectId,
  files,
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

  // Reset editor document state immediately on project switch so cross-project saves are impossible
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
    const target =
      sortedFiles.some((f) => f.path === selectedPath)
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
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-zinc-800/80 px-3 py-2">
        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-zinc-300">
          <BookOpen className="h-3.5 w-3.5 text-indigo-400" />
          项目共享 Memory
        </span>
        <button
          type="button"
          onClick={() => setCreating((v) => !v)}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
        >
          <FilePlus2 className="h-3.5 w-3.5" />
          新建主题
        </button>
      </div>

      {creating && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="flex items-center gap-1.5 border-b border-zinc-800 bg-zinc-900/70 p-2"
        >
          <input
            type="text"
            value={newFileName}
            onChange={(e) => setNewFileName(e.target.value)}
            placeholder="例如 architecture.md"
            className="flex-1 rounded border border-zinc-800 bg-zinc-950 px-2 py-1 font-mono-code text-[11.5px] text-zinc-200 outline-none focus:border-indigo-500"
          />
          <button
            type="submit"
            className="rounded bg-indigo-600 px-2 py-1 text-[11px] text-white"
          >
            创建
          </button>
        </form>
      )}

      {/* Memory file pills */}
      <div className="flex flex-wrap gap-1 border-b border-zinc-800/80 bg-zinc-900/40 p-2">
        {sortedFiles.length === 0 ? (
          <button
            type="button"
            onClick={() => void onWriteFile(projectId, "MEMORY.md", "# Project Memory\n\n")}
            className="rounded bg-zinc-800 px-2 py-0.5 font-mono-code text-[11px] text-indigo-300"
          >
            初始化 MEMORY.md
          </button>
        ) : (
          sortedFiles.map((f) => {
            const active = f.path === selectedPath;
            return (
              <div
                key={f.path}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono-code text-[11px] ${
                  active
                    ? "bg-indigo-500/20 text-indigo-200 ring-1 ring-indigo-500/40"
                    : "bg-zinc-900 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                }`}
              >
                <button type="button" onClick={() => setSelectedPath(f.path)}>
                  {f.path}
                </button>
                {f.path !== "MEMORY.md" && (
                  <button
                    type="button"
                    onClick={() => void onDeleteFile(projectId, f.path)}
                    title="删除该 Memory 文件"
                    className="text-zinc-500 hover:text-rose-400"
                  >
                    <Trash2 className="h-2.5 w-2.5" />
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Editor */}
      <div className="flex flex-1 flex-col p-2.5">
        <div className="mb-1.5 flex items-center justify-between text-[11px] text-zinc-500">
          <span className="font-mono-code">
            {selectedPath}
            {loadingDoc ? " (加载中...)" : ""}
          </span>
          <button
            type="button"
            disabled={!dirty || saving || !docReadyForSave}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            <Save className="h-3 w-3" />
            {saving ? "保存中..." : dirty ? "保存更改" : "已保存"}
          </button>
        </div>
        <textarea
          value={content}
          disabled={loadingDoc}
          onChange={(e) => setContent(e.target.value)}
          placeholder="在此沉淀项目架构约定、服务器环境说明与跨会话记忆（MEMORY.md 索引会自动注入全部本地与 SSH 会话）..."
          className="font-mono-code flex-1 resize-none rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 text-[12px] leading-relaxed text-zinc-200 outline-none focus:border-indigo-500/50 disabled:opacity-50"
        />
      </div>
    </div>
  );
};
