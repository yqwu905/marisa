import type { GlobalTokenStatsQuery, TokenStatsTimeGranularity } from "@marisa/shared";

export type TimeRangePreset = "today" | "7d" | "30d" | "month" | "all" | "custom";

export function formatTokenCount(count: number | null | undefined): string {
  if (count == null || !Number.isFinite(count)) return "0";
  const abs = Math.abs(count);
  if (abs >= 1_000_000_000) {
    return `${(count / 1_000_000_000).toFixed(abs >= 10_000_000_000 ? 1 : 2)}B`;
  }
  if (abs >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(abs >= 10_000_000 ? 1 : 2)}M`;
  }
  if (abs >= 1_000) {
    return `${(count / 1_000).toFixed(abs >= 100_000 ? 0 : 1)}K`;
  }
  return Math.round(count).toString();
}

export function formatTokenExact(count: number | null | undefined): string {
  if (count == null || !Number.isFinite(count)) return "0";
  return Math.round(count).toLocaleString("en-US");
}

export function formatTokenSpeed(
  tokensPerSec: number | null | undefined,
  estimated = false
): string {
  if (tokensPerSec == null || !Number.isFinite(tokensPerSec) || tokensPerSec <= 0) {
    return "--";
  }
  const formatted =
    tokensPerSec >= 100 ? tokensPerSec.toFixed(0) : tokensPerSec.toFixed(1);
  return `${estimated ? "~" : ""}${formatted} tok/s`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "--";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec >= 10 ? 1 : 2)}s`;
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return `${mins}m ${remSec}s`;
}

export function formatCostUsd(cost: number | null | undefined): string {
  if (cost == null || !Number.isFinite(cost) || cost <= 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  if (cost < 1) return `$${cost.toFixed(3)}`;
  return `$${cost.toFixed(2)}`;
}

export function estimateTokensFromText(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.round(cjk * 0.75 + other / 4));
}

export function getLocalUtcOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

export function getLocalTimeZone(): string | null {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz && tz.trim().length > 0 ? tz : null;
  } catch {
    return null;
  }
}

