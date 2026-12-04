import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronRight,
  CornerUpLeft,
  Folder,
  FolderSymlink,
  Home,
  Loader2,
  RefreshCw,
} from "lucide-react";
import type { SshDirectoryCandidate, SshPathCompletionResult } from "@marisa/shared";

interface SshPathAutocompleteInputProps {
  serverId: string;
  serverLabel?: string;
  value: string;
  onChange: (nextPath: string) => void;
  onComplete: (
    serverId: string,
    pathInput?: string,
    limit?: number
  ) => Promise<SshPathCompletionResult>;
  onResolvedHomeChange?: (serverId: string, resolvedHome: string | null) => void;
  disabled?: boolean;
  required?: boolean;
  placeholder?: string;
  autoOpenOnInitialMount?: boolean;
}

interface ProbeState {
  serverId: string;
  query: string;
  result: SshPathCompletionResult;
}

function parentDirectory(dir: string): string {
  const trimmed = dir.replace(/\/+$/, "");
  if (!trimmed || trimmed === "/") return "/";
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx);
}

function renderHighlightedName(name: string, prefix: string): React.ReactNode {
  if (!prefix) return name;
  if (name.toLowerCase().startsWith(prefix.toLowerCase())) {
    return (
      <>
        <span className="font-semibold text-indigo-300">{name.slice(0, prefix.length)}</span>
        <span>{name.slice(prefix.length)}</span>
      </>
    );
  }
  return name;
}

