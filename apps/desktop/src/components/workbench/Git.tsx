import { useState } from "react";
import { GitBranch, GitCommitHorizontal, ArrowDown, ArrowUp, Plus, Minus, RefreshCw } from "lucide-react";
import type { GitInput, GitOperation } from "@marisa/shared";
import { invokeCmd } from "../../lib/tauri";
import { UnifiedDiffBlock } from "../UnifiedDiffBlock";
import { type Context, useAction, useQuery, Notice } from "./shared";

export function Git({ ctx }: { ctx: Context }) {
  const [id, setId] = useState(ctx.folder?.id);
  const folder = ctx.folders.find((f) => f.id === id) ?? ctx.folders[0];
  if (!folder) return <Notice empty />;
  return (
    <div className="wb-stack">
      <label className="wb-row">
        <GitBranch size={16} />
        <select
          className="wb-input pr-7 wb-fill"
          value={folder.id}
          aria-label="Git 文件夹"
          onChange={(e) => setId(e.target.value)}
        >
          {ctx.folders.map((f) => (
            <option key={f.id} value={f.id}>
              {f.alias} · {f.path}
            </option>
          ))}
        </select>
      </label>
      <Repo key={folder.id} ctx={ctx} folderId={folder.id} />
    </div>
  );
}

function Repo({ ctx, folderId }: { ctx: Context; folderId: string }) {
  const [view, show] = useState("更改");
  const [msg, setMsg] = useState("");
  const [name, setName] = useState("");
  const [remote, setRemote] = useState("origin");
  const [output, setOutput] = useState("");
  const [diff, setDiff] = useState("");
  const [pending, confirm] = useState<GitInput>();
  const action = useAction();
  const result = useQuery(async () => {
    const summary = await invokeCmd("get_git_diff_summary", { folderId });
    const info = summary.isGitRepo
      ? await invokeCmd("git_operation", { input: { folderId, action: "inspect" } })
      : {};
    return { summary, info };
  }, folderId);
  const data = result.data;
  const file = useQuery(
    () => (diff ? invokeCmd("get_git_file_diff", { folderId, path: diff }) : Promise.resolve(null)),
    diff
  );
  const run = (op: GitOperation, options: Partial<GitInput> = {}, ask = false) => {
    const input = { folderId, ...options, action: op };
    if (ask) {
      confirm(input);
      return;
    }
    void action.run(async () => {
      confirm(undefined);
      setOutput("");
      setDiff("");
      const reply = await invokeCmd("git_operation", { input });
      setOutput(reply.output || reply.path || "操作成功");
      if (op === "commit") setMsg("");
      setName("");
      await result.reload();
      await ctx.refresh();
    });
  };
  if (!data) return <Notice {...result} />;
  const { summary, info } = data;
  if (!summary.isGitRepo) return <div className="wb-empty">未检测到 Git 仓库</div>;
  const branch = summary.branch ?? "";
  const remotes = info.remotes ?? [];
  const origin = remotes.includes(remote) ? remote : remotes[0];
  return (
    <fieldset disabled={action.busy} className="wb-stack">
      <div className="wb-row flex-wrap">
        {["更改", "分支", "工作树"].map((label) => (
          <button
            key={label}
            aria-pressed={view === label}
            className={"wb-btn " + (view === label ? "primary" : "")}
            onClick={() => {
              show(label);
              confirm(undefined);
              setOutput("");
            }}
          >
            {label}
          </button>
        ))}
        <span className="wb-fill truncate">{branch || summary.headShortSha}</span>
        {origin && (
          <>
            <select
              value={origin}
              aria-label="远程仓库"
              className="wb-input pr-7"
              onChange={(e) => setRemote(e.target.value)}
            >
              {remotes.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
            <button
              disabled={!branch}
              className="wb-btn"
              onClick={() => run("pull", { remote: origin, branch }, true)}
            >
              <ArrowDown size={14} />
              拉取
            </button>
            <button
              disabled={!branch}
              className="wb-btn"
              onClick={() => run("push", { remote: origin, branch }, true)}
            >
              <ArrowUp size={14} />
              推送
            </button>
          </>
        )}
        <button
          className="wb-btn"
          title="刷新 Git"
          onClick={() => {
            setDiff("");
            void result.reload();
          }}
        >
          <RefreshCw size={15} />
        </button>
      </div>
      {pending && (
        <div className="wb-row wb-card">
          <span className="wb-fill">
            {pending.action} ·{" "}
            {[pending.remote, pending.branch, pending.newName, pending.path].filter(Boolean).join(" → ")}
          </span>
          <button className="wb-btn" onClick={() => confirm(undefined)}>
            取消
          </button>
          <button className="wb-btn primary" onClick={() => run(pending.action, pending)}>
            确认
          </button>
        </div>
      )}
      <Notice error={action.error || result.error} loading={action.busy} />
      {output && (
        <pre className="wb-card max-h-32 overflow-auto whitespace-pre-wrap text-xs">{output}</pre>
      )}
      {view === "更改" && (
        <>
          <div className="wb-row">
            <textarea
              value={msg}
              onChange={(e) => setMsg(e.target.value)}
              className="wb-input wb-fill"
              aria-label="提交信息"
              placeholder="提交信息"
            />
            <button
              className="wb-btn primary"
              disabled={!msg.trim() || !summary.files.some((f) => f.staged)}
              onClick={() => run("commit", { message: msg, branch: branch || undefined })}
            >
              <GitCommitHorizontal size={15} />
              提交暂存
            </button>
          </div>
          {summary.files.length === 0 && <div className="wb-empty">工作区干净</div>}
          {summary.files.map((f) => (
            <div key={f.path}>
              <div className="wb-row wb-card">
                <button
                  className="wb-fill truncate text-left font-mono-code"
                  title={f.path}
                  onClick={() => setDiff(diff === f.path ? "" : f.path)}
                >
                  {f.path}
                </button>
                <span className="text-[var(--success-text)]">+{f.additions}</span>
                <span className="text-[var(--danger)]">−{f.deletions}</span>
                {f.staged && (
                  <button className="wb-btn" onClick={() => run("unstage", { path: f.path })}>
                    <Minus size={14} />
                    取消暂存
                  </button>
                )}
                {f.unstaged && (
                  <button className="wb-btn" onClick={() => run("stage", { path: f.path })}>
                    <Plus size={14} />
                    暂存
                  </button>
                )}
              </div>
              {diff === f.path && (
                <>
                  <Notice {...file} />
                  {file.data && <UnifiedDiffBlock diff={file.data.diff} compact />}
                </>
              )}
            </div>
          ))}
        </>
      )}
      {view !== "更改" && (
        <div className="wb-row">
          <input
            className="wb-input wb-fill"
            placeholder="新分支名"
            aria-label="新分支名"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button
            className="wb-btn primary"
            disabled={!name.trim()}
            onClick={() => run(view === "分支" ? "createBranch" : "addWorktree", { branch: name })}
          >
            {view === "分支" ? "创建并切换" : "新建工作树"}
          </button>
          {view === "工作树" && (
            <button className="wb-btn" onClick={() => run("pruneWorktrees", {}, true)}>
              清理失效记录
            </button>
          )}
        </div>
      )}
      {view === "分支" &&
        info.branches?.map((b) => (
          <div key={b} className="wb-row wb-card flex-wrap">
            <span className="wb-fill">{b}</span>
            {branch === b ? (
              <span className="wb-tag">当前</span>
            ) : (
              <button className="wb-btn" onClick={() => run("switch", { branch: b }, true)}>
                切换
              </button>
            )}
            <button
              className="wb-btn"
              disabled={!name.trim() || name === b}
              onClick={() => run("renameBranch", { branch: b, newName: name }, true)}
            >
              重命名
            </button>
            {branch !== b && (
              <button className="wb-btn danger" onClick={() => run("deleteBranch", { branch: b }, true)}>
                删除
              </button>
            )}
          </div>
        ))}
      {view === "工作树" &&
        info.worktrees?.map((t) => (
          <div key={t.path} className="wb-row wb-card flex-wrap">
            <div className="wb-fill">
              <div className="font-medium">
                {t.branch ?? "HEAD"} {t.current && " · 当前"} {t.locked && " · 已锁定"}
              </div>
              <small>{t.path}</small>
            </div>
            {!t.prunable && !ctx.folders.some((f) => f.path === t.path) && (
              <button className="wb-btn" onClick={() => run("attachWorktree", { path: t.path })}>
                加入项目
              </button>
            )}
            {!t.main && (
              <button
                className="wb-btn"
                onClick={() => run(t.locked ? "unlockWorktree" : "lockWorktree", { path: t.path })}
              >
                {t.locked ? "解锁" : "锁定"}
              </button>
            )}
            {!t.current && !t.main && !t.locked && (
              <button
                className="wb-btn danger"
                onClick={() => run("removeWorktree", { path: t.path }, true)}
              >
                移除
              </button>
            )}
          </div>
        ))}
    </fieldset>
  );
}
