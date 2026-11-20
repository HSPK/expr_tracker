import {describe, expect, it} from "vitest";
import {hoverIndex, tooltipPlacement} from "./chart-hover";

describe("hover samples", () => {
  const series: [Float64Array, Float64Array] = [new Float64Array([2, 4, 8]), new Float64Array([0, NaN, 3])];
  it("omits missing, invalid and out-of-range data without losing zero", () => {
    expect(hoverIndex(undefined, 2)).toBeNull();
    expect(hoverIndex([new Float64Array(), new Float64Array()], 2)).toBeNull();
    expect(hoverIndex(series, 1)).toBeNull();
    expect(hoverIndex(series, 9)).toBeNull();
    expect(hoverIndex(series, 4)).toBeNull();
    expect(hoverIndex(series, 2)).toBe(0);
    expect(hoverIndex(series, 7)).toBe(2);
  });
});

describe("tooltip placement", () => {
  it("keeps a large comparison outside the plot and inside the viewport", () => {
    const plot = {left: 300, right: 650, top: 100, bottom: 400};
    const placement = tooltipPlacement(plot, {width: 1200, height: 800},
      {width: 320, height: 350}, {left: 500, top: 350});
    expect(placement.left).toBeGreaterThan(plot.right);
    expect(placement.left + 320).toBeLessThanOrEqual(1192);
    expect(placement.top + 350).toBeLessThanOrEqual(792);
  });
  it("uses space below on narrow screens instead of covering the plot", () => {
    const plot = {left: 8, right: 382, top: 100, bottom: 400};
    const placement = tooltipPlacement(plot, {width: 390, height: 800},
      {width: 320, height: 200}, {left: 340, top: 300});
    expect(placement.top).toBeGreaterThan(plot.bottom);
    expect(placement.left + 320).toBeLessThanOrEqual(382);
  });
  it("bounds oversized content and the fallback for viewport-filling plots", () => {
    const placement = tooltipPlacement({left: 0, right: 390, top: -50, bottom: 1000},
      {width: 390, height: 600}, {width: 600, height: 1200}, {left: 300, top: 550});
    expect(placement.maxWidth).toBeLessThanOrEqual(320);
    expect(placement.maxHeight).toBeLessThanOrEqual(160);
    expect(placement.top + placement.maxHeight).toBeLessThanOrEqual(592);
  });
});
