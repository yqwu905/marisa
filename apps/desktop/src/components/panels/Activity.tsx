import { useState } from "react";
import { Pause, Play } from "lucide-react";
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
export function Activity({
  ctx,
  onOpenFile,
}: {
  ctx: Context;
  onOpenFile: (folder: NonNullable<Context["folder"]>, path: string) => void;
}) {
  const projectId = ctx.project!.id;
  const q = useQuery(() => invokeCmd("write_activity", { projectId }), projectId, 0, 1800);
  const watches = useQuery(() => invokeCmd("watch_writes", { input: { projectId } }), projectId, 0, 4000);
  const action = useAction();
  const [filter, setFilter] = useState("");
  const folder = ctx.folder;
  const watched = watches.data?.find((w) => w.folderId === folder?.id);
  const entries = q.data?.filter(
    (row) =>
      row.folderId === folder?.id &&
      row.path.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase())
  );
  return (
    <div className="pane-stack">
      <div className="pane-row">
        <input
          className="pane-input pane-fill"
          aria-label="筛选文件路径"
          type="search"
          placeholder="筛选文件路径"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        {folder && !folder.sshServerId && (
          <button
            className="pane-btn"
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
        )}
      </div>
      <Notice
        error={q.error || action.error || watches.error || watched?.error || ""}
        loading={q.loading}
        empty={!entries?.length}
      />
      <div className="pane-list">
        {entries?.map((row, i) => (
          <div key={i} className="pane-card">
            <div className="pane-row">
              <span
                className={
                  "pane-tag " +
                  (["conflict", "rejected"].includes(row.status) ? "text-[var(--danger)]" : "")
                }
              >
                {labels[row.status] ?? row.status}
              </span>
              <button
                className="pane-fill truncate text-left font-mono-code hover:underline"
                title={row.path}
                disabled={!folder || row.status === "removed"}
                onClick={() => folder && onOpenFile(folder, row.path)}
              >
                {row.path}
              </button>
            </div>
            <div className="pane-row mt-1 justify-between">
              {row.sessionId ? (
                <button
                  className="pane-sub truncate hover:underline"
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
              <small className="shrink-0">{new Date(row.timestamp).toLocaleString()}</small>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
