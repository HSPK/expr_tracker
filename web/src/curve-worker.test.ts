import {afterEach, beforeEach, expect, it, vi} from "vitest";
import type {HistoryRequest} from "./curve-data";

const worker = {onmessage: undefined as ((event: {data: unknown}) => void) | undefined, postMessage: vi.fn()};
const pending: ((response: Response) => void)[] = [];
const requests: string[] = [];
const signals: AbortSignal[] = [];

function request(run: string, page = "loss"): HistoryRequest {
  return {key: `${run}/${page}`, params: {root: `/runs/${run}`, run, file: "metrics.jsonl",
    metrics: JSON.stringify([page]), axis: "step", max_points: 10_000,
    files: undefined, aggregation: undefined, from_step: undefined, to_step: undefined}};
}
function subscribe(id: number, sources: HistoryRequest[]) {
  worker.onmessage!({data: {type: "subscribe", id, requests: sources, metric: "loss", transform: {smoothing: 0, log: false}}});
}
function finish(index: number, metric = "loss") {
  pending[index](new Response([
    JSON.stringify({type: "start", metrics: [metric], total: 0, warnings: []}),
    JSON.stringify({type: "end", nonfinite: [0], warnings: []}),
    "",
  ].join("\n")));
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout", "performance"]});
  pending.length = 0; requests.length = 0; signals.length = 0;
  worker.postMessage.mockClear();
  vi.stubGlobal("self", worker);
  vi.stubGlobal("fetch", vi.fn((url: string, {signal}: {signal: AbortSignal}) => {
    requests.push(url); signals.push(signal);
    return new Promise<Response>((resolve, reject) => {
      pending.push(resolve);
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {once: true});
    });
  }));
  await import("./curve-worker");
});
afterEach(() => {
  vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals();
});

it("loads six independent sources concurrently, deduplicates subscribers and drains the queue", async () => {
  const sources = Array.from({length: 8}, (_, index) => request(`run-${index}`));
  subscribe(1, sources);
  subscribe(2, sources);
  await vi.advanceTimersByTimeAsync(101);
  expect(requests).toHaveLength(6);
  expect(new Set(requests).size).toBe(6);
  finish(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(requests).toHaveLength(7);
  finish(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(requests).toHaveLength(8);
  for (let i = 2; i < 8; i++) finish(i);
  await vi.advanceTimersByTimeAsync(200);
  expect(worker.postMessage.mock.calls.at(-1)?.[0].snapshot.pending).toBe(false);
});

it("does not let metric pages for one source occupy other trajectories' slots", async () => {
  subscribe(1, [request("slow", "page-1"), request("slow", "page-2"), request("fast")]);
  await vi.advanceTimersByTimeAsync(101);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toContain("run=fast");
  finish(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(requests).toHaveLength(2);
  finish(0, "page-1");
  await vi.advanceTimersByTimeAsync(0);
  expect(requests).toHaveLength(3);
  expect(requests[2]).toContain("page-2");
  finish(2, "page-2");
  await vi.advanceTimersByTimeAsync(200);
});

it("aborts unused work and frees capacity for new trajectories", async () => {
  subscribe(1, Array.from({length: 6}, (_, i) => request(`old-${i}`)));
  await vi.advanceTimersByTimeAsync(101);
  worker.onmessage!({data: {type: "unsubscribe", id: 1}});
  expect(signals.every(signal => signal.aborted)).toBe(true);
  subscribe(2, [request("new")]);
  await vi.advanceTimersByTimeAsync(101);
  expect(requests).toHaveLength(7);
  expect(requests[6]).toContain("run=new");
  finish(6);
  await vi.advanceTimersByTimeAsync(200);
});
