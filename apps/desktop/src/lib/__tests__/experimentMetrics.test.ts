import { expect, it } from "vitest";
import { mergeMetricEdits, parseMetrics } from "../experiments";

it("merges independent additions, deletions and updates by key", () => {
  const base = { loss: 1, acc: "0.80", old: 42, stale: "cpu" };
  const edited = parseMetrics([["loss", "0.1"], ["acc", "0.80"], ["new", "12ms"], ["stale", "cpu"]], base);
  const latest = { loss: 1, acc: "0.90", old: 42, f1: 0.92 };
  const merged = mergeMetricEdits(base, edited, latest);
  expect(merged.conflicts).toEqual([]);
  expect(merged.mine).toEqual({ loss: 0.1, acc: "0.90", new: "12ms", f1: 0.92 });
  expect(latest.old).toBe(42);
});

it("skips redundant writes when edits match the latest values or were undone", () => {
  const latest = { loss: 0.1, extra: 3 };
  const merged = mergeMetricEdits({ loss: 1, old: 2 }, { loss: 0.1 }, latest);
  expect(merged.conflicts).toEqual([]);
  expect(merged.mine).toBe(latest);
  expect(mergeMetricEdits({ loss: 1 }, { loss: 1 }, latest).mine).toBe(latest);
});

it("keeps non-conflicting edits under either resolution and checks later changes again", () => {
  const base = { loss: 1, changed: 2, removed: 3, shared: 4 };
  const local = { loss: 0.5, removed: 4, added: "0.90", shared: 5 };
  const latest = { loss: 0.1, changed: 12, added: 0.9, shared: 4, remote: "ok" };
  const merged = mergeMetricEdits(base, local, latest);
  expect(merged.conflicts).toEqual(["loss", "changed", "removed", "added"]);
  expect(merged.mine).toEqual({ ...local, remote: "ok" });
  expect(merged.theirs).toEqual({ ...latest, shared: 5 });
  expect(mergeMetricEdits(merged.latest, merged.mine, latest).conflicts).toEqual([]);
  expect(mergeMetricEdits(merged.latest, merged.mine, { ...latest, loss: 0.2 }).conflicts).toEqual(["loss"]);
});
