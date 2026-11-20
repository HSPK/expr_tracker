import {nearestIndex} from "./api";

export function hoverIndex(series: readonly [Float64Array, Float64Array] | undefined, x: number, position = x) {
  if (!series || !series[0].length || x < series[0][0] || x > series[0][series[0].length - 1]) return null;
  const index = nearestIndex(series[0], position);
  return index !== null && Number.isFinite(series[1][index]) ? index : null;
}

export function tooltipPlacement(plot: {left: number; right: number; top: number; bottom: number},
  viewport: {width: number; height: number}, size: {width: number; height: number}, pointer: {left: number; top: number}) {
  const gap = 12, margin = 8;
  const width = Math.max(0, viewport.width - 2 * margin);
  const height = Math.max(0, viewport.height - 2 * margin);
  const regions = [
    {left: Math.max(margin, plot.right + gap), top: margin, width: Math.max(0, viewport.width - margin - plot.right - gap), height},
    {left: margin, top: margin, width: Math.max(0, Math.min(width, plot.left - gap - margin)), height},
    {left: margin, top: Math.max(margin, plot.bottom + gap), width, height: Math.max(0, viewport.height - margin - plot.bottom - gap)},
    {left: margin, top: margin, width, height: Math.max(0, Math.min(height, plot.top - gap - margin))},
  ];
  let region = regions.find(region => region.width >= size.width && region.height >= size.height);
  if (!region) region = regions.reduce((best, region) =>
    Math.min(region.width, size.width) * Math.min(region.height, size.height) >
    Math.min(best.width, size.width) * Math.min(best.height, size.height) ? region : best);
  // A plot taller than the viewport may leave no usable exterior space.
  if (region.width < 160 || region.height < 48)
    region = {left: margin, top: margin, width: Math.min(width, 320), height: Math.min(height / 3, 160)};
  const actualWidth = Math.min(size.width, region.width);
  const actualHeight = Math.min(size.height, region.height);
  return {
    left: Math.max(region.left, Math.min(pointer.left + gap, region.left + region.width - actualWidth)),
    top: Math.max(region.top, Math.min(pointer.top + gap, region.top + region.height - actualHeight)),
    maxWidth: region.width,
    maxHeight: region.height,
  };
}
