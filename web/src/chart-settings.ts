import {numericRange} from "./chart-ticks";
import {aggregationError, type SourceAggregation} from "./source-aggregation";
import type {ChartAxis} from "./api";

export interface ChartSettings {
  smoothing: number;
  scale: "linear" | "log";
  min: number | null;
  max: number | null;
  points: "auto" | "show" | "hide";
  height: number;
  aggregation?: SourceAggregation;
  width?: ChartWidth;
  source?: string;
  axis?: ChartAxis;
}
export type ChartWidth = "quarter" | "third" | "half" | "wide";
export const chartWidths: readonly (readonly [ChartWidth, string])[] = [["quarter", "1/4"], ["third", "1/3"], ["half", "1/2"], ["wide", "1/1"]];

export interface CurveTransform {
  smoothing: number;
  log: boolean;
}

export const defaultChartSettings: ChartSettings = {
  smoothing: 0, scale: "linear", min: null, max: null, points: "auto", height: 220,
};
const storageKey = "et-chart-settings-v1";

export function settingsError(settings: ChartSettings): string {
  if (settings.axis !== undefined && !["step", "time", "relative"].includes(settings.axis)) return "Choose a valid X axis.";
  if (settings.source !== undefined && (!settings.source.startsWith("metrics") || !settings.source.endsWith(".jsonl") ||
      /[/\\]/.test(settings.source))) return "Choose a valid metric source.";
  if (settings.width !== undefined && !chartWidths.some(([width]) => width === settings.width)) return "Choose a valid chart width.";
  if (settings.aggregation !== undefined) {
    const problem = aggregationError(settings.aggregation);
    if (problem) return problem;
  }
  if (!Number.isFinite(settings.smoothing) || settings.smoothing < 0 || settings.smoothing > 0.99) return "EMA smoothing must be between 0 and 0.99.";
  if (!["linear", "log"].includes(settings.scale) || !["auto", "show", "hide"].includes(settings.points)) return "Invalid chart setting.";
  if (!Number.isInteger(settings.height) || settings.height < 160 || settings.height > 640) return "Height must be between 160 and 640 px.";
  if ([settings.min, settings.max].some(value => value !== null && !Number.isFinite(value))) return "Y bounds must be finite numbers.";
  if (settings.min !== null && settings.max !== null && settings.min >= settings.max) return "Y minimum must be less than Y maximum.";
  if (settings.min === Number.MAX_VALUE || settings.max === -Number.MAX_VALUE) return "Y bounds leave no representable range.";
  if (settings.scale === "log" && [settings.min, settings.max].some(value => value !== null && value <= 0)) return "Log scale requires positive Y bounds.";
  if (settings.scale === "log" && settings.max === Number.MIN_VALUE) return "Logarithmic Y maximum is too small.";
  return "";
}

function storedSettings(): Record<string, ChartSettings> {
  const data = JSON.parse(localStorage.getItem(storageKey) ?? "null");
  return data?.version === 1 && data.metrics && typeof data.metrics === "object" && !Array.isArray(data.metrics) ? data.metrics : {};
}

export function loadChartSettings(metric: string): ChartSettings {
  try {
    const stored = storedSettings()[metric];
    const saved = stored?.aggregation && "metrics" in stored.aggregation
      ? {...stored, aggregation: undefined} : stored;
    if (saved && !settingsError(saved)) {
      const {smoothing, scale, min, max, points, height, aggregation, width, source, axis} = saved;
      return {smoothing, scale, min, max, points, height, ...(aggregation ? {aggregation} : {}), ...(width ? {width} : {}),
        ...(source ? {source} : {}), ...(axis ? {axis} : {})};
    }
  } catch { /* Corrupt or unavailable storage uses defaults. */ }
  return {...defaultChartSettings};
}

export function saveChartSettings(metric: string, settings: ChartSettings): boolean {
  if (settingsError(settings)) return false;
  try {
    let metrics: Record<string, ChartSettings> = {};
    try {metrics = storedSettings();} catch { /* Replace corrupt settings. */ }
    const {smoothing, scale, min, max, points, height, aggregation, width, source, axis} = settings;
    localStorage.setItem(storageKey, JSON.stringify({version: 1, metrics: {...metrics, [metric]: {smoothing, scale, min, max, points, height, aggregation, width, source, axis}}}));
    return true;
  } catch {
    return false;
  }
}

export function transformSeries(x: ArrayLike<number>, values: ArrayLike<number | null>, transform: CurveTransform) {
  const xs: number[] = [];
  const ys: number[] = [];
  let previous: number | undefined;
  let excluded = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let index = 0; index < values.length; index++) {
    const raw = values[index];
    if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
    const value = previous === undefined || transform.smoothing === 0
      ? raw : transform.smoothing * previous + (1 - transform.smoothing) * raw;
    previous = value;
    if (!Number.isFinite(value) || (transform.log && value <= 0)) {excluded++; continue;}
    xs.push(x[index]);
    ys.push(value);
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return {series: [Float64Array.from(xs), Float64Array.from(ys)] as [Float64Array, Float64Array], excluded,
    yBounds: [ys.length ? min : null, ys.length ? max : null] as [number | null, number | null]};
}

export function chartRange(min: number | null, max: number | null, settings: ChartSettings): [number, number] {
  let [low, high] = numericRange(min, max);
  if (settings.scale === "log") {
    if (min === null || max === null || min <= 0 || max <= 0) [low, high] = [1, 10];
    else {
      low = Math.max(Number.MIN_VALUE, min / 1.1);
      high = Math.min(Number.MAX_VALUE, max * 1.1);
    }
  }
  low = settings.min ?? low;
  high = settings.max ?? high;
  if (low >= high) {
    if (settings.min !== null) high = settings.scale === "log" ? Math.min(Number.MAX_VALUE, low * 10) : Math.min(Number.MAX_VALUE, low + Math.max(Math.abs(low) * 0.1, 1));
    else low = settings.scale === "log" ? Math.max(Number.MIN_VALUE, high / 10) : Math.max(-Number.MAX_VALUE, high - Math.max(Math.abs(high) * 0.1, 1));
  }
  return [low, high];
}

export function logTicks(min: number, max: number): number[] {
  if (!(min > 0) || !(max > min) || !Number.isFinite(max)) return [];
  const start = Math.ceil(Math.log10(min));
  const end = Math.floor(Math.log10(max));
  const step = Math.max(1, Math.ceil((end - start + 1) / 12));
  const ticks: number[] = [];
  for (let index = 0; index < 12; index++) {
    const exponent = start + index * step;
    if (exponent > end) break;
    const value = 10 ** exponent;
    if (value >= min && value <= max) ticks.push(value);
  }
  return ticks.length ? ticks : [min, max];
}
