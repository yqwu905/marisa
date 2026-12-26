import type { ProjectExperiment } from "@marisa/shared";

export interface Point { x: number; y: number }
export interface Size { width: number; height: number }
export interface View extends Point { zoom: number }
export interface ExperimentNode extends Point {
  experiment: ProjectExperiment;
  height: number;
  childCount: number;
}

export const CARD_WIDTH = 264;
const COLUMN = CARD_WIDTH + 76;
const GAP = 32;

// Reserve the same space as the optional rows in ExperimentCard.
function cardHeight(e: ProjectExperiment) {
  return 80 + (e.conclusion ? 44 : 0) + (Object.keys(e.metrics).length ? 54 : 0)
    + (e.machine || e.swanLabUrl ? 34 : 0);
}

export function experimentChildren(rows: ProjectExperiment[]) {
  const children = new Map<string | null, ProjectExperiment[]>();
  const ids = new Set(rows.map(e => e.id));
  for (const row of rows) {
    const parent = row.parentId && ids.has(row.parentId) ? row.parentId : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(row);
  }
  return children;
}

export function possibleParents(rows: ProjectExperiment[], id?: string) {
  if (!id) return rows;
  const children = experimentChildren(rows);
  const excluded = new Set([id]);
  for (const parent of excluded) {
    for (const child of children.get(parent) ?? []) excluded.add(child.id);
  }
  return rows.filter(e => !excluded.has(e.id));
}

export function expandAncestors(rows: ProjectExperiment[], collapsed: Set<string>, parentId: string | null) {
  if (!parentId || !collapsed.size) return collapsed;
  const parents = new Map(rows.map(e => [e.id, e.parentId]));
  const next = new Set(collapsed);
  while (parentId) {
    next.delete(parentId);
    const id: string = parentId;
    parentId = parents.get(id) ?? null;
    parents.delete(id);
  }
  return next;
}

// Measure subtrees bottom-up, then place each parent at its subtree's midpoint.
// Iterative traversal also handles long chains of automated runs.
export function layoutExperiments(
  rows: ProjectExperiment[],
  offsets: Record<string, Point> = {},
  collapsed: ReadonlySet<string> = new Set()
) {
  const children = experimentChildren(rows);
  const roots = children.get(null) ?? [];
  const order = [...roots];
  const visibleChildren = (id: string) => collapsed.has(id) ? [] : children.get(id) ?? [];
  for (const e of order) order.push(...visibleChildren(e.id));
  const heights = new Map<string, number>();
  function span(group: ProjectExperiment[]) {
    return group.reduce((sum, e) => sum + heights.get(e.id)! + GAP, 0) - GAP;
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const e = order[i];
    heights.set(e.id, Math.max(cardHeight(e), span(visibleChildren(e.id))));
  }
  const nodes = new Map<string, ExperimentNode>();
  function place(group: ProjectExperiment[], x: number, y: number) {
    for (const e of group) {
      const h = heights.get(e.id)!;
      const height = cardHeight(e);
      nodes.set(e.id, {
        experiment: e, x, y: y + (h - height) / 2, height,
        childCount: children.get(e.id)?.length ?? 0,
      });
      y += h + GAP;
    }
  }
  place(roots, 0, 0);
  for (const node of nodes.values()) {
    const { x, y, experiment: e, height } = node;
    const kids = visibleChildren(e.id);
    if (kids.length) place(kids, x + COLUMN, y + (height - span(kids)) / 2);
    const offset = offsets[e.id];
    if (offset) {
      node.x += offset.x;
      node.y += offset.y;
    }
  }
  return nodes;
}

export function fitTree(nodes: Map<string, ExperimentNode>, size: Size): View {
  if (!nodes.size) return { x: size.width / 2, y: size.height / 2, zoom: 1 };
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const n of nodes.values()) {
    left = Math.min(left, n.x);
    top = Math.min(top, n.y);
    right = Math.max(right, n.x + CARD_WIDTH);
    bottom = Math.max(bottom, n.y + n.height);
  }
  const zoom = Math.min(1,
    Math.max(1, size.width - 96) / (right - left), Math.max(1, size.height - 128) / (bottom - top));
  return {
    x: (size.width - (left + right) * zoom) / 2,
    y: (size.height - (top + bottom) * zoom) / 2 - 12,
    zoom,
  };
}

export function zoomAt(view: View, point: Point, target: number, minZoom = 0.05): View {
  const zoom = Math.max(minZoom, Math.min(2.5, target));
  return {
    x: point.x - (point.x - view.x) * zoom / view.zoom,
    y: point.y - (point.y - view.y) * zoom / view.zoom,
    zoom,
  };
}

export function branchPath(parent: ExperimentNode, child: ExperimentNode) {
  const x1 = parent.x + CARD_WIDTH, y1 = parent.y + parent.height / 2;
  const x2 = child.x, y2 = child.y + child.height / 2;
  const bend = Math.max(32, Math.abs(x2 - x1) * 0.55);
  return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
}
