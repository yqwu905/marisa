import type { ProjectExperiment } from "@marisa/shared";
import { expect, it } from "vitest";
import { CARD_WIDTH, expandAncestors, fitTree, layoutExperiments, possibleParents, zoomAt } from "../experimentLayout";
import { metricDelta, parseMetrics } from "../experiments";
import { shouldShowRightPanel } from "../rightPanel";
import { invokeCmd } from "../tauri";

function experiment(id: string, parentId: string | null = null): ProjectExperiment {
  return {
    id, key: id, projectId: "project", name: id, status: "planned", parentId,
    conclusion: "", swanLabUrl: "", machine: "", metrics: {}, createdAt: "", updatedAt: "",
  };
}

it("fits an uneven forest with multiple roots, no overlaps, and centers each branch", () => {
  const rows = [
    experiment("base"), experiment("other"), experiment("tune", "base"),
    { ...experiment("large", "tune"), metrics: { loss: 0.2 }, machine: "gpu", conclusion: "done" },
    experiment("small", "tune"), experiment("peer", "base"), experiment("deep", "small"),
  ];
  const nodes = layoutExperiments(rows);
  const view = fitTree(nodes, { width: 850, height: 550 });
  expect(nodes.size).toBe(rows.length);
  for (const [id, node] of nodes) {
    const parent = node.experiment.parentId;
    if (parent) expect(node.x).toBeGreaterThan(nodes.get(parent)!.x + CARD_WIDTH);
    expect(node.x * view.zoom + view.x).toBeGreaterThan(0);
    expect((node.x + CARD_WIDTH) * view.zoom + view.x).toBeLessThan(850);
    expect(node.y * view.zoom + view.y).toBeGreaterThan(0);
    expect((node.y + node.height) * view.zoom + view.y).toBeLessThan(550);
    for (const [otherId, other] of nodes) {
      if (otherId === id || node.x !== other.x) continue;
      expect(other.y + other.height < node.y || node.y + node.height < other.y).toBe(true);
    }
  }
  expect(possibleParents(rows, "tune").map(e => e.id)).toEqual(["base", "other", "peer"]);
  const collapsed = layoutExperiments(rows, {}, new Set(["tune"]));
  expect(collapsed.get("tune")!.childCount).toBe(2);
  expect([...collapsed.keys()]).toEqual(["base", "other", "tune", "peer"]);
  const moved = layoutExperiments(rows, { tune: { x: -2000, y: 1400 } });
  expect(moved.get("tune")!.x).toBe(nodes.get("tune")!.x - 2000);
  expect(moved.get("deep")).toEqual(nodes.get("deep"));
  expect(shouldShowRightPanel(true, true, "experiments")).toBe(false);
});

it("reveals just the chosen branch and fits deep automated runs", () => {
  const rows = Array.from({ length: 100 }, (_, i) => experiment(String(i), i ? String(i - 1) : null));
  const collapsed = expandAncestors(rows, new Set(["0", "23", "98", "other"]), "98");
  expect([...collapsed]).toEqual(["other"]);
  const nodes = layoutExperiments(rows, {}, collapsed);
  const view = fitTree(nodes, { width: 900, height: 600 });
  expect((nodes.get("99")!.x + CARD_WIDTH) * view.zoom + view.x).toBeLessThan(900);
  expect(zoomAt(view, { x: 0, y: 0 }, view.zoom * 1.1, view.zoom).zoom).toBeCloseTo(view.zoom * 1.1);
});

it("keeps the point under the cursor fixed, even at zoom limits", () => {
  const point = { x: 126, y: 210 };
  const initial = { x: -50, y: 42, zoom: 0.8 };
  for (const requested of [0.0001, 1.5, 100]) {
    const next = zoomAt(initial, point, requested);
    expect(next.zoom).toBeGreaterThan(0);
    for (const axis of ["x", "y"] as const) {
      expect((point[axis] - next[axis]) / next.zoom).toBeCloseTo((point[axis] - initial[axis]) / initial.zoom);
    }
  }
});

it("keeps metric types, allows text and rejects incomplete or duplicate names", () => {
  expect(parseMetrics([[" loss ", "1e-3"], ["acc", "90%"], ["tag", "0.80"], ["", ""]], { tag: "0.80" }))
    .toEqual({ loss: 0.001, acc: "90%", tag: "0.80" });
  expect(() => parseMetrics([["loss", ""]])).toThrow();
  expect(() => parseMetrics([["loss", "2"], [" loss", "3"]])).toThrow("重复");
});

it("shows deltas only for comparable metrics and distinguishes percentage points", () => {
  expect(metricDelta("0.75", 0.82)).toBe("-0.07");
  expect(metricDelta("77.1%", "76.3%")).toBe("+0.8 pp");
  expect(metricDelta("9ms", "11ms")).toBe("-2ms");
  expect(metricDelta("9s", "11ms")).toBeNull();
  expect(metricDelta("running", "complete")).toBeNull();
});

it("gates preview mutations, keeps data across toggles and reattaches children on deletion", async () => {
  const [{ id: projectId }] = await invokeCmd("list_projects", {});
  const toggle = (enabled: boolean) => invokeCmd("set_plugin_enabled", { id: "builtin:experiments", enabled });
  const list = () => invokeCmd("list_experiments", { projectId });
  const create = (name: string, parentId?: string) => invokeCmd("create_experiment", { input: { projectId, name, parentId: parentId ?? null } });
  expect(await list()).toBeNull();
  await expect(create("inactive")).rejects.toThrow("Experiments");
  try {
    await toggle(true);
    const base = await create("base");
    const parent = await create("parent", base.key);
    const leaf = await create("leaf", parent.id);
    const metrics = { acc: 0.93, duration: "12m" };
    await invokeCmd("update_experiment", { projectId, experimentIdOrKey: leaf.id, patch: { metrics } });
    await expect(invokeCmd("update_experiment", {
      projectId, experimentIdOrKey: base.key, patch: { parentId: leaf.id },
    })).rejects.toThrow("成环");
    await invokeCmd("delete_experiment", { projectId, experimentIdOrKey: parent.key });
    await toggle(false);
    expect(await list()).toBeNull();
    await toggle(true);
    const rows = await list();
    expect(rows).toHaveLength(2);
    expect(rows?.[1]).toMatchObject({ id: leaf.id, parentId: base.id, metrics });
  } finally {
    await toggle(false);
  }
});
