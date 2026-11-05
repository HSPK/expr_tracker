import type {Run} from "./api";

export const aggregationModes = ["overlay", "sum", "mean", "max", "min"] as const;
export type AggregationMode = typeof aggregationModes[number];
export interface SourceAggregation {
  mode: AggregationMode;
  sources: string[];
  pattern: string;
}

export const aggregationLabels: Record<AggregationMode, string> = {
  overlay: "Overlay", sum: "Sum", mean: "Mean", max: "Maximum", min: "Minimum",
};

export function isAggregationMode(value: string): value is AggregationMode {
  return aggregationModes.some(mode => mode === value);
}

export function aggregationError(value: SourceAggregation): string {
  if (!value || !isAggregationMode(value.mode) || typeof value.pattern !== "string" ||
      !Array.isArray(value.sources) || value.sources.some(source => typeof source !== "string" || !source.length)) {
    return "Invalid source aggregation settings.";
  }
  if (!value.pattern.trim() && !value.sources.length) return "Choose at least one source or enter a source pattern.";
  return "";
}

export function sourceLabel(file: string): string {
  return file === "metrics.jsonl" ? "default" : file.replace(/^metrics\./, "").replace(/\.jsonl$/, "");
}

export function availableSources(runs: Run[]): string[] {
  return [...new Set(runs.flatMap(run => run.files.filter(file => file.kind === "metrics").map(file => file.name)))].sort();
}

export function selectedSources(available: string[], selection: SourceAggregation): string[] {
  const pattern = selection.pattern.trim();
  const expression = pattern ? new RegExp("^" + pattern.split("*").map(part => part.split("?")
    .map(text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".")).join(".*") + "$") : null;
  const explicit = new Set(selection.sources);
  return [...new Set(available)].filter(file => expression
    ? expression.test(file) || expression.test(sourceLabel(file)) : explicit.has(file)).sort();
}

export function selectionError(sources: string[]): string {
  if (!sources.length) return "No selected sources match the current runs.";
  if (sources.length > 128) return "Select at most 128 sources per chart. Narrow the pattern or selection.";
  return "";
}
