import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  BarChart3,
  Calendar,
  Coins,
  Cpu,
  Database,
  Folder,
  FolderKanban,
  Gauge,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Zap,
} from "lucide-react";
import {
  PROJECT_COORDINATOR_FOLDER_KEY,
  type GlobalTokenStatsQuery,
  type GlobalTokenStatsResponse,
  type TokenStatsBreakdownItem,
  type TokenStatsTimeBucket,
  type TokenStatsTimeGranularity,
} from "@marisa/shared";
import {
  buildGlobalStatsQuery,
  computePresetDateRange,
  formatCostUsd,
  formatDurationMs,
  formatTokenCount,
  formatTokenExact,
  formatTokenSpeed,
  type TimeRangePreset,
} from "../lib/tokenFormat";

interface TokenStatsPanelProps {
  visible: boolean;
  initialProjectFilter?: { projectId: string | null; nonce: number } | null;
  tokenUsageRevision: number;
  onFetchGlobalStats: (
    query?: GlobalTokenStatsQuery
  ) => Promise<GlobalTokenStatsResponse>;
}

type BreakdownTab = "project" | "model" | "folder";

const TIME_PRESETS: Array<{ id: Exclude<TimeRangePreset, "custom">; label: string }> = [
  { id: "today", label: "今天" },
  { id: "7d", label: "近 7 天" },
  { id: "30d", label: "近 30 天" },
  { id: "month", label: "本月" },
  { id: "all", label: "全部" },
];

const GRANULARITY_LABELS: Record<TokenStatsTimeGranularity, string> = {
  hour: "按小时",
  day: "按天",
  month: "按月",
};

function shortBucketLabel(label: string, granularity: TokenStatsTimeGranularity): string {
  if (granularity === "hour") {
    // "2026-12-04 14:00" -> "12-04 14:00" or "14:00"
    const parts = label.split(" ");
    if (parts.length === 2) {
      return `${parts[0].slice(5)} ${parts[1]}`;
    }
  }
  if (granularity === "day" && label.length === 10) {
    return label.slice(5);
  }
  return label;
}

