import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type SidebarSide = "left" | "right";

export interface SidebarWidths {
  left: number;
  right: number;
}

export interface SidebarWidthBounds {
  readonly default: number;
  readonly min: number;
  readonly max: number;
}

export const SIDEBAR_WIDTH_BOUNDS: Record<SidebarSide, SidebarWidthBounds> = {
  left: { default: 272, min: 200, max: 480 },
  right: { default: 320, min: 240, max: 600 },
};

export const MIN_CENTER_WIDTH = 360;

export const SIDEBAR_STORAGE_KEYS: Record<SidebarSide, string> = {
  left: "marisa.sidebar.leftWidth",
  right: "marisa.sidebar.rightWidth",
};

export function clampWidth(value: number, min: number, max: number): number {
  const upper = Math.max(min, max);
  return Math.min(upper, Math.max(min, Math.round(value)));
}

export function clampSidebarWidth(side: SidebarSide, value: number): number {
  const bounds = SIDEBAR_WIDTH_BOUNDS[side];
  if (!Number.isFinite(value)) {
    return bounds.default;
  }
  return clampWidth(value, bounds.min, bounds.max);
}

function getDefaultStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function readStoredSidebarWidth(
  side: SidebarSide,
  storage?: Pick<Storage, "getItem"> | null
): number {
  const bounds = SIDEBAR_WIDTH_BOUNDS[side];
  const target = storage === undefined ? getDefaultStorage() : storage;
  if (!target) return bounds.default;
  try {
    const raw = target.getItem(SIDEBAR_STORAGE_KEYS[side]);
    if (raw === null || raw.trim() === "") {
      return bounds.default;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return bounds.default;
    }
    return clampSidebarWidth(side, parsed);
  } catch {
    return bounds.default;
  }
}

export function writeStoredSidebarWidth(
  side: SidebarSide,
  width: number,
  storage?: Pick<Storage, "setItem"> | null
): void {
  const target = storage === undefined ? getDefaultStorage() : storage;
  if (!target) return;
  try {
    target.setItem(SIDEBAR_STORAGE_KEYS[side], String(clampSidebarWidth(side, width)));
  } catch {
    // ignore storage errors
  }
}

export function readStoredSidebarWidths(
  storage?: Pick<Storage, "getItem"> | null
): SidebarWidths {
  return {
    left: readStoredSidebarWidth("left", storage),
    right: readStoredSidebarWidth("right", storage),
  };
}

export function getSidebarDragMax(
  side: SidebarSide,
  otherEffectiveWidth: number,
  viewportWidth: number,
  rightVisible: boolean
): number {
  const bounds = SIDEBAR_WIDTH_BOUNDS[side];
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return bounds.max;
  }
  const reservedOther =
    side === "left"
      ? rightVisible
        ? Math.max(0, otherEffectiveWidth)
        : 0
      : Math.max(0, otherEffectiveWidth);
  const available = Math.floor(viewportWidth - MIN_CENTER_WIDTH - reservedOther);
  return clampWidth(available, bounds.min, bounds.max);
}

export function resolveEffectiveSidebarWidths(
  preferred: SidebarWidths,
  viewportWidth: number,
  rightVisible: boolean
): SidebarWidths {
  const left = clampSidebarWidth("left", preferred.left);
  const right = clampSidebarWidth("right", preferred.right);

  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return { left, right };
  }

  const budget = Math.floor(viewportWidth - MIN_CENTER_WIDTH);
  if (!rightVisible) {
    const maxLeft = clampWidth(
      budget,
      SIDEBAR_WIDTH_BOUNDS.left.min,
      SIDEBAR_WIDTH_BOUNDS.left.max
    );
    return { left: Math.min(left, maxLeft), right };
  }

  if (left + right <= budget) {
    return { left, right };
  }

  const leftMin = SIDEBAR_WIDTH_BOUNDS.left.min;
  const rightMin = SIDEBAR_WIDTH_BOUNDS.right.min;
  const leftSlack = left - leftMin;
  const rightSlack = right - rightMin;
  const totalSlack = leftSlack + rightSlack;
  const excess = left + right - budget;

  if (totalSlack <= 0 || excess >= totalSlack) {
    return { left: leftMin, right: rightMin };
  }

  const initialLeftTrim = clampWidth((excess * leftSlack) / totalSlack, 0, leftSlack);
  const rightTrim = Math.min(rightSlack, excess - initialLeftTrim);
  const leftTrim = Math.min(leftSlack, excess - rightTrim);

  return {
    left: left - leftTrim,
    right: right - rightTrim,
  };
}

export function computeDraggedSidebarWidth(params: {
  side: SidebarSide;
  startWidth: number;
  startX: number;
  currentX: number;
  otherEffectiveWidth: number;
  viewportWidth: number;
  rightVisible: boolean;
}): number {
  const {
    side,
    startWidth,
    startX,
    currentX,
    otherEffectiveWidth,
    viewportWidth,
    rightVisible,
  } = params;
  const bounds = SIDEBAR_WIDTH_BOUNDS[side];
  const delta = side === "left" ? currentX - startX : startX - currentX;
  const max = getSidebarDragMax(
    side,
    otherEffectiveWidth,
    viewportWidth,
    rightVisible
  );
  return clampWidth(startWidth + delta, bounds.min, max);
}

interface DragSnapshot {
  side: SidebarSide;
  otherEffectiveWidth: number;
  initialPreferred: SidebarWidths;
  hasMoved: boolean;
}

