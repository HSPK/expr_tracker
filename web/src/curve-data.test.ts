import {describe, expect, it, vi} from "vitest";
import {historyRequest, metricGroups} from "./curve-data";
import {CurveLoadError, curveErrorMessage, readCurveStream, retryCurveRead, type StreamFrame} from "./curve-stream";
import type {WorkspaceRun} from "./metric-chart";

const run: WorkspaceRun = {id: "run", name: "run", root: "/runs/run", project: "p", bytes: 100, modified: 1,
  files: [], source: "metrics.jsonl", color: "#ffffff"};
const detail = {run, rows: 6000, metrics: ["loss"], warnings: []};

describe("streamed curve data", () => {
  it("groups and searches metrics by namespace", () => {
    expect([...metricGroups(["eval/loss", "loss", "train/loss", "train/optimizer/lr"], "TRAIN LR")])
      .toEqual([["train", ["train/optimizer/lr"]]]);
  });

  it("requests at least 5000 points and separates changed sources and ranges", () => {
    const request = historyRequest(run, detail, ["loss"], "step", {from: "", to: ""}, 0);
    expect(request.params.max_points).toBe(10_000);
    expect(historyRequest(run, {...detail, rows: 6001}, ["loss"], "step", {from: "", to: ""}, 0).key).not.toBe(request.key);
    expect(historyRequest(run, detail, ["loss"], "time", {from: "1", to: "5001"}, 0).key).not.toBe(request.key);
    const reduced = historyRequest(run, detail, ["loss"], "relative", {from: "", to: ""}, 0,
      {files: ["metrics.rollout-0.jsonl", "metrics.rollout-1.jsonl"], mode: "sum"});
    expect(reduced.params.file).toBeUndefined();
    expect(JSON.parse(reduced.params.files!)).toEqual(["metrics.rollout-0.jsonl", "metrics.rollout-1.jsonl"]);
    expect(reduced.params.aggregation).toBe("sum");
    expect(reduced.key).not.toBe(request.key);
  });

  it("reuses metadata snapshots and invalidates history on same-size ETag rewrites", () => {
    const first = historyRequest(run, {...detail, version: "first-etag"}, ["loss"], "step", {from: "", to: ""}, 0);
    const rewritten = historyRequest(run, {...detail, version: "rewritten-etag"}, ["loss"], "step", {from: "", to: ""}, 0);
    expect(first.params.snapshot).toBe("first-etag");
    expect(rewritten.key).not.toBe(first.key);
  });

  it("does not apply one source's snapshot to a multi-source reduction", () => {
    const request = historyRequest(run, {...detail, version: "first-etag"}, ["loss"], "step", {from: "", to: ""}, 0,
      {files: [run.source, "metrics.rollout-0.jsonl"], mode: "mean"});
    expect(request.params.snapshot).toBeUndefined();
    expect(request.params.files).toBe(JSON.stringify([run.source, "metrics.rollout-0.jsonl"]));
  });

  it("delivers points before the response ends, across split UTF-8 and JSON boundaries", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({start(value) {controller = value;}});
    const frames: StreamFrame[] = [];
    let receivedPoints!: () => void;
    const received = new Promise<void>(resolve => {receivedPoints = resolve;});
    const job = readCurveStream(new Response(body), frame => {
      frames.push(frame);
      if (frame.type === "points") receivedPoints();
    });
    const encode = new TextEncoder();
    const start = encode.encode('{"type":"start","metrics":["训练/loss"],"total":2,"warnings":[]}\n{"type":"points","x":[0,1],"ys":[[1,2]]}\n');
    for (const byte of start) controller.enqueue(Uint8Array.of(byte));
    await received;
    expect(frames.map(frame => frame.type)).toEqual(["start", "points"]);
    controller.enqueue(encode.encode('{"type":"end","nonfinite":[0],"warnings":[]}\n'));
    controller.close();
    await job;
  });

  it("rejects truncated and explicitly failed streams", async () => {
    await expect(readCurveStream(new Response('{"type":"points","x":[],"ys":[]}\n'), () => {})).rejects.toThrow("before completion");
    await expect(readCurveStream(new Response('{"type":"error","error":"Read failed"}\n'), () => {})).rejects.toThrow("Read failed");
  });

  it("finishes at the end frame without waiting for the transport to close", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {controller.enqueue(new TextEncoder().encode('{"type":"end","nonfinite":[],"warnings":[]}\n'));},
      cancel() {cancelled = true;},
    });
    const frames: StreamFrame[] = [];
    await readCurveStream(new Response(body), frame => frames.push(frame));
    expect(frames).toHaveLength(1);
    expect(cancelled).toBe(true);
  });

  it("retries transient read failures but stops after three attempts", async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn().mockRejectedValueOnce(new TypeError("Load failed")).mockResolvedValue("complete");
      const done = retryCurveRead(read, new AbortController().signal);
      await vi.runAllTimersAsync();
      expect(await done).toBe("complete");
      expect(read).toHaveBeenCalledTimes(2);
      const fail = vi.fn().mockRejectedValue(new TypeError("Load failed"));
      const failed = retryCurveRead(fail, new AbortController().signal).catch(error => error);
      await vi.runAllTimersAsync();
      expect(curveErrorMessage(await failed)).toContain("Connection interrupted");
      expect(fail).toHaveBeenCalledTimes(3);
    } finally {vi.useRealTimers();}
  });

  it("does not retry cancelled requests or actual data errors", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const read = vi.fn().mockRejectedValue(new TypeError("Load failed"));
      const done = retryCurveRead(read, controller.signal).catch(error => error);
      await Promise.resolve();
      controller.abort();
      await vi.runAllTimersAsync();
      expect(await done).toMatchObject({name: "AbortError"});
      expect(read).toHaveBeenCalledTimes(1);
      const invalid = vi.fn().mockRejectedValue(new CurveLoadError("Invalid metric"));
      await expect(retryCurveRead(invalid, new AbortController().signal)).rejects.toThrow("Invalid metric");
      expect(invalid).toHaveBeenCalledTimes(1);
    } finally {vi.useRealTimers();}
  });
});
