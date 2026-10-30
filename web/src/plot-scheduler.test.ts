import {expect, it, vi} from "vitest";
import {cancelPlot, schedulePlot} from "./plot-scheduler";

it("coalesces updates and draws at most one plot per frame", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  try {
    const first = {};
    const second = {};
    const obsolete = vi.fn();
    const latest = vi.fn();
    const next = vi.fn();
    schedulePlot(first, obsolete);
    schedulePlot(first, latest);
    schedulePlot(second, next);
    expect(frames).toHaveLength(1);
    frames.shift()!(0);
    expect(obsolete).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
    cancelPlot(second);
    frames.shift()!(16);
    expect(next).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
