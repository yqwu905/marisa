import type { ScheduledTaskRecord } from "@marisa/shared";

// The host accepts both 0 and 7 for Sunday. Keep Monday first in the editor.
export const weekdays = ["一", "二", "三", "四", "五", "六", "日"];

export function weeklyCron(time: string, days: number[]) {
  const [hour, minute] = time.split(":").map(Number);
  const selected = [...days].sort((a, b) => a - b).join(",");
  if (!selected) throw new Error("请选择执行日");
  const field = selected === "1,2,3,4,5,6,7" ? "*" : selected === "1,2,3,4,5" ? "1-5" : selected;
  return `${minute} ${hour} * * ${field}`;
}

function cronLabel(cron: string) {
  // Describe only fixed times we can represent exactly. Keep advanced expressions intact.
  const match = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-7](?:,[0-7])*)$/.exec(cron);
  if (!match) return cron;
  const [, minute, hour, field] = match;
  const time = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
  if (field === "*") return `每天 ${time}`;
  if (field === "1-5") return `工作日 ${time}`;
  const days = field.split(",").map((day) => weekdays[(Number(day) || 7) - 1]);
  return `每周${days.join("、")} ${time}`;
}

export function scheduleLabel(task: Pick<ScheduledTaskRecord, "cron" | "intervalSeconds">) {
  if (task.cron) return cronLabel(task.cron);
  const seconds = task.intervalSeconds;
  if (!seconds) return "单次";
  if (seconds === 86400) return "每天";
  if (seconds === 3600) return "每小时";
  if (seconds === 60) return "每分钟";
  if (seconds % 86400 === 0) return `每 ${seconds / 86400} 天`;
  if (seconds % 3600 === 0) return `每 ${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `每 ${seconds / 60} 分钟`;
  return `每 ${seconds} 秒`;
}

export function nextHour(now: Date) {
  const date = new Date(now);
  date.setHours(date.getHours() + 1, 0, 0, 0);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

export function shortTime(iso: string, now: number) {
  const at = new Date(iso);
  return at.toLocaleString("zh-CN", {
    year: at.getFullYear() === new Date(now).getFullYear() ? undefined : "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function nextRunLabel(runAt: string, now: number) {
  const minutes = Math.ceil((Date.parse(runAt) - now) / 60000);
  if (minutes <= 0) return "待投递";
  if (minutes < 90 && minutes !== 60) return `${minutes} 分钟后`;
  if (minutes < 1440) return `${minutes % 60 ? "约 " : ""}${Math.round(minutes / 60)} 小时后`;
  return shortTime(runAt, now);
}
