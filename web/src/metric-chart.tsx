import {useEffect, useMemo, useRef, useState} from "react";
import uPlot from "uplot";
import {Maximize2, Minimize2, Settings2} from "lucide-react";
import {nearestIndex, type Run} from "./api";
import type {CurveSnapshot} from "./curve-data";
import {Card, CardContent, CardHeader, CardTitle} from "@/components/ui/card";
import {Button} from "@/components/ui/button";
import {cancelPlot, schedulePlot} from "./plot-scheduler";
import {runColor, useTheme} from "./theme";
import {numericTicks} from "./chart-ticks";
import {chartRange, logTicks, type ChartSettings} from "./chart-settings";
import {ChartSettingsDialog} from "./chart-settings-dialog";
import {exportChartPng} from "./chart-export";

const axisNumber = new Intl.NumberFormat(undefined, {maximumSignificantDigits: 4});
const metricNumber = new Intl.NumberFormat(undefined, {maximumSignificantDigits: 6});

export interface WorkspaceRun extends Run {
  color: string;
  source: string;
}

export function MetricChart({metric, axis, runs, curve, expanded, onExpand, active, settings, onSettings}: {
  metric: string;
  axis: "step" | "time";
  runs: WorkspaceRun[];
  curve: CurveSnapshot;
  expanded: boolean;
  onExpand: () => void;
  active: boolean;
  settings: ChartSettings;
  onSettings: (settings: ChartSettings) => boolean;
}) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const {theme} = useTheme();
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const activeRef = useRef(active);
  activeRef.current = active;
  const curveRef = useRef(curve);
  curveRef.current = curve;
  const surface = useRef<HTMLDivElement>(null);
  const position = useRef<HTMLSpanElement>(null);
  const tooltip = useRef<HTMLDivElement>(null);
  const labels = useRef<(HTMLSpanElement | null)[]>([]);
  const hoverFrame = useRef<number | undefined>(undefined);
  const hover = useRef<{x: number; left: number; top: number} | null>(null);
  const plot = useRef<uPlot | null>(null);
  const draw = useRef<() => void>(() => {});
  const renderNow = useRef<() => void>(() => {});
  const paintLabels = useRef<() => void>(() => {});
  paintLabels.current = () => {
    const tip = tooltip.current;
    if (!tip) return;
    if (!hover.current || !activeRef.current || !curveRef.current.x.length) {tip.hidden = true; return;}
    const current = curveRef.current;
    const x = hover.current.x;
    if (position.current) position.current.textContent = x === undefined ? "No data" :
      (axis === "step" ? `Step ${Math.round(x)}` : new Date(x * 1000).toLocaleTimeString()) +
        (settingsRef.current.smoothing ? ` · EMA ${settingsRef.current.smoothing}` : "");
    labels.current.forEach((label, index) => {
      const series = current.series[index];
      const values = series?.[1];
      const at = series ? nearestIndex(series[0], hover.current!.x) : null;
      const value = at == null ? undefined : values?.[at];
      if (label) label.textContent = value == null ? "—" : metricNumber.format(value);
    });
    tip.hidden = false;
    tip.style.left = `${Math.max(8, Math.min(hover.current.left + 12, (surface.current?.clientWidth ?? 0) - tip.offsetWidth - 8))}px`;
    tip.style.top = `${Math.max(8, Math.min(hover.current.top + 12, settingsRef.current.height - tip.offsetHeight - 8))}px`;
  };
  // uPlot supports faceted typed arrays at runtime but types its data as aligned.
  const data = useMemo(() => [null, ...runs.map((_, index) => curve.series[index] ?? [new Float64Array(), new Float64Array()])] as unknown as uPlot.AlignedData, [curve.series, runs]);
  const latestData = useRef(data);
  latestData.current = data;
  const seriesKey = JSON.stringify(runs.map(run => [run.id, run.name, run.color]));

  useEffect(() => {
    const host = surface.current!;
    const chart = new uPlot({
      width: Math.max(180, host.clientWidth), height: settingsRef.current.height,
      mode: 2,
      legend: {show: false},
      cursor: {},
      scales: {x: {time: axis === "time"}, y: {distr: settings.scale === "log" ? 3 : 1,
        range: () => chartRange(...curveRef.current.yBounds, settingsRef.current)}},
      axes: [
        {stroke: () => themeRef.current === "dark" ? "#9197a4" : "#596273",
          size: 32,
          ...(axis === "step" ? {splits: (_chart: uPlot, _index: number, min: number, max: number, increment: number) => numericTicks(min, max, increment)} : {}),
          grid: {stroke: () => themeRef.current === "dark" ? "#292d35" : "#e2e6ed"}, ticks: {show: false}},
        {stroke: () => themeRef.current === "dark" ? "#9197a4" : "#596273",
          splits: (_chart, _index, min, max, increment) => settingsRef.current.scale === "log" ? logTicks(min, max) : numericTicks(min, max, increment),
          grid: {stroke: () => themeRef.current === "dark" ? "#292d35" : "#e2e6ed"}, ticks: {show: false}, size: 60,
          values: (_chart, values) => values.map(value => value !== 0 && (Math.abs(value) < 0.001 || Math.abs(value) >= 1e6)
            ? value.toExponential(1) : axisNumber.format(value))},
      ],
      series: [{}, ...runs.map((run, index) => ({label: run.name, stroke: () => runColor(run.color, themeRef.current), width: 1.6, spanGaps: false,
        points: {size: 4, show: (chart: uPlot) => settingsRef.current.points === "show" ||
          (settingsRef.current.points === "auto" && (curveRef.current.series[index]?.[0].length ?? 0) <= Math.max(1, chart.over.clientWidth / 12))},
        facets: [{scale: "x", sorted: 1 as const}, {scale: "y"}], paths: uPlot.paths.linear!()}))],
      hooks: {setScale: [(chart, scale) => {
        if (scale === "y") {
          chart.root.dataset.yMin = String(chart.scales.y.min);
          chart.root.dataset.yMax = String(chart.scales.y.max);
        }
      }], setCursor: [chart => {
        if (!activeRef.current) return;
        hover.current = (chart.cursor.left ?? -1) < 0 || (chart.cursor.top ?? -1) < 0 ? null : {
          x: chart.posToVal(chart.cursor.left!, "x"),
          left: chart.over.offsetLeft + chart.cursor.left!,
          top: chart.over.offsetTop + (chart.cursor.top ?? 0),
        };
        hoverFrame.current ??= requestAnimationFrame(() => {hoverFrame.current = undefined; paintLabels.current();});
      }]},
    }, [null, ...runs.map(() => [new Float64Array(), new Float64Array()])] as unknown as uPlot.AlignedData, host);
    plot.current = chart;
    let paintedTheme = themeRef.current;
    let paintedSettings = settingsRef.current;
    renderNow.current = () => {
      chart.batch(() => {
          const width = Math.max(180, host.clientWidth);
          const height = settingsRef.current.height;
          if (chart.width !== width || chart.height !== height) chart.setSize({width, height});
          curveRef.current.series.forEach(([xs], index) => {
            const show = xs.length > 0;
            if (chart.series[index + 1]?.show !== show) chart.setSeries(index + 1, {show}, false);
          });
          chart.setData(latestData.current);
          const [min, max] = chartRange(...curveRef.current.yBounds, settingsRef.current);
          chart.setScale("y", {min, max});
          if (paintedTheme !== themeRef.current || paintedSettings !== settingsRef.current) {
            chart.redraw(true, true); paintedTheme = themeRef.current; paintedSettings = settingsRef.current;
          }
      });
    };
    draw.current = () => {if (activeRef.current) schedulePlot(chart, () => {if (activeRef.current) renderNow.current();});};
    const observer = new ResizeObserver(() => draw.current());
    observer.observe(host);
    return () => {
      observer.disconnect();
      cancelPlot(chart);
      if (hoverFrame.current !== undefined) cancelAnimationFrame(hoverFrame.current);
      hoverFrame.current = undefined;
      chart.destroy();
      plot.current = null;
      draw.current = () => {};
      renderNow.current = () => {};
    };
  }, [metric, axis, seriesKey, settings.scale]);

  useEffect(() => {
    if (!active) hover.current = null;
    paintLabels.current();
    if (active) draw.current();
    else if (plot.current) cancelPlot(plot.current);
  }, [data, axis, seriesKey, theme, active, settings]);

  async function exportPng() {
    if (!plot.current || curveRef.current.pending) throw new Error("Wait for the chart to finish loading.");
    renderNow.current();
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    if (!plot.current) throw new Error("Chart is no longer available");
    await exportChartPng(plot.current, metric, runs, themeRef.current, settingsRef.current);
  }

  const nonfinite = curve.nonfinite;
  return <><Card className="chart-card min-w-0 gap-1 rounded-lg py-2" data-metric={metric} data-plot-points={curve.x.length}
    data-series-points={curve.counts.join(",")} data-y-scale={settings.scale} data-smoothing={settings.smoothing} data-points={settings.points}>
    <CardHeader className="flex flex-row items-center justify-between gap-2 px-3">
      <CardTitle className="min-w-0 flex-1 break-all font-mono text-xs font-medium">{metric}</CardTitle>
      <Button variant="ghost" size="icon-xs" aria-label={`Settings for ${metric}`} onClick={() => setSettingsOpen(true)}><Settings2 /></Button>
      <Button variant="ghost" size="icon-xs" aria-label={`${expanded ? "Collapse" : "Expand"} ${metric}`} onClick={onExpand}>
        {expanded ? <Minimize2 /> : <Maximize2 />}
      </Button>
    </CardHeader>
    <CardContent className="min-w-0 px-2">
      <div className="mb-1 flex flex-wrap justify-center gap-x-4 gap-y-1 px-2" aria-label={`${metric} legend`}>
        {runs.map(run => <div key={run.id} className="flex min-w-0 max-w-full items-center gap-1.5 text-xs">
          <span className="size-2 shrink-0 rounded-full" style={{backgroundColor: runColor(run.color, theme)}} />
          <span className="truncate text-muted-foreground" title={run.root}>{run.name}</span>
        </div>)}
      </div>
      <div className="relative">
        <div ref={surface} role="img" aria-label={`${metric} comparison chart`} className="min-w-0 overflow-hidden" />
        <div ref={tooltip} role="tooltip" aria-label={`${metric} values`} hidden
          className="pointer-events-none absolute z-20 w-64 max-w-[calc(100%-1rem)] rounded-md border bg-popover/95 p-2 text-popover-foreground shadow-md">
          <span ref={position} className="mb-1.5 block text-xs tabular-nums text-muted-foreground" />
          <div className="grid gap-1">
          {runs.map((run, index) => <div key={run.id} className="flex min-w-0 items-center gap-2 text-xs">
            <span className="size-2 shrink-0 rounded-full" style={{backgroundColor: runColor(run.color, theme)}} />
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={run.root}>{run.name}</span>
            <span ref={element => {labels.current[index] = element;}} className="font-mono tabular-nums" />
          </div>)}
          </div>
        </div>
      </div>
      {nonfinite > 0 && <p className="mt-1 px-1 text-xs text-muted-foreground">{nonfinite} non-finite observations skipped.</p>}
    </CardContent>
  </Card>
    {settingsOpen && <ChartSettingsDialog metric={metric} settings={settings} onApply={onSettings}
      onClose={() => setSettingsOpen(false)} onExport={exportPng} canExport={!curve.pending && curve.counts.some(count => count > 0)} />}
  </>;
}
