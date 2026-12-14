import { useEffect, useState } from "react";
import { CircleStop, Play, Terminal } from "lucide-react";
import type { JobInput, JobRecord, WakeSettings } from "@marisa/shared";
import { invokeCmd } from "../../lib/tauri";
import { type Context, useAction, useQuery, Notice } from "./shared";

const status = {
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  stopped: "已停止",
  timed_out: "已超时",
};
const request = (input: JobInput) => invokeCmd("background_jobs", { input });
function Rules({ value, set }: { value: WakeSettings; set: (v: WakeSettings) => void }) {
  return (
    <div className="pane-row flex-wrap">
      <input
        className="pane-input w-full"
        aria-label="唤醒条件"
        placeholder={value.wakeRegex ? "正则表达式" : "唤醒关键词"}
        value={value.wakePattern ?? ""}
        onChange={(e) => set({ ...value, wakePattern: e.target.value })}
      />
      <label className="pane-row">
        <input
          type="checkbox"
          checked={!!value.wakeRegex}
          onChange={(e) => set({ ...value, wakeRegex: e.target.checked })}
        />
        正则
      </label>
      <label className="pane-row">
        <input
          type="checkbox"
          checked={value.wakeOnExit ?? true}
          onChange={(e) => set({ ...value, wakeOnExit: e.target.checked })}
        />
        退出时唤醒
      </label>
    </div>
  );
}
function Job({ job, ctx, reload }: { job: JobRecord; ctx: Context; reload: () => Promise<void> }) {
  const { projectId, id } = job;
  const [settings, set] = useState<WakeSettings>({
    wakePattern: job.wakePattern,
    wakeRegex: job.wakeRegex,
    wakeOnExit: job.wakeOnExit,
  });
  const a = useAction();
  const running = job.state === "running";
  const result = useQuery(
    () => request({ projectId, id, action: "read" }) as Promise<JobRecord>,
    id + job.state,
    0,
    running ? 900 : 0
  );
  const [saved, setSaved] = useState(false);
  return (
    <div className="pane-stack min-h-0">
      <div className="pane-row">
        <span className="pane-tag">{status[job.state]}</span>
        {job.matched && <span className="pane-tag">已匹配</span>}
        <button
          className="pane-sub truncate hover:underline"
          onClick={() => ctx.openSession(projectId, job.sessionId)}
        >
          {ctx.sessions.find((s) => s.id === job.sessionId)?.title ?? job.sessionId}
        </button>
        <span className="pane-fill" />
        {running && (
          <button
            className="pane-btn danger"
            disabled={a.busy}
            onClick={() =>
              a.run(async () => {
                await request({ projectId, id, action: "stop" });
                await reload();
              })
            }
          >
            <CircleStop size={14} />
            停止
          </button>
        )}
      </div>
      <div className="font-mono-code break-all">{job.label}</div>
      {running && (
        <>
          <Rules
            value={settings}
            set={(v) => {
              set(v);
              setSaved(false);
            }}
          />
          <div>
            <button
              className="pane-btn"
              disabled={a.busy}
              onClick={() =>
                a.run(async () => {
                  await request({ projectId, id, action: "watch", ...settings });
                  await reload();
                  setSaved(true);
                })
              }
            >
              {saved ? "已应用" : "应用唤醒条件"}
            </button>
          </div>
        </>
      )}
      <Notice error={a.error || result.error} />
      <div className="pane-row">
        <small>输出</small>
        {result.data?.truncated && <small>最近 64 KiB</small>}
      </div>
      <pre className="pane-fill pane-card overflow-auto whitespace-pre-wrap break-all font-mono-code text-xs select-text">
        {result.data?.output}
      </pre>
    </div>
  );
}
export function Background({ ctx, initial }: { ctx: Context; initial?: string }) {
  const projectId = ctx.project!.id;
  const sessions = ctx.sessions.filter(
    (s) => s.sessionKind !== "side_chat" && s.status !== "closed" && !s.archivedAt
  );
  const [folderId, folder] = useState(ctx.folder?.id ?? ctx.folders[0]?.id ?? "");
  const [sessionId, session] = useState(
    sessions.find((s) => s.id === ctx.session?.id)?.id ?? sessions[0]?.id ?? ""
  );
  const [cmd, change] = useState("");
  const [timeoutSec, setTimeoutSec] = useState(86400);
  const [wake, set] = useState<WakeSettings>({});
  const [selected, select] = useState<string | undefined>(initial);
  useEffect(() => select(initial), [initial]);
  const q = useQuery(
    () => request({ action: "list", projectId }) as Promise<JobRecord[]>,
    projectId,
    0,
    1500
  );
  const a = useAction();
  const chosen = q.data?.find((j) => j.id === selected);
  return (
    <div className="pane-split h-full">
      <div className="pane-stack min-h-0">
        <button className="pane-btn" onClick={() => select(undefined)}>
          <Terminal size={14} />
          新建进程
        </button>
        <div className="pane-list overflow-auto">
          <Notice {...q} empty={!q.data?.length} />
          {q.data?.map((j) => (
            <button
              key={j.id}
              className="pane-card"
              aria-pressed={j.id === selected}
              onClick={() => select(j.id)}
            >
              <div className="truncate">{j.label}</div>
              <div className="pane-row">
                <small className="pane-fill truncate">{j.tool}</small>
                <span className="pane-tag">{status[j.state]}</span>
              </div>
              <small>{new Date(j.startedAt).toLocaleString()}</small>
            </button>
          ))}
        </div>
      </div>
      {chosen ? (
        <Job job={chosen} key={chosen.id} ctx={ctx} reload={q.reload} />
      ) : (
        <form
          className="pane-stack"
          onSubmit={(e) => {
            e.preventDefault();
            void a.run(async () => {
              const result = await request({
                projectId,
                sessionId,
                folderId,
                action: "start",
                command: cmd,
                timeoutSec,
                ...wake,
              });
              if (!Array.isArray(result)) {
                await q.reload();
                select(result.id);
                change("");
              }
            });
          }}
        >
          {selected && !q.loading && !chosen && <div className="pane-sub">任务记录已过期</div>}
          <select
            className="pane-input pr-7"
            aria-label="所属会话"
            value={sessionId}
            onChange={(e) => session(e.target.value)}
          >
            {!sessions.length && <option value="">暂无会话</option>}
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
          <select
            className="pane-input pr-7"
            aria-label="工作目录"
            value={folderId}
            onChange={(e) => folder(e.target.value)}
          >
            {!ctx.folders.length && <option value="">暂无目录</option>}
            {ctx.folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.alias} · {f.path}
              </option>
            ))}
          </select>
          <textarea
            className="pane-input font-mono-code"
            rows={5}
            value={cmd}
            aria-label="后台命令"
            placeholder="Bash"
            onChange={(e) => change(e.target.value)}
          />
          <Rules value={wake} set={set} />
          <div className="pane-row flex-wrap">
            <label className="pane-row">
              超时秒数
              <input
                required
                type="number"
                min={1}
                max={604800}
                className="pane-input w-28"
                value={timeoutSec || ""}
                onChange={(e) => setTimeoutSec(Number(e.target.value))}
              />
            </label>
            <span className="pane-fill" />
            <button
              type="submit"
              className="pane-btn primary"
              disabled={a.busy || !sessionId || !folderId || !cmd.trim()}
            >
              <Play size={13} />
              后台运行
            </button>
          </div>
          <Notice error={a.error} />
        </form>
      )}
    </div>
  );
}
