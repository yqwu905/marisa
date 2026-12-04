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
