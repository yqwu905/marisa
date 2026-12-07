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
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";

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
        <span className="font-semibold text-[var(--fg)]">{name.slice(0, prefix.length)}</span>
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
  placeholder = "/data/projects/trainer",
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
          placeholder={serverId ? placeholder : "选择 SSH 服务器"}
          autoComplete="off"
          spellCheck={false}
          className="orca-input font-mono-code h-9 w-full pr-10 pl-3 text-[12.5px] disabled:cursor-not-allowed disabled:opacity-55"
        />
        {serverId && !disabled && (
          <button
            type="button"
            onClick={handleManualRefresh}
            title="刷新目录"
            className="orca-icon-btn absolute right-1.5 h-6.5 w-6.5"
          >
            {loading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
          </button>
        )}
      </div>

      {open && serverId && !disabled && (
        <div className="mt-1.5 overflow-hidden rounded-[10px] border border-[var(--border-strong)] bg-[var(--popover)] shadow-[var(--shadow-popover)]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg-drawer)] px-3 py-2 text-[11.5px]">
            <div className="flex min-w-0 items-center gap-1.5 text-[var(--fg-2)]">
              <span className="shrink-0 text-[var(--fg-3)]">
                {serverLabel ? `${serverLabel}:` : "目录:"}
              </span>
              <span
                className="font-mono-code truncate text-[var(--fg)]"
                title={result?.searchDir ?? value}
              >
                {loading ? "探测中…" : result?.searchDir ?? (value || "~")}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {result?.resolvedHome && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => jumpToDirectory(result.resolvedHome)}
                  title={result.resolvedHome}
                  className="orca-btn-ghost h-6 px-2 text-[11px]"
                >
                  <Home className="h-3 w-3" />~
                </button>
              )}
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => jumpToDirectory("/")}
                className="orca-btn-ghost font-mono-code h-6 px-2 text-[11px]"
              >
                /
              </button>
              {freshResult?.searchDir && freshResult.searchDir !== "/" && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => jumpToDirectory(parentDirectory(freshResult.searchDir))}
                  className="orca-btn-ghost h-6 px-2 text-[11px]"
                >
                  <CornerUpLeft className="h-3 w-3" />
                  上级
                </button>
              )}
            </div>
          </div>

          {!freshResult && !error ? (
            <div className="flex items-center gap-2 px-3 py-3.5 text-[12.5px] text-[var(--fg-3)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              探测中…
            </div>
          ) : error ? (
            <div className="flex items-start justify-between gap-2 bg-[var(--danger-bg)] px-3 py-2.5 text-[12px] text-[var(--danger)]">
              <div className="flex min-w-0 items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="min-w-0 break-words">
                  <div className="font-medium">探测失败</div>
                  <div className="mt-0.5 text-[11.5px] opacity-85">{error}</div>
                </div>
              </div>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleManualRefresh}
                className="orca-btn-ghost h-6.5 shrink-0 px-2 text-[11.5px]"
              >
                重试
              </button>
            </div>
          ) : freshResult && freshEntries.length === 0 ? (
            <div className="px-3 py-3 text-[12px] text-[var(--fg-3)]">无下级目录</div>
          ) : (
            <div className="max-h-56 overflow-y-auto p-1.5">
              {freshEntries.map((entry, idx) => {
                const isActive = idx === activeIndex;
                return (
                  <div
                    key={entry.path}
                    data-context-keep-focus
                    onMouseEnter={() => setActiveIndex(idx)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => selectCandidate(entry, false)}
                    onContextMenu={(event) => offerContextMenu(event, [
                      { label: "选择目录", run: () => selectCandidate(entry, false) },
                      { label: "浏览子目录", run: () => selectCandidate(entry, true) },
                      copyMenuItem("复制目录路径", entry.path),
                    ])}
                    className={`flex cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-[12.5px] transition ${
                      isActive
                        ? "bg-[var(--surface-2)] text-[var(--fg)]"
                        : "text-[var(--fg-2)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {entry.isSymlink ? (
                        <FolderSymlink className="h-3.5 w-3.5 shrink-0 text-[var(--info)]" />
                      ) : (
                        <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
                      )}
                      <span className="font-mono-code truncate">
                        {renderHighlightedName(entry.name, freshResult?.prefix ?? "")}
                      </span>
                      {entry.isSymlink && (
                        <span className="shrink-0 rounded bg-[var(--info-bg)] px-1.5 py-0.5 text-[10.5px] text-[var(--info)]">
                          软链
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="font-mono-code hidden max-w-[200px] truncate text-[11.5px] text-[var(--fg-3)] sm:inline">
                        {entry.path}
                      </span>
                      <button
                        type="button"
                        aria-label="浏览子目录"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => {
                          e.stopPropagation();
                          selectCandidate(entry, true);
                        }}
                        className="orca-icon-btn h-6 w-6"
                      >
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {freshResult?.truncated && (
            <div className="border-t border-[var(--border)] bg-[var(--bg-drawer)] px-3 py-1.5 text-[11px] text-[var(--warning-text)]">
              已截断
            </div>
          )}
        </div>
      )}
    </div>
  );
};
