import React, { useEffect, useRef, useState } from "react";
import {
  getNextTurnIndex,
  getTurnRailRowHeightClass,
  type UserTurnNavItem,
} from "../lib/chatTurnNavigator";
import { offerContextMenu } from "../lib/contextMenu";

export interface ChatTurnNavigatorProps {
  sessionId: string;
  turns: readonly UserTurnNavItem[];
  activeTurnId: string | null;
  onJumpToTurn: (messageId: string) => void;
}

function scrollChildIntoContainer(
  container: HTMLElement | null,
  child: HTMLElement | null,
  align: "nearest" | "center" = "nearest"
): void {
  if (!container || !child) return;
  const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
  if (maxScrollTop <= 0) return;

  const containerRect = container.getBoundingClientRect();
  const childRect = child.getBoundingClientRect();
  const childTop = childRect.top - containerRect.top + container.scrollTop;
  const childBottom = childTop + childRect.height;

  if (align === "center") {
    const target =
      childTop - container.clientHeight / 2 + childRect.height / 2;
    container.scrollTop = Math.max(0, Math.min(maxScrollTop, target));
    return;
  }

  if (childTop < container.scrollTop) {
    container.scrollTop = Math.max(0, childTop);
  } else if (childBottom > container.scrollTop + container.clientHeight) {
    container.scrollTop = Math.min(
      maxScrollTop,
      childBottom - container.clientHeight
    );
  }
}

