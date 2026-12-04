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
      <div className="flex h-52 flex-col items-center justify-center gap-2 rounded-[10px] border border-[var(--border)] bg-[var(--surface)] text-[12px] text-[var(--fg-3)]">
        <BarChart3 className="h-5 w-5 opacity-50" />
        <span>暂无数据</span>
      </div>
    );
  }

  const maxTotal = Math.max(1, ...buckets.map((b) => b.totalTokens));
  const hovered = hoveredIdx != null ? buckets[hoveredIdx] ?? null : null;

  const maxLabels = 8;
  const step = Math.max(1, Math.ceil(buckets.length / maxLabels));

  return (
    <div className="rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] p-4 shadow-[var(--shadow-card)]">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold text-[var(--fg)]">
            Token 趋势
          </span>
          <span className="font-mono-code rounded-[5px] bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] text-[var(--fg-3)]">
            {GRANULARITY_LABELS[granularity]} · {buckets.length}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--fg-3)]">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-xs bg-[var(--info)]" />
            输入
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-xs bg-[var(--success)]" />
            输出
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-xs bg-[var(--violet)]" />
            缓存读
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-xs bg-[var(--working)]" />
            缓存写
          </span>
        </div>
      </div>

      {hovered && (
        <div className="mb-3 flex min-h-[28px] flex-wrap items-center justify-between gap-2 rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)] px-3 py-1.5 text-[11.5px]">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="font-mono-code font-medium text-[var(--fg)]">
              {hovered.label}
            </span>
            <span className="text-[var(--fg-2)]">
              总计{" "}
              <strong className="font-mono-code text-[var(--fg)]">
                {formatTokenExact(hovered.totalTokens)}
              </strong>
            </span>
            <span className="text-[var(--info)]">
              输入 {formatTokenCount(hovered.inputTokens)}
            </span>
            <span className="text-[var(--success-text)]">
              输出 {formatTokenCount(hovered.outputTokens)}
            </span>
            {hovered.cacheReadTokens > 0 && (
              <span className="text-[var(--violet)]">
                缓存读 {formatTokenCount(hovered.cacheReadTokens)}
              </span>
            )}
            {hovered.cacheWriteTokens > 0 && (
              <span className="text-[var(--warning-text)]">
                缓存写 {formatTokenCount(hovered.cacheWriteTokens)}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3 text-[var(--fg-3)]">
            <span>{hovered.eventCount}</span>
            {hovered.avgOutputTokensPerSec != null && (
              <span className="font-mono-code inline-flex items-center gap-1 text-[var(--success-text)]">
                <Zap className="h-3 w-3" />
                {formatTokenSpeed(hovered.avgOutputTokensPerSec)}
              </span>
            )}
            {hovered.costUsd > 0 && (
              <span className="font-mono-code text-[var(--fg-2)]">
                {formatCostUsd(hovered.costUsd)}
              </span>
            )}
          </div>
        </div>
      )}

      <div className="relative">
        <div className="pointer-events-none absolute inset-x-0 top-0 bottom-6 flex flex-col justify-between">
          {[1, 0.5, 0].map((ratio) => (
            <div
              key={ratio}
              className="flex items-center gap-2 border-b border-dashed border-[var(--border)]"
            >
              <span className="font-mono-code w-12 -translate-y-2 text-right text-[10px] text-[var(--fg-4)]">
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
                        ? "ring-1 ring-[var(--fg-3)] brightness-110"
                        : "opacity-90 hover:opacity-100"
                    }`}
                  >
                    {bucket.inputTokens > 0 && (
                      <div
                        style={{ height: `${inputPct}%` }}
                        className="w-full bg-[var(--info)]"
                      />
                    )}
                    {bucket.outputTokens > 0 && (
                      <div
                        style={{ height: `${outputPct}%` }}
                        className="w-full bg-[var(--success)]"
                      />
                    )}
                    {bucket.cacheReadTokens > 0 && (
                      <div
                        style={{ height: `${cacheReadPct}%` }}
                        className="w-full bg-[var(--violet)]"
                      />
                    )}
                    {bucket.cacheWriteTokens > 0 && (
                      <div
                        style={{ height: `${cacheWritePct}%` }}
                        className="w-full bg-[var(--working)]"
                      />
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-1.5 ml-14 flex items-center gap-1">
          {buckets.map((bucket, idx) => {
            const show =
              idx === 0 || idx === buckets.length - 1 || idx % step === 0;
            return (
              <div
                key={bucket.bucketStart + "-lbl-" + idx}
                className="font-mono-code min-w-0 flex-1 truncate text-center text-[10px] text-[var(--fg-3)]"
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
      <div className="flex flex-col items-center justify-center gap-1.5 py-10 text-[12px] text-[var(--fg-3)]">
        <span>暂无数据</span>
      </div>
    );
  }

  const nameHeading =
    tab === "project" ? "项目" : tab === "model" ? "模型" : "目录";

  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-[12px]">
        <thead>
          <tr className="border-b border-[var(--border)] text-[11px] font-medium text-[var(--fg-3)]">
            <th className="py-2 pr-3 pl-3">{nameHeading}</th>
            <th className="w-36 px-2 py-2">占比</th>
            <th className="px-2 py-2 text-right">总计</th>
            <th className="px-2 py-2 text-right">输入</th>
            <th className="px-2 py-2 text-right">输出</th>
            <th className="px-2 py-2 text-right">缓存读 / 写</th>
            <th className="px-2 py-2 text-right">速度</th>
            <th className="px-2 py-2 text-right">会话 / 记录</th>
            <th className="py-2 pr-3 pl-2 text-right">费用</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--border)]">
          {items.map((item) => {
            const isSelected = selectedKey !== "" && selectedKey === item.key;
            return (
              <tr
                key={item.key}
                onClick={() => onSelectKey(item)}
                className={`cursor-pointer transition ${
                  isSelected
                    ? "bg-[var(--surface-2)] text-[var(--fg)]"
                    : "text-[var(--fg-2)] hover:bg-[var(--surface-hover)]"
                }`}
              >
                <td className="max-w-[260px] py-2.5 pr-3 pl-3">
                  <div className="flex items-center gap-2">
                    {tab === "project" ? (
                      <FolderKanban className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                    ) : tab === "model" ? (
                      <Cpu className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
                    ) : item.key === PROJECT_COORDINATOR_FOLDER_KEY ? (
                      <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--violet)]" />
                    ) : (
                      <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`truncate font-medium text-[var(--fg)] ${
                            tab === "model" ? "font-mono-code text-[11.5px]" : ""
                          }`}
                        >
                          {item.label}
                        </span>
                        {tab === "folder" && item.projectName && (
                          <span className="shrink-0 rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--fg-3)]">
                            {item.projectName}
                          </span>
                        )}
                      </div>
                      {item.subtitle && (
                        <div className="font-mono-code truncate text-[10.5px] text-[var(--fg-3)]">
                          {item.subtitle}
                        </div>
                      )}
                    </div>
                  </div>
                </td>
                <td className="px-2 py-2.5">
                  <div className="flex items-center gap-2">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--surface-2)]">
                      <div
                        style={{
                          width: `${Math.min(100, Math.max(0, item.sharePercent))}%`,
                        }}
                        className="h-full rounded-full bg-[var(--primary)]"
                      />
                    </div>
                    <span className="font-mono-code w-10 text-right text-[11px] text-[var(--fg-3)]">
                      {item.sharePercent.toFixed(1)}%
                    </span>
                  </div>
                </td>
                <td
                  className="font-mono-code px-2 py-2.5 text-right font-semibold text-[var(--fg)]"
                  title={formatTokenExact(item.totalTokens)}
                >
                  {formatTokenCount(item.totalTokens)}
                </td>
                <td
                  className="font-mono-code px-2 py-2.5 text-right text-[var(--info)]"
                  title={formatTokenExact(item.inputTokens)}
                >
                  {formatTokenCount(item.inputTokens)}
                </td>
                <td
                  className="font-mono-code px-2 py-2.5 text-right text-[var(--success-text)]"
                  title={formatTokenExact(item.outputTokens)}
                >
                  {formatTokenCount(item.outputTokens)}
                </td>
                <td className="font-mono-code px-2 py-2.5 text-right text-[var(--fg-3)]">
                  {item.cacheReadTokens > 0 || item.cacheWriteTokens > 0
                    ? `${formatTokenCount(item.cacheReadTokens)} / ${formatTokenCount(item.cacheWriteTokens)}`
                    : "--"}
                </td>
                <td className="font-mono-code px-2 py-2.5 text-right text-[var(--success-text)]">
                  {formatTokenSpeed(item.avgOutputTokensPerSec)}
                </td>
                <td className="font-mono-code px-2 py-2.5 text-right text-[var(--fg-3)]">
                  {item.sessionCount} / {item.eventCount}
                </td>
                <td className="font-mono-code py-2.5 pr-3 pl-2 text-right text-[var(--fg-2)]">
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
    <div className="flex h-full min-h-0 flex-1 flex-col bg-[var(--bg)]">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg)] px-5 py-3">
        <div className="flex items-center gap-2">
          <BarChart3 className="h-4 w-4 text-[var(--fg-3)]" />
          <h2 className="text-[14px] font-semibold text-[var(--fg)]">
            Token 统计
          </h2>
        </div>

        <div className="flex items-center gap-2">
          {hasActiveDimensionFilter && (
            <button
              type="button"
              onClick={handleResetFilters}
              className="orca-btn-ghost h-7.5 px-2.5 text-[11.5px]"
            >
              <RotateCcw className="h-3 w-3" />
              重置
            </button>
          )}
          <button
            type="button"
            onClick={() => void fetchStats()}
            disabled={loading}
            className="orca-btn-ghost h-7.5 px-2.5 text-[11.5px]"
          >
            {loading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            刷新
          </button>
        </div>
      </div>

      {/* Filters Toolbar */}
      <div className="space-y-2.5 border-b border-[var(--border)] bg-[var(--bg-drawer)] px-5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 text-[11.5px] text-[var(--fg-3)]">
              <Calendar className="h-3.5 w-3.5" />
              范围
            </span>
            <div className="inline-flex rounded-[8px] border border-[var(--border)] bg-[var(--surface-2)] p-0.5">
              {TIME_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => handleSelectPreset(p.id)}
                  className={`rounded-[6px] px-2.5 py-1 text-[11.5px] transition ${
                    preset === p.id
                      ? "bg-[var(--surface)] font-medium text-[var(--fg)] shadow-[var(--shadow-card)]"
                      : "text-[var(--fg-3)] hover:text-[var(--fg)]"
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
                className="orca-input font-mono-code h-7 px-2 text-[11.5px]"
              />
              <span className="text-[11px] text-[var(--fg-3)]">至</span>
              <input
                type="date"
                value={toDate}
                onChange={(e) => {
                  setPreset("custom");
                  setToDate(e.target.value);
                }}
                aria-label="结束日期"
                className="orca-input font-mono-code h-7 px-2 text-[11.5px]"
              />
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="text-[11.5px] text-[var(--fg-3)]">粒度</span>
            <select
              value={granularity}
              onChange={(e) =>
                setGranularity(e.target.value as TokenStatsTimeGranularity | "auto")
              }
              className="orca-input h-7 pl-2 pr-7 text-[11.5px]"
            >
              <option value="auto">自动</option>
              <option value="hour">按小时</option>
              <option value="day">按天</option>
              <option value="month">按月</option>
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div className="relative flex h-8 items-center">
            <FolderKanban
              aria-hidden
              className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--fg-3)]"
            />
            <select
              value={projectId}
              onChange={(e) => {
                setProjectId(e.target.value);
                setFolderId("");
              }}
              aria-label="按项目筛选"
              className="orca-input h-full w-full min-w-0 pl-[30px] pr-7 text-[12px]"
            >
              <option value="">全部项目</option>
              {(activeFilterOptions?.projects ?? []).map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="relative flex h-8 items-center">
            <Cpu
              aria-hidden
              className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--fg-3)]"
            />
            <select
              value={model}
              onChange={(e) => setModel(e.target.value)}
              aria-label="按模型筛选"
              className="orca-input font-mono-code h-full w-full min-w-0 pl-[30px] pr-7 text-[11.5px]"
            >
              <option value="">全部模型</option>
              {(activeFilterOptions?.models ?? []).map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="relative flex h-8 items-center">
            <Folder
              aria-hidden
              className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--fg-3)]"
            />
            <select
              value={folderId}
              onChange={(e) => setFolderId(e.target.value)}
              aria-label="按目录筛选"
              className="orca-input h-full w-full min-w-0 pl-[30px] pr-7 text-[12px]"
            >
              <option value="">全部目录</option>
              {folderOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="orca-input flex h-8 items-center gap-1.5 px-2.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
            <input
              type="text"
              value={folderPathInput}
              onChange={(e) => setFolderPathInput(e.target.value)}
              placeholder="目录路径"
              className="font-mono-code min-w-0 flex-1 bg-transparent text-[11.5px] text-[var(--fg)] placeholder-[var(--fg-4)] outline-none"
            />
          </div>
        </div>
      </div>

      {/* Main Scrollable Content */}
      <div className="flex-1 space-y-4 overflow-y-auto p-5">
        {error && (
          <div className="rounded-[9px] bg-[var(--danger-bg)] px-3.5 py-2.5 text-[12px] text-[var(--danger)]">
            {error}
          </div>
        )}

        {/* KPI Cards */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] p-3.5 shadow-[var(--shadow-card)]">
            <div className="flex items-center justify-between text-[11.5px] text-[var(--fg-3)]">
              <span>总消耗</span>
              <Activity className="h-3.5 w-3.5" />
            </div>
            <div
              className="font-mono-code mt-1.5 text-2xl font-semibold tracking-tight text-[var(--fg)]"
              title={formatTokenExact(summary?.totalTokens)}
            >
              {formatTokenCount(summary?.totalTokens)}
            </div>
            <div className="mt-1.5 flex items-center justify-between text-[11px] text-[var(--fg-3)]">
              <span>
                {summary?.sessionCount ?? 0} 会话 · {summary?.eventCount ?? 0} 记录
              </span>
              <span>
                {summary?.projectCount ?? 0} 项目 / {summary?.modelCount ?? 0} 模型
              </span>
            </div>
          </div>

          <div className="rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] p-3.5 shadow-[var(--shadow-card)]">
            <div className="flex items-center justify-between text-[11.5px] text-[var(--fg-3)]">
              <span>输入 / 输出</span>
              <Coins className="h-3.5 w-3.5" />
            </div>
            <div className="font-mono-code mt-1.5 flex items-baseline gap-2">
              <span className="text-lg font-semibold text-[var(--info)]">
                {formatTokenCount(summary?.inputTokens)}
              </span>
              <span className="text-[var(--fg-4)]">/</span>
              <span className="text-lg font-semibold text-[var(--success-text)]">
                {formatTokenCount(summary?.outputTokens)}
              </span>
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-2)]">
              <div
                style={{ width: `${inputSharePct}%` }}
                className="h-full bg-[var(--info)]"
              />
            </div>
            <div className="mt-1.5 flex items-center justify-between text-[11px] text-[var(--fg-3)]">
              <span>输入 {inputSharePct.toFixed(0)}%</span>
              <span>输出 {(100 - inputSharePct).toFixed(0)}%</span>
            </div>
          </div>

          <div className="rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] p-3.5 shadow-[var(--shadow-card)]">
            <div className="flex items-center justify-between text-[11.5px] text-[var(--fg-3)]">
              <span>缓存</span>
              <Database className="h-3.5 w-3.5" />
            </div>
            <div className="font-mono-code mt-1.5 flex items-baseline gap-2">
              <span className="text-lg font-semibold text-[var(--violet)]">
                {formatTokenCount(summary?.cacheReadTokens)}
              </span>
              <span className="text-[11px] text-[var(--fg-3)]">读</span>
              <span className="text-[var(--fg-4)]">·</span>
              <span className="text-base font-medium text-[var(--warning-text)]">
                {formatTokenCount(summary?.cacheWriteTokens)}
              </span>
              <span className="text-[11px] text-[var(--fg-3)]">写</span>
            </div>
            <div className="mt-2 text-[11px] text-[var(--fg-3)]">
              命中{" "}
              <span className="font-mono-code font-medium text-[var(--fg)]">
                {cacheHitRatio.toFixed(1)}%
              </span>
            </div>
          </div>

          <div className="rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] p-3.5 shadow-[var(--shadow-card)]">
            <div className="flex items-center justify-between text-[11.5px] text-[var(--fg-3)]">
              <span>速度 / 费用</span>
              <Gauge className="h-3.5 w-3.5" />
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className="font-mono-code inline-flex items-center gap-1 text-xl font-semibold text-[var(--success-text)]">
                <Zap className="h-4 w-4" />
                {formatTokenSpeed(summary?.avgOutputTokensPerSec)}
              </span>
              {summary && summary.costUsd > 0 && (
                <span className="font-mono-code text-[13px] font-medium text-[var(--fg)]">
                  {formatCostUsd(summary.costUsd)}
                </span>
              )}
            </div>
            <div className="mt-2 flex items-center justify-between text-[11px] text-[var(--fg-3)]">
              <span>
                首字{" "}
                <strong className="font-mono-code font-normal text-[var(--fg-2)]">
                  {formatDurationMs(summary?.avgTtftMs)}
                </strong>
              </span>
              <span>{summary?.folderCount ?? 0} 目录</span>
            </div>
          </div>
        </div>

        <TimelineChart
          buckets={data?.timeline ?? []}
          granularity={data?.granularity ?? "day"}
        />

        <div className="overflow-hidden rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-3.5 py-2.5">
            <div className="inline-flex rounded-[8px] border border-[var(--border)] bg-[var(--surface-2)] p-0.5">
              {(
                [
                  {
                    id: "project" as const,
                    label: "项目",
                    count: data?.byProject.length ?? 0,
                  },
                  {
                    id: "model" as const,
                    label: "模型",
                    count: data?.byModel.length ?? 0,
                  },
                  {
                    id: "folder" as const,
                    label: "目录",
                    count: data?.byFolder.length ?? 0,
                  },
                ]
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveBreakdownTab(tab.id)}
                  className={`rounded-[6px] px-3 py-1 text-[12px] transition ${
                    activeBreakdownTab === tab.id
                      ? "bg-[var(--surface)] font-medium text-[var(--fg)] shadow-[var(--shadow-card)]"
                      : "text-[var(--fg-3)] hover:text-[var(--fg)]"
                  }`}
                >
                  {tab.label} ({tab.count})
                </button>
              ))}
            </div>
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