const TimelineChart: React.FC<{
  buckets: TokenStatsTimeBucket[];
  granularity: TokenStatsTimeGranularity;
}> = ({ buckets, granularity }) => {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  if (buckets.length === 0) {
    return (
      <div className="flex h-52 flex-col items-center justify-center gap-2 rounded-xl border border-zinc-800/80 bg-zinc-900/35 text-[12px] text-zinc-500">
        <BarChart3 className="h-5 w-5 text-zinc-600" />
        <span>当前筛选范围内暂无 Token 消耗趋势数据</span>
      </div>
    );
  }

  const maxTotal = Math.max(1, ...buckets.map((b) => b.totalTokens));
  const hovered = hoveredIdx != null ? buckets[hoveredIdx] ?? null : null;

  // Pick evenly spaced X-axis labels so long ranges never overlap
  const maxLabels = 8;
  const step = Math.max(1, Math.ceil(buckets.length / maxLabels));

  return (
    <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[12.5px] font-semibold text-zinc-100">
            Token 消耗趋势
          </span>
          <span className="rounded bg-zinc-800/90 px-1.5 py-0.5 text-[10.5px] text-zinc-400">
            {GRANULARITY_LABELS[granularity]} · {buckets.length} 个时段
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[11px] text-zinc-400">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-xs bg-indigo-500" />
            输入
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-xs bg-emerald-500" />
            输出
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-xs bg-sky-400/85" />
            缓存读
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-xs bg-amber-400/85" />
            缓存写
          </span>
        </div>
      </div>

      {/* Hover detail banner */}
      <div className="mb-3 flex min-h-[28px] flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/70 bg-zinc-950/60 px-3 py-1.5 text-[11.5px]">
        {hovered ? (
          <>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="font-mono-code font-medium text-zinc-200">
                {hovered.label}
              </span>
              <span className="text-zinc-300">
                总计{" "}
                <strong className="font-mono-code text-zinc-100">
                  {formatTokenExact(hovered.totalTokens)}
                </strong>
              </span>
              <span className="text-indigo-300">
                输入 {formatTokenCount(hovered.inputTokens)}
              </span>
              <span className="text-emerald-300">
                输出 {formatTokenCount(hovered.outputTokens)}
              </span>
              {hovered.cacheReadTokens > 0 && (
                <span className="text-sky-300">
                  缓存读 {formatTokenCount(hovered.cacheReadTokens)}
                </span>
              )}
              {hovered.cacheWriteTokens > 0 && (
                <span className="text-amber-300">
                  缓存写 {formatTokenCount(hovered.cacheWriteTokens)}
                </span>
              )}
            </div>
            <div className="flex items-center gap-3 text-zinc-400">
              <span>{hovered.eventCount} 条记录</span>
              {hovered.avgOutputTokensPerSec != null && (
                <span className="inline-flex items-center gap-1 font-mono-code text-emerald-300">
                  <Zap className="h-3 w-3" />
                  {formatTokenSpeed(hovered.avgOutputTokensPerSec)}
                </span>
              )}
              {hovered.costUsd > 0 && (
                <span className="font-mono-code text-zinc-300">
                  {formatCostUsd(hovered.costUsd)}
                </span>
              )}
            </div>
          </>
        ) : (
          <span className="text-zinc-500">
            将鼠标移至柱状图上查看各时段 Token 分布、用量记录与平均输出速度
          </span>
        )}
      </div>

      {/* Stacked Bars */}
      <div className="relative">
        {/* Horizontal guide lines */}
        <div className="pointer-events-none absolute inset-x-0 top-0 bottom-6 flex flex-col justify-between">
          {[1, 0.5, 0].map((ratio) => (
            <div
              key={ratio}
              className="flex items-center gap-2 border-b border-dashed border-zinc-800/70"
            >
              <span className="w-12 -translate-y-2 text-right font-mono-code text-[10px] text-zinc-600">
                {formatTokenCount(Math.round(maxTotal * ratio))}
              </span>
            </div>
          ))}
        </div>

        <div className="ml-14 flex h-44 items-end gap-1 pt-2">
          {buckets.map((bucket, idx) => {
            const totalHeightPct = Math.max(
              bucket.totalTokens > 0 ? 3 : 0,
              (bucket.totalTokens / maxTotal) * 100
            );
            const sumParts = Math.max(
              1,
              bucket.inputTokens +
                bucket.outputTokens +
                bucket.cacheReadTokens +
                bucket.cacheWriteTokens
            );
            const inputPct = (bucket.inputTokens / sumParts) * 100;
            const outputPct = (bucket.outputTokens / sumParts) * 100;
            const cacheReadPct = (bucket.cacheReadTokens / sumParts) * 100;
            const cacheWritePct = (bucket.cacheWriteTokens / sumParts) * 100;
            const active = hoveredIdx === idx;

            return (
              <div
                key={bucket.bucketStart + "-" + idx}
                onMouseEnter={() => setHoveredIdx(idx)}
                onMouseLeave={() => setHoveredIdx(null)}
                className="group flex h-full min-w-0 flex-1 flex-col items-center justify-end"
              >
                <div className="flex h-full w-full items-end justify-center px-0.5">
                  <div
                    style={{ height: `${totalHeightPct}%` }}
                    className={`flex w-full max-w-[34px] flex-col-reverse overflow-hidden rounded-t-sm transition-all ${
                      active
                        ? "ring-1 ring-zinc-300/70 brightness-110"
                        : "opacity-90 hover:opacity-100"
                    }`}
                  >
                    {bucket.inputTokens > 0 && (
                      <div
                        style={{ height: `${inputPct}%` }}
                        className="w-full bg-indigo-500"
                      />
                    )}
                    {bucket.outputTokens > 0 && (
                      <div
                        style={{ height: `${outputPct}%` }}
                        className="w-full bg-emerald-500"
                      />
                    )}
                    {bucket.cacheReadTokens > 0 && (
                      <div
                        style={{ height: `${cacheReadPct}%` }}
                        className="w-full bg-sky-400/85"
                      />
                    )}
                    {bucket.cacheWriteTokens > 0 && (
                      <div
                        style={{ height: `${cacheWritePct}%` }}
                        className="w-full bg-amber-400/85"
                      />
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* X-Axis Labels */}
        <div className="ml-14 mt-1.5 flex items-center gap-1">
          {buckets.map((bucket, idx) => {
            const show =
              idx === 0 || idx === buckets.length - 1 || idx % step === 0;
            return (
              <div
                key={bucket.bucketStart + "-lbl-" + idx}
                className="min-w-0 flex-1 truncate text-center font-mono-code text-[10px] text-zinc-500"
              >
                {show ? shortBucketLabel(bucket.label, granularity) : ""}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};

const BreakdownTable: React.FC<{
  tab: BreakdownTab;
  items: TokenStatsBreakdownItem[];
  selectedKey: string;
  onSelectKey: (item: TokenStatsBreakdownItem) => void;
}> = ({ tab, items, selectedKey, onSelectKey }) => {
  if (items.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 py-10 text-[12px] text-zinc-500">
        <span>当前筛选条件下暂无分组消耗数据</span>
      </div>
    );
  }

  const nameHeading =
    tab === "project" ? "项目" : tab === "model" ? "模型" : "目录 / 作用域";

  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-[12px]">
        <thead>
          <tr className="border-b border-zinc-800/80 text-[11px] font-medium text-zinc-500">
            <th className="py-2 pr-3 pl-3">{nameHeading}</th>
            <th className="w-36 px-2 py-2">占比</th>
            <th className="px-2 py-2 text-right">总计</th>
            <th className="px-2 py-2 text-right">输入</th>
            <th className="px-2 py-2 text-right">输出</th>
            <th className="px-2 py-2 text-right">缓存读 / 写</th>
            <th className="px-2 py-2 text-right">输出速度</th>
            <th className="px-2 py-2 text-right">会话 / 记录</th>
            <th className="py-2 pr-3 pl-2 text-right">估算费用</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-zinc-800/50">
          {items.map((item) => {
            const isSelected = selectedKey !== "" && selectedKey === item.key;
            return (
              <tr
                key={item.key}
                onClick={() => onSelectKey(item)}
                title="点击筛选或取消筛选该项"
                className={`cursor-pointer transition ${
                  isSelected
                    ? "bg-indigo-500/15 text-zinc-100"
                    : "hover:bg-zinc-800/45 text-zinc-200"
                }`}
              >
                <td className="max-w-[260px] py-2.5 pr-3 pl-3">
                  <div className="flex items-center gap-2">
                    {tab === "project" ? (
                      <FolderKanban className="h-3.5 w-3.5 shrink-0 text-indigo-400" />
                    ) : tab === "model" ? (
                      <Cpu className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    ) : item.key === PROJECT_COORDINATOR_FOLDER_KEY ? (
                      <Sparkles className="h-3.5 w-3.5 shrink-0 text-violet-400" />
                    ) : (
                      <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`truncate font-medium ${
                            tab === "model" ? "font-mono-code text-[11.5px]" : ""
                          }`}
                        >
                          {item.label}
                        </span>
                        {tab === "folder" && item.projectName && (
                          <span className="shrink-0 rounded bg-zinc-800/90 px-1.5 py-0.5 text-[10px] text-zinc-400">
                            {item.projectName}
                          </span>
                        )}
                        {isSelected && (
                          <span className="shrink-0 rounded bg-indigo-500/30 px-1.5 py-0.5 text-[10px] text-indigo-200">
                            已筛选
                          </span>
                        )}
                      </div>
                      {item.subtitle && (
                        <div className="truncate font-mono-code text-[10.5px] text-zinc-500">
                          {item.subtitle}
                        </div>
                      )}
                    </div>
                  </div>
                </td>
                <td className="px-2 py-2.5">
                  <div className="flex items-center gap-2">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
                      <div
                        style={{ width: `${Math.min(100, Math.max(0, item.sharePercent))}%` }}
                        className="h-full rounded-full bg-gradient-to-r from-indigo-500 to-emerald-400"
                      />
                    </div>
                    <span className="w-10 text-right font-mono-code text-[11px] text-zinc-400">
                      {item.sharePercent.toFixed(1)}%
                    </span>
                  </div>
                </td>
                <td
                  className="px-2 py-2.5 text-right font-mono-code font-semibold text-zinc-100"
                  title={formatTokenExact(item.totalTokens)}
                >
                  {formatTokenCount(item.totalTokens)}
                </td>
                <td
                  className="px-2 py-2.5 text-right font-mono-code text-indigo-300"
                  title={formatTokenExact(item.inputTokens)}
                >
                  {formatTokenCount(item.inputTokens)}
                </td>
                <td
                  className="px-2 py-2.5 text-right font-mono-code text-emerald-300"
                  title={
                    item.reasoningTokens > 0
                      ? `输出 ${formatTokenExact(item.outputTokens)}（含思考 ${formatTokenExact(item.reasoningTokens)}）`
                      : formatTokenExact(item.outputTokens)
                  }
                >
                  {formatTokenCount(item.outputTokens)}
                </td>
                <td
                  className="px-2 py-2.5 text-right font-mono-code text-zinc-400"
                  title={`缓存读 ${formatTokenExact(item.cacheReadTokens)} / 缓存写 ${formatTokenExact(item.cacheWriteTokens)}`}
                >
                  {item.cacheReadTokens > 0 || item.cacheWriteTokens > 0
                    ? `${formatTokenCount(item.cacheReadTokens)} / ${formatTokenCount(item.cacheWriteTokens)}`
                    : "--"}
                </td>
                <td className="px-2 py-2.5 text-right font-mono-code text-emerald-300">
                  {formatTokenSpeed(item.avgOutputTokensPerSec)}
                </td>
                <td className="px-2 py-2.5 text-right font-mono-code text-zinc-400">
                  {item.sessionCount} / {item.eventCount}
                </td>
                <td className="py-2.5 pr-3 pl-2 text-right font-mono-code text-zinc-300">
                  {item.costUsd > 0 ? formatCostUsd(item.costUsd) : "--"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};

export const TokenStatsPanel: React.FC<TokenStatsPanelProps> = ({
  visible,
  initialProjectFilter = null,
  tokenUsageRevision,
  onFetchGlobalStats,
}) => {
  const initialRange = useMemo(() => computePresetDateRange("30d"), []);
  const [preset, setPreset] = useState<TimeRangePreset>("30d");
  const [fromDate, setFromDate] = useState(initialRange.fromDate);
  const [toDate, setToDate] = useState(initialRange.toDate);
  const [granularity, setGranularity] = useState<TokenStatsTimeGranularity | "auto">("auto");
  const [projectId, setProjectId] = useState<string>(initialProjectFilter?.projectId ?? "");
  const [model, setModel] = useState<string>("");
  const [folderId, setFolderId] = useState<string>("");
  const [folderPathInput, setFolderPathInput] = useState<string>("");
  const [debouncedFolderPath, setDebouncedFolderPath] = useState<string>("");
  const [activeBreakdownTab, setActiveBreakdownTab] = useState<BreakdownTab>("project");

  const [data, setData] = useState<GlobalTokenStatsResponse | null>(null);
  const [cachedFilterOptions, setCachedFilterOptions] = useState<
    GlobalTokenStatsResponse["filterOptions"] | null
  >(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const appliedSeedNonceRef = useRef<number | null>(initialProjectFilter?.nonce ?? null);
  const needsFetchOnShowRef = useRef(true);
  const lastFetchedQueryKeyRef = useRef<string>("");
  const lastFetchedRevisionRef = useRef<number>(-1);

  // Sync whenever user explicitly opens Token Stats with a new target project/global seed
  useEffect(() => {
    if (!initialProjectFilter) return;
    if (appliedSeedNonceRef.current === initialProjectFilter.nonce) return;
    appliedSeedNonceRef.current = initialProjectFilter.nonce;
    setProjectId(initialProjectFilter.projectId ?? "");
    setFolderId("");
  }, [initialProjectFilter]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedFolderPath(folderPathInput);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [folderPathInput]);

  const query = useMemo(
    () =>
      buildGlobalStatsQuery({
        preset,
        fromDate,
        toDate,
        projectId,
        model,
        folderId,
        folderPath: debouncedFolderPath,
        granularity,
      }),
    [preset, fromDate, toDate, projectId, model, folderId, debouncedFolderPath, granularity]
  );
  const queryKey = useMemo(() => JSON.stringify(query), [query]);

  const fetchStats = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await onFetchGlobalStats(query);
      if (requestSeqRef.current === seq) {
        setData(res);
        setCachedFilterOptions(res.filterOptions);
        lastFetchedQueryKeyRef.current = queryKey;
        lastFetchedRevisionRef.current = tokenUsageRevision;
        needsFetchOnShowRef.current = false;
      }
    } catch (e) {
      if (requestSeqRef.current === seq) {
        // Clear mismatched metrics from previous successful query when current filter fails
        setData(null);
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (requestSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [onFetchGlobalStats, query, queryKey, tokenUsageRevision]);

  useEffect(() => {
    if (!visible) {
      needsFetchOnShowRef.current = true;
      return;
    }
    if (
      needsFetchOnShowRef.current ||
      lastFetchedQueryKeyRef.current !== queryKey ||
      lastFetchedRevisionRef.current !== tokenUsageRevision
    ) {
      void fetchStats();
    }
  }, [visible, queryKey, tokenUsageRevision, fetchStats]);

  const handleSelectPreset = (nextPreset: Exclude<TimeRangePreset, "custom">) => {
    setPreset(nextPreset);
    const range = computePresetDateRange(nextPreset);
    setFromDate(range.fromDate);
    setToDate(range.toDate);
  };

  const handleResetFilters = () => {
    const range = computePresetDateRange("30d");
    setPreset("30d");
    setFromDate(range.fromDate);
    setToDate(range.toDate);
    setGranularity("auto");
    setProjectId("");
    setModel("");
    setFolderId("");
    setFolderPathInput("");
    setDebouncedFolderPath("");
  };

  const activeFilterOptions = data?.filterOptions ?? cachedFilterOptions;

  const folderOptions = useMemo(() => {
    const all = activeFilterOptions?.folders ?? [];
    if (!projectId) return all;
    return all.filter(
      (f) => f.value === PROJECT_COORDINATOR_FOLDER_KEY || !f.projectId || f.projectId === projectId
    );
  }, [activeFilterOptions?.folders, projectId]);

  const hasActiveDimensionFilter = Boolean(
    projectId || model || folderId || folderPathInput.trim()
  );

  const summary = data?.summary;
  const totalInputSide =
    (summary?.inputTokens ?? 0) +
    (summary?.cacheReadTokens ?? 0) +
    (summary?.cacheWriteTokens ?? 0);
  const cacheHitRatio =
    totalInputSide > 0
      ? ((summary?.cacheReadTokens ?? 0) / totalInputSide) * 100
      : 0;
  const ioTotal = (summary?.inputTokens ?? 0) + (summary?.outputTokens ?? 0);
  const inputSharePct = ioTotal > 0 ? ((summary?.inputTokens ?? 0) / ioTotal) * 100 : 50;

  const breakdownItems = useMemo(() => {
    if (!data) return [];
    switch (activeBreakdownTab) {
      case "project":
        return data.byProject;
      case "model":
        return data.byModel;
      case "folder":
        return data.byFolder;
    }
  }, [data, activeBreakdownTab]);

  const selectedBreakdownKey =
    activeBreakdownTab === "project"
      ? projectId
      : activeBreakdownTab === "model"
      ? model
      : folderId;

  const handleBreakdownRowClick = (item: TokenStatsBreakdownItem) => {
    if (activeBreakdownTab === "project") {
      setProjectId((prev) => (prev === item.key ? "" : item.key));
      setFolderId("");
    } else if (activeBreakdownTab === "model") {
      setModel((prev) => (prev === item.key ? "" : item.key));
    } else {
      setFolderId((prev) => (prev === item.key ? "" : item.key));
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-zinc-950">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 bg-[#0d0d10]/90 px-5 py-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-500/15 text-indigo-400 ring-1 ring-indigo-500/25">
            <BarChart3 className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-[14px] font-semibold text-zinc-100">
              全局 Token 消耗统计
            </h2>
            <p className="text-[11px] text-zinc-500">
              按项目、模型、目录与时间范围多维聚合分析（包含已归档或已删除会话的历史消耗）
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {hasActiveDimensionFilter && (
            <button
              type="button"
              onClick={handleResetFilters}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-[11.5px] text-zinc-300 transition hover:border-zinc-700 hover:bg-zinc-800"
            >
              <RotateCcw className="h-3 w-3" />
              重置筛选
            </button>
          )}
          <button
            type="button"
            onClick={() => void fetchStats()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-[11.5px] text-zinc-200 transition hover:border-indigo-500/50 hover:bg-zinc-800 disabled:opacity-50"
          >
            {loading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5 text-zinc-400" />
            )}
            刷新
          </button>
        </div>
      </div>

      {/* Filters Toolbar */}
      <div className="space-y-2.5 border-b border-zinc-800/80 bg-[#0b0b0e] px-5 py-3">
        {/* Row 1: Time range presets + Custom date inputs + Granularity */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 text-[11px] text-zinc-500">
              <Calendar className="h-3.5 w-3.5" />
              时间范围
            </span>
            <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900/90 p-0.5">
              {TIME_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => handleSelectPreset(p.id)}
                  className={`rounded-md px-2.5 py-1 text-[11.5px] transition ${
                    preset === p.id
                      ? "bg-indigo-600 font-medium text-white"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1.5 pl-1">
              <input
                type="date"
                value={fromDate}
                onChange={(e) => {
                  setPreset("custom");
                  setFromDate(e.target.value);
                }}
                aria-label="开始日期"
                className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 font-mono-code text-[11.5px] text-zinc-200 outline-none focus:border-indigo-500/60"
              />
              <span className="text-[11px] text-zinc-500">至</span>
              <input
                type="date"
                value={toDate}
                onChange={(e) => {
                  setPreset("custom");
                  setToDate(e.target.value);
                }}
                aria-label="结束日期"
                className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 font-mono-code text-[11.5px] text-zinc-200 outline-none focus:border-indigo-500/60"
              />
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="text-[11px] text-zinc-500">时间粒度</span>
            <select
              value={granularity}
              onChange={(e) =>
                setGranularity(e.target.value as TokenStatsTimeGranularity | "auto")
              }
              className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11.5px] text-zinc-200 outline-none focus:border-indigo-500/60"
            >
              <option value="auto">自动</option>
              <option value="hour">按小时</option>
              <option value="day">按天</option>
              <option value="month">按月</option>
            </select>
          </div>
        </div>

        {/* Row 2: Project, Model, Folder, Directory Path */}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/90 px-2.5 py-1.5">
            <FolderKanban className="h-3.5 w-3.5 shrink-0 text-indigo-400" />
            <select
              value={projectId}
              onChange={(e) => {
                setProjectId(e.target.value);
                setFolderId("");
              }}
              aria-label="按项目筛选"
              className="min-w-0 flex-1 bg-transparent text-[12px] text-zinc-200 outline-none"
            >
              <option value="">全部项目</option>
              {(activeFilterOptions?.projects ?? []).map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/90 px-2.5 py-1.5">
            <Cpu className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            <select
              value={model}
              onChange={(e) => setModel(e.target.value)}
              aria-label="按模型筛选"
              className="min-w-0 flex-1 bg-transparent font-mono-code text-[11.5px] text-zinc-200 outline-none"
            >
              <option value="">全部模型</option>
              {(activeFilterOptions?.models ?? []).map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/90 px-2.5 py-1.5">
            <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400" />
            <select
              value={folderId}
              onChange={(e) => setFolderId(e.target.value)}
              aria-label="按目录筛选"
              className="min-w-0 flex-1 bg-transparent text-[12px] text-zinc-200 outline-none"
            >
              <option value="">全部目录</option>
              {folderOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                  {opt.folderPath ? ` (${opt.folderPath})` : ""}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/90 px-2.5 py-1.5 focus-within:border-indigo-500/60">
            <Search className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
            <input
              type="text"
              value={folderPathInput}
              onChange={(e) => setFolderPathInput(e.target.value)}
              placeholder="按目录路径模糊筛选..."
              className="min-w-0 flex-1 bg-transparent font-mono-code text-[11.5px] text-zinc-200 placeholder-zinc-500 outline-none"
            />
          </div>
        </div>
      </div>

      {/* Main Scrollable Content */}
      <div className="flex-1 space-y-4 overflow-y-auto p-5">
        {error && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-3.5 py-2.5 text-[12px] text-rose-200">
            加载 Token 统计失败：{error}
          </div>
        )}

        {/* KPI Cards */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {/* Card 1: Total Tokens */}
          <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/45 p-3.5">
            <div className="flex items-center justify-between text-[11.5px] text-zinc-400">
              <span>总 Token 消耗</span>
              <Activity className="h-3.5 w-3.5 text-indigo-400" />
            </div>
            <div
              className="mt-1.5 font-mono-code text-2xl font-semibold tracking-tight text-zinc-100"
              title={formatTokenExact(summary?.totalTokens)}
            >
              {formatTokenCount(summary?.totalTokens)}
            </div>
            <div className="mt-1.5 flex items-center justify-between text-[11px] text-zinc-500">
              <span>
                {summary?.sessionCount ?? 0} 个会话 · {summary?.eventCount ?? 0} 条记录
              </span>
              <span>
                {summary?.projectCount ?? 0} 项目 / {summary?.modelCount ?? 0} 模型
              </span>
            </div>
          </div>

          {/* Card 2: Input / Output */}
          <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/45 p-3.5">
            <div className="flex items-center justify-between text-[11.5px] text-zinc-400">
              <span>输入 / 输出</span>
              <Coins className="h-3.5 w-3.5 text-emerald-400" />
            </div>
            <div className="mt-1.5 flex items-baseline gap-2 font-mono-code">
              <span
                className="text-lg font-semibold text-indigo-300"
                title={`输入 ${formatTokenExact(summary?.inputTokens)}`}
              >
                {formatTokenCount(summary?.inputTokens)}
              </span>
              <span className="text-zinc-600">/</span>
              <span
                className="text-lg font-semibold text-emerald-300"
                title={`输出 ${formatTokenExact(summary?.outputTokens)}`}
              >
                {formatTokenCount(summary?.outputTokens)}
              </span>
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
              <div
                style={{ width: `${inputSharePct}%` }}
                className="h-full bg-indigo-500"
              />
            </div>
            <div className="mt-1.5 flex items-center justify-between text-[11px] text-zinc-500">
              <span>输入 {inputSharePct.toFixed(0)}%</span>
              {summary && summary.reasoningTokens > 0 ? (
                <span className="text-violet-300">
                  含思考 {formatTokenCount(summary.reasoningTokens)}
                </span>
              ) : (
                <span>输出 {(100 - inputSharePct).toFixed(0)}%</span>
              )}
            </div>
          </div>

          {/* Card 3: Prompt Cache */}
          <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/45 p-3.5">
            <div className="flex items-center justify-between text-[11.5px] text-zinc-400">
              <span>Prompt 缓存</span>
              <Database className="h-3.5 w-3.5 text-sky-400" />
            </div>
            <div className="mt-1.5 flex items-baseline gap-2 font-mono-code">
              <span
                className="text-lg font-semibold text-sky-300"
                title={`缓存读取 ${formatTokenExact(summary?.cacheReadTokens)}`}
              >
                {formatTokenCount(summary?.cacheReadTokens)}
              </span>
              <span className="text-[11px] text-zinc-500">读</span>
              <span className="text-zinc-700">·</span>
              <span
                className="text-base font-medium text-amber-300"
                title={`缓存写入 ${formatTokenExact(summary?.cacheWriteTokens)}`}
              >
                {formatTokenCount(summary?.cacheWriteTokens)}
              </span>
              <span className="text-[11px] text-zinc-500">写</span>
            </div>
            <div className="mt-2 text-[11px] text-zinc-500">
              缓存命中占比{" "}
              <span className="font-mono-code font-medium text-sky-300">
                {cacheHitRatio.toFixed(1)}%
              </span>
            </div>
          </div>

          {/* Card 4: Speed & Cost */}
          <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/45 p-3.5">
            <div className="flex items-center justify-between text-[11.5px] text-zinc-400">
              <span>平均输出速度 / 费用</span>
              <Gauge className="h-3.5 w-3.5 text-amber-400" />
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className="inline-flex items-center gap-1 font-mono-code text-xl font-semibold text-emerald-300">
                <Zap className="h-4 w-4 text-emerald-400" />
                {formatTokenSpeed(summary?.avgOutputTokensPerSec)}
              </span>
              {summary && summary.costUsd > 0 && (
                <span className="font-mono-code text-[13px] font-medium text-zinc-200">
                  {formatCostUsd(summary.costUsd)}
                </span>
              )}
            </div>
            <div className="mt-2 flex items-center justify-between text-[11px] text-zinc-500">
              <span>
                平均首字延迟{" "}
                <strong className="font-mono-code font-normal text-zinc-300">
                  {formatDurationMs(summary?.avgTtftMs)}
                </strong>
              </span>
              <span>{summary?.folderCount ?? 0} 个目录</span>
            </div>
          </div>
        </div>

        {/* Time-series Stacked Bar Chart */}
        <TimelineChart
          buckets={data?.timeline ?? []}
          granularity={data?.granularity ?? "day"}
        />

        {/* Dimension Breakdown Table */}
        <div className="overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-900/40">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 px-3.5 py-2.5">
            <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-950/70 p-0.5">
              {(
                [
                  {
                    id: "project" as const,
                    label: "按项目",
                    count: data?.byProject.length ?? 0,
                  },
                  {
                    id: "model" as const,
                    label: "按模型",
                    count: data?.byModel.length ?? 0,
                  },
                  {
                    id: "folder" as const,
                    label: "按目录",
                    count: data?.byFolder.length ?? 0,
                  },
                ]
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveBreakdownTab(tab.id)}
                  className={`rounded-md px-3 py-1 text-[12px] transition ${
                    activeBreakdownTab === tab.id
                      ? "bg-zinc-800 font-medium text-zinc-100"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {tab.label} ({tab.count})
                </button>
              ))}
            </div>

            <span className="text-[11px] text-zinc-500">
              点击任意行可下钻筛选并联动其他维度
            </span>
          </div>

          <BreakdownTable
            tab={activeBreakdownTab}
            items={breakdownItems}
            selectedKey={selectedBreakdownKey}
            onSelectKey={handleBreakdownRowClick}
          />
        </div>
      </div>
    </div>
  );
};
