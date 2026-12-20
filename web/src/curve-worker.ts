import {apiUrl, type History} from "./api";
import type {CurveSnapshot, HistoryRequest} from "./curve-data";
import {curveErrorMessage, readCurveStream, retryCurveRead} from "./curve-stream";
import {transformSeries, type CurveTransform} from "./chart-settings";
import {mergeTrajectory} from "./group-trajectories";

interface Source {
  request: HistoryRequest;
  history: History;
  refs: Set<number>;
  controller: AbortController;
  status: "queued" | "running" | "done" | "error";
  error: string;
  touched: number;
  readyAt: number;
}
interface Subscription {
  requests: (HistoryRequest | null)[];
  metric: string;
  transform: CurveTransform;
  lanes?: number[][];
}
const sources = new Map<string, Source>();
const subscriptions = new Map<number, Subscription>();
const dirty = new Set<number>();
const empty: History = {x: [], series: [], total: 0, warnings: []};
let running = 0;
const concurrency = 6;
const activeSources = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;
let pumpTimer: ReturnType<typeof setTimeout> | undefined;

function sourceLane(source: Source) {
  const {root, run, file, files} = source.request.params;
  return JSON.stringify([root, run, file ?? files]);
}

function schedule(ids: Iterable<number>) {
  for (const id of ids) dirty.add(id);
  timer ??= setTimeout(() => {
    timer = undefined;
    for (const id of dirty) {
      const subscription = subscriptions.get(id);
      if (!subscription) continue;
      const selected = subscription.requests.map(request => request ? sources.get(request.key) : undefined);
      const histories = selected.map(source => source?.history ?? empty);
      let excluded = 0;
      let min: number | null = null;
      let max: number | null = null;
      const rawSeries: [Float64Array, Float64Array][] = [];
      const originalSeries: [Float64Array, Float64Array][] = [];
      const lanes = subscription.lanes ?? histories.map((_, index) => [index]);
      const series: [Float64Array, Float64Array][] = lanes.map(lane => {
        const history = histories[lane[0]] ?? empty;
        const {x, values} = lane.length > 1 ? mergeTrajectory(lane.map(index => histories[index] ?? empty), subscription.metric)
          : {x: history.x, values: history.series.find(series => series.metric === subscription.metric)?.values ?? []};
        const transformed = transformSeries(x, values, subscription.transform);
        excluded += transformed.excluded;
        const bounds = [transformed.yBounds];
        if (subscription.transform.smoothing > 0) {
          const raw = transformSeries(x, values, {...subscription.transform, smoothing: 0});
          rawSeries.push(raw.series);
          originalSeries.push(subscription.transform.log
            ? transformSeries(x, values, {smoothing: 0, log: false}).series : raw.series);
          bounds.push(raw.yBounds);
        }
        for (const [low, high] of bounds) {
          if (low !== null) min = min === null ? low : Math.min(min, low);
          if (high !== null) max = max === null ? high : Math.max(max, high);
        }
        return transformed.series;
      });
      const x = Float64Array.from([...new Set([...series, ...rawSeries].flatMap(([xs]) => [...xs]))].sort((a, b) => a - b));
      const snapshot: CurveSnapshot = {
        x, series, rawSeries, originalSeries, counts: series.map(([xs]) => xs.length),
        yBounds: [min, max],
        pending: selected.some(source => source && ["queued", "running"].includes(source.status)),
        nonfinite: histories.reduce((sum, history) => sum + history.series.filter(series => series.metric === subscription.metric)
          .reduce((count, series) => count + series.nonfinite, 0), 0),
        warnings: [...new Set(histories.flatMap(history => history.warnings)
          .filter(warning => !/^\d+ selected sources have no recorded values for the requested metrics; missing values are ignored\.$/.test(warning))),
          ...(excluded ? [`${excluded} non-positive or unrepresentable values omitted from this view.`] : [])],
        error: [...new Set(selected.map(source => source?.error).filter(Boolean))].join(" "),
        transform: subscription.transform,
      };
      self.postMessage({id, snapshot}, {transfer: [...new Set([x.buffer,
        ...[...series, ...rawSeries, ...originalSeries].flatMap(([xs, ys]) => [xs.buffer, ys.buffer])])]});
    }
    dirty.clear();
  }, 100);
}

function evict() {
  const size = (source: Source) => source.history.x.length * (source.history.series.length + 1) * 24;
  let bytes = [...sources.values()].reduce((sum, source) => sum + size(source), 0);
  for (const [key, source] of [...sources].sort((a, b) => a[1].touched - b[1].touched)) {
    if (bytes <= 128 * 1024 * 1024 && sources.size <= 64) break;
    if (!source.refs.size && source.status !== "running") {
      sources.delete(key);
      bytes -= size(source);
    }
  }
}

