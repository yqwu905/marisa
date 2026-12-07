import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SessionContextUsage, SessionTokenStats } from "@marisa/shared";
import type { LiveStreamingSpeed } from "../state/useMarisaStore";
import type { ModelOption } from "../lib/modelOptions";
import {
  computeContextPopoverPosition,
  formatApproxCompactCount,
  formatContextDurationZh,
  formatContextTps,
  formatExactTokensWithUnit,
  resolveContextStatusViewModel,
  type ContextSeverity,
  type ContextStatusViewModel,
} from "../lib/contextStatus";

export interface ComposerContextStatusProps {
  sessionId: string;
  sessionStats: SessionTokenStats | null | undefined;
  liveContextUsage?: SessionContextUsage | null;
  liveSpeed?: LiveStreamingSpeed | null;
  effectiveModelOption?: ModelOption | null;
  modelCatalog?: ReadonlyMap<string, ModelOption>;
  onOpen?: () => void;
  compact?: boolean;
  className?: string;
}

function ringStrokeColor(severity: ContextSeverity): string {
  switch (severity) {
    case "danger":
      return "var(--danger)";
    case "warning":
      return "var(--warning)";
    default:
      return "var(--info)";
  }
}

function severityTextClass(severity: ContextSeverity): string {
  switch (severity) {
    case "danger":
      return "text-[var(--danger)]";
    case "warning":
      return "text-[var(--warning-text)]";
    default:
      return "text-[var(--fg-2)]";
  }
}

const ContextProgressRing: React.FC<{
  percent: number;
  severity: ContextSeverity;
  size: number;
}> = ({ percent, severity, size }) => {
  const strokeWidth = 2;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(0, Math.min(100, percent));
  const offset = circumference * (1 - clamped / 100);

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
      className="shrink-0 -rotate-90"
    >
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="var(--border-strong)"
        strokeWidth={strokeWidth}
      />
      {clamped > 0 && (
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={ringStrokeColor(severity)}
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          className="transition-[stroke-dashoffset,stroke] duration-200"
        />
      )}
    </svg>
  );
};