export const SshPathAutocompleteInput: React.FC<SshPathAutocompleteInputProps> = ({
  serverId,
  serverLabel,
  value,
  onChange,
  onComplete,
  onResolvedHomeChange,
  disabled = false,
  required = true,
  placeholder = "/data/projects/trainer（支持 ~ 与路径自动补全）",
  autoOpenOnInitialMount = true,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const reqSeqRef = useRef(0);
  const debounceTimerRef = useRef<number | null>(null);
  // Tracks the probe query expected for the current `value` (differs only when user clicked
  // a candidate `/data` and we immediately probe its children `/data/` while keeping input clean).
  const expectedQueryForValueRef = useRef<{ value: string; query: string } | null>(null);
  // Distinguishes initial mount (in edit mode, wait for focus or explicit server change)
  // from user actively switching to a different SSH server.
  const prevServerIdRef = useRef<string>(autoOpenOnInitialMount ? "" : serverId);
  // Avoid firing duplicate probes for the same (serverId, query) pair.
  const lastScheduledRef = useRef<{ serverId: string; query: string } | null>(null);
  const inFlightRef = useRef(false);

  const [open, setOpen] = useState(
    () => autoOpenOnInitialMount && Boolean(serverId) && !disabled
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probeState, setProbeState] = useState<ProbeState | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);

  const clearTimer = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const invalidateInFlight = useCallback(() => {
    reqSeqRef.current += 1;
    clearTimer();
    if (inFlightRef.current) {
      inFlightRef.current = false;
      lastScheduledRef.current = null;
    }
  }, [clearTimer]);

  const executeProbe = useCallback(
    async (targetServerId: string, query: string) => {
      if (!targetServerId || disabled) return;
      clearTimer();
      const seq = ++reqSeqRef.current;
      inFlightRef.current = true;
      lastScheduledRef.current = { serverId: targetServerId, query };
      setLoading(true);
      setError(null);
      try {
        const res = await onComplete(targetServerId, query, 50);
        if (seq !== reqSeqRef.current) return;
        inFlightRef.current = false;
        setProbeState({ serverId: targetServerId, query, result: res });
        setActiveIndex(-1);
        onResolvedHomeChange?.(targetServerId, res.resolvedHome);
      } catch (e) {
        if (seq !== reqSeqRef.current) return;
        inFlightRef.current = false;
        lastScheduledRef.current = null;
        setProbeState(null);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [clearTimer, disabled, onComplete, onResolvedHomeChange]
  );

  // Cancel any in-flight request on unmount
  useEffect(() => {
    return () => {
      invalidateInFlight();
    };
  }, [invalidateInFlight]);

  // Close dropdown on outside click
  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, []);

  // Single unified scheduling effect for server switches, open state, disabled state, and input changes.
  useEffect(() => {
    if (disabled || !serverId) {
      invalidateInFlight();
      prevServerIdRef.current = serverId;
      expectedQueryForValueRef.current = null;
      lastScheduledRef.current = null;
      setProbeState(null);
      setError(null);
      setLoading(false);
      setActiveIndex(-1);
      setOpen(false);
      return;
    }

    const serverChanged = prevServerIdRef.current !== serverId;
    if (serverChanged) {
      prevServerIdRef.current = serverId;
      invalidateInFlight();
      expectedQueryForValueRef.current = null;
      lastScheduledRef.current = null;
      setProbeState(null);
      setError(null);
      setActiveIndex(-1);
      // Opening dropdown & scheduling probe through the single timer avoids
      // firing a duplicate probe under React StrictMode double-mount.
      if (!open) {
        setOpen(true);
      }
      setLoading(true);
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        void executeProbe(serverId, value);
      }, 20);
      return () => {
        clearTimer();
      };
    }

    if (!open) {
      invalidateInFlight();
      setLoading(false);
      return;
    }

    const expected = expectedQueryForValueRef.current;
    const effectiveQuery =
      expected && expected.value === value ? expected.query : value;
    if (expected && expected.value !== value) {
      expectedQueryForValueRef.current = null;
    }

    // If we already scheduled/fetched this exact (serverId, effectiveQuery), do not fire a duplicate probe.
    if (
      lastScheduledRef.current &&
      lastScheduledRef.current.serverId === serverId &&
      lastScheduledRef.current.query === effectiveQuery
    ) {
      return;
    }

    // Immediately invalidate any older in-flight response & stale candidates before debouncing.
    invalidateInFlight();
    setActiveIndex(-1);
    setError(null);

    const immediate =
      effectiveQuery === "" || effectiveQuery.endsWith("/") || effectiveQuery === "~";
    setLoading(true);
    debounceTimerRef.current = window.setTimeout(
      () => {
        debounceTimerRef.current = null;
        void executeProbe(serverId, effectiveQuery);
      },
      immediate ? 30 : 220
    );

    return () => {
      clearTimer();
    };
  }, [clearTimer, disabled, executeProbe, invalidateInFlight, open, serverId, value]);

  const expectedQuery =
    expectedQueryForValueRef.current && expectedQueryForValueRef.current.value === value
      ? expectedQueryForValueRef.current.query
      : value;

  const isFresh =
    probeState !== null &&
    probeState.serverId === serverId &&
    probeState.query === expectedQuery &&
    !loading;

  const freshResult = isFresh && probeState ? probeState.result : null;
  const result =
    probeState !== null && probeState.serverId === serverId ? probeState.result : null;
  const freshEntries: SshDirectoryCandidate[] = freshResult?.entries ?? [];

  const selectCandidate = useCallback(
    (entry: SshDirectoryCandidate, drillDown: boolean) => {
      if (!isFresh) return;
      const nextValue = drillDown
        ? entry.path === "/"
          ? "/"
          : `${entry.path}/`
        : entry.path;
      const probeTarget = entry.path === "/" ? "/" : `${entry.path}/`;
      expectedQueryForValueRef.current = { value: nextValue, query: probeTarget };
      lastScheduledRef.current = null;
      onChange(nextValue);
      setOpen(true);
      setActiveIndex(-1);
      void executeProbe(serverId, probeTarget);
      inputRef.current?.focus();
    },
    [executeProbe, isFresh, onChange, serverId]
  );

  const jumpToDirectory = useCallback(
    (dirPath: string) => {
      const normalized = dirPath === "/" ? "/" : dirPath.replace(/\/+$/, "");
      const withSlash = normalized === "/" ? "/" : `${normalized}/`;
      expectedQueryForValueRef.current = { value: withSlash, query: withSlash };
      lastScheduledRef.current = null;
      onChange(withSlash);
      setOpen(true);
      setActiveIndex(-1);
      void executeProbe(serverId, withSlash);
      inputRef.current?.focus();
    },
    [executeProbe, onChange, serverId]
  );

  const handleManualRefresh = () => {
    if (disabled || !serverId) return;
    expectedQueryForValueRef.current = null;
    lastScheduledRef.current = null;
    setOpen(true);
    void executeProbe(serverId, value);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled || !serverId) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      if (freshEntries.length > 0) {
        setActiveIndex((prev) => (prev + 1) % freshEntries.length);
      }
      return;
    }

    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (open && freshEntries.length > 0) {
        setActiveIndex((prev) => (prev <= 0 ? freshEntries.length - 1 : prev - 1));
      }
      return;
    }

    if (e.key === "Tab" && open && isFresh && freshEntries.length > 0) {
      e.preventDefault();
      const target = freshEntries[activeIndex >= 0 ? activeIndex : 0];
      if (target) {
        selectCandidate(target, true);
      }
      return;
    }

    if (
      e.key === "Enter" &&
      open &&
      isFresh &&
      activeIndex >= 0 &&
      freshEntries[activeIndex]
    ) {
      e.preventDefault();
      selectCandidate(freshEntries[activeIndex], false);
      return;
    }

    if (e.key === "Escape" && open) {
      e.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div ref={containerRef} className="relative">
      <div className="relative flex items-center">
        <input
          ref={inputRef}
          required={required}
          disabled={disabled}
          value={value}
          onFocus={() => {
            if (disabled || !serverId) return;
            setOpen(true);
          }}
          onChange={(e) => {
            expectedQueryForValueRef.current = null;
            lastScheduledRef.current = null;
            onChange(e.target.value);
            if (!disabled && serverId) {
              setOpen(true);
            }
          }}
          onKeyDown={handleKeyDown}
          placeholder={serverId ? placeholder : "请先选择 SSH 服务器..."}
          autoComplete="off"
          spellCheck={false}
          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 py-2 pr-10 pl-3 font-mono-code text-[13px] text-zinc-100 outline-none transition focus:border-indigo-500 disabled:cursor-not-allowed disabled:opacity-55"
        />
        {serverId && !disabled && (
          <button
            type="button"
            onClick={handleManualRefresh}
            title="探测远端匹配目录"
            className="absolute right-2 rounded-md p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
            ) : (
              <RefreshCw className="h-4 w-4" />
            )}
          </button>
        )}
      </div>

      {open && serverId && !disabled && (
        <div className="mt-1.5 overflow-hidden rounded-xl border border-zinc-700/90 bg-[#121218] shadow-xl shadow-black/50">
          {/* Header bar: current probed directory + quick navigation */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/75 px-3 py-2 text-[12px]">
            <div className="flex min-w-0 items-center gap-1.5 text-zinc-300">
              <span className="shrink-0 text-zinc-400">
                {serverLabel ? `${serverLabel}:` : "远端目录:"}
              </span>
              <span
                className="truncate font-mono-code text-indigo-300"
                title={result?.searchDir ?? value}
              >
                {loading
                  ? "正在探测匹配路径..."
                  : result?.searchDir ?? (value || "~")}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {result?.resolvedHome && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => jumpToDirectory(result.resolvedHome)}
                  title={`跳到主目录 (${result.resolvedHome})`}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-700/80 bg-zinc-900 px-2 py-0.5 text-[11.5px] font-medium text-zinc-200 transition hover:bg-zinc-800"
                >
                  <Home className="h-3.5 w-3.5 text-sky-400" />~
                </button>
              )}
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => jumpToDirectory("/")}
                title="跳到根目录 (/)"
                className="rounded-md border border-zinc-700/80 bg-zinc-900 px-2 py-0.5 font-mono-code text-[11.5px] font-medium text-zinc-200 transition hover:bg-zinc-800"
              >
                /
              </button>
              {freshResult?.searchDir && freshResult.searchDir !== "/" && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => jumpToDirectory(parentDirectory(freshResult.searchDir))}
                  title="返回上一级目录"
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-700/80 bg-zinc-900 px-2 py-0.5 text-[11.5px] font-medium text-zinc-200 transition hover:bg-zinc-800"
                >
                  <CornerUpLeft className="h-3.5 w-3.5" />
                  上级
                </button>
              )}
            </div>
          </div>

          {/* Body: Loading / Error / Fresh Candidate List */}
          {!freshResult && !error ? (
            <div className="flex items-center gap-2 px-3.5 py-4 text-[13px] text-zinc-400">
              <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
              正在连接服务器并探测匹配目录...
            </div>
          ) : error ? (
            <div className="flex items-start justify-between gap-2.5 bg-rose-950/25 px-3.5 py-3 text-[12.5px] text-rose-200">
              <div className="flex min-w-0 items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div className="min-w-0 break-words">
                  <div className="font-medium">自动探测失败（仍可手动输入绝对路径）</div>
                  <div className="mt-0.5 text-[12px] text-rose-200/80">{error}</div>
                </div>
              </div>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleManualRefresh}
                className="shrink-0 rounded-md border border-rose-400/40 px-2.5 py-1 text-[12px] font-medium text-rose-200 hover:bg-rose-500/20"
              >
                重试
              </button>
            </div>
          ) : freshResult && freshEntries.length === 0 ? (
            <div className="px-3.5 py-3.5 text-[12.5px] text-zinc-400">
              {freshResult.prefix
                ? `在 ${freshResult.searchDir} 中未找到以 "${freshResult.prefix}" 开头的子目录`
                : `${freshResult.searchDir} 下没有下级子目录，可直接使用当前路径`}
            </div>
          ) : (
            <div className="max-h-56 overflow-y-auto p-1.5">
              {freshEntries.map((entry, idx) => {
                const isActive = idx === activeIndex;
                return (
                  <div
                    key={entry.path}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => selectCandidate(entry, false)}
                    className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[13px] transition ${
                      isActive
                        ? "bg-indigo-500/20 text-zinc-100"
                        : "text-zinc-200 hover:bg-zinc-800/70"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {entry.isSymlink ? (
                        <FolderSymlink className="h-4 w-4 shrink-0 text-sky-400" />
                      ) : (
                        <Folder className="h-4 w-4 shrink-0 text-amber-400/90" />
                      )}
                      <span className="truncate font-mono-code">
                        {renderHighlightedName(entry.name, freshResult?.prefix ?? "")}
                      </span>
                      {entry.isSymlink && (
                        <span className="shrink-0 rounded bg-sky-500/15 px-1.5 py-0.5 text-[11px] text-sky-300">
                          软链
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="hidden max-w-[220px] truncate font-mono-code text-[12px] text-zinc-500 sm:inline">
                        {entry.path}
                      </span>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => {
                          e.stopPropagation();
                          selectCandidate(entry, true);
                        }}
                        title="进入下级目录"
                        className="rounded p-1 text-zinc-400 hover:bg-zinc-700/80 hover:text-zinc-100"
                      >
                        <ChevronRight className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Footer hint */}
          <div className="flex items-center justify-between border-t border-zinc-800/80 bg-zinc-900/50 px-3 py-1.5 text-[11.5px] text-zinc-400">
            <span>点击选中目录并探测下级 · ↑↓ 选择 · Tab 进入下级 · Esc 收起</span>
            {freshResult?.truncated && (
              <span className="text-amber-300">结果已截断，继续输入可缩小范围</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