export function useSidebarWidths(rightVisible: boolean) {
  const [preferred, setPreferred] = useState<SidebarWidths>(() =>
    readStoredSidebarWidths()
  );
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 0
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  const effective = useMemo(
    () => resolveEffectiveSidebarWidths(preferred, viewportWidth, rightVisible),
    [preferred, viewportWidth, rightVisible]
  );

  const leftMax = useMemo(
    () => getSidebarDragMax("left", effective.right, viewportWidth, rightVisible),
    [effective.right, viewportWidth, rightVisible]
  );

  const rightMax = useMemo(
    () => getSidebarDragMax("right", effective.left, viewportWidth, rightVisible),
    [effective.left, viewportWidth, rightVisible]
  );

  const preferredRef = useRef(preferred);
  preferredRef.current = preferred;
  const effectiveRef = useRef(effective);
  effectiveRef.current = effective;
  const viewportWidthRef = useRef(viewportWidth);
  viewportWidthRef.current = viewportWidth;
  const rightVisibleRef = useRef(rightVisible);
  rightVisibleRef.current = rightVisible;
  const dragRef = useRef<DragSnapshot | null>(null);

  const commitPreferred = useCallback(
    (updater: (prev: SidebarWidths) => SidebarWidths, persist: boolean) => {
      const prev = preferredRef.current;
      const next = updater(prev);
      if (next.left === prev.left && next.right === prev.right) {
        return;
      }
      preferredRef.current = next;
      setPreferred(next);
      if (persist) {
        if (next.left !== prev.left) {
          writeStoredSidebarWidth("left", next.left);
        }
        if (next.right !== prev.right) {
          writeStoredSidebarWidth("right", next.right);
        }
      }
    },
    []
  );

  const startResize = useCallback((side: SidebarSide) => {
    dragRef.current = {
      side,
      otherEffectiveWidth:
        side === "left" ? effectiveRef.current.right : effectiveRef.current.left,
      initialPreferred: { ...preferredRef.current },
      hasMoved: false,
    };
  }, []);

  const dragResize = useCallback(
    (side: SidebarSide, startWidth: number, startX: number, currentX: number) => {
      const drag = dragRef.current;
      const otherSide: SidebarSide = side === "left" ? "right" : "left";
      const otherEffective =
        drag && drag.side === side
          ? drag.otherEffectiveWidth
          : effectiveRef.current[otherSide];
      const nextSideWidth = computeDraggedSidebarWidth({
        side,
        startWidth,
        startX,
        currentX,
        otherEffectiveWidth: otherEffective,
        viewportWidth: viewportWidthRef.current,
        rightVisible: rightVisibleRef.current,
      });

      if (drag && drag.side === side) {
        if (!drag.hasMoved && nextSideWidth === startWidth) {
          return;
        }
        drag.hasMoved = true;
      }

      commitPreferred((prev) => {
        const shouldPinOther =
          rightVisibleRef.current && prev[otherSide] > otherEffective;
        return {
          ...prev,
          [side]: nextSideWidth,
          ...(shouldPinOther ? { [otherSide]: otherEffective } : {}),
        };
      }, false);
    },
    [commitPreferred]
  );

  const endResize = useCallback((side: SidebarSide) => {
    const drag = dragRef.current;
    if (!drag || drag.side !== side) return;
    if (drag.hasMoved) {
      const current = preferredRef.current;
      if (current.left !== drag.initialPreferred.left) {
        writeStoredSidebarWidth("left", current.left);
      }
      if (current.right !== drag.initialPreferred.right) {
        writeStoredSidebarWidth("right", current.right);
      }
    }
    dragRef.current = null;
  }, []);

  const setSidebarWidth = useCallback(
    (side: SidebarSide, targetWidth: number) => {
      const otherSide: SidebarSide = side === "left" ? "right" : "left";
      const otherEffective = effectiveRef.current[otherSide];
      const bounds = SIDEBAR_WIDTH_BOUNDS[side];
      const max = getSidebarDragMax(
        side,
        otherEffective,
        viewportWidthRef.current,
        rightVisibleRef.current
      );
      const nextSideWidth = clampWidth(targetWidth, bounds.min, max);
      if (nextSideWidth === effectiveRef.current[side]) {
        return;
      }
      commitPreferred((prev) => {
        const shouldPinOther =
          rightVisibleRef.current && prev[otherSide] > otherEffective;
        return {
          ...prev,
          [side]: nextSideWidth,
          ...(shouldPinOther ? { [otherSide]: otherEffective } : {}),
        };
      }, true);
    },
    [commitPreferred]
  );

  const stepSidebarWidth = useCallback(
    (side: SidebarSide, delta: number) => {
      setSidebarWidth(side, effectiveRef.current[side] + delta);
    },
    [setSidebarWidth]
  );

  const resetSidebarWidth = useCallback(
    (side: SidebarSide) => {
      const defaultWidth = SIDEBAR_WIDTH_BOUNDS[side].default;
      commitPreferred(
        (prev) => ({
          ...prev,
          [side]: defaultWidth,
        }),
        true
      );
      writeStoredSidebarWidth(side, defaultWidth);
    },
    [commitPreferred]
  );

  return {
    widths: effective,
    bounds: {
      left: { min: SIDEBAR_WIDTH_BOUNDS.left.min, max: leftMax },
      right: { min: SIDEBAR_WIDTH_BOUNDS.right.min, max: rightMax },
    },
    startResize,
    dragResize,
    endResize,
    setSidebarWidth,
    stepSidebarWidth,
    resetSidebarWidth,
  };
}
