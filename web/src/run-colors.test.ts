import {describe, expect, it} from "vitest";
import {runColor, runColors, unusedRunColor} from "./run-colors";

describe("new experiment colors", () => {
  it("avoids occupied colors regardless of case, including light-theme equivalents", () => {
    expect(unusedRunColor(["#8B9EFF", "#047857"])).toBe(runColors[2]);
    expect(unusedRunColor(["#4f46e5", ...runColors.slice(1, 4)])).toBe(runColors[4]);
  });
  it("generates distinct colors beyond the preset palette without changing existing colors", () => {
    const colors = [...runColors];
    for (let index = 0; index < 100; index++) colors.push(unusedRunColor(colors));
    expect(new Set(colors).size).toBe(colors.length);
    expect(new Set(colors.map(color => runColor(color, "light"))).size).toBe(colors.length);
    expect(colors.slice(0, runColors.length)).toEqual(runColors);
    expect(colors.every(color => /^#[0-9a-f]{6}$/.test(color))).toBe(true);
  });
});
