import {afterEach, expect, it, vi} from "vitest";
import {chartRange, defaultChartSettings, loadChartSettings, logTicks, saveChartSettings, settingsError, transformSeries} from "./chart-settings";

afterEach(() => vi.unstubAllGlobals());

it("smooths finite samples without mutating raw values", () => {
  const raw = [1, null, 3, 5];
  const output = transformSeries([0, 1, 2, 3], raw, {smoothing: 0.5, log: false});
  expect([...output.series[0]]).toEqual([0, 2, 3]);
  expect([...output.series[1]]).toEqual([1, 2, 3.5]);
  expect(output.yBounds).toEqual([1, 3.5]);
  expect(raw).toEqual([1, null, 3, 5]);
  expect([...transformSeries([0, 1], [0, 2], {smoothing: 0, log: false}).series[1]]).toEqual([0, 2]);
});

it("filters non-positive values for log views after smoothing", () => {
  const result = transformSeries([0, 1, 2, 3], [-1, 0, 1, 10], {smoothing: 0, log: true});
  expect([...result.series[0]]).toEqual([2, 3]);
  expect([...result.series[1]]).toEqual([1, 10]);
  expect(result.excluded).toBe(2);
  expect(result.yBounds).toEqual([1, 10]);
  expect(logTicks(0.001, 1000)).toEqual([0.001, 0.01, 0.1, 1, 10, 100, 1000]);
  expect(logTicks(Number.MIN_VALUE, Number.MAX_VALUE).length).toBeLessThanOrEqual(12);
  expect(logTicks(0, 10)).toEqual([]);
});

it("validates axis bounds and keeps automatic ranges usable", () => {
  expect(settingsError({...defaultChartSettings, min: 2, max: 1})).toContain("minimum");
  expect(settingsError({...defaultChartSettings, scale: "log", min: 0})).toContain("positive");
  expect(settingsError({...defaultChartSettings, height: 0})).toContain("Height");
  expect(settingsError({...defaultChartSettings, smoothing: 1})).toContain("smoothing");
  expect(chartRange(1, 10, {...defaultChartSettings, min: -5, max: 20})).toEqual([-5, 20]);
  const [low, high] = chartRange(1, 1, {...defaultChartSettings, scale: "log"});
  expect(low).toBeGreaterThan(0);
  expect(low).toBeLessThan(1);
  expect(high).toBeGreaterThan(1);
  expect(chartRange(1, 2, {...defaultChartSettings, min: 10})[1]).toBeGreaterThan(10);
  expect(chartRange(1, 2, {...defaultChartSettings, max: -5})[0]).toBeLessThan(-5);
});

it("stores independent per-metric settings and falls back for corrupt storage", () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value)});
  const loss = {...defaultChartSettings, smoothing: 0.8, height: 360, width: "quarter" as const};
  expect(saveChartSettings("train/loss", loss)).toBe(true);
  expect(saveChartSettings("train/reward", {...defaultChartSettings, min: 0, max: 1})).toBe(true);
  expect(loadChartSettings("train/loss")).toEqual(loss);
  expect(loadChartSettings("other")).toEqual(defaultChartSettings);
  const combined = {...defaultChartSettings, aggregation: {mode: "sum" as const, sources: ["metrics.rollout-0.jsonl", "metrics.rollout-1.jsonl"], pattern: ""}};
  expect(saveChartSettings("rollout-0", combined)).toBe(true);
  expect(loadChartSettings("rollout-0")).toEqual(combined);
  expect(settingsError({...combined, aggregation: {...combined.aggregation, sources: []}})).toContain("source or pattern");
  values.set("et-chart-settings-v1", JSON.stringify({version: 1, metrics: {legacy: {...loss,
    aggregation: {mode: "sum", metrics: ["rollout-0", "rollout-1"], pattern: "rollout-*"},
  }}}));
  expect(loadChartSettings("legacy")).toEqual(loss);
  values.set("et-chart-settings-v1", JSON.stringify({version: 1, metrics: {broken: {...combined, aggregation: {mode: "unknown"}}}}));
  expect(loadChartSettings("broken")).toEqual(defaultChartSettings);
  values.set("et-chart-settings-v1", "{broken");
  expect(loadChartSettings("train/loss")).toEqual(defaultChartSettings);
  vi.stubGlobal("localStorage", {getItem: () => {throw new Error("denied");}, setItem: () => {throw new Error("denied");}});
  expect(loadChartSettings("train/loss")).toEqual(defaultChartSettings);
  expect(saveChartSettings("train/loss", loss)).toBe(false);
});
