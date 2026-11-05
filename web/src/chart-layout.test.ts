import {afterEach, expect, it, vi} from "vitest";
import {loadChartLayout, moveMetric, orderedMetrics, saveChartLayout} from "./chart-layout";

afterEach(() => vi.unstubAllGlobals());

it("persists independent per-section columns, rows and pins without experiment data", () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  const layout = {columns: 3, pinned: ["train/loss", "eval/accuracy"], sectionRows: {"group:train": 5, pinned: 1},
    sectionColumns: {"group:train": 5, "group:eval": 2, pinned: 1}, sectionOrder: {"group:train": ["train/reward", "train/loss"]}};
  expect(saveChartLayout(layout)).toBe(true);
  expect(loadChartLayout()).toEqual(layout);
});

it("ignores invalid widths, row counts and duplicate or malformed pins", () => {
  vi.stubGlobal("localStorage", {getItem: () => JSON.stringify({
    version: 1, columns: 5, pinned: ["train/loss", null, "", "train/loss"],
    sectionRows: {valid: 3, zero: 0, fractional: 1.5, excessive: 6, text: "2"},
    sectionColumns: {valid: 5, zero: 0, fractional: 1.5, excessive: 6, text: "2"},
    sectionOrder: {valid: ["b", "a", "b"], mixed: ["a", null], empty: [""], invalid: "a"},
  })});
  expect(loadChartLayout()).toEqual({columns: 4, pinned: ["train/loss"], sectionRows: {valid: 3}, sectionColumns: {valid: 5}, sectionOrder: {valid: ["b", "a"]}});
});

it("keeps the default layout usable when storage is corrupt or unavailable", () => {
  vi.stubGlobal("localStorage", {getItem: () => "{broken"});
  expect(loadChartLayout()).toEqual({columns: 4, pinned: [], sectionRows: {}, sectionColumns: {}, sectionOrder: {}});
  vi.stubGlobal("localStorage", {
    getItem: () => {throw new Error("blocked");},
    setItem: () => {throw new Error("quota");},
  });
  expect(loadChartLayout()).toEqual({columns: 4, pinned: [], sectionRows: {}, sectionColumns: {}, sectionOrder: {}});
  expect(saveChartLayout({columns: 4, pinned: ["loss"], sectionRows: {}, sectionColumns: {}, sectionOrder: {}})).toBe(false);
});

it("loads older layouts without dropping existing pins or row preferences", () => {
  vi.stubGlobal("localStorage", {getItem: () => JSON.stringify({
    version: 1, columns: 2, pinned: ["loss"], sectionRows: {pinned: 3},
  })});
  expect(loadChartLayout()).toEqual({columns: 2, pinned: ["loss"], sectionRows: {pinned: 3}, sectionColumns: {}, sectionOrder: {}});
});

it("applies saved ordering to visible metrics and appends newly available metrics", () => {
  expect(orderedMetrics(["a", "b", "c"], ["missing", "b", "b", "a"])).toEqual(["b", "a", "c"]);
  expect(orderedMetrics(["a", "c"], ["b", "c", "a"])).toEqual(["c", "a"]);
});

it("moves charts before or after their target while preserving hidden preferences", () => {
  const metrics = ["a", "hidden", "b", "c"];
  expect(moveMetric(metrics, "a", "b", true)).toEqual(["hidden", "b", "a", "c"]);
  expect(moveMetric(metrics, "c", "a", false)).toEqual(["c", "a", "hidden", "b"]);
  expect(moveMetric(metrics, "a", "a", true)).toBe(metrics);
  expect(moveMetric(metrics, "missing", "b", false)).toBe(metrics);
});
