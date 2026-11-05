import {describe, expect, it} from "vitest";
import {align, apiUrl, display, nearestIndex, type History} from "./api";

describe("viewer data boundary", () => {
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