export const ChatTurnNavigator: React.FC<ChatTurnNavigatorProps> = ({
  sessionId,
  turns,
  activeTurnId,
  onJumpToTurn,
}) => {
  const [open, setOpen] = useState(false);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const railListRef = useRef<HTMLDivElement | null>(null);
  const popoverListRef = useRef<HTMLUListElement | null>(null);
  const barRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const popoverItemRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const closeTimerRef = useRef<number | null>(null);
  const hoverSourceRef = useRef<"rail" | "popover" | null>(null);
  const pointerInsideRef = useRef(false);

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  useEffect(() => {
    clearCloseTimer();
    setOpen(false);
    setHoveredId(null);
    hoverSourceRef.current = null;
    pointerInsideRef.current = false;
  }, [sessionId]);

  useEffect(() => {
    return () => {
      clearCloseTimer();
    };
  }, []);

  useEffect(() => {
    if (turns.length === 0) {
      clearCloseTimer();
      setOpen(false);
      setHoveredId(null);
      return;
    }
    if (hoveredId && !turns.some((item) => item.messageId === hoveredId)) {
      setHoveredId(null);
    }
  }, [turns, hoveredId]);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const handlePointerDownOutside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && navRef.current?.contains(target)) return;
      clearCloseTimer();
      setOpen(false);
      setHoveredId(null);
      hoverSourceRef.current = null;
    };
    document.addEventListener("pointerdown", handlePointerDownOutside);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDownOutside);
    };
  }, [open]);

  useEffect(() => {
    if (!activeTurnId) return;
    scrollChildIntoContainer(
      railListRef.current,
      barRefs.current.get(activeTurnId) ?? null,
      "nearest"
    );
  }, [activeTurnId, turns.length]);

  useEffect(() => {
    if (!open) return;
    const focusId = hoveredId ?? activeTurnId;
    if (!focusId) return;
    scrollChildIntoContainer(
      popoverListRef.current,
      popoverItemRefs.current.get(focusId) ?? null,
      "center"
    );
  }, [open]);

  useEffect(() => {
    if (!open || !hoveredId || hoverSourceRef.current !== "rail") return;
    scrollChildIntoContainer(
      popoverListRef.current,
      popoverItemRefs.current.get(hoveredId) ?? null,
      "nearest"
    );
  }, [open, hoveredId]);

  if (turns.length === 0) {
    return null;
  }

  const rowHeightClass = getTurnRailRowHeightClass(turns.length);
  const focusableId =
    activeTurnId && turns.some((item) => item.messageId === activeTurnId)
      ? activeTurnId
      : turns[turns.length - 1]!.messageId;

  const openPopover = () => {
    clearCloseTimer();
    setOpen(true);
  };

  const handleMouseEnterNav = () => {
    pointerInsideRef.current = true;
    openPopover();
  };

  const handleMouseLeaveNav = () => {
    pointerInsideRef.current = false;
    clearCloseTimer();
    if (typeof window === "undefined") {
      setOpen(false);
      setHoveredId(null);
      hoverSourceRef.current = null;
      return;
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
      setHoveredId(null);
      hoverSourceRef.current = null;
    }, 120);
  };

  const handleBarKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number
  ) => {
    if (event.key === "Escape") {
      event.preventDefault();
      clearCloseTimer();
      setOpen(false);
      setHoveredId(null);
      event.currentTarget.blur();
      return;
    }
    const nextIndex = getNextTurnIndex(event.key, index, turns.length);
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTurn = turns[nextIndex];
    if (!nextTurn) return;
    hoverSourceRef.current = "rail";
    setOpen(true);
    setHoveredId(nextTurn.messageId);
    barRefs.current.get(nextTurn.messageId)?.focus();
  };

  return (
    <div
      className={`pointer-events-none absolute inset-y-11 right-2.5 flex items-center ${
        open ? "z-30" : "z-10"
      }`}
    >
      <nav
        ref={navRef}
        aria-label="用户输入导航"
        data-chat-turn-navigator="true"
        onMouseEnter={handleMouseEnterNav}
        onMouseLeave={handleMouseLeaveNav}
        onBlur={(event) => {
          if (pointerInsideRef.current) return;
          const nextTarget = event.relatedTarget as Node | null;
          if (!nextTarget || !navRef.current?.contains(nextTarget)) {
            clearCloseTimer();
            setOpen(false);
            setHoveredId(null);
            hoverSourceRef.current = null;
          }
        }}
        className="group/rail pointer-events-auto relative flex max-h-full flex-col justify-center"
      >
        {open && (
          <div className="absolute top-1/2 right-full -translate-y-1/2 pr-2">
            <div className="w-[260px] max-w-[calc(100vw-88px)] overflow-hidden rounded-[11px] border border-[var(--border-strong)] bg-[var(--popover)]/95 p-1 shadow-[var(--shadow-popover)] backdrop-blur-md">
              <ul
                ref={popoverListRef}
                aria-label="用户输入列表"
                className="m-0 max-h-[min(calc(100vh-240px),340px)] list-none space-y-0.5 overflow-y-auto p-0"
              >
                {turns.map((turn) => {
                  const isActive = turn.messageId === activeTurnId;
                  const isHovered = turn.messageId === hoveredId;
                  return (
                    <li key={turn.messageId}>
                      <button
                        ref={(node) => {
                          if (node) {
                            popoverItemRefs.current.set(turn.messageId, node);
                          } else {
                            popoverItemRefs.current.delete(turn.messageId);
                          }
                        }}
                        type="button"
                        data-turn-item-id={turn.messageId}
                        aria-current={isActive ? "location" : undefined}
                        title={turn.label}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseEnter={() => {
                          hoverSourceRef.current = "popover";
                          setHoveredId(turn.messageId);
                        }}
                        onClick={() => onJumpToTurn(turn.messageId)}
                        onContextMenu={(event) => offerContextMenu(event, [
                          { label: "跳转到消息", run: () => onJumpToTurn(turn.messageId) },
                        ], navRef.current ?? event.currentTarget)}
                        className={`flex w-full cursor-pointer items-center gap-2 rounded-[7px] px-2 py-1.5 text-left text-[12px] outline-none transition ${
                          isActive
                            ? "bg-[var(--surface-2)] font-medium text-[var(--fg)]"
                            : isHovered
                            ? "bg-[var(--surface-hover)] text-[var(--fg)]"
                            : "text-[var(--fg-2)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                        }`}
                      >
                        <span
                          className={`font-mono-code min-w-4 shrink-0 text-right text-[10.5px] ${
                            isActive ? "text-[var(--fg)]" : "text-[var(--fg-4)]"
                          }`}
                        >
                          {turn.number}
                        </span>
                        <span className="min-w-0 flex-1 truncate">
                          {turn.label}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        )}

        <div
          ref={railListRef}
          className="flex min-h-0 max-h-[360px] flex-col items-end overflow-y-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {turns.map((turn) => {
            const isActive = turn.messageId === activeTurnId;
            const isHovered = turn.messageId === hoveredId;
            return (
              <button
                key={turn.messageId}
                ref={(node) => {
                  if (node) {
                    barRefs.current.set(turn.messageId, node);
                  } else {
                    barRefs.current.delete(turn.messageId);
                  }
                }}
                type="button"
                tabIndex={turn.messageId === focusableId ? 0 : -1}
                data-turn-bar-id={turn.messageId}
                aria-label={`跳转到第 ${turn.number} 条用户输入：${turn.label}`}
                aria-current={isActive ? "location" : undefined}
                onMouseEnter={() => {
                  hoverSourceRef.current = "rail";
                  setHoveredId(turn.messageId);
                }}
                onFocus={() => {
                  hoverSourceRef.current = "rail";
                  openPopover();
                  setHoveredId(turn.messageId);
                }}
                onKeyDown={(event) => handleBarKeyDown(event, turn.index)}
                onContextMenu={(event) => offerContextMenu(event, [
                  { label: "跳转到消息", run: () => onJumpToTurn(turn.messageId) },
                ])}
                onClick={() => onJumpToTurn(turn.messageId)}
                className={`flex w-7 shrink-0 cursor-pointer items-center justify-end pr-0.5 outline-none focus-visible:[&>span]:ring-2 focus-visible:[&>span]:ring-[var(--fg-3)] focus-visible:[&>span]:ring-offset-2 focus-visible:[&>span]:ring-offset-[var(--bg)] ${rowHeightClass}`}
              >
                <span
                  aria-hidden="true"
                  className={`block h-[2px] rounded-full transition-all duration-150 ${
                    isActive
                      ? "w-5 bg-[var(--fg)]"
                      : isHovered
                      ? "w-[18px] bg-[var(--fg-2)]"
                      : "w-3 bg-[var(--fg-4)]/85 group-hover/rail:bg-[var(--fg-3)]"
                  }`}
                />
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
};
