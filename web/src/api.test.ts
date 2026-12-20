import {afterEach, describe, expect, it, vi} from "vitest";
import {ApiError, align, apiUrl, display, get, getRunMetadata, nearestIndex, put, type History, type Run} from "./api";

afterEach(() => vi.unstubAllGlobals());

const run: Run & {source: string} = {root: "/runs/training", id: "training", name: "training", project: "demo",
  bytes: 1, modified: 1, source: "metrics.train-r0.jsonl",
  files: [{name: "metrics.train-r0.jsonl", kind: "metrics", stream: "train-r0", rank: 0}]};

describe("viewer data boundary", () => {
  it.each([200, 502, 503, 504])("recovers metadata after a transient HTML response (HTTP %s)", async status => {
    const metadata = {run, metrics: ["loss"], rows: 3, warnings: []};
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response("<!DOCTYPE html><title>Gateway error</title>", {status}))
      .mockResolvedValueOnce(new Response(JSON.stringify(metadata)));
    vi.stubGlobal("fetch", fetch);
    expect(await getRunMetadata(run)).toEqual(metadata);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0]).toBe(fetch.mock.calls[0][0]);
  });

  it.each(["", '{"run":'])("recovers an empty or truncated JSON response: %j", async text => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(text))
      .mockResolvedValueOnce(new Response('{"ok":true}'));
    vi.stubGlobal("fetch", fetch);
    expect(await get("/api/run")).toEqual({ok: true});
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("bounds persistent HTML failures and reports the endpoint without exposing the response body", async () => {
    const fetch = vi.fn().mockImplementation(async () => new Response("<!DOCTYPE html><p>private proxy details</p>", {status: 502}));
    vi.stubGlobal("fetch", fetch);
    await expect(get("/api/run")).rejects.toThrow("/api/run: HTML returned instead of JSON (HTTP 502).");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not treat an HTML 404 response as a confirmed missing run", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("<!DOCTYPE html>", {status: 404}));
    vi.stubGlobal("fetch", fetch);
    await expect(getRunMetadata(run)).rejects.toThrow("HTML returned instead of JSON (HTTP 404)");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not repeat a write after an invalid response", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("<!DOCTYPE html>", {status: 502}));
    vi.stubGlobal("fetch", fetch);
    await expect(put("/api/workspace", {})).rejects.toThrow("HTML returned instead of JSON");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("expires authentication even when a 401 response is HTML", async () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal("window", {dispatchEvent});
    const fetch = vi.fn().mockResolvedValue(new Response("<!DOCTYPE html>", {status: 401}));
    vi.stubGlobal("fetch", fetch);
    await expect(get("/api/workspace")).rejects.toMatchObject({status: 401, message: "Sign in with your access key"});
    expect(dispatchEvent).toHaveBeenCalledOnce();
    expect(dispatchEvent.mock.calls[0][0].type).toBe("et-auth-expired");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rediscovers metadata when a saved source disappears without loading fallback history", async () => {
    const metadata = {run: {...run, files: [{name: "metrics.eval-r0.jsonl", kind: "metrics", stream: "eval-r0", rank: 0}]},
      config: {}, summary: {}, metrics: ["eval_only"], rows: 1, warnings: []};
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({error: "Log source not found in this run"}), {status: 404}))
      .mockResolvedValueOnce(new Response(JSON.stringify(metadata)));
    vi.stubGlobal("fetch", fetch);
    expect(await getRunMetadata(run)).toEqual(metadata);
    const queries = fetch.mock.calls.map(([url]) => new URL(url, "http://localhost"));
    expect(queries.map(url => url.searchParams.get("file"))).toEqual(["metrics.train-r0.jsonl", null]);
    expect(queries.every(url => url.pathname === "/api/run" && url.searchParams.get("metadata_only") === "true")).toBe(true);
  });

  it("treats a confirmed missing run as unavailable and retries metadata discovery on later refreshes", async () => {
    const fetch = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({error: "Run not found"}), {status: 404}));
    vi.stubGlobal("fetch", fetch);
    expect(await getRunMetadata(run)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await getRunMetadata({...run, files: []})).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(new URL(fetch.mock.calls[2][0], "http://localhost").searchParams.has("file")).toBe(false);
  });

  it("reloads the exact source after rediscovery instead of caching another source's metrics", async () => {
    const restored = {...run, files: [
      {name: "metrics.jsonl", kind: "metrics", stream: null, rank: 0}, ...run.files,
    ]};
    const metadata = {run: restored, config: {}, summary: {}, metrics: ["unrelated"], rows: 1, warnings: []};
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(metadata)))
      .mockResolvedValueOnce(new Response(JSON.stringify({...metadata, metrics: ["loss"]})));
    vi.stubGlobal("fetch", fetch);
    expect((await getRunMetadata({...run, files: []}))?.metrics).toEqual(["loss"]);
    expect(fetch.mock.calls.map(([url]) => new URL(url, "http://localhost").searchParams.get("file")))
      .toEqual([null, "metrics.train-r0.jsonl"]);
  });

  it.each([403, 500, 503])("does not suppress metadata failures with HTTP status %s", async status => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({error: "Metadata unavailable"}), {status}));
    vi.stubGlobal("fetch", fetch);
    await expect(getRunMetadata(run)).rejects.toMatchObject({status, message: "Metadata unavailable"});
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new ApiError(status, "Metadata unavailable")).toBeInstanceOf(Error);
  });

  it("finds the nearest actual sample independently for each series, breaking ties to the left", () => {
    const values = Float64Array.from([0, 2, 7]);
    expect(nearestIndex(values, -1)).toBe(0);
    expect(nearestIndex(values, 0)).toBe(0);
    expect(nearestIndex(values, 1)).toBe(0);
    expect(nearestIndex(values, 1.8)).toBe(1);
    expect(nearestIndex(values, 2)).toBe(1);
    expect(nearestIndex(values, 6.5)).toBe(2);
    expect(nearestIndex(values, 7)).toBe(2);
    expect(nearestIndex(values, 20)).toBe(2);
    expect(nearestIndex(Float64Array.from([0, 2, 2, 7]), 2)).toBe(1);
    expect(nearestIndex(new Float64Array(), 1)).toBeNull();
    expect(nearestIndex(values, NaN)).toBeNull();
  });
  it("encodes run and metric names without changing query semantics", () => {
    const url = apiUrl("/api/history", {run: "a&b", metrics: "loss/train + eval", max_points: 1000});
    const query = new URL(url, "http://localhost").searchParams;
    expect(query.get("run")).toBe("a&b");
    expect(query.get("metrics")).toBe("loss/train + eval");
    expect(query.get("max_points")).toBe("1000");
  });

  it("skips null observations without filling them with previous values", () => {
    const first: History = {x: [0, 2], series: [{metric: "loss", values: [1, null], nonfinite: 1}], total: 2, warnings: []};
    const second: History = {x: [1, 2], series: [{metric: "loss", values: [2, 3], nonfinite: 0}], total: 2, warnings: []};
    expect(align([first, second], "loss")).toEqual({x: [0, 1, 2], ys: [[1, undefined, undefined], [undefined, 2, 3]]});
  });

  it("drops nonfinite positions and connects finite observations, preserving zero", () => {
    const data: History = {x: [0, 1, 2, 3, 4], series: [{metric: "loss", values: [0, NaN, null, Infinity, 2], nonfinite: 3}], total: 5, warnings: []};
    expect(align([data], "loss")).toEqual({x: [0, 4], ys: [[0, 2]]});
  });

  it("does not insert false gaps when runs use different sampling intervals", () => {
    const first: History = {x: [0, 2], series: [{metric: "loss", values: [3, 1], nonfinite: 0}], total: 2, warnings: []};
    const second: History = {x: [1, 3], series: [{metric: "loss", values: [4, 2], nonfinite: 0}], total: 2, warnings: []};
    expect(align([first, second], "loss").ys).toEqual([[3, undefined, 1, undefined], [undefined, 4, undefined, 2]]);
  });

  it("displays nonfinite values and exact large integers explicitly", () => {
    expect(display({"$et.nonfinite": "NaN"})).toBe("NaN");
    expect(display({"$et.integer": "9007199254740993"})).toBe("9007199254740993");
    expect(display({loss: 0})).toContain('"loss": 0');
  });
});
