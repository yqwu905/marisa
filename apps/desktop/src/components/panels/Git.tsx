import { useEffect, useState, useRef, type ReactNode } from "react";
import { GitCommitHorizontal, ArrowDown, ArrowUp } from "lucide-react";
import type { GitInput, GitOperation, GitDiffSummary } from "@marisa/shared";
import { invokeCmd } from "../../lib/tauri";
import { type Context, useAction, useQuery, Notice } from "./shared";

export function GitControls({
  ctx,
  folderId,
  visible,
  summary,
  refreshEpoch,
  refresh,
  children,
}: {
  ctx: Context;
  folderId: string;
  visible: boolean;
  summary: GitDiffSummary | null;
  refreshEpoch: number;
  refresh: () => void;
  children: (setStaged: (path: string, staged: boolean) => void, busy: boolean) => ReactNode;
}) {
  const [view, show] = useState("更改");
  const [msg, setMsg] = useState("");
  const [name, setName] = useState("");
  const [remote, setRemote] = useState("origin");
  const [output, setOutput] = useState("");
  const [pending, confirm] = useState<GitInput>();
  const action = useAction();
  const inspect = visible && summary?.isGitRepo;
  const result = useQuery(
    () =>
      inspect
        ? invokeCmd("git_operation", { input: { folderId, action: "inspect" } })
        : Promise.resolve(null),
    inspect ? folderId + ":" + refreshEpoch : ""
  );
  const currentRefresh = useRef<(() => void) | null>(null);
  useEffect(() => {
    currentRefresh.current = refresh;
    return () => {
      currentRefresh.current = null;
    };
  }, [refresh]);
  const run = (op: GitOperation, options: Partial<GitInput> = {}, ask = false) => {
    const input = { folderId, ...options, action: op };
    if (ask) {
      confirm(input);
      return;
    }
    void action.run(async () => {
      confirm(undefined);
      setOutput("");
      const reply = await invokeCmd("git_operation", { input });
      if (op !== "stage" && op !== "unstage") setOutput(reply.output || reply.path || "操作成功");
      if (op === "commit") setMsg("");
      setName("");
      currentRefresh.current?.();
      if (!["stage", "unstage", "push"].includes(op)) await ctx.refresh();
    });
  };
  const changes = children((path, staged) => run(staged ? "stage" : "unstage", { path }), action.busy);
  if (!summary?.isGitRepo) return changes;
  const info = result.data ?? {};
  const branch = summary.branch ?? "";
  const remotes = info.remotes ?? [];
  const origin = remotes.includes(remote) ? remote : remotes[0];
  return (
    <div className="pane flex h-full min-h-0 flex-col">
      <fieldset disabled={action.busy} className="pane-stack git-actions shrink-0 overflow-y-auto p-2.5">
        <div className="panel-switch flex" role="group" aria-label="Git 视图">
          {["更改", "分支", "工作树"].map((label) => (
            <button
              key={label}
              aria-pressed={view === label}
              onClick={() => {
                show(label);
                confirm(undefined);
                setOutput("");
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="pane-row">
          <span className="pane-fill truncate font-mono-code" title={branch}>
            {branch || summary.headShortSha}
          </span>
          {origin && (
            <>
              <select
                value={origin}
                aria-label="远程仓库"
                className="pane-input pr-7 max-w-28"
                onChange={(e) => setRemote(e.target.value)}
              >
                {remotes.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
              <button
                disabled={!branch}
                className="pane-btn"
                onClick={() => run("pull", { remote: origin, branch }, true)}
              >
                <ArrowDown size={14} />
                拉取
              </button>
              <button
                disabled={!branch}
                className="pane-btn"
                onClick={() => run("push", { remote: origin, branch }, true)}
              >
                <ArrowUp size={14} />
                推送
              </button>
            </>
          )}
        </div>
        {pending && (
          <div className="pane-row pane-card">
            <span className="pane-fill">
              {(
                {
                  push: "推送",
                  pull: "拉取",
                  switch: "切换",
                  renameBranch: "重命名",
                  deleteBranch: "删除分支",
                  removeWorktree: "移除工作树",
                  pruneWorktrees: "清理失效记录",
                } as Record<string, string>
              )[pending.action] ?? pending.action}{" "}
              {[pending.remote, pending.branch, pending.newName, pending.path]
                .filter(Boolean)
                .join(" → ")}
            </span>
            <button className="pane-btn" onClick={() => confirm(undefined)}>
              取消
            </button>
            <button className="pane-btn primary" onClick={() => run(pending.action, pending)}>
              确认
            </button>
          </div>
        )}
        <Notice error={action.error || result.error} loading={action.busy} />
        {output && (
          <pre className="pane-card max-h-32 overflow-auto whitespace-pre-wrap text-xs">{output}</pre>
        )}
        {view === "更改" && (
          <>
            <div className="pane-row">
              <textarea
                value={msg}
                onChange={(e) => setMsg(e.target.value)}
                className="pane-input pane-fill"
                aria-label="提交信息"
                placeholder="提交信息"
              />
              <button
                className="pane-btn primary"
                disabled={!msg.trim() || !summary.files.some((f) => f.staged)}
                onClick={() => run("commit", { message: msg, branch: branch || undefined })}
              >
                <GitCommitHorizontal size={15} />
                提交暂存
              </button>
            </div>
          </>
        )}
        {view !== "更改" && (
          <div className="pane-row flex-wrap">
            <input
              className="pane-input pane-fill"
              style={{ flexBasis: 100 }}
              placeholder="新分支名"
              aria-label="新分支名"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <button
              className="pane-btn primary"
              disabled={!name.trim()}
              onClick={() => run(view === "分支" ? "createBranch" : "addWorktree", { branch: name })}
            >
              {view === "分支" ? "创建并切换" : "新建工作树"}
            </button>
            {view === "工作树" && (
              <button className="pane-btn" onClick={() => run("pruneWorktrees", {}, true)}>
                清理失效记录
              </button>
            )}
          </div>
        )}
      </fieldset>
      <div className={view === "更改" ? "min-h-0 flex-1" : "hidden"}>{changes}</div>
      {view !== "更改" && (
        <fieldset disabled={action.busy} className="pane-stack min-h-0 overflow-y-auto px-2.5 pb-2.5">
          <Notice loading={result.loading} />
          {view === "分支" &&
            info.branches?.map((b) => (
              <div key={b} className="pane-row pane-card flex-wrap">
                <span className="pane-fill">{b}</span>
                {branch === b ? (
                  <span className="pane-tag">当前</span>
                ) : (
                  <button className="pane-btn" onClick={() => run("switch", { branch: b }, true)}>
                    切换
                  </button>
                )}
                <button
                  className="pane-btn"
                  disabled={!name.trim() || name === b}
                  onClick={() => run("renameBranch", { branch: b, newName: name }, true)}
                >
                  重命名
                </button>
                {branch !== b && (
                  <button
                    className="pane-btn danger"
                    onClick={() => run("deleteBranch", { branch: b }, true)}
                  >
                    删除
                  </button>
                )}
              </div>
            ))}
          {view === "工作树" &&
            info.worktrees?.map((t) => (
              <div key={t.path} className="pane-row pane-card flex-wrap">
                <div className="w-full">
                  <div className="font-medium">
                    {t.branch ?? "HEAD"} {t.current && " · 当前"} {t.locked && " · 已锁定"}
                  </div>
                  <small>{t.path}</small>
                </div>
                {!t.prunable && !ctx.folders.some((f) => f.path === t.path) && (
                  <button className="pane-btn" onClick={() => run("attachWorktree", { path: t.path })}>
                    加入项目
                  </button>
                )}
                {!t.main && (
                  <button
                    className="pane-btn"
                    onClick={() => run(t.locked ? "unlockWorktree" : "lockWorktree", { path: t.path })}
                  >
                    {t.locked ? "解锁" : "锁定"}
                  </button>
                )}
                {!t.current && !t.main && !t.locked && (
                  <button
                    className="pane-btn danger"
                    onClick={() => run("removeWorktree", { path: t.path }, true)}
                  >
                    移除
                  </button>
                )}
              </div>
            ))}
        </fieldset>
      )}
    </div>
  );
}