export function toLocalDateInputValue(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function localDateStartIso(dateStr: string): string | null {
  if (!dateStr) return null;
  const parts = dateStr.split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  const d = new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function localDateEndIso(dateStr: string): string | null {
  if (!dateStr) return null;
  const parts = dateStr.split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  const d = new Date(parts[0], parts[1] - 1, parts[2], 23, 59, 59, 999);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function computePresetDateRange(
  preset: Exclude<TimeRangePreset, "custom">
): { fromDate: string; toDate: string } {
  const now = new Date();
  const todayStr = toLocalDateInputValue(now);
  switch (preset) {
    case "today":
      return { fromDate: todayStr, toDate: todayStr };
    case "7d": {
      const start = new Date(now);
      start.setDate(start.getDate() - 6);
      return { fromDate: toLocalDateInputValue(start), toDate: todayStr };
    }
    case "30d": {
      const start = new Date(now);
      start.setDate(start.getDate() - 29);
      return { fromDate: toLocalDateInputValue(start), toDate: todayStr };
    }
    case "month": {
      const start = new Date(now.getFullYear(), now.getMonth(), 1);
      return { fromDate: toLocalDateInputValue(start), toDate: todayStr };
    }
    case "all":
      return { fromDate: "", toDate: "" };
  }
}

export function buildGlobalStatsQuery(params: {
  preset: TimeRangePreset;
  fromDate: string;
  toDate: string;
  projectId: string;
  model: string;
  folderId: string;
  folderPath: string;
  granularity: TokenStatsTimeGranularity | "auto";
}): GlobalTokenStatsQuery {
  const from =
    params.preset === "all" ? null : localDateStartIso(params.fromDate);
  const to = params.preset === "all" ? null : localDateEndIso(params.toDate);
  return {
    projectId: params.projectId || null,
    model: params.model || null,
    folderId: params.folderId || null,
    folderPath: params.folderPath.trim() || null,
    from,
    to,
    granularity: params.granularity === "auto" ? null : params.granularity,
    timeZone: getLocalTimeZone(),
    utcOffsetMinutes: getLocalUtcOffsetMinutes(),
  };
}

const RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?([Zz]|([+-])(\d{2}):(\d{2}))$/;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Strict RFC 3339 parser matching Rust chrono::DateTime::parse_from_rfc3339:
 * requires full date + time + timezone offset and rejects invalid calendar dates (e.g. Feb 30).
 */
export function parseStrictRfc3339Ms(value: string, fieldName: string): number {
  const match = RFC3339_RE.exec(value);
  if (!match) {
    throw new Error(
      `Invalid ${fieldName} time (expected ISO-8601 with timezone): ${value}`
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] ?? "";
  const tzRaw = match[8];
  const tzSign = match[9];
  const tzHour = match[10] ? Number(match[10]) : 0;
  const tzMinute = match[11] ? Number(match[11]) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMinute > 59
  ) {
    throw new Error(
      `Invalid ${fieldName} time (expected ISO-8601 with timezone): ${value}`
    );
  }

  const msPart = fracRaw ? Number(fracRaw.slice(0, 3).padEnd(3, "0")) : 0;
  const wallMs = Date.UTC(year, month - 1, day, hour, minute, second, msPart);
  const offsetMs =
    tzRaw === "Z" || tzRaw === "z"
      ? 0
      : (tzSign === "-" ? -1 : 1) * (tzHour * 60 + tzMinute) * 60_000;
  return wallMs - offsetMs;
}

interface ZonedWallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  offsetMs: number;
}

function getZonedWallParts(
  ms: number,
  formatter: Intl.DateTimeFormat
): ZonedWallParts {
  const secMs = Math.floor(ms / 1000) * 1000;
  const parts = formatter.formatToParts(new Date(secMs));
  const num = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  const year = num("year");
  const month = num("month");
  const day = num("day");
  const rawHour = num("hour");
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = num("minute");
  const second = num("second");
  const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  return { year, month, day, hour, minute, second, offsetMs: wallUtcMs - secMs };
}

export function formatUtcOffsetLabel(offsetMs: number): string {
  const totalMin = Math.round(offsetMs / 60_000);
  const sign = totalMin >= 0 ? "+" : "-";
  const abs = Math.abs(totalMin);
  const h = String(Math.floor(abs / 60)).padStart(2, "0");
  const m = String(abs % 60).padStart(2, "0");
  return `${sign}${h}:${m}`;
}

function resolveZonedDayStartMs(
  year: number,
  month: number,
  day: number,
  hintOffsetMs: number,
  formatter: Intl.DateTimeFormat
): number {
  const targetMidnightWall = Date.UTC(year, month - 1, day, 0, 0, 0);
  let candidate = targetMidnightWall - hintOffsetMs;
  for (let i = 0; i < 3; i++) {
    const p = getZonedWallParts(candidate, formatter);
    if (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === 0 &&
      p.minute === 0 &&
      p.second === 0
    ) {
      // Check if an earlier DST fallback repeated 00:00 on the same local day
      const earlier = candidate - 3600_000;
      const pe = getZonedWallParts(earlier, formatter);
      if (
        pe.year === year &&
        pe.month === month &&
        pe.day === day &&
        pe.hour === 0 &&
        pe.minute === 0
      ) {
        return earlier;
      }
      return candidate;
    }
    candidate = targetMidnightWall - p.offsetMs;
  }
  // Midnight spring-forward fallback: binary search integer minutes for earliest instant on (year, month, day)
  const targetOrd = year * 10_000 + month * 100 + day;
  let loMin = Math.floor((targetMidnightWall - hintOffsetMs - 3 * 3600_000) / 60_000);
  let hiMin = Math.ceil((targetMidnightWall - hintOffsetMs + 3 * 3600_000) / 60_000);
  while (loMin < hiMin) {
    const midMin = Math.floor((loMin + hiMin) / 2);
    const p = getZonedWallParts(midMin * 60_000, formatter);
    const ord = p.year * 10_000 + p.month * 100 + p.day;
    if (ord < targetOrd) loMin = midMin + 1;
    else hiMin = midMin;
  }
  return loMin * 60_000;
}

export interface ComputedTimeBucketKey {
  bucketStartMs: number;
  bucketStartIso: string;
  baseLabel: string;
  offsetLabel: string;
}

export function computeZonedTimeBucket(
  atMs: number,
  granularity: TokenStatsTimeGranularity,
  timeZone: string | null | undefined,
  utcOffsetMinutes = 0
): ComputedTimeBucketKey {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  if (!timeZone) {
    const clampedOffsetMin = Math.max(-720, Math.min(840, utcOffsetMinutes));
    const offsetMs = clampedOffsetMin * 60_000;
    const shifted = new Date(atMs + offsetMs);
    const y = shifted.getUTCFullYear();
    const m = shifted.getUTCMonth() + 1;
    const d = shifted.getUTCDate();
    const h = shifted.getUTCHours();
    let bucketStartMs: number;
    let baseLabel: string;
    if (granularity === "hour") {
      bucketStartMs = Date.UTC(y, m - 1, d, h, 0, 0) - offsetMs;
      baseLabel = `${y}-${pad2(m)}-${pad2(d)} ${pad2(h)}:00`;
    } else if (granularity === "month") {
      bucketStartMs = Date.UTC(y, m - 1, 1, 0, 0, 0) - offsetMs;
      baseLabel = `${y}-${pad2(m)}`;
    } else {
      bucketStartMs = Date.UTC(y, m - 1, d, 0, 0, 0) - offsetMs;
      baseLabel = `${y}-${pad2(m)}-${pad2(d)}`;
    }
    return {
      bucketStartMs,
      bucketStartIso: new Date(bucketStartMs).toISOString(),
      baseLabel,
      offsetLabel: formatUtcOffsetLabel(offsetMs),
    };
  }

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const p = getZonedWallParts(atMs, formatter);
  const offsetLabel = formatUtcOffsetLabel(p.offsetMs);

  if (granularity === "hour") {
    const baseLabel = `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:00`;
    const secMs = Math.floor(atMs / 1000) * 1000;
    const naiveStart = secMs - (p.minute * 60 + p.second) * 1000;
    const ps = getZonedWallParts(naiveStart, formatter);
    let bucketStartMs = naiveStart;
    if (
      ps.year !== p.year ||
      ps.month !== p.month ||
      ps.day !== p.day ||
      ps.hour !== p.hour ||
      ps.offsetMs !== p.offsetMs
    ) {
      // Sub-hour DST transition (e.g. Australia/Lord_Howe 01:45+10:30): find exact minute-aligned transition start
      let loMin = Math.floor(naiveStart / 60_000);
      let hiMin = Math.floor(secMs / 60_000);
      while (loMin < hiMin) {
        const midMin = Math.floor((loMin + hiMin) / 2);
        const pm = getZonedWallParts(midMin * 60_000, formatter);
        if (
          pm.year === p.year &&
          pm.month === p.month &&
          pm.day === p.day &&
          pm.hour === p.hour &&
          pm.offsetMs === p.offsetMs
        ) {
          hiMin = midMin;
        } else {
          loMin = midMin + 1;
        }
      }
      bucketStartMs = loMin * 60_000;
    }
    return {
      bucketStartMs,
      bucketStartIso: new Date(bucketStartMs).toISOString(),
      baseLabel,
      offsetLabel,
    };
  }

  if (granularity === "month") {
    const bucketStartMs = resolveZonedDayStartMs(
      p.year,
      p.month,
      1,
      p.offsetMs,
      formatter
    );
    return {
      bucketStartMs,
      bucketStartIso: new Date(bucketStartMs).toISOString(),
      baseLabel: `${p.year}-${pad2(p.month)}`,
      offsetLabel,
    };
  }

  const bucketStartMs = resolveZonedDayStartMs(
    p.year,
    p.month,
    p.day,
    p.offsetMs,
    formatter
  );
  return {
    bucketStartMs,
    bucketStartIso: new Date(bucketStartMs).toISOString(),
    baseLabel: `${p.year}-${pad2(p.month)}-${pad2(p.day)}`,
    offsetLabel,
  };
}
