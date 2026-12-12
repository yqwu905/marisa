import { useEffect, useRef, useState } from "react";
import { FilePlus2, Save, Trash2, RefreshCw } from "lucide-react";
import type { MemoryFileEntry } from "@marisa/shared";
import { invokeCmd } from "../lib/tauri";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";
import { type Context, Notice, useAction, useQuery } from "./panels/shared";
import { Highlight } from "./panels/SessionSearch";

export function MemoryPanel({
  ctx,
  files,
  dirtyChanged,
}: {
  ctx: Context;
  files: MemoryFileEntry[];
  dirtyChanged: (v: boolean) => void;
}) {
  const projectId = ctx.project!.id;
  const restored = ctx.drafts.memory.get(projectId);
  const [q, setQ] = useState("");
  const [server, setServer] = useState(restored?.server ?? "");
  const [path, setPath] = useState(restored?.path ?? "");
  const [body, setBody] = useState(restored?.body ?? "");
  const [saved, setSaved] = useState<string | null>(restored?.saved ?? null);
  const [creating, setCreating] = useState(restored?.creating ?? false);
  const [remove, setRemove] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const scope = { projectId, serverId: server || undefined };
  const action = useAction();
  const result = useQuery(
    () => invokeCmd("scoped_memory", { input: { ...scope, action: "search", query: q } }),
    JSON.stringify([projectId, server, q, server ? null : files]),
    180
  );
  const clear = () => {
    setPath("");
    setBody("");
    setCreating(false);
    setSaved(null);
    setRemove(false);
  };
  const load = (file: string, line: number, deleting = false) =>
    action.run(async () => {
      const { content } = await invokeCmd("scoped_memory", {
        input: { ...scope, action: "read", path: file },
      });
      if (content == null) throw Error("文件不存在");
      clear();
      setPath(file);
      setRemove(deleting);
      setBody(content);
      setSaved(content);
      if (line)
        requestAnimationFrame(() => {
          const lines = content.split("\n");
          const start = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
          editor.current?.focus();
          editor.current?.setSelectionRange(start, start + (lines[line - 1]?.length ?? 0));
        });
    });
  const dirty = body !== (saved ?? "") || (creating && path !== "");
  const hits = result.data?.hits ?? [];
  const openedScope = useRef<string | null>(null);
  useEffect(() => {
    if (!result.data || result.loading || q || action.busy || openedScope.current === server) return;
    openedScope.current = server;
    const first = hits.find((h) => h.path === "MEMORY.md") ?? hits[0];
    if (first && !path && !creating) void load(first.path, 0);
  }, [result.data, server, action.busy]);
  useEffect(() => {
    if (dirty) ctx.drafts.memory.set(projectId, { path, server, saved, creating, body });
    else ctx.drafts.memory.delete(projectId);
  }, [ctx.drafts, projectId, dirty, server, path, saved, creating, body]);
  const filename = path.trim() && !path.trim().endsWith(".md") ? path.trim() + ".md" : path.trim();
  useEffect(() => {
    dirtyChanged(dirty);
    return () => dirtyChanged(false);
  }, [dirty, dirtyChanged]);
  return (
    <div className="pane-stack h-full">
      <div className="pane-row">
        <select
          className="pane-input pr-7 pane-fill"
          value={server}
          aria-label="记忆范围"
          disabled={action.busy || dirty}
          onChange={(e) => {
            clear();
            setServer(e.target.value);
          }}
        >
          <option value="">项目记忆</option>
          {ctx.servers
            .filter((s) => ctx.folders.some((f) => f.sshServerId === s.id))
            .map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
        </select>
        <button
          className="orca-icon-btn h-7 w-7"
          title="刷新记忆"
          aria-label="刷新记忆"
          onClick={result.reload}
        >
          <RefreshCw size={14} />
        </button>
        <button
          className="pane-btn"
          disabled={action.busy || dirty}
          onClick={() => {
            clear();
            if (!hits.length && !q) setPath("MEMORY.md");
            setCreating(true);
          }}
        >
          <FilePlus2 size={15} />
          新建
        </button>
      </div>
      <input
        className="pane-input w-full"
        type="search"
        placeholder="搜索记忆"
        aria-label="搜索记忆"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <Notice error={result.error || action.error} />
      <div className="pane-split pane-fill memory-split">
        <div className="pane-list overflow-auto">
          <Notice loading={result.loading} empty={!result.data?.hits?.length} />
          {hits.map((h) => (
            <button
              disabled={action.busy || dirty}
              key={h.path + ":" + h.line}
              className="pane-card shrink-0"
              aria-pressed={h.path === path && !creating}
              onContextMenu={(event) =>
                offerContextMenu(event, [
                  { label: "打开记忆文件", run: () => void load(h.path, h.line) },
                  copyMenuItem("复制相对路径", h.path),
                  ...(h.path !== "MEMORY.md"
                    ? [
                        {
                          label: "删除记忆文件",
                          danger: true,
                          run: () => void load(h.path, h.line, true),
                        },
                      ]
                    : []),
                ])
              }
              onClick={() => load(h.path, h.line)}
            >
              <span className="font-medium">
                {h.path}
                {h.line ? ":" + h.line : ""}
              </span>
              {h.snippet && (
                <div className="pane-sub line-clamp-3">
                  <Highlight text={h.snippet} query={q} />
                </div>
              )}
            </button>
          ))}
        </div>
        {(path || creating) && (
          <div className="pane-stack min-h-0">
            <div className="pane-row flex-wrap">
              <input
                className="pane-fill pane-input memory-path"
                readOnly={!creating}
                aria-label="记忆文件"
                placeholder="topic.md"
                value={path}
                onChange={(e) => setPath(e.target.value)}
              />
              {!creating && path !== "MEMORY.md" && (
                <button
                  className="pane-btn danger"
                  disabled={action.busy}
                  title="删除记忆"
                  onClick={() =>
                    remove
                      ? action.run(async () => {
                          await invokeCmd("scoped_memory", {
                            input: { ...scope, action: "delete", path, expected: saved },
                          });
                          clear();
                          await result.reload();
                        })
                      : setRemove(true)
                  }
                >
                  <Trash2 size={14} />
                  {remove && "确认删除"}
                </button>
              )}
              <button className="pane-btn" disabled={action.busy} onClick={clear}>
                取消
              </button>
              <button
                className="pane-btn primary"
                disabled={!filename || (!creating && !dirty) || action.busy}
                onClick={() =>
                  action.run(async () => {
                    await invokeCmd("scoped_memory", {
                      input: {
                        ...scope,
                        action: "write",
                        path: filename,
                        expected: saved,
                        content: body,
                      },
                    });
                    setPath(filename);
                    setSaved(body);
                    setCreating(false);
                    setRemove(false);
                    await result.reload();
                  })
                }
              >
                <Save size={14} />
                保存
              </button>
            </div>
            <textarea
              aria-label="记忆正文"
              ref={editor}
              disabled={action.busy}
              className="pane-fill pane-input font-mono-code resize-none"
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          </div>
        )}
      </div>
    </div>
  );
}
