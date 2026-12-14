import { useState } from "react";
import { CalendarClock, Plus, RefreshCw } from "lucide-react";
import { invokeCmd } from "../../lib/tauri";
import { type Context, useQuery, useAction, Notice } from "./shared";

const status = { pending: "待执行", paused: "已暂停", delivered: "已投递", cancelled: "已取消" };

export function Schedules({ ctx }: { ctx: Context }) {
  const projectId = ctx.project!.id;
  const sessions = ctx.sessions.filter(
    (s) => !s.archivedAt && s.sessionKind !== "side_chat" && s.status !== "closed"
  );
  const [sid, select] = useState(ctx.session?.id ?? "");
  const sessionId = sessions.find((s) => s.id === sid)?.id ?? sessions[0]?.id ?? "";
  const [mode, setMode] = useState("once");
  const [message, setMessage] = useState("");
  const [time, setTime] = useState("");
  const [minutes, setMinutes] = useState(60);
  const [cron, setCron] = useState("0 9 * * 1-5");
  const [history, setHistory] = useState(false);
  const result = useQuery(
    () => invokeCmd("manage_schedules", { input: { projectId, action: "list" } }),
    projectId,
    0,
    5000
  );
  const action = useAction();
  const tasks =
    result.data?.filter((t) => history || t.status === "pending" || t.status === "paused") ?? [];
  return (
    <div className="pane-stack">
      <form
        className="pane-stack pane-card"
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(async () => {
            const schedule =
              mode === "cron"
                ? { cron }
                : mode === "interval"
                  ? { delaySeconds: minutes * 60, intervalSeconds: minutes * 60 }
                  : { runAt: new Date(time).toISOString() };
            await invokeCmd("manage_schedules", {
              input: { action: "create", sessionId, message, ...schedule },
            });
            setMessage("");
            setHistory(false);
            await result.reload();
          });
        }}
      >
        <div className="pane-row flex-wrap">
          <CalendarClock size={16} />
          <select
            className="pane-input pr-7 pane-fill min-w-24"
            aria-label="目标会话"
            required
            value={sessionId}
            onChange={(e) => select(e.target.value)}
          >
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
          <select
            className="pane-input pr-7"
            aria-label="重复方式"
            value={mode}
            onChange={(e) => setMode(e.target.value)}
          >
            <option value="once">单次</option>
            <option value="interval">固定间隔</option>
            <option value="cron">Cron</option>
          </select>
        </div>
        <div className="pane-row">
          {mode === "once" ? (
            <input
              type="datetime-local"
              required
              aria-label="执行时间"
              className="pane-input pane-fill"
              value={time}
              onChange={(e) => setTime(e.target.value)}
            />
          ) : mode === "cron" ? (
            <input
              className="pane-input pane-fill font-mono-code"
              required
              aria-label="Cron 表达式"
              value={cron}
              onChange={(e) => setCron(e.target.value)}
            />
          ) : (
            <label className="pane-row">
              每
              <input
                className="pane-input w-24"
                type="number"
                required
                min={1}
                max={525600}
                value={minutes}
                onChange={(e) => setMinutes(Number(e.target.value))}
              />
              分钟
            </label>
          )}
        </div>
        <div className="pane-row">
          <textarea
            rows={2}
            className="pane-fill pane-input"
            placeholder="唤醒消息"
            aria-label="唤醒消息"
            maxLength={16000}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
          <button className="pane-btn primary" disabled={!message.trim() || !sessionId || action.busy}>
            <Plus size={14} />
            创建
          </button>
        </div>
      </form>
      <div className="pane-row">
        <b className="pane-fill">定时任务 · {tasks.length}</b>
        <label className="pane-row">
          <input type="checkbox" checked={history} onChange={(e) => setHistory(e.target.checked)} />
          显示历史
        </label>
        <button className="pane-btn" onClick={result.reload} title="刷新">
          <RefreshCw size={14} />
        </button>
      </div>
      <Notice error={action.error || result.error} loading={result.loading} empty={!tasks.length} />
      {tasks.map((t) => (
        <div className="pane-card" key={t.id}>
          <div className="pane-row flex-wrap">
            <span className="pane-tag">{status[t.status]}</span>
            <button
              className="pane-fill truncate text-left hover:underline"
              onClick={() => ctx.openSession(projectId, t.sessionId)}
            >
              {ctx.sessions.find((s) => s.id === t.sessionId)?.title ?? t.sessionId}
            </button>
            <small>
              {t.cron || (t.intervalSeconds ? "每 " + t.intervalSeconds / 60 + " 分钟" : "单次")}
            </small>
            {(t.cron || t.intervalSeconds) && (t.status === "pending" || t.status === "paused") && (
              <button
                disabled={action.busy}
                className="pane-btn"
                onClick={() =>
                  action.run(async () => {
                    await invokeCmd("manage_schedules", {
                      input: {
                        action: t.status === "pending" ? "pause" : "resume",
                        sessionId: t.sessionId,
                        taskId: t.id,
                      },
                    });
                    await result.reload();
                  })
                }
              >
                {t.status === "pending" ? "暂停" : "恢复"}
              </button>
            )}
            {(t.status === "pending" || t.status === "paused") && (
              <button
                disabled={action.busy}
                className="pane-btn"
                onClick={() =>
                  action.run(async () => {
                    await invokeCmd("manage_schedules", {
                      input: { action: "cancel", sessionId: t.sessionId, taskId: t.id },
                    });
                    await result.reload();
                  })
                }
              >
                取消任务
              </button>
            )}
          </div>
          <p className="my-2 whitespace-pre-wrap">{t.message}</p>
          <small>
            {t.status === "pending" && "下次 "}
            {new Date(t.runAt).toLocaleString()}
            {t.deliveredAt && " · 已投递 " + new Date(t.deliveredAt).toLocaleString()}
          </small>
        </div>
      ))}
    </div>
  );
}
