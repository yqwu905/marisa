import { useLayoutEffect, useRef, useState } from "react";
import { CalendarClock, X } from "lucide-react";
import { acquireNotificationModalBlock } from "../../lib/notifications";
import { nextHour, weekdays, weeklyCron } from "../../lib/schedules";
import { invokeCmd } from "../../lib/tauri";
import { type Context, Notice, useAction } from "./shared";

const modes = [
  ["once", "单次"],
  ["weekly", "按周"],
  ["interval", "固定间隔"],
  ["cron", "Cron"],
] as const;
const maxDelaySeconds = 365 * 24 * 60 * 60;

export interface ScheduleDraft {
  message?: string;
  mode?: (typeof modes)[number][0];
  days?: number[];
  time?: string;
}

export function ScheduleEditor({
  ctx,
  initial,
  onClose,
  onCreated,
}: {
  ctx: Context;
  initial: ScheduleDraft;
  onClose: () => void;
  onCreated: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const messageInput = useRef<HTMLTextAreaElement>(null);
  const sessions = ctx.sessions.filter((s) => !s.archivedAt && s.status !== "closed");
  const [target, setTarget] = useState(() =>
    sessions.find((s) => s.id === ctx.session?.id)?.id ?? sessions[0]?.id ?? ""
  );
  const sessionId = sessions.find((s) => s.id === target)?.id;
  const [message, setMessage] = useState(initial.message ?? "");
  const [mode, setMode] = useState(initial.mode ?? "once");
  const [runAt, setRunAt] = useState(() => nextHour(new Date()));
  const [days, setDays] = useState(initial.days ?? [1, 2, 3, 4, 5]);
  const [time, setTime] = useState(initial.time ?? "09:00");
  const [amount, setAmount] = useState("1");
  const [unit, setUnit] = useState(3600);
  const [cron, setCron] = useState("0 9 * * 1-5");
  const action = useAction();

  useLayoutEffect(() => {
    const element = dialog.current!;
    const release = acquireNotificationModalBlock();
    element.showModal();
    messageInput.current?.focus();
    return () => {
      element.close();
      release();
    };
  }, []);

  function schedule() {
    if (mode === "weekly") return { cron: weeklyCron(time, days) };
    if (mode === "cron") {
      if (cron.trim().split(/\s+/).length !== 5) throw new Error("Cron 表达式需包含 5 个字段");
      return { cron: cron.trim() };
    }
    if (mode === "interval") {
      const seconds = Number(amount) * unit;
      return { delaySeconds: seconds, intervalSeconds: seconds };
    }
    const date = new Date(runAt);
    const delay = date.getTime() - Date.now();
    if (!(delay > 0)) throw new Error("执行时间须晚于当前时间");
    if (delay > maxDelaySeconds * 1000) throw new Error("执行时间须在 365 天内");
    return { runAt: date.toISOString() };
  }

  return (
    <dialog
      ref={dialog}
      aria-label="新建定时任务"
      className="m-auto w-[min(460px,94vw)] max-w-none rounded-[14px] border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--fg)] shadow-[var(--shadow-popover)] backdrop:bg-black/40"
      onCancel={(e) => {
        e.preventDefault();
        if (!action.busy) onClose();
      }}
    >
      <form
        onChange={() => action.setError("")}
        onSubmit={(e) => {
          e.preventDefault();
          if (!sessionId || !message.trim()) return;
          void action.run(async () => {
            await invokeCmd("manage_schedules", {
              input: { action: "create", sessionId, message: message.trim(), ...schedule() },
            });
            onCreated();
          });
        }}
      >
        <fieldset
          className="flex flex-col gap-5 p-6 [@media(max-height:540px)]:gap-3 [@media(max-height:540px)]:p-4"
          disabled={action.busy}
        >
          <div className="flex items-center gap-2.5">
            <CalendarClock size={17} className="text-[var(--fg-2)]" />
            <h2 className="flex-1 text-[15px] font-semibold">新建定时任务</h2>
            <button type="button" aria-label="关闭" onClick={onClose} className="orca-icon-btn size-8">
              <X size={16} />
            </button>
          </div>
          <label className="flex flex-col gap-2">
            目标会话
            <select
              required
              aria-label="目标会话"
              className="orca-input h-10 truncate pl-3 pr-8"
              value={sessionId ?? ""}
              onChange={(e) => setTarget(e.target.value)}
            >
              {!sessionId && <option value="">{sessions.length ? "选择会话" : "暂无可用会话"}</option>}
              {sessions.map((s) => <option key={s.id} value={s.id}>{s.title || s.id}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-2">
            唤醒消息
            <textarea
              ref={messageInput}
              required
              aria-label="唤醒消息"
              rows={4}
              maxLength={16000}
              className="orca-input min-h-20 resize-y px-3 py-2.5 [@media(max-height:540px)]:h-20"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
            />
          </label>
          <div className="flex flex-col gap-3">
            <span>执行计划</span>
            <div className="panel-switch flex" role="group" aria-label="重复方式">
              {modes.map(([value, label]) => (
                <button
                  type="button"
                  key={value}
                  aria-pressed={mode === value}
                  onClick={() => {
                    action.setError("");
                    setMode(value);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            {mode === "once" && (
              <input
                type="datetime-local"
                required
                className="orca-input h-10 w-full min-w-0 px-3"
                aria-label="执行时间"
                value={runAt}
                onChange={(e) => setRunAt(e.target.value)}
              />
            )}
            {mode === "weekly" && (
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <label className="flex items-center gap-2 text-[var(--fg-2)]">
                  主机时间
                  <input
                    type="time"
                    required
                    className="orca-input h-10 px-2"
                    value={time}
                    onChange={(e) => setTime(e.target.value)}
                  />
                </label>
                <div className="flex gap-1" role="group" aria-label="执行日">
                  {weekdays.map((label, i) => {
                    const day = i + 1;
                    const selected = days.includes(day);
                    return (
                      <button
                        type="button"
                        key={day}
                        className="size-9 rounded-md border border-[var(--border-strong)] text-[12px] text-[var(--fg-2)] hover:bg-[var(--surface-hover)] aria-pressed:border-transparent aria-pressed:bg-[var(--primary)] aria-pressed:text-[var(--primary-fg)]"
                        aria-label={`周${label}`}
                        aria-pressed={selected}
                        onClick={() => {
                          if (selected && days.length === 1) return;
                          setDays(selected ? days.filter((d) => d !== day) : [...days, day]);
                        }}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {mode === "interval" && (
              <div className="flex items-center gap-2">
                每
                <input
                  className="orca-input h-10 min-w-0 flex-1 px-3"
                  aria-label="间隔数值"
                  type="number"
                  required
                  min={1}
                  max={maxDelaySeconds / unit}
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
                <select
                  className="orca-input h-10 pl-3 pr-8"
                  aria-label="间隔单位"
                  value={unit}
                  onChange={(e) => setUnit(Number(e.target.value))}
                >
                  <option value={60}>分钟</option>
                  <option value={3600}>小时</option>
                  <option value={86400}>天</option>
                </select>
              </div>
            )}
            {mode === "cron" && (
              <input
                className="orca-input font-mono-code h-10 min-w-0 px-3"
                required
                aria-label="Cron 表达式"
                maxLength={128}
                value={cron}
                onChange={(e) => setCron(e.target.value)}
              />
            )}
          </div>
          <Notice error={action.error.replace(/^Error: /, "")} />
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" className="orca-btn-ghost h-10 px-4" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="orca-btn-primary h-10 px-5" disabled={!sessionId || !message.trim()}>
              {action.busy ? "创建中…" : "创建"}
            </button>
          </div>
        </fieldset>
      </form>
    </dialog>
  );
}
