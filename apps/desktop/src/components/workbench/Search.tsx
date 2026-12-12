import { useEffect, useRef, useState } from "react";
import { FilePlus2, Save, Trash2 } from "lucide-react";
import type { SessionHit } from "@marisa/shared";
import { invokeCmd } from "../../lib/tauri";
import { type Context, Notice, useAction, useQuery } from "./shared";

function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const pattern = new RegExp("(" + query.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&") + ")", "iu");
  return <>{text.split(pattern).map((t, i) => (i % 2 ? <mark key={i}>{t}</mark> : t))}</>;
}

export function SessionSearch({ ctx, initial }: { ctx: Context; initial: string }) {
  const [q, setQ] = useState(initial);
  const [pid, setPid] = useState("");
  const [extra, setExtra] = useState<SessionHit[]>([]);
  const [end, setEnd] = useState(false);
  const query = q.trim();
  const request = (offset = 0) =>
    invokeCmd("search_sessions", { input: { query, projectId: pid || undefined, offset } });
  const key = JSON.stringify([pid, query]);
  const result = useQuery(() => (query ? request() : Promise.resolve([])), key, 200);
  const action = useAction();
  const current = useRef(key);
  current.current = key;
  useEffect(() => {
    setExtra([]);
    setEnd(false);
  }, [key]);
  const hits = [...(result.data ?? []), ...extra];
  return (
    <div className="wb-stack">
      <div className="wb-row">
        <input
          autoFocus
          type="search"
          className="wb-input wb-fill"
          aria-label="搜索会话正文"
          placeholder="搜索标题与消息"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <select
          className="wb-input pr-7 max-w-44"
          aria-label="项目范围"
          value={pid}
          onChange={(e) => setPid(e.target.value)}
        >
          <option value="">全部项目</option>
          {ctx.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>
      <Notice
        error={result.error || action.error}
        loading={result.loading}
        empty={!!query && !hits.length}
      />
      <div className="wb-list">
        {hits.map((h) => (
          <button
            className="wb-card"
            key={h.sessionId}
            onClick={() => ctx.openSession(h.projectId, h.sessionId, h.messageId)}
          >
            <div className="wb-row">
              <span className="wb-fill truncate font-medium">
                <Highlight query={query} text={h.title} />
              </span>
              <small>
                {ctx.projects.find((p) => p.id === h.projectId)?.name} ·{" "}
                {new Date(h.updatedAt).toLocaleDateString()}
              </small>
            </div>
            {h.messageId && (
              <div className="mt-1 line-clamp-2 text-[var(--fg-2)]">
                <Highlight text={h.snippet} query={query} />
              </div>
            )}
          </button>
        ))}
        {hits.length >= 50 && !end && (
          <button
            disabled={action.busy}
            className="wb-btn"
            onClick={() =>
              action.run(async () => {
                const page = await request(hits.length);
                if (current.current === key) {
                  setExtra([...extra, ...page]);
                  setEnd(page.length < 50);
                }
              })
            }
          >
            加载更多
          </button>
        )}
      </div>
    </div>
  );
}

export function MemorySearch({
  ctx,
  dirtyChanged,
}: {
  ctx: Context;
  dirtyChanged: (v: boolean) => void;
}) {
  const [q, setQ] = useState("");
  const [server, setServer] = useState("");
  const [path, setPath] = useState("");
  const [body, setBody] = useState("");
  const [saved, setSaved] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [remove, setRemove] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const projectId = ctx.project!.id;
  const scope = { projectId, serverId: server || undefined };
  const action = useAction();
  const result = useQuery(
    () => invokeCmd("scoped_memory", { input: { ...scope, action: "search", query: q } }),
    JSON.stringify([projectId, server, q]),
    180
  );
  const clear = () => {
    setPath("");
    setBody("");
    setCreating(false);
    setSaved(null);
    setRemove(false);
  };
  const load = (file: string, line: number) =>
    action.run(async () => {
      const { content } = await invokeCmd("scoped_memory", {
        input: { ...scope, action: "read", path: file },
      });
      if (content == null) throw Error("文件不存在");
      clear();
      setPath(file);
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
  const dirty = body !== (saved ?? "");
  useEffect(() => {
    dirtyChanged(dirty);
    return () => dirtyChanged(false);
  }, [dirty, dirtyChanged]);
  return (
    <div className="wb-stack h-full">
      <div className="wb-row">
        <select
          className="wb-input pr-7"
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
        <input
          className="wb-input wb-fill"
          type="search"
          placeholder="搜索记忆"
          aria-label="搜索记忆"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button
          className="wb-btn"
          disabled={action.busy || dirty}
          onClick={() => {
            clear();
            setCreating(true);
          }}
        >
          <FilePlus2 size={15} />
          新建
        </button>
      </div>
      <Notice error={result.error || action.error} />
      <div className="wb-split wb-fill">
        <div className="wb-list overflow-auto">
          <Notice loading={result.loading} empty={!result.data?.hits?.length} />
          {result.data?.hits?.map((h) => (
            <button
              disabled={action.busy || dirty}
              key={h.path + ":" + h.line}
              className="wb-card"
              onClick={() => load(h.path, h.line)}
            >
              <span className="font-medium">
                {h.path}
                {h.line ? ":" + h.line : ""}
              </span>
              {h.snippet && (
                <div className="wb-sub line-clamp-3">
                  <Highlight text={h.snippet} query={q} />
                </div>
              )}
            </button>
          ))}
        </div>
        {(path || creating) && (
          <div className="wb-stack">
            <div className="wb-row flex-wrap">
              <input
                className="wb-fill wb-input"
                readOnly={!creating}
                aria-label="记忆文件"
                placeholder="topic.md"
                value={path}
                onChange={(e) => setPath(e.target.value)}
              />
              {!creating && (
                <button
                  className="wb-btn danger"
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
              <button className="wb-btn" disabled={action.busy} onClick={clear}>
                取消
              </button>
              <button
                className="wb-btn primary"
                disabled={!path.endsWith(".md") || action.busy}
                onClick={() =>
                  action.run(async () => {
                    await invokeCmd("scoped_memory", {
                      input: { ...scope, action: "write", path, expected: saved, content: body },
                    });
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
              className="wb-fill wb-input font-mono-code resize-none"
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          </div>
        )}
      </div>
    </div>
  );
}
