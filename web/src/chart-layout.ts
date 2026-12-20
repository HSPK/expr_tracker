export interface ChartLayout {
  columns: number;
  pinned: string[]; // Legacy browser pins, used only to initialize shared pins.
  sectionRows: Record<string, number>;
  sectionColumns: Record<string, number>;
  sectionOrder: Record<string, string[]>;
}

const storageKey = "et-chart-layout-v1";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sectionCounts(value: unknown): Record<string, number> {
  return isRecord(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] =>
    typeof entry[1] === "number" && Number.isInteger(entry[1]) && entry[1] >= 1 && entry[1] <= 5)) : {};
}

export function loadChartLayout(): ChartLayout {
  const defaults: ChartLayout = {columns: 4, pinned: [], sectionRows: {}, sectionColumns: {}, sectionOrder: {}};
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (!isRecord(saved) || saved.version !== 1) return defaults;
    return {
      columns: typeof saved.columns === "number" && [1, 2, 3, 4].includes(saved.columns) ? saved.columns : 4,
      pinned: Array.isArray(saved.pinned) ? [...new Set(saved.pinned.filter((metric): metric is string =>
        typeof metric === "string" && metric.length > 0))] : [],
      sectionRows: sectionCounts(saved.sectionRows),
      sectionColumns: sectionCounts(saved.sectionColumns),
      sectionOrder: isRecord(saved.sectionOrder) ? Object.fromEntries(Object.entries(saved.sectionOrder)
        .filter((entry): entry is [string, string[]] => Array.isArray(entry[1]) &&
          entry[1].every(metric => typeof metric === "string" && metric.length > 0))
        .map(([section, metrics]) => [section, [...new Set(metrics)]])) : {},
    };
  } catch {return defaults;}
}

export function orderedMetrics(metrics: string[], saved: string[] = []): string[] {
  const available = new Set(metrics);
  const order = [...new Set(saved)].filter(metric => available.delete(metric));
  return [...order, ...available];
}

export function moveMetric(metrics: string[], metric: string, target: string, after: boolean): string[] {
  if (metric === target || !metrics.includes(metric) || !metrics.includes(target)) return metrics;
  const next = metrics.filter(value => value !== metric);
  next.splice(next.indexOf(target) + Number(after), 0, metric);
  return next;
}

export function saveChartLayout(layout: ChartLayout): boolean {
  try {
    localStorage.setItem(storageKey, JSON.stringify({version: 1, ...layout}));
    return true;
  } catch {return false;}
}
