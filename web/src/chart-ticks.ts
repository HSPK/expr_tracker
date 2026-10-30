export function numericRange(min: number | null, max: number | null): [number, number] {
  if (min === null || max === null || !Number.isFinite(min) || !Number.isFinite(max) || min > max) return [0, 1];
  const magnitude = Math.max(Math.abs(min), Math.abs(max));
  const span = max - min;
  const padding = span <= magnitude * 1e-6
    ? Math.max(magnitude * 0.05 || 1, Number.MIN_VALUE)
    : Number.isFinite(span) ? span * 0.1 : 0;
  const low = Math.max(-Number.MAX_VALUE, min - padding);
  const high = Math.min(Number.MAX_VALUE, max + padding);
  return low < high ? [low, high] : [0, 1];
}

export function numericTicks(min: number, max: number, increment: number): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) return [];
  if (min === max) return [min];
  const span = max - min;
  if (!Number.isFinite(span)) return [min, 0, max];
  const minimum = span / 10;
  let step = increment;
  if (!Number.isFinite(step) || step < minimum || step <= 0) {
    const power = 10 ** Math.floor(Math.log10(minimum));
    step = [1, 2, 5, 10].map(value => value * power).find(value => value >= minimum) ?? minimum;
  }
  if (step <= 0 || !Number.isFinite(step)) return [min, max];
  const first = Math.ceil(min / step) * step;
  const ticks: number[] = [];
  // Never rely on floating-point addition making progress in a while loop.
  for (let index = 0; index < 16; index++) {
    const value = Number((first + index * step).toPrecision(14));
    if (value >= min && value <= max && value !== ticks.at(-1)) ticks.push(value);
  }
  return ticks;
}
