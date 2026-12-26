import { createContext, useContext } from "react";
import type { ProjectExperiment } from "@marisa/shared";

export const ExperimentContext = createContext<{
  experiments: ProjectExperiment[] | null;
  openExperiment: (id: string) => void;
}>({ experiments: null, openExperiment: () => {} });

export function useExperiments() {
  return useContext(ExperimentContext);
}

export const experimentStatus = {
  planned: { label: "待开始", color: "var(--fg-3)" },
  running: { label: "进行中", color: "var(--info)" },
  completed: { label: "已完成", color: "var(--success-text)" },
  failed: { label: "失败", color: "var(--danger)" },
};

type Metrics = ProjectExperiment["metrics"];

export function parseMetrics(entries: [string, string][], previous?: Metrics) {
  const result = new Map<string, number | string>();
  for (const [key, value] of entries) {
    const name = key.trim();
    if (!name && !value.trim()) continue;
    if (!name || !value.trim()) throw new Error("请填写指标名称和数值");
    if (result.has(name)) throw new Error(`指标名称重复 · ${name}`);
    const old = previous && Object.hasOwn(previous, name) ? previous[name] : undefined;
    // Preserve existing string values such as "0.90" on unrelated edits.
    const number = Number(value);
    const numeric = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value.trim())
      && Number.isFinite(number) && (!Number.isInteger(number) || Number.isSafeInteger(number));
    result.set(name, old !== undefined && String(old) === value ? old : numeric ? number : value.trim());
  }
  return Object.fromEntries(result);
}

// Metrics are replaced as a whole by the host. Only replay the keys edited locally.
export function mergeMetricEdits(base: Metrics, edited: Metrics, latest: Metrics) {
  const before = new Map(Object.entries(base));
  const local = new Map(Object.entries(edited));
  const merged = new Map(Object.entries(latest));
  const conflicts: string[] = [];
  let changed = false;
  function apply(key: string) {
    const value = local.get(key);
    if (value === undefined) merged.delete(key);
    else merged.set(key, value);
    changed = true;
  }
  for (const key of new Set([...before.keys(), ...local.keys()])) {
    if (before.get(key) === local.get(key) || merged.get(key) === local.get(key)) continue;
    if (merged.get(key) !== before.get(key)) conflicts.push(key);
    else apply(key);
  }
  const theirs = changed ? Object.fromEntries(merged) : latest;
  conflicts.forEach(apply);
  const mine = conflicts.length ? Object.fromEntries(merged) : theirs;
  return { conflicts, mine, theirs, latest };
}

/** Compare like units without assuming whether a higher value is better. */
export function metricDelta(value: string, baseline: string | number | undefined) {
  if (baseline === undefined) return null;
  const parse = (text: string) => /^(-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)\s*([%a-zµμ/秒]*)$/i.exec(text.trim());
  const current = parse(value), parent = parse(String(baseline));
  if (!current || !parent || current[2] !== parent[2]) return null;
  const delta = Number(current[1]) - Number(parent[1]);
  if (!Number.isFinite(delta)) return null;
  const unit = current[2] === "%" ? " pp" : current[2];
  return (delta > 0 ? "+" : "") + Number(delta.toPrecision(4)) + unit;
}