async function load(source: Source) {
  const {request, controller} = source;
  try {
    await retryCurveRead(async () => {
      let started = false;
      const history: History = {x: [], series: [], total: 0, warnings: []};
      source.history = history;
      const response = await fetch(apiUrl("/api/history/stream", request.params), {signal: controller.signal, cache: "no-store"});
      if (response.status === 401) self.postMessage({type: "unauthorized"});
      await readCurveStream(response, frame => {
        if (frame.type === "start") {
          if (started || JSON.stringify(frame.metrics) !== request.params.metrics) throw new Error("Unexpected stream metrics");
          started = true;
          history.total = frame.total;
          history.warnings = frame.warnings;
          history.series = frame.metrics.map(metric => ({metric, values: [], nonfinite: 0}));
        } else if (frame.type === "points") {
          if (!started || frame.x.length > 256 || frame.ys.length !== history.series.length ||
              history.x.length + frame.x.length > request.params.max_points ||
              frame.ys.some(values => values.length !== frame.x.length)) throw new Error("Invalid streamed points");
          history.x.push(...frame.x);
          frame.ys.forEach((values, index) => history.series[index].values.push(...values));
        } else if (frame.type === "end") {
          if (!started || frame.nonfinite.length !== history.series.length) throw new Error("Invalid stream completion");
          history.series.forEach((series, index) => {series.nonfinite = frame.nonfinite[index];});
          history.warnings = frame.warnings;
          source.status = "done";
        } else throw new Error("Unexpected stream frame");
        schedule(source.refs);
      });
    }, controller.signal);
    source.status = "done";
  } catch (error) {
    source.status = "error";
    if (!controller.signal.aborted) source.error = curveErrorMessage(error);
  } finally {
    running--;
    activeSources.delete(sourceLane(source));
    schedule(source.refs);
    if (!source.refs.size && source.status !== "done" && sources.get(request.key) === source) sources.delete(request.key);
    evict();
    pump();
  }
}

function pump() {
  clearTimeout(pumpTimer);
  pumpTimer = undefined;
  let next = Infinity;
  for (const source of sources.values()) {
    if (running >= concurrency) break;
    if (source.status === "queued" && source.refs.size) {
      const lane = sourceLane(source);
      if (activeSources.has(lane)) continue;
      if (source.readyAt > performance.now()) {next = Math.min(next, source.readyAt); continue;}
      source.status = "running";
      running++;
      activeSources.add(lane);
      void load(source);
    }
  }
  if (running < concurrency && Number.isFinite(next)) pumpTimer = setTimeout(pump, Math.max(0, next - performance.now()));
}

function reset(source: Source) {
  source.controller = new AbortController();
  source.status = "queued";
  source.error = "";
  source.readyAt = performance.now();
  source.touched = Date.now();
  schedule(source.refs);
}

self.onmessage = event => {
  const message = event.data;
  if (message.type === "subscribe") {
    const subscription: Subscription = {requests: message.requests, metric: message.metric, transform: message.transform, lanes: message.lanes};
    subscriptions.set(message.id, subscription);
    for (const request of subscription.requests) {
      if (!request) continue;
      let source = sources.get(request.key);
      if (!source) {
        source = {request, history: {x: [], series: [], total: 0, warnings: []}, refs: new Set(),
          controller: new AbortController(), status: "queued", error: "", touched: Date.now(), readyAt: performance.now() + 100};
        sources.set(request.key, source);
      }
      if (source.status === "error") reset(source);
      source.touched = Date.now();
      source.refs.add(message.id);
    }
    schedule([message.id]);
    pump();
  } else if (message.type === "retry") {
    for (const request of subscriptions.get(message.id)?.requests ?? []) {
      const source = request && sources.get(request.key);
      if (source?.status === "error") reset(source);
    }
    pump();
  } else if (message.type === "configure") {
    const subscription = subscriptions.get(message.id);
    if (subscription && JSON.stringify(subscription.transform) !== JSON.stringify(message.transform)) {
      subscription.transform = message.transform;
      schedule([message.id]);
    }
  } else if (message.type === "unsubscribe") {
    subscriptions.delete(message.id);
    dirty.delete(message.id);
    for (const [key, source] of sources) {
      source.refs.delete(message.id);
      if (!source.refs.size && source.status !== "done") {
        source.controller.abort();
        sources.delete(key);
      }
    }
    evict();
    pump();
  }
};
