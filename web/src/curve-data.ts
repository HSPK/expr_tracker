import type {ChartAxis, RunDetails} from "./api";
import type {WorkspaceRun} from "./metric-chart";
import type {StepRange} from "./inspector";
import type {CurveTransform} from "./chart-settings";
import type {AggregationMode} from "./source-aggregation";

export type RunMetadata = Pick<RunDetails, "run" | "metrics" | "rows" | "warnings" | "version">;
export interface CurveSnapshot {
  x: Float64Array;
  series: [Float64Array, Float64Array][];
  rawSeries: [Float64Array, Float64Array][];
  originalSeries: [Float64Array, Float64Array][];
  counts: number[];
  yBounds: [number | null, number | null];
  pending: boolean;
  nonfinite: number;
  warnings: string[];
  error: string;
  transform: CurveTransform;
}
export const emptyCurve: CurveSnapshot = {x: new Float64Array(), series: [], rawSeries: [], originalSeries: [], counts: [], yBounds: [null, null], pending: true, nonfinite: 0, warnings: [], error: "", transform: {smoothing: 0, log: false}};

export function sourceKey(run: WorkspaceRun) {
  return JSON.stringify([run.id, run.source]);
}

export function metricGroups(metrics: string[], search: string) {
  const terms = search.trim().toLowerCase().split(/\s+/);
  const groups = new Map<string, string[]>();
  for (const metric of metrics) {
    if (!terms.every(term => metric.toLowerCase().includes(term))) continue;
    const group = metric.includes("/") ? metric.split("/")[0] || "Other" : "Other";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(metric);
  }
  return groups;
}

export function historyRequest(run: WorkspaceRun, detail: RunMetadata, metrics: string[], axis: ChartAxis, range: StepRange, generation: number,
  aggregation?: {files: string[]; mode: Exclude<AggregationMode, "overlay">}) {
  const params = {
    root: run.root, run: run.id, file: aggregation ? undefined : run.source, metrics: JSON.stringify(metrics),
    files: aggregation ? JSON.stringify(aggregation.files) : undefined, aggregation: aggregation?.mode,
    snapshot: aggregation ? undefined : detail.version ?? undefined,
    axis, from_step: range.from || undefined, to_step: range.to || undefined, max_points: 10_000,
  };
  return {
    key: JSON.stringify([params, detail.run.modified, detail.run.bytes, detail.rows, generation]),
    params,
  };
}
export type HistoryRequest = ReturnType<typeof historyRequest>;

let worker: Worker | undefined;
let nextId = 0;
const listeners = new Map<number, (snapshot: CurveSnapshot) => void>();

export function watchCurve(requests: (HistoryRequest | null)[], metric: string, receive: (snapshot: CurveSnapshot) => void, transform: CurveTransform,
  lanes?: number[][]) {
  if (!worker) {
    worker = new Worker(new URL("./curve-worker.ts", import.meta.url), {type: "module"});
    worker.onmessage = event => {
      if (event.data.type === "unauthorized") window.dispatchEvent(new Event("et-auth-expired"));
      else listeners.get(event.data.id)?.(event.data.snapshot);
    };
    worker.onerror = () => {
      for (const receive of listeners.values()) receive({...emptyCurve, pending: false, error: "Curve worker failed. Reload."});
    };
  }
  const id = ++nextId;
  const owner = worker;
  listeners.set(id, receive);
  worker.postMessage({type: "subscribe", id, requests, metric, transform, lanes});
  return {
    stop() {
      listeners.delete(id);
      if (worker === owner) worker.postMessage({type: "unsubscribe", id});
    },
    configure(transform: CurveTransform) {
      if (worker === owner) worker.postMessage({type: "configure", id, transform});
    },
    retry() {
      if (worker === owner) worker.postMessage({type: "retry", id});
    },
  };
}

export function resetCurveWorker() {
  worker?.terminate();
  worker = undefined;
  listeners.clear();
}
