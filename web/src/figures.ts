import type {Run} from "./api";
import {defaultChartSettings, type ChartSettings} from "./chart-settings";
import {availableSources, selectedSources} from "./source-aggregation";

export interface WorkspaceFigure {
  id: string;
  metric: string;
  automatic: boolean;
  hidden?: boolean;
  settings: ChartSettings;
}

export function trainSource(run: Run): string | undefined {
  return run.files.filter(file => file.kind === "metrics" && file.rank === 0 &&
    /^(train|trainer)(-r0)?$/.test(file.stream ?? ""))
    .sort((a, b) => a.name.localeCompare(b.name))[0]?.name;
}

export function figureSources(run: Run, settings: ChartSettings): string[] {
  const files = run.files.filter(file => file.kind === "metrics").map(file => file.name);
  if (settings.aggregation) {
    const sources = selectedSources(files, settings.aggregation);
    return sources.length <= 128 ? sources : [];
  }
  const source = settings.source ?? trainSource(run);
  return source && files.includes(source) ? [source] : [];
}

export function figureAvailable(figure: WorkspaceFigure, runs: Run[]): boolean {
  if (figure.hidden) return false;
  return figure.settings.aggregation
    ? selectedSources(availableSources(runs), figure.settings.aggregation).length > 0
    : runs.some(run => figureSources(run, figure.settings).length > 0);
}

export function defaultFigure(metric: string, settings: ChartSettings = defaultChartSettings): WorkspaceFigure {
  return {id: metric, metric, automatic: true, settings: {...settings}};
}

export function figureDescription(figure: WorkspaceFigure) {
  const {settings} = figure;
  const source = settings.aggregation ? `${settings.aggregation.mode}: ${settings.aggregation.pattern ||
    settings.aggregation.sources.map(source => source.replace(/^metrics\.|\.jsonl$/g, "")).join(", ")}`
    : settings.source?.replace(/^metrics\.|\.jsonl$/g, "") ?? "train rank 0";
  return `${source} · ${settings.axis === "time" ? "Wall time" : settings.axis === "relative" ? "Relative time" : "Step"}`;
}
