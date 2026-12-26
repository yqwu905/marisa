import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import type { ProjectExperiment } from "@marisa/shared";
import { CARD_WIDTH, expandAncestors, fitTree, layoutExperiments, zoomAt, type Point, type View } from "./experimentLayout";

type Offsets = Record<string, Point>;

function readOffsets(key: string): Offsets {
  try {
    const saved: Offsets = JSON.parse(localStorage.getItem(key) ?? "{}");
    return Object.fromEntries(Object.entries(saved).filter(([, p]) => Number.isFinite(p.x) && Number.isFinite(p.y)));
  } catch {
    return {};
  }
}

function pinch(points: Map<number, Point>) {
  const [a, b] = points.values();
  return {
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
    distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
  };
}

export function useExperimentCanvas(projectId: string, experiments: ProjectExperiment[], initialId: string | null) {
  const key = "marisa.experimentOffsets." + projectId;
  const [offsets, setOffsets] = useState<Offsets>(() => readOffsets(key));
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [camera, setCamera] = useState<View | string | null>(initialId);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const nodes = useMemo(() => layoutExperiments(experiments, offsets, collapsed), [experiments, offsets, collapsed]);
  const fitted = useMemo(() => fitTree(nodes, size), [nodes, size]);
  const minZoom = Math.min(0.05, fitted.zoom);
  function toggleBranch(id: string) {
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setCamera(null);
  }
  function revealChildren(parentId: string | null) {
    setCollapsed(prev => expandAncestors(experiments, prev, parentId));
  }
  function focus(id: string | null) {
    if (id && !nodes.has(id)) revealChildren(experiments.find(e => e.id === id)?.parentId ?? null);
    setCamera(id);
  }
  const canvas = useRef<HTMLDivElement>(null);
  const focused = typeof camera === "string" ? nodes.get(camera) : null;
  const view = camera && typeof camera !== "string" ? camera : focused ? {
    x: size.width / 2 - focused.x - CARD_WIDTH / 2,
    y: size.height / 2 - focused.y - focused.height / 2,
    zoom: 1,
  } : fitted;

  useLayoutEffect(() => {
    const el = canvas.current!;
    const resize = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    const observer = new ResizeObserver(resize);
    resize();
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const viewRef = useRef(view);
  useLayoutEffect(() => { viewRef.current = view; }, [view]);
  useLayoutEffect(() => {
    const el = canvas.current!;
    function wheel(e: WheelEvent) {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const point = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
      setCamera(prev => {
        const v = prev && typeof prev === "object" ? prev : viewRef.current;
        return zoomAt(v, point, v.zoom * Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.002)), minZoom);
      });
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [minZoom]);

  const pointers = useRef(new Map<number, Point>());
  const drag = useRef<{ start: Point; origin: Point; id?: string; view: View; moved: boolean } | null>(null);
  const dragged = useRef(false);
  const point = (e: PointerEvent) => {
    const rect = canvas.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 && e.button !== 1) return;
    const target = e.target as HTMLElement;
    if (target.closest("button:not([data-experiment])")) return;
    const id = e.button === 0 ? target.closest<HTMLElement>("[data-experiment]")?.dataset.experiment : undefined;
    const start = point(e);
    pointers.current.set(e.pointerId, start);
    dragged.current = pointers.current.size > 1;
    drag.current = dragged.current ? null : {
      id, start, origin: (id && offsets[id]) || { x: 0, y: 0 }, view, moved: false,
    };
    // Keep click dispatch on the card when there was no movement.
    (target.closest("[data-experiment]") ?? e.currentTarget).setPointerCapture(e.pointerId);
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    const points = pointers.current;
    if (!points.has(e.pointerId)) return;
    const position = point(e);
    if (points.size === 2) {
      const before = pinch(points);
      points.set(e.pointerId, position);
      const after = pinch(points);
      setCamera(previous => {
        const v = previous && typeof previous === "object" ? previous : view;
        const next = zoomAt(v, before, v.zoom * after.distance / before.distance, minZoom);
        return { ...next, x: next.x + after.x - before.x, y: next.y + after.y - before.y };
      });
      return;
    }
    const d = drag.current;
    if (!d) return;
    points.set(e.pointerId, position);
    const dx = position.x - d.start.x, dy = position.y - d.start.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    dragged.current = d.moved = true;
    if (d.id) {
      const offset = { x: d.origin.x + dx / d.view.zoom, y: d.origin.y + dy / d.view.zoom };
      setCamera(d.view);
      setOffsets(prev => ({ ...prev, [d.id!]: offset }));
    } else {
      setCamera({ ...d.view, x: d.view.x + dx, y: d.view.y + dy });
    }
  }

  function finish(e: PointerEvent) {
    pointers.current.delete(e.pointerId);
    if (drag.current?.id && drag.current.moved) {
      try { localStorage.setItem(key, JSON.stringify(offsets)); } catch { /* Storage may be unavailable. */ }
    }
    drag.current = null;
  }

  function resetLayout() {
    setCollapsed(new Set());
    setOffsets({});
    setCamera(null);
    try { localStorage.removeItem(key); } catch { /* Keep the in-memory layout. */ }
  }

  return {
    canvas, view, nodes, resetLayout, focus, collapsed, toggleBranch, revealChildren,
    zoom: (scale: number) => setCamera(zoomAt(view, { x: size.width / 2, y: size.height / 2 }, scale, minZoom)),
    handlers: {
      onPointerDown, onPointerMove, onPointerUp: finish, onPointerCancel: finish,
      onClickCapture: (e: React.MouseEvent) => {
        if (dragged.current && e.detail && (e.target as Element).closest("[data-experiment]")) e.stopPropagation();
      },
    },
  };
}