export const ComposerContextCard: React.FC<{ view: ContextStatusViewModel }> = ({
  view,
}) => {
  const percentClass =
    view.severity === "danger"
      ? "text-[var(--danger)]"
      : view.severity === "warning"
      ? "text-[var(--warning-text)]"
      : "text-[var(--fg)]";

  const breakdownRows = [
    {
      key: "system",
      label: "系统提示词",
      dotClass: "bg-[var(--fg-4)]",
      value: formatApproxCompactCount(view.systemPromptTokens),
    },
    {
      key: "tools",
      label: "工具定义",
      dotClass: "bg-[var(--violet)]",
      value: formatApproxCompactCount(view.toolDefinitionsTokens),
    },
    {
      key: "conversation",
      label: "对话消息",
      dotClass: "bg-[var(--info)]",
      value: formatApproxCompactCount(view.conversationTokens),
    },
  ];

  const barSegments = [
    {
      key: "system",
      pct: view.segments.systemPct,
      barClass: "bg-[var(--fg-4)]",
    },
    {
      key: "tools",
      pct: view.segments.toolsPct,
      barClass: "bg-[var(--violet)]",
    },
    {
      key: "conversation",
      pct: view.segments.conversationPct,
      barClass: "bg-[var(--info)]",
    },
    {
      key: "fallback",
      pct: view.segments.fallbackPct,
      barClass: "bg-[var(--info)]",
    },
  ].filter((segment) => segment.pct > 0);

  return (
    <div className="space-y-3">
      {/* Context Usage Header + Segmented Bar + Breakdown */}
      <div>
        <div className="flex items-baseline justify-between gap-3">
          <div className="flex items-baseline gap-1.5">
            <span className="text-[12px] font-medium text-[var(--fg-3)]">
              上下文已用
            </span>
            <span className={`font-mono-code text-[12.5px] font-semibold ${percentClass}`}>
              {view.displayPercent != null ? `${view.displayPercent}%` : "--"}
            </span>
          </div>
          <span className="font-mono-code text-[12px] font-medium text-[var(--fg)]">
            {view.usageRatioLabel}
          </span>
        </div>

        <div className="mt-2.5 flex h-[6px] w-full items-center gap-[2px] overflow-hidden rounded-full bg-[var(--surface-2)]">
          {barSegments.map((segment) => (
            <div
              key={segment.key}
              style={{ width: `${segment.pct}%` }}
              className={`h-full min-w-[3px] rounded-full transition-[width] duration-200 ${segment.barClass}`}
            />
          ))}
        </div>

        <div className="mt-2.5 space-y-1.5">
          {breakdownRows.map((row) => (
            <div
              key={row.key}
              className="flex items-center justify-between gap-3 text-[12px]"
            >
              <span className="inline-flex items-center gap-2 text-[var(--fg-2)]">
                <span
                  aria-hidden="true"
                  className={`h-2.5 w-2.5 shrink-0 rounded-[3px] ${row.dotClass}`}
                />
                <span>{row.label}</span>
              </span>
              <span className="font-mono-code text-[12px] font-medium text-[var(--fg)]">
                {row.value}
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* Session Statistics */}
      <div className="border-t border-[var(--border)] pt-3">
        <div className="mb-2 text-[11.5px] font-semibold text-[var(--fg-3)]">
          会话统计
        </div>
        <div className="grid grid-cols-2 gap-x-4 gap-y-2.5">
          <div className="min-w-0">
            <div className="truncate text-[11.5px] text-[var(--fg-3)]">模型用时</div>
            <div className="font-mono-code mt-0.5 truncate text-[13.5px] font-semibold leading-snug text-[var(--fg)]">
              {formatContextDurationZh(view.modelDurationMs)}
            </div>
          </div>
          <div className="min-w-0">
            <div className="truncate text-[11.5px] text-[var(--fg-3)]">
              工具调用用时
            </div>
            <div className="font-mono-code mt-0.5 truncate text-[13.5px] font-semibold leading-snug text-[var(--fg)]">
              {formatContextDurationZh(view.toolDurationMs)}
            </div>
          </div>
          <div className="min-w-0">
            <div className="truncate text-[11.5px] text-[var(--fg-3)]">
              首 token 平均
            </div>
            <div className="font-mono-code mt-0.5 truncate text-[13.5px] font-semibold leading-snug text-[var(--fg)]">
              {formatContextDurationZh(view.avgTtftMs)}
            </div>
          </div>
          <div className="min-w-0">
            <div className="truncate text-[11.5px] text-[var(--fg-3)]">输出速度</div>
            <div className="font-mono-code mt-0.5 truncate text-[13.5px] font-semibold leading-snug text-[var(--fg)]">
              {formatContextTps(view.outputTokensPerSec)}
            </div>
          </div>
        </div>
      </div>

      {/* Token Usage */}
      <div className="pt-0.5">
        <div className="mb-2 text-[11.5px] font-semibold text-[var(--fg-3)]">
          Token 用量
        </div>
        <div className="grid grid-cols-2 gap-x-4 gap-y-2.5">
          <div className="min-w-0">
            <div className="truncate text-[11.5px] text-[var(--fg-3)]">缓存命中</div>
            <div className="font-mono-code mt-0.5 truncate text-[13.5px] font-semibold leading-snug text-[var(--fg)]">
              {view.cacheHitPercent != null ? `${view.cacheHitPercent}%` : "--"}
            </div>
          </div>
          <div className="min-w-0">
            <div className="truncate text-[11.5px] text-[var(--fg-3)]">未缓存输入</div>
            <div
              title={formatExactTokensWithUnit(view.uncachedInputTokens)}
              className="font-mono-code mt-0.5 truncate text-[13.5px] font-semibold leading-snug text-[var(--fg)]"
            >
              {formatExactTokensWithUnit(view.uncachedInputTokens)}
            </div>
          </div>
          <div className="min-w-0">
            <div className="truncate text-[11.5px] text-[var(--fg-3)]">缓存读取</div>
            <div
              title={formatExactTokensWithUnit(view.cacheReadTokens)}
              className="font-mono-code mt-0.5 truncate text-[13.5px] font-semibold leading-snug text-[var(--fg)]"
            >
              {formatExactTokensWithUnit(view.cacheReadTokens)}
            </div>
          </div>
          <div className="min-w-0">
            <div className="truncate text-[11.5px] text-[var(--fg-3)]">输出</div>
            <div
              title={formatExactTokensWithUnit(view.outputTokens)}
              className="font-mono-code mt-0.5 truncate text-[13.5px] font-semibold leading-snug text-[var(--fg)]"
            >
              {formatExactTokensWithUnit(view.outputTokens)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export const ComposerContextStatus: React.FC<ComposerContextStatusProps> = ({
  sessionId,
  sessionStats,
  liveContextUsage,
  liveSpeed,
  effectiveModelOption,
  modelCatalog,
  onOpen,
  compact = false,
  className = "",
}) => {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const popoverId = useId();
  const [pinned, setPinned] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);

  const isOpen = pinned || hoverOpen;

  const clearTimers = () => {
    if (openTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  useEffect(() => {
    clearTimers();
    setPinned(false);
    setHoverOpen(false);
  }, [sessionId]);

  useEffect(() => {
    return () => {
      clearTimers();
    };
  }, []);

  const view = useMemo(
    () =>
      resolveContextStatusViewModel({
        sessionStats,
        liveContextUsage,
        liveSpeed,
        effectiveModelOption,
        modelCatalog,
      }),
    [sessionStats, liveContextUsage, liveSpeed, effectiveModelOption, modelCatalog]
  );

  useEffect(() => {
    if (isOpen) {
      onOpenRef.current?.();
    }
  }, [isOpen]);

  useEffect(() => {
    if (pinned) {
      popoverRef.current?.focus({ preventScroll: true });
    }
  }, [pinned]);

  useLayoutEffect(() => {
    if (!isOpen || !triggerRef.current || !popoverRef.current) return;
    const position = () => {
      const anchor = triggerRef.current?.getBoundingClientRect();
      const popup = popoverRef.current;
      if (!anchor || !popup) return;
      Object.assign(
        popup.style,
        computeContextPopoverPosition({
          anchor,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        })
      );
    };
    position();
    window.addEventListener("resize", position);
    document.addEventListener("scroll", position, true);
    return () => {
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", position, true);
    };
  }, [isOpen, view.usageRatioLabel]);

  useEffect(() => {
    if (!isOpen) return;
    const handleOutside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (popoverRef.current?.contains(target) ||
          triggerRef.current?.contains(target))
      ) {
        return;
      }
      clearTimers();
      setPinned(false);
      setHoverOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const active = document.activeElement;
      const ownedFocus = Boolean(
        active &&
          (popoverRef.current?.contains(active) ||
            triggerRef.current?.contains(active))
      );
      clearTimers();
      setPinned(false);
      setHoverOpen(false);
      if (ownedFocus) {
        event.preventDefault();
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", handleOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handleOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen]);

  const scheduleHoverOpen = () => {
    if (typeof window === "undefined") return;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (pinned || hoverOpen) return;
    if (openTimerRef.current !== null) return;
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      setHoverOpen(true);
    }, 180);
  };

  const scheduleHoverClose = () => {
    if (typeof window === "undefined") return;
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (pinned) return;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setHoverOpen(false);
    }, 160);
  };

  const handleToggleClick = () => {
    clearTimers();
    if (pinned) {
      setPinned(false);
      setHoverOpen(false);
    } else {
      setPinned(true);
      setHoverOpen(false);
    }
  };

  const ariaLabel = `上下文已用 ${view.triggerLabel}`;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? popoverId : undefined}
        onClick={handleToggleClick}
        onMouseEnter={scheduleHoverOpen}
        onMouseLeave={scheduleHoverClose}
        className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] font-medium outline-none transition hover:bg-[var(--surface-2)] hover:text-[var(--fg)] aria-expanded:bg-[var(--surface-2)] aria-expanded:text-[var(--fg)] focus-visible:bg-[var(--surface-2)] focus-visible:ring-1 focus-visible:ring-[var(--fg-3)] ${
          compact ? "h-6 px-1.5 text-[11px]" : "h-7 px-2 text-[12px]"
        } ${severityTextClass(view.severity)} ${className}`}
      >
        <ContextProgressRing
          percent={view.clampedPercent}
          severity={view.severity}
          size={compact ? 13 : 14}
        />
        <span className="font-mono-code leading-none">{view.triggerLabel}</span>
      </button>

      {isOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            id={popoverId}
            role="dialog"
            tabIndex={-1}
            aria-label="上下文状态"
            onMouseEnter={scheduleHoverOpen}
            onMouseLeave={scheduleHoverClose}
            onKeyDown={(event) => {
              if (event.key === "Escape" || event.key === "Tab") {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                }
                clearTimers();
                setPinned(false);
                setHoverOpen(false);
                triggerRef.current?.focus();
              }
            }}
            className="fixed z-[75] overflow-y-auto rounded-[10px] border border-[var(--border-strong)] bg-[var(--popover)] p-3.5 text-[12px] text-[var(--fg)] shadow-[var(--shadow-popover)] outline-none focus-visible:border-[var(--fg-3)]"
          >
            <ComposerContextCard view={view} />
          </div>,
          document.body
        )}
    </>
  );
};
