import type { SessionContextUsage, SessionTokenStats } from "@marisa/shared";
import type { LiveStreamingSpeed } from "../state/useMarisaStore";
import type { ModelOption } from "./modelOptions";
import { formatTokenExact } from "./tokenFormat";

export type ContextSeverity = "normal" | "warning" | "danger";

export interface ContextBarSegments {
  systemPct: number;
  toolsPct: number;
  conversationPct: number;
  fallbackPct: number;
}

export interface ContextStatusViewModel {
  usedTokens: number | null;
  contextWindow: number | null;
  percent: number | null;
  clampedPercent: number;
  displayPercent: number | null;
  severity: ContextSeverity;
  isEstimated: boolean;
  systemPromptTokens: number | null;
  toolDefinitionsTokens: number | null;
  conversationTokens: number | null;
  segments: ContextBarSegments;
  triggerLabel: string;
  usageRatioLabel: string;
  modelDurationMs: number | null;
  toolDurationMs: number | null;
  avgTtftMs: number | null;
  outputTokensPerSec: number | null;
  cacheHitPercent: number | null;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

export interface ContextPopoverAnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
}

export interface ContextPopoverViewport {
  width: number;
  height: number;
}

export interface ContextPopoverPosition {
  width: string;
  maxHeight: string;
  left: string;
  top: string;
  bottom: string;
}

function trimFixed(value: number, digits: number): string {
  return value.toFixed(digits).replace(/\.0+$/, "").replace(/(\.\d*[1-9])0+$/, "$1");
}

