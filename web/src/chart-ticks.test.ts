import {expect, it} from "vitest";
import {endpointTicks, formatElapsed, numericRange, numericTicks} from "./chart-ticks";

it("formats relative time as durations rather than dates or times of day", () => {
  expect([0, 0.125, 59, 90, 7200, 172800].map(formatElapsed))
    .toEqual(["0 s", "0.125 s", "59 s", "1.5 min", "2 h", "2 d"]);
  expect(formatElapsed(-90)).toBe("-1.5 min");
});

it("keeps constant and almost-constant series inside a nonzero y range", () => {
  const [low, high] = numericRange(0.9999999403987407, 1.0000000570938445);
  expect(low).toBeLessThan(0.9999999403987407);
  expect(high).toBeGreaterThan(1.0000000570938445);
  expect(high - low).toBeGreaterThan(0.01);
  expect(numericRange(1, 1)).toEqual([0.95, 1.05]);
  expect(numericRange(0, 0)).toEqual([-1, 1]);
  expect(numericRange(null, null)).toEqual([0, 1]);
  const [tinyLow, tinyHigh] = numericRange(1e-10, 1e-10);
  expect(tinyLow).toBeLessThan(1e-10);
  expect(tinyHigh).toBeGreaterThan(1e-10);
});

it("bounds tick generation even when the chart supplies a pathological increment", () => {
  expect(numericTicks(0, 1, 1e-18)).toEqual([0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1]);
  expect(numericTicks(0.9, 0.900000000000001, 1e-30).length).toBeLessThanOrEqual(16);
  expect(numericTicks(1e15, 1e15 + 1, 1e-20).length).toBeLessThanOrEqual(16);
  expect(numericTicks(0.9, 0.9, 0)).toEqual([0.9]);
  expect(numericTicks(-Number.MAX_VALUE, Number.MAX_VALUE, 1)).toEqual([-Number.MAX_VALUE, 0, Number.MAX_VALUE]);
  expect(numericTicks(NaN, 1, 0.1)).toEqual([]);
});

it("includes exact endpoints and removes nearby regular ticks without duplicates", () => {
  expect(endpointTicks([0, 10, 20, 30, 40, 50], 3, 47, 3, 47, 8)).toEqual([3, 20, 30, 47]);
  expect(endpointTicks([0, 50, 100], 0, 100, 0, 100, 20)).toEqual([0, 50, 100]);
  expect(endpointTicks([0, 5, 10], 5, 5, 0, 10, 3)).toEqual([0, 5, 10]);
});

it("does not insert data endpoints outside the currently visible range", () => {
  expect(endpointTicks([20, 40, 60, 80], 0, 100, 20, 80, 10)).toEqual([20, 40, 60, 80]);
  expect(endpointTicks([0, 20, 40, 60], 0, 100, 0, 60, 10)).toEqual([0, 20, 40, 60]);
});
