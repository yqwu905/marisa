import React, { useCallback, useEffect, useRef, useState } from "react";
import { offerContextMenu } from "../lib/contextMenu";
import type { SidebarSide } from "../lib/sidebarLayout";

const KEYBOARD_STEP = 16;
const KEYBOARD_FAST_STEP = 48;
const RESIZING_CLASS = "is-resizing-col";

interface SidebarResizeHandleProps {
  side: SidebarSide;
  width: number;
  minWidth: number;
  maxWidth: number;
  onResizeStart: (side: SidebarSide) => void;
  onResizeDrag: (
    side: SidebarSide,
    startWidth: number,
    startX: number,
    currentX: number
  ) => void;
  onResizeEnd: (side: SidebarSide) => void;
  onStep: (side: SidebarSide, delta: number) => void;
  onSetWidth: (side: SidebarSide, width: number) => void;
  onReset: (side: SidebarSide) => void;
}

export const SidebarResizeHandle: React.FC<SidebarResizeHandleProps> = ({
  side,
  width,
  minWidth,
  maxWidth,
  onResizeStart,
  onResizeDrag,
  onResizeEnd,
  onStep,
  onSetWidth,
  onReset,
}) => {
  const [dragging, setDragging] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  const stopActiveDrag = useCallback(() => {
    const cleanup = cleanupRef.current;
    if (cleanup) {
      cleanupRef.current = null;
      cleanup();
    }
  }, []);

  useEffect(() => {
    return () => {
      stopActiveDrag();
    };
  }, [stopActiveDrag]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;

    stopActiveDrag();

    const targetEl = e.currentTarget;
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startWidth = width;

    try {
      targetEl.setPointerCapture?.(pointerId);
    } catch {
      // ignore if pointer capture is unsupported
    }

    document.documentElement.classList.add(RESIZING_CLASS);
    setDragging(true);
    onResizeStart(side);

    const handlePointerMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      ev.preventDefault();
      onResizeDrag(side, startWidth, startX, ev.clientX);
    };

    const finish = (ev?: PointerEvent) => {
      if (ev && ev.pointerId !== pointerId) return;
      stopActiveDrag();
    };

    const handleBlur = () => {
      stopActiveDrag();
    };

    cleanupRef.current = () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", handleBlur);
      document.documentElement.classList.remove(RESIZING_CLASS);
      try {
        if (targetEl.hasPointerCapture?.(pointerId)) {
          targetEl.releasePointerCapture?.(pointerId);
        }
      } catch {
        // ignore pointer capture cleanup errors
      }
      setDragging(false);
      onResizeEnd(side);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", handleBlur);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? KEYBOARD_FAST_STEP : KEYBOARD_STEP;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      onStep(side, side === "left" ? -step : step);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      onStep(side, side === "left" ? step : -step);
    } else if (e.key === "Home") {
      e.preventDefault();
      onSetWidth(side, minWidth);
    } else if (e.key === "End") {
      e.preventDefault();
      onSetWidth(side, maxWidth);
    } else if (e.key === "Enter") {
      e.preventDefault();
      onReset(side);
    }
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={side === "left" ? "调整左侧边栏宽度" : "调整右侧边栏宽度"}
      aria-valuenow={width}
      aria-valuemin={minWidth}
      aria-valuemax={maxWidth}
      tabIndex={0}
      data-resize-handle={side}
      data-dragging={dragging ? "true" : undefined}
      onPointerDown={handlePointerDown}
      onDoubleClick={() => onReset(side)}
      onContextMenu={(event) => offerContextMenu(event, [
        { label: "加宽", disabled: width >= maxWidth, run: () => onStep(side, KEYBOARD_STEP) },
        { label: "缩窄", disabled: width <= minWidth, run: () => onStep(side, -KEYBOARD_STEP) },
        { label: "恢复默认宽度", run: () => onReset(side) },
      ])}
      onKeyDown={handleKeyDown}
      className="group relative z-20 w-0 shrink-0 select-none outline-none"
    >
      <div className="absolute inset-y-0 -left-[3px] -right-[4px] cursor-col-resize touch-none" />
      <div
        className={`pointer-events-none absolute inset-y-0 -left-px w-[2px] transition-colors duration-150 ${
          dragging
            ? "bg-[var(--fg-3)]"
            : "bg-transparent group-hover:bg-[var(--fg-4)] group-focus-visible:bg-[var(--fg-3)]"
        }`}
      />
    </div>
  );
};