function positiveFinite(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

function nonNegativeFinite(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function modelsMatch(expected: string, reported: string | null | undefined): boolean {
  if (!reported) return false;
  if (reported === expected) return true;
  if (!expected.includes("/")) {
    const slash = reported.indexOf("/");
    if (slash >= 0 && reported.slice(slash + 1) === expected) return true;
  }
  return false;
}

/**
 * Compact token formatter for context usage (e.g., 1M, 361K, 36.5K, 2.4K, 850).
 */
export function formatContextCompactCount(count: number | null | undefined): string {
  if (count == null || !Number.isFinite(count)) return "0";
  const sign = count < 0 ? "-" : "";
  const abs = Math.abs(count);
  if (abs >= 999_500_000) {
    const billions = abs / 1_000_000_000;
    return `${sign}${trimFixed(billions, billions >= 10 ? 1 : 2)}B`;
  }
  if (abs >= 999_500) {
    const millions = abs / 1_000_000;
    return `${sign}${trimFixed(millions, millions >= 10 ? 1 : 2)}M`;
  }
  if (abs >= 100_000) {
    return `${sign}${Math.round(abs / 1_000)}K`;
  }
  if (abs >= 1_000) {
    const thousands = Math.round((abs / 1_000) * 10) / 10;
    if (thousands >= 100) {
      return `${sign}${Math.round(thousands)}K`;
    }
    return `${sign}${trimFixed(thousands, 1)}K`;
  }
  return `${sign}${Math.round(abs)}`;
}

export function formatApproxCompactCount(count: number | null | undefined): string {
  const valid = nonNegativeFinite(count);
  if (valid == null) return "--";
  if (valid === 0) return "0";
  return `~${formatContextCompactCount(valid)}`;
}

/**
 * Chinese duration formatting matching session context telemetry (e.g. 391分2秒, 4.5秒, 420ms).
 */
export function formatContextDurationZh(ms: number | null | undefined): string {
  const valid = positiveFinite(ms);
  if (valid == null) return "--";
  if (valid >= 59_950) {
    const totalSec = Math.round(valid / 1_000);
    const mins = Math.floor(totalSec / 60);
    const remSec = totalSec % 60;
    return `${mins}分${remSec}秒`;
  }
  if (valid >= 1_000) {
    const sec = Math.round(valid / 100) / 10;
    return `${trimFixed(sec, 1)}秒`;
  }
  return `${Math.round(valid)}ms`;
}

export function formatContextTps(tps: number | null | undefined): string {
  const valid = positiveFinite(tps);
  if (valid == null) return "--";
  const text = valid >= 10 ? String(Math.round(valid)) : trimFixed(valid, 1);
  return `${text} tok/s`;
}

export function formatExactTokensWithUnit(count: number | null | undefined): string {
  return `${formatTokenExact(count)} tok`;
}

export function resolveContextStatusViewModel(params: {
  sessionStats: SessionTokenStats | null | undefined;
  liveContextUsage?: SessionContextUsage | null;
  liveSpeed?: LiveStreamingSpeed | null;
  effectiveModelOption?: ModelOption | null;
  modelCatalog?: ReadonlyMap<string, ModelOption>;
}): ContextStatusViewModel {
  const {
    sessionStats,
    liveContextUsage,
    liveSpeed,
    effectiveModelOption,
    modelCatalog,
  } = params;

  const snapshot = liveContextUsage ?? sessionStats?.contextUsage ?? null;
  const rawUsedTokens = nonNegativeFinite(snapshot?.usedTokens);
  const systemPromptTokens = nonNegativeFinite(snapshot?.systemPromptTokens);
  const toolDefinitionsTokens = nonNegativeFinite(snapshot?.toolDefinitionsTokens);
  const conversationTokens = nonNegativeFinite(snapshot?.conversationTokens);

  const modelMismatch = Boolean(
    effectiveModelOption?.fullId &&
      snapshot?.model &&
      !modelsMatch(effectiveModelOption.fullId, snapshot.model)
  );
  const hasBreakdown =
    systemPromptTokens != null ||
    toolDefinitionsTokens != null ||
    conversationTokens != null;
  const usedTokens =
    modelMismatch && hasBreakdown
      ? (systemPromptTokens ?? 0) +
        (toolDefinitionsTokens ?? 0) +
        (conversationTokens ?? 0)
      : rawUsedTokens;

  const snapshotModelWindow = snapshot?.model
    ? positiveFinite(modelCatalog?.get(snapshot.model)?.contextWindow)
    : null;
  const contextWindow =
    positiveFinite(effectiveModelOption?.contextWindow) ??
    (modelMismatch
      ? null
      : positiveFinite(snapshot?.contextWindow) ?? snapshotModelWindow) ??
    null;

  const effectiveUsedTokens =
    usedTokens ?? (sessionStats && sessionStats.directResponseCount === 0 ? 0 : null);

  const isEstimated = modelMismatch ? true : snapshot?.isEstimated ?? true;

  const percent =
    contextWindow != null && effectiveUsedTokens != null
      ? (effectiveUsedTokens / contextWindow) * 100
      : null;
  const clampedPercent =
    percent != null ? Math.max(0, Math.min(100, percent)) : 0;
  const displayPercent = percent != null ? Math.round(percent) : null;

  const severity: ContextSeverity =
    percent == null
      ? "normal"
      : percent >= 90
      ? "danger"
      : percent >= 75
      ? "warning"
      : "normal";

  const segments: ContextBarSegments = {
    systemPct: 0,
    toolsPct: 0,
    conversationPct: 0,
    fallbackPct: 0,
  };

  if (clampedPercent > 0) {
    const sys = systemPromptTokens ?? 0;
    const tools = toolDefinitionsTokens ?? 0;
    const conv = conversationTokens ?? 0;
    const breakdownSum = sys + tools + conv;
    if (breakdownSum > 0) {
      segments.systemPct = (sys / breakdownSum) * clampedPercent;
      segments.toolsPct = (tools / breakdownSum) * clampedPercent;
      segments.conversationPct = (conv / breakdownSum) * clampedPercent;
    } else {
      segments.fallbackPct = clampedPercent;
    }
  }

  const triggerLabel =
    displayPercent != null
      ? `${displayPercent}%`
      : effectiveUsedTokens != null && effectiveUsedTokens > 0
      ? formatContextCompactCount(effectiveUsedTokens)
      : "--";

  let usageRatioLabel = "--";
  if (effectiveUsedTokens != null && contextWindow != null) {
    const usedText =
      effectiveUsedTokens > 0
        ? `~${formatContextCompactCount(effectiveUsedTokens)}`
        : "0";
    usageRatioLabel = `${usedText} / ${formatContextCompactCount(contextWindow)}`;
  } else if (effectiveUsedTokens != null) {
    usageRatioLabel =
      effectiveUsedTokens > 0
        ? `~${formatContextCompactCount(effectiveUsedTokens)}`
        : "0";
  } else if (contextWindow != null) {
    usageRatioLabel = `-- / ${formatContextCompactCount(contextWindow)}`;
  }

  const direct = sessionStats?.direct;
  const inputTokens = nonNegativeFinite(direct?.inputTokens) ?? 0;
  const cacheWriteTokens = nonNegativeFinite(direct?.cacheWriteTokens) ?? 0;
  const cacheReadTokens = nonNegativeFinite(direct?.cacheReadTokens) ?? 0;
  const outputTokens = nonNegativeFinite(direct?.outputTokens) ?? 0;
  const uncachedInputTokens = inputTokens + cacheWriteTokens;
  const totalInputSide = uncachedInputTokens + cacheReadTokens;
  const cacheHitPercent =
    totalInputSide > 0 ? Math.round((cacheReadTokens / totalInputSide) * 100) : null;

  return {
    usedTokens: effectiveUsedTokens,
    contextWindow,
    percent,
    clampedPercent,
    displayPercent,
    severity,
    isEstimated,
    systemPromptTokens,
    toolDefinitionsTokens,
    conversationTokens,
    segments,
    triggerLabel,
    usageRatioLabel,
    modelDurationMs: positiveFinite(sessionStats?.modelDurationMs),
    toolDurationMs: positiveFinite(sessionStats?.toolDurationMs),
    avgTtftMs: positiveFinite(sessionStats?.avgTtftMs),
    outputTokensPerSec:
      positiveFinite(sessionStats?.avgOutputTokensPerSec) ??
      positiveFinite(liveSpeed?.outputTokensPerSec),
    cacheHitPercent,
    uncachedInputTokens,
    cacheReadTokens,
    outputTokens,
  };
}

export function pickNewerContextUsage(
  current: SessionContextUsage | null | undefined,
  incoming: SessionContextUsage | null | undefined
): SessionContextUsage | null {
  if (!incoming) return current ?? null;
  if (!current) return incoming;
  const currentRev =
    typeof current.revision === "number" && Number.isFinite(current.revision)
      ? current.revision
      : null;
  const incomingRev =
    typeof incoming.revision === "number" && Number.isFinite(incoming.revision)
      ? incoming.revision
      : null;
  if (currentRev !== null && incomingRev !== null) {
    if (incomingRev !== currentRev) {
      return incomingRev > currentRev ? incoming : current;
    }
    const currentFallback =
      typeof current.fallbackSeq === "number" &&
      Number.isFinite(current.fallbackSeq) &&
      current.fallbackSeq > 0
        ? current.fallbackSeq
        : 0;
    const incomingFallback =
      typeof incoming.fallbackSeq === "number" &&
      Number.isFinite(incoming.fallbackSeq) &&
      incoming.fallbackSeq > 0
        ? incoming.fallbackSeq
        : 0;
    return incomingFallback > currentFallback ? incoming : current;
  }
  if (incomingRev !== null) return incoming;
  if (currentRev !== null) return current;

  const currentMs = current.updatedAt ? Date.parse(current.updatedAt) : Number.NaN;
  const incomingMs = incoming.updatedAt ? Date.parse(incoming.updatedAt) : Number.NaN;
  if (Number.isFinite(currentMs) && Number.isFinite(incomingMs)) {
    return incomingMs > currentMs ? incoming : current;
  }
  if (Number.isFinite(currentMs) && !Number.isFinite(incomingMs)) {
    return current;
  }
  return incoming;
}

export function computeContextPopoverPosition({
  anchor,
  viewport,
  popoverWidth = 328,
  popoverMaxHeight = 440,
}: {
  anchor: ContextPopoverAnchorRect;
  viewport: ContextPopoverViewport;
  popoverWidth?: number;
  popoverMaxHeight?: number;
}): ContextPopoverPosition {
  const margin = 8;
  const width = Math.max(0, Math.min(popoverWidth, viewport.width - margin * 2));
  const maxLeft = Math.max(margin, viewport.width - width - margin);
  const preferredLeft = anchor.right - width;
  const left = Math.min(Math.max(margin, preferredLeft), maxLeft);

  const above = anchor.top - margin - 6;
  const below = viewport.height - anchor.bottom - margin - 6;
  const upwards = above >= 220 || above >= below;
  const availableHeight = Math.max(120, upwards ? above : below);

  return {
    width: `${Math.round(width)}px`,
    maxHeight: `${Math.round(Math.min(popoverMaxHeight, availableHeight))}px`,
    left: `${Math.round(left)}px`,
    top: upwards ? "auto" : `${Math.round(anchor.bottom + 6)}px`,
    bottom: upwards ? `${Math.round(viewport.height - anchor.top + 6)}px` : "auto",
  };
}
