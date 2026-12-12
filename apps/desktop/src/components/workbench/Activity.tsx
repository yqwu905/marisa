import { useState } from "react";
import { FolderSync, Pause, Play } from "lucide-react";
import { invokeCmd } from "../../lib/tauri";
import { type Context, Notice, useAction, useQuery } from "./shared";

const labels: Record<string, string> = {
  write: "写入",
  edit: "编辑",
  conflict: "冲突",
  saved: "保存",
  rejected: "失败",
  created: "新建",
  modified: "修改",
  renamed: "移动",
  removed: "删除",
};
export function Activity({ ctx }: { ctx: Context }) {
  const projectId = ctx.project!.id;
  const q = useQuery(() => invokeCmd("write_activity", { projectId }), projectId, 0, 1800);
  const watches = useQuery(() => invokeCmd("watch_writes", { input: { projectId } }), projectId, 0, 4000);
  const action = useAction();
  const [id, setId] = useState(ctx.folder?.id);
  const [filter, setFilter] = useState("");
  const local = ctx.folders.filter((f) => !f.sshServerId);
  const folder = local.find((f) => f.id === id) ?? local[0];
  const watched = watches.data?.find((w) => w.folderId === folder?.id);
  const entries = q.data?.filter((row) =>
    row.path.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase())
  );
  return (
    <div className="wb-stack">
      {folder && (
        <div className="wb-row">
          <FolderSync size={16} />
          <select
            aria-label="监听目录"
            className="wb-input pr-7 wb-fill"
            value={folder.id}
            onChange={(e) => setId(e.target.value)}
          >
            {local.map((f) => (
              <option key={f.id} value={f.id}>
                {f.alias}
                {watches.data?.some((w) => w.folderId === f.id) ? " · 监听中" : ""}
              </option>
            ))}
          </select>
          <button
            className="wb-btn"
            disabled={action.busy || watches.loading}
            onClick={() =>
              action.run(async () => {
                await invokeCmd("watch_writes", {
                  input: { projectId, folderId: folder.id, enabled: !watched },
                });
                await watches.reload();
              })
            }
          >
            {watched ? (
              <>
                <Pause size={13} />
                停止监听
              </>
            ) : (
              <>
                <Play size={13} />
                开始监听
              </>
            )}
          </button>
        </div>
      )}
      <input
        className="wb-input"
        aria-label="筛选文件路径"
        type="search"
        placeholder="筛选文件路径"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <Notice
        error={q.error || action.error || watches.error || watched?.error || ""}
        loading={q.loading}
        empty={!entries?.length}
      />
      <div className="wb-list">
        {entries?.map((row, i) => (
          <div key={i} className="wb-card">
            <div className="wb-row">
              <span
                className={
                  "wb-tag " +
                  (["conflict", "rejected"].includes(row.status) ? "text-[var(--danger)]" : "")
                }
              >
                {labels[row.status] ?? row.status}
              </span>
              <span className="wb-fill font-mono-code">
                {ctx.folders.find((f) => f.id === row.folderId)?.alias ?? "—"}/{row.path}
              </span>
              <small>{new Date(row.timestamp).toLocaleString()}</small>
            </div>
            {row.sessionId ? (
              <button
                className="wb-sub hover:underline"
                onClick={() => ctx.openSession(projectId, row.sessionId!)}
              >
                {ctx.sessions.find((s) => s.id === row.sessionId)?.title ?? row.sessionId}
              </button>
            ) : (
              <small>
                {["created", "modified", "renamed", "removed"].includes(row.status)
                  ? "文件系统"
                  : "编辑器"}
              </small>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
