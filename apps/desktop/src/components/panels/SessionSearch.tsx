import { useEffect, useRef, useState } from "react";
import type { SessionHit } from "@marisa/shared";
import { invokeCmd } from "../../lib/tauri";
import { type Context, Notice, useAction, useQuery } from "./shared";

export function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const pattern = new RegExp("(" + query.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&") + ")", "iu");
  return <>{text.split(pattern).map((t, i) => (i % 2 ? <mark key={i}>{t}</mark> : t))}</>;
}

export function SessionSearch({
  projects,
  openSession,
  query,
}: Pick<Context, "projects" | "openSession"> & { query: string }) {
  const [pid, setPid] = useState("");
  const [extra, setExtra] = useState<SessionHit[]>([]);
  const [end, setEnd] = useState(false);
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
    <div className="pane pane-stack min-h-0 flex-1 px-2.5 pb-2" role="region" aria-label="会话搜索">
      <div className="pane-row">
        <select
          className="pane-input pr-7 pane-fill"
          aria-label="项目范围"
          value={pid}
          onChange={(e) => setPid(e.target.value)}
        >
          <option value="">全部项目</option>
          {projects.map((p) => (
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
      <div className="pane-list overflow-y-auto" key={key}>
        {hits.map((h) => (
          <button
            className="pane-card shrink-0"
            key={h.sessionId}
            onClick={() => openSession(h.projectId, h.sessionId, h.messageId)}
          >
            <div className="pane-stack gap-0.5">
              <span className="pane-fill truncate font-medium">
                <Highlight query={query} text={h.title} />
              </span>
              <small className="truncate">
                {projects.find((p) => p.id === h.projectId)?.name} ·{" "}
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
            className="pane-btn"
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
