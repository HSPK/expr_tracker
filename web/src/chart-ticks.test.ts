import {expect, it} from "vitest";
import {numericRange, numericTicks} from "./chart-ticks";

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
