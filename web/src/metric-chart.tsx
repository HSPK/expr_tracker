import {Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent} from "react";
import uPlot from "uplot";
import {Copy, Download, GripVertical, Maximize2, Minimize2, Pin, PinOff, Settings2, Trash2} from "lucide-react";
import {nearestIndex, type ChartAxis, type Run} from "./api";
import type {CurveSnapshot} from "./curve-data";
import {Card, CardContent, CardHeader, CardTitle} from "@/components/ui/card";
import {Button} from "@/components/ui/button";
import {cancelPlot, schedulePlot} from "./plot-scheduler";
import {runColor, useTheme} from "./theme";
import {endpointTicks, formatElapsed, numericRange, numericTicks} from "./chart-ticks";
import {chartRange, logTicks, type ChartSettings} from "./chart-settings";
import {ChartSettingsDialog} from "./chart-settings-dialog";
import {exportChartPng} from "./chart-export";
import {aggregationLabels, selectedSources, selectionError, sourceLabel} from "./source-aggregation";
import {ContextActions} from "./action-menu";
import {legendEntries} from "./group-appearance";
import {hoverIndex, tooltipPlacement} from "./chart-hover";
import {selectionCursor} from "./chart-selection";
import {copyText} from "./clipboard";

const axisNumber = new Intl.NumberFormat(undefined, {maximumSignificantDigits: 4});
const metricNumber = new Intl.NumberFormat(undefined, {maximumSignificantDigits: 6});
const endpointTime = new Intl.DateTimeFormat(undefined, {hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false});
const endpointDate = new Intl.DateTimeFormat(undefined, {year: "numeric", month: "2-digit", day: "2-digit"});
const sourceColors = ["#8b9eff", "#4dd9b0", "#f5b76b", "#d994ef", "#fa8799", "#81c9ef", "#e5c76b", "#b4d987"];
const runDashes = [[], [6, 3], [2, 3], [8, 3, 2, 3], [10, 4], [4, 2, 1, 2]];

export interface WorkspaceRun extends Run {
  color: string;
  source: string;
  alias?: string;
  groupId?: string;
  legendGroup?: {id: string; label: string};
  trajectoryGroup?: {id: string; label: string; order: number};
}

export function MetricChart({metric, figureId, onRemove, sources, axis, runs, curve, expanded, onExpand, pinned, pinningDisabled, onPin, onMoveStart, onMoveKey, active, settings, onSettings}: {
  metric: string;
  figureId: string;
  onRemove: () => void;
  sources: string[];
  axis: ChartAxis;
  runs: WorkspaceRun[];
  curve: CurveSnapshot;
  expanded: boolean;
  onExpand: () => void;
  pinned: boolean;
  pinningDisabled: boolean;
  onPin: () => void;
  onMoveStart: (event: PointerEvent<HTMLButtonElement>) => void;
  onMoveKey: (event: KeyboardEvent<HTMLButtonElement>) => void;
  active: boolean;
  settings: ChartSettings;
  onSettings: (settings: ChartSettings) => Promise<boolean>;
}) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exportError, setExportError] = useState("");
  const [clipboardError, setClipboardError] = useState("");
  const inputs = settings.aggregation ? selectedSources(sources, settings.aggregation) : [];
  const inputKey = JSON.stringify(inputs);
  const overlay = settings.aggregation?.mode === "overlay" && !selectionError(inputs);
  const displayed = useMemo(() => runs.flatMap((run, runIndex) => overlay ? inputs.map((input, index) => ({
    ...run, id: JSON.stringify([run.id, input]), name: `${run.name} · ${sourceLabel(input)}`,
    color: run.legendGroup ? run.color : sourceColors[index % sourceColors.length], dash: runDashes[runIndex % runDashes.length],
  })) : [{...run, dash: []}]), [runs, overlay, inputKey]);
  const legend = useMemo(() => legendEntries(overlay
    ? runs.map((run, index) => ({...run, dash: runDashes[index % runDashes.length]})) : displayed), [runs, displayed, overlay]);
  const smoothing = settings.smoothing > 0;
  const plotted = useMemo(() => [
    ...(smoothing ? displayed.map((run, index) => ({run, index, raw: true})) : []),
    ...displayed.map((run, index) => ({run, index, raw: false})),
  ], [displayed, smoothing]);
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
  const rawLabels = useRef<(HTMLSpanElement | null)[]>([]);
  const hoverFrame = useRef<number | undefined>(undefined);
  const hover = useRef<{x: number; left: number; top: number} | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hideTooltip = () => {
    clearTimeout(hideTimer.current);
    hover.current = null;
    if (tooltip.current) tooltip.current.hidden = true;
  };
  const plot = useRef<uPlot | null>(null);
  const draw = useRef<() => void>(() => {});
  const renderNow = useRef<() => void>(() => {});
  const paintLabels = useRef<() => void>(() => {});
  paintLabels.current = () => {
    const tip = tooltip.current;
    if (!tip) return;
    if (!hover.current || !activeRef.current || !curveRef.current.x.length) {tip.hidden = true; return;}
    const current = curveRef.current;
    const positionIndex = nearestIndex(current.x, hover.current.x);
    const x = positionIndex === null ? undefined : current.x[positionIndex];
    if (position.current) position.current.textContent = x === undefined ? "No data" :
      (axis === "step" ? `Step ${x}` : axis === "relative" ? `Elapsed ${formatElapsed(x)}` : new Date(x * 1000).toLocaleTimeString()) +
        (settingsRef.current.smoothing ? ` · EMA ${settingsRef.current.smoothing}` : "");
    const valid = displayed.map((_, index) => {
      const series = current.series[index];
      const at = x === undefined ? null : hoverIndex(series, x, hover.current!.x);
      const value = at == null ? undefined : series?.[1][at];
      const label = labels.current[index];
      if (label) label.textContent = value == null ? "—" : metricNumber.format(value);
      const original = current.originalSeries[index];
      const sampleX = at == null ? undefined : series?.[0][at];
      const rawAt = sampleX === undefined || !original ? null : nearestIndex(original[0], sampleX);
      const rawValue = rawAt !== null && original[0][rawAt] === sampleX ? original[1][rawAt] : undefined;
      const rawLabel = rawLabels.current[index];
      if (rawLabel) rawLabel.textContent = rawValue == null ? "—" : metricNumber.format(rawValue);
      const row = label?.closest<HTMLElement>("[data-tooltip-entry]");
      if (!overlay && row) row.hidden = at === null;
      return at !== null;
    });
    if (!valid.some(Boolean)) {tip.hidden = true; return;}
    if (overlay) {
      const visibleRuns = runs.map((_, index) => valid.slice(index * inputs.length, (index + 1) * inputs.length).some(Boolean));
      const visibleSources = inputs.map((_, index) => runs.some((_, run) => valid[run * inputs.length + index]));
      tip.querySelectorAll<HTMLElement>("[data-tooltip-run], [data-tooltip-source]").forEach(element => {
        element.hidden = (element.dataset.tooltipRun !== undefined && !visibleRuns[Number(element.dataset.tooltipRun)]) ||
          (element.dataset.tooltipSource !== undefined && !visibleSources[Number(element.dataset.tooltipSource)]);
      });
      const grid = tip.querySelector<HTMLElement>("[data-tooltip-grid]")!;
      grid.style.gridTemplateColumns = `minmax(5rem, 1fr) repeat(${visibleRuns.filter(Boolean).length}, minmax(3.5rem, auto))`;
    }
    tip.hidden = false;
    const bounds = surface.current!.getBoundingClientRect();
    tip.style.maxWidth = `${Math.min(overlay ? 640 : 320, window.innerWidth - 16)}px`;
    tip.style.maxHeight = `${window.innerHeight - 16}px`;
    const placement = tooltipPlacement(bounds, {width: window.innerWidth, height: window.innerHeight},
      {width: tip.offsetWidth, height: tip.offsetHeight},
      {left: bounds.left + hover.current.left, top: bounds.top + hover.current.top});
    tip.style.maxWidth = `${Math.min(overlay ? 640 : 320, placement.maxWidth)}px`;
    tip.style.maxHeight = `${placement.maxHeight}px`;
    tip.style.left = `${Math.max(8, Math.min(placement.left, window.innerWidth - tip.offsetWidth - 8))}px`;
    tip.style.top = `${Math.max(8, Math.min(placement.top, window.innerHeight - tip.offsetHeight - 8))}px`;
  };
  // uPlot supports faceted typed arrays at runtime but types its data as aligned.
  const data = useMemo(() => [null, ...plotted.map(({index, raw}) =>
    (raw ? curve.rawSeries : curve.series)[index] ?? [new Float64Array(), new Float64Array()])] as unknown as uPlot.AlignedData, [curve.series, curve.rawSeries, plotted]);
  const latestData = useRef(data);
  latestData.current = data;
  const seriesKey = JSON.stringify(plotted.map(({run, raw}) => [run.id, run.name, run.color, run.dash, raw]));

  useEffect(() => {
    const host = surface.current!;
    const xFont = "12px system-ui, sans-serif";
    function endpointLabel(value: number) {
      if (axis === "relative") return formatElapsed(value);
      if (axis !== "time") return String(value);
      const date = new Date(value * 1000);
      const milliseconds = date.getMilliseconds();
      return `${endpointTime.format(date)}${milliseconds ? `.${String(milliseconds).padStart(3, "0")}` : ""}\n${endpointDate.format(date)}`;
    }
    function labelWidth(chart: uPlot, label: string) {
      chart.ctx.save();
      chart.ctx.font = xFont;
      const width = Math.max(...label.split("\n").map(line => chart.ctx.measureText(line).width));
      chart.ctx.restore();
      return width;
    }
    function yAxisSize(chart: uPlot, values: (string | null)[] | null) {
      return Math.ceil(12 + Math.max(0, ...(values ?? []).map(value => labelWidth(chart, String(value ?? "")))));
    }
    let yLabelSize = 12;
    const axisStroke = () => themeRef.current === "dark" ? "#292d35" : "#e2e6ed";
    const pointPaths = uPlot.paths.points!();
    const selection = selectionCursor(() => {
      hideTooltip();
      if (hoverFrame.current !== undefined) cancelAnimationFrame(hoverFrame.current);
      hoverFrame.current = undefined;
    });
    const chart = new uPlot({
      width: Math.max(120, host.clientWidth), height: settingsRef.current.height,
      mode: 2,
      legend: {show: false},
      padding: [null, chart => {
        const last = curveRef.current.x.at(-1);
        return last === undefined ? 8 : Math.ceil(Math.max(8, labelWidth(chart, endpointLabel(last)) / 2 + 4));
      }, null, chart => {
        const first = curveRef.current.x[0];
        return first === undefined ? 0 : Math.ceil(Math.max(0, labelWidth(chart, endpointLabel(first)) / 2 + 4 - yLabelSize));
      }],
      cursor: {bind: selection.bind, move: selection.move, drag: {dist: 3},
        points: {size: 9, width: 2, stroke: () => themeRef.current === "dark" ? "#181b21" : "#ffffff"},
        dataIdx: (chart, index) => {
        if (selection.dragging) return null;
        const entry = plotted[index - 1];
        if (!entry || entry.raw) return null;
        const current = curveRef.current;
        const x = chart.posToVal(chart.cursor.left ?? -1, "x");
        const at = nearestIndex(current.x, x);
        // Faceted plots do not pass a cursor x value to dataIdx.
        return at === null ? null : hoverIndex(current.series[entry.index], current.x[at], x);
      }},
      scales: {x: {time: axis === "time",
        range: (_chart, min, max) => {
          if (min !== max) return [min, max];
          if (axis === "time" && min !== null) return [min - 1, min + 1];
          return numericRange(min, max);
        }}, y: {distr: settings.scale === "log" ? 3 : 1,
        range: () => chartRange(...curveRef.current.yBounds, settingsRef.current)}},
      axes: [
        {stroke: () => themeRef.current === "dark" ? "#9197a4" : "#596273",
          font: xFont, lineGap: 1.1,
          gap: 4,
          size: (_chart, values) => Math.max(32, 8 + Math.max(1, ...(values ?? []).map(value => String(value ?? "").split("\n").length)) * 13.2),
          ...(axis !== "time" ? {splits: (_chart: uPlot, _index: number, min: number, max: number, increment: number) => numericTicks(min, max, increment)} : {}),
          ...(axis === "relative" ? {values: (_chart: uPlot, values: number[]) => values.map(formatElapsed)} : {}),
          grid: {show: false}, ticks: {show: true, size: 4, stroke: axisStroke}, border: {show: true, stroke: axisStroke}},
        {stroke: () => themeRef.current === "dark" ? "#9197a4" : "#596273",
          splits: (_chart, _index, min, max, increment) => settingsRef.current.scale === "log" ? logTicks(min, max) : numericTicks(min, max, increment),
          font: xFont, gap: 4,
          grid: {stroke: axisStroke},
          ticks: {show: true, size: 4, stroke: axisStroke}, border: {show: true, stroke: axisStroke},
          size: (chart, values, _index, cycle) => {
            const measured = yAxisSize(chart, values);
            // Tick changes must not oscillate the width within one layout pass.
            yLabelSize = cycle <= 1 ? measured : Math.max(yLabelSize, measured);
            return yLabelSize;
          },
          values: (_chart, values) => values.map(value => value == null ? "" : value !== 0 && (Math.abs(value) < 0.001 || Math.abs(value) >= 1e6)
            ? value.toExponential(1) : axisNumber.format(value))},
      ],
      series: [{}, ...plotted.map(({run, index, raw}) => ({label: run.name, stroke: () => runColor(run.color, themeRef.current), dash: run.dash, width: 1.6, alpha: raw ? 0.2 : 1, spanGaps: false,
        points: {size: 4,
          // Faceted plots do not supply a shared index range to point builders.
          paths: (chart: uPlot, seriesIndex: number, _from: number, _to: number, filtered?: number[] | null) =>
            pointPaths(chart, seriesIndex, 0, ((raw ? curveRef.current.rawSeries : curveRef.current.series)[index]?.[0].length ?? 0) - 1, filtered),
          show: (chart: uPlot) => settingsRef.current.points === "show" ||
          (settingsRef.current.points === "auto" && ((raw ? curveRef.current.rawSeries : curveRef.current.series)[index]?.[0].length ?? 0) <= Math.max(1, chart.over.clientWidth / 12))},
        facets: [{scale: "x", sorted: 1 as const}, {scale: "y"}], paths: uPlot.paths.linear!()}))],
      hooks: {init: [chart => {
        const axis = chart.axes[0];
        const splits = axis.splits;
        const values = axis.values;
        if (typeof splits !== "function" || typeof values !== "function") throw new Error("Chart X axis formatters are unavailable");
        axis.splits = (chart, index, min, max, increment, space) => {
          const ticks = splits(chart, index, min, max, increment, space);
          const xs = curveRef.current.x;
          if (!xs.length) return ticks;
          const first = xs[0];
          const last = xs[xs.length - 1];
          const width = Math.max(space, labelWidth(chart, endpointLabel(first)) + 8, labelWidth(chart, endpointLabel(last)) + 8);
          const gap = increment * (width / space);
          return endpointTicks(ticks, first, last, min, max, gap);
        };
        axis.values = (chart, ticks, index, space, increment) => {
          const labels = values(chart, ticks, index, space, increment);
          const xs = curveRef.current.x;
          if (!xs.length) return labels;
          const first = ticks.indexOf(xs[0]);
          const last = ticks.indexOf(xs[xs.length - 1]);
          if (first >= 0) labels[first] = endpointLabel(ticks[first]);
          if (last >= 0) labels[last] = endpointLabel(ticks[last]);
          if (first >= 0 && last > first) {
            const distance = Math.abs(ticks[last] - ticks[first]) * space / increment;
            const firstLabel = String(labels[first]);
            const lastLabel = String(labels[last]);
            if (distance < (labelWidth(chart, firstLabel) + labelWidth(chart, lastLabel)) / 2 + 8)
              labels[last] = "\n".repeat(firstLabel.split("\n").length) + lastLabel;
          }
          return labels;
        };
      }], setScale: [(chart, scale) => {
        if (scale === "x" || scale === "y") {
          chart.root.dataset[`${scale}Min`] = String(chart.scales[scale].min);
          chart.root.dataset[`${scale}Max`] = String(chart.scales[scale].max);
        }
      }], setCursor: [chart => {
        if (!activeRef.current || selection.dragging) return;
        clearTimeout(hideTimer.current);
        if ((chart.cursor.left ?? -1) < 0 || (chart.cursor.top ?? -1) < 0) {
          hideTimer.current = setTimeout(() => {
            if (!tooltip.current?.matches(":hover")) hideTooltip();
          }, 150);
          return;
        }
        hover.current = {
          x: chart.posToVal(chart.cursor.left!, "x"),
          left: chart.over.offsetLeft + chart.cursor.left!,
          top: chart.over.offsetTop + (chart.cursor.top ?? 0),
        };
        hoverFrame.current ??= requestAnimationFrame(() => {hoverFrame.current = undefined; paintLabels.current();});
      }]},
    }, [null, ...plotted.map(() => [new Float64Array(), new Float64Array()])] as unknown as uPlot.AlignedData, host);
    plot.current = chart;
    let paintedData: uPlot.AlignedData | undefined;
    let paintedTheme = themeRef.current;
    let paintedSettings = settingsRef.current;
    renderNow.current = () => {
      const width = Math.max(120, host.clientWidth);
      const height = settingsRef.current.height;
      const dataChanged = paintedData !== latestData.current;
      if (!dataChanged && chart.width === width && chart.height === height &&
          paintedTheme === themeRef.current && paintedSettings === settingsRef.current) return;
      chart.batch(() => {
          if (chart.width !== width || chart.height !== height) chart.setSize({width, height});
          if (dataChanged) {
            plotted.forEach(({index, raw}, plotIndex) => {
              const show = ((raw ? curveRef.current.rawSeries : curveRef.current.series)[index]?.[0].length ?? 0) > 0;
              if (chart.series[plotIndex + 1]?.show !== show) chart.setSeries(plotIndex + 1, {show}, false);
            });
            chart.setData(latestData.current);
            paintedData = latestData.current;
          }
          if (dataChanged || paintedSettings !== settingsRef.current) {
            const [min, max] = chartRange(...curveRef.current.yBounds, settingsRef.current);
            chart.setScale("y", {min, max});
          }
          if (paintedTheme !== themeRef.current || paintedSettings !== settingsRef.current) {
            // setData already redraws; another redraw overrides its pending X autoscale.
            if (!dataChanged) chart.redraw(true, true);
            paintedTheme = themeRef.current; paintedSettings = settingsRef.current;
          }
      });
    };
    draw.current = () => {if (activeRef.current) schedulePlot(chart, () => {if (activeRef.current) renderNow.current();});};
    const observer = new ResizeObserver(() => draw.current());
    observer.observe(host);
    return () => {
      observer.disconnect();
      selection.destroy();
      cancelPlot(chart);
      if (hoverFrame.current !== undefined) cancelAnimationFrame(hoverFrame.current);
      hoverFrame.current = undefined;
      hideTooltip();
      chart.destroy();
      plot.current = null;
      draw.current = () => {};
      renderNow.current = () => {};
    };
  }, [metric, axis, seriesKey, settings.scale]);

  useEffect(() => {
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node) || !tooltip.current?.contains(event.target)) hideTooltip();
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", hideTooltip);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", hideTooltip);
      clearTimeout(hideTimer.current);
    };
  }, []);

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
    await exportChartPng(plot.current, metric, legendEntries(displayed), themeRef.current, settingsRef.current);
  }

  async function copyName() {
    try {await copyText(metric); setClipboardError("");}
    catch {setClipboardError("Unable to copy the chart name.");}
  }

  const nonfinite = curve.nonfinite;
  const moveDisabled = pinningDisabled;
  return <><ContextActions actions={[
    {label: "Copy chart name", icon: <Copy />, onSelect: () => {void copyName();}},
    {label: "Chart settings", icon: <Settings2 />, disabled: pinningDisabled, onSelect: () => setSettingsOpen(true)},
    {label: pinned ? "Unpin chart" : "Pin chart", icon: pinned ? <PinOff /> : <Pin />, disabled: pinningDisabled, onSelect: onPin},
    {label: expanded ? "Collapse chart" : "Expand chart", icon: expanded ? <Minimize2 /> : <Maximize2 />, onSelect: onExpand},
    {label: "Export PNG", icon: <Download />, disabled: curve.pending || !curve.x.length,
      onSelect: () => {setExportError(""); void exportPng().catch(error => setExportError(String(error)));}},
    {label: "Remove figure", icon: <Trash2 />, disabled: pinningDisabled, danger: true, onSelect: onRemove},
  ]}><Card className={`canvas-panel chart-card min-w-0 gap-1 rounded-2xl py-1.5 ring-0 ${overlay ? "overflow-visible" : ""}`} data-metric={metric} data-figure-id={figureId} data-plot-points={curve.x.length}
    data-refreshing={active && curve.pending || undefined} aria-busy={active && curve.pending}
    data-actions-open={settingsOpen || undefined}
    data-series-points={curve.counts.join(",")} data-y-scale={settings.scale} data-smoothing={settings.smoothing} data-points={settings.points}
    data-aggregation={settings.aggregation?.mode ?? "single"}>
    <CardHeader className="flex flex-row items-center justify-between gap-1 px-2">
      <CardTitle className="min-w-0 flex-1 font-mono text-xs font-medium">
        <button type="button" aria-label={`Move ${metric}`} data-chart-handle={metric} disabled={expanded} aria-disabled={moveDisabled || undefined}
          aria-description="Drag to reorder, or use the arrow keys"
          className="group/handle -ml-1 inline-flex h-6 w-full min-w-0 items-center gap-1 rounded-md px-1 text-left select-none touch-none transition-colors duration-150 enabled:hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/40 aria-disabled:opacity-50 motion-reduce:transition-none"
          onPointerDown={moveDisabled ? undefined : onMoveStart}
          onKeyDown={event => {if (moveDisabled) event.preventDefault(); else onMoveKey(event);}}>
          {!expanded && <GripVertical aria-hidden className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity duration-150 group-hover/handle:opacity-100 group-focus-visible/handle:opacity-100 motion-reduce:transition-none" />}
          <span className="truncate">{metric}</span>
        </button>
      </CardTitle>
      <div className="chart-actions">
      <Button variant={pinned ? "secondary" : "ghost"} size="icon-xs" aria-label={`${pinned ? "Unpin" : "Pin"} ${metric}`}
        aria-pressed={pinned} disabled={pinningDisabled} onClick={onPin}>{pinned ? <PinOff /> : <Pin />}</Button>
      <Button variant="ghost" size="icon-xs" aria-label={`Settings for ${metric}`} disabled={pinningDisabled}
        title={settings.aggregation ? `${aggregationLabels[settings.aggregation.mode]} · ${inputs.length} sources` : undefined}
        onClick={() => setSettingsOpen(true)}><Settings2 /></Button>
      <Button variant="ghost" size="icon-xs" aria-label={`${expanded ? "Collapse" : "Expand"} ${metric}`} onClick={onExpand}>
        {expanded ? <Minimize2 /> : <Maximize2 />}
      </Button>
      </div>
    </CardHeader>
    <CardContent className="min-w-0 px-2">
      <div className="mb-1 flex max-h-24 flex-wrap justify-center gap-x-3 gap-y-1 overflow-y-auto px-1" aria-label={`${metric} legend`}
        onPointerEnter={hideTooltip}>
        {overlay ? <>
          <div className="flex w-full flex-wrap justify-center gap-x-3 gap-y-1">
            {legend.map(run => <span key={run.id} data-legend-run className="flex min-w-0 max-w-full items-center gap-1.5 text-[11px] text-muted-foreground">
              <span className="w-3 shrink-0" style={{borderTop: `2px ${run.dash.length ? "dashed" : "solid"} ${run.legendGroup ? runColor(run.color, theme) : "currentColor"}`}} />
              <span className="truncate">{run.name}</span>
            </span>)}
          </div>
          {runs.some(run => !run.legendGroup) && <div className="flex w-full flex-wrap justify-center gap-x-3 gap-y-1">
            {inputs.map((input, index) => <span key={input} data-legend-source className="flex min-w-0 max-w-full items-center gap-1 text-[11px] text-muted-foreground">
              <span className="size-1.5 shrink-0 rounded-full" style={{backgroundColor: runColor(sourceColors[index % sourceColors.length], theme)}} />
              <span className="truncate">{sourceLabel(input)}</span>
            </span>)}
          </div>}
        </> : legend.map(run => <div key={run.id} className="flex min-w-0 max-w-full items-center gap-1.5 text-xs">
          <span className="size-2 shrink-0 rounded-full" style={{backgroundColor: runColor(run.color, theme)}} />
          <span className="truncate text-muted-foreground">{run.name}</span>
        </div>)}
      </div>
      <div className="relative">
        <div ref={surface} role="img" aria-label={`${metric} comparison chart`} className="min-w-0 overflow-hidden" />
        <div ref={tooltip} role="tooltip" aria-label={`${metric} values`} hidden
          onPointerEnter={() => clearTimeout(hideTimer.current)} onPointerLeave={hideTooltip}
          className="chart-tooltip fixed z-40 w-max min-w-0 overflow-auto overscroll-contain rounded-md border border-border bg-card text-card-foreground shadow-none">
          <span ref={position} className="block border-b border-border/60 px-2.5 py-1.5 text-[11px] leading-4 tabular-nums text-muted-foreground" />
          <div data-tooltip-grid className="grid items-center gap-x-3 gap-y-1.5 px-2.5 py-2 text-xs"
            style={overlay ? {gridTemplateColumns: `minmax(5rem, 1fr) repeat(${runs.length}, minmax(3.5rem, auto))`} : undefined}>
          {overlay ? <>
            <span className="text-[11px] text-muted-foreground">Source</span>
            {runs.map((run, index) => <span key={run.id} data-tooltip-run={index} className="min-w-0 truncate text-right text-[11px] text-muted-foreground" title={run.name}>{run.name}</span>)}
            {inputs.map((input, sourceIndex) => <Fragment key={input}>
              <span data-tooltip-source={sourceIndex} className="flex min-w-0 items-center gap-1.5">
                <span className="size-1.5 shrink-0 rounded-full" style={{backgroundColor: runColor(sourceColors[sourceIndex % sourceColors.length], theme)}} />
                <span className="truncate" title={input}>{sourceLabel(input)}</span>
              </span>
              {runs.map((run, runIndex) => <span key={run.id} data-tooltip-run={runIndex} data-tooltip-source={sourceIndex} className="text-right">
                <span className="block">{smoothing && <span className="mr-1 text-[11px] text-muted-foreground">Smoothed</span>}
                  <span className="font-mono tabular-nums" data-tooltip-value="smoothed"
                    ref={element => {labels.current[runIndex * inputs.length + sourceIndex] = element;}} /></span>
                {smoothing && <span className="block text-muted-foreground"><span className="mr-1 text-[11px]">Raw</span>
                  <span className="font-mono tabular-nums" data-tooltip-value="raw"
                    ref={element => {rawLabels.current[runIndex * inputs.length + sourceIndex] = element;}} /></span>}
              </span>)}
            </Fragment>)}
          </> : displayed.map((run, index) => <div key={run.id} data-tooltip-entry className="flex min-w-0 items-center gap-2">
            <span className="size-1.5 shrink-0 rounded-full" style={{backgroundColor: runColor(run.color, theme)}} />
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={run.name}>{run.name}</span>
            <span className="pl-3 text-right">
              <span className="block">{smoothing && <span className="mr-1 text-[11px] text-muted-foreground">Smoothed</span>}
                <span ref={element => {labels.current[index] = element;}} data-tooltip-value="smoothed" className="font-mono tabular-nums" /></span>
              {smoothing && <span className="block text-muted-foreground"><span className="mr-1 text-[11px]">Raw</span>
                <span ref={element => {rawLabels.current[index] = element;}} data-tooltip-value="raw" className="font-mono tabular-nums" /></span>}
            </span>
          </div>)}
          </div>
        </div>
      </div>
      {nonfinite > 0 && <p className="mt-1 px-1 text-xs text-muted-foreground">{nonfinite} non-finite value{nonfinite === 1 ? "" : "s"}</p>}
    </CardContent>
    {exportError && <p role="alert" className="px-3 text-xs text-destructive">{exportError}</p>}
    {clipboardError && <p role="alert" className="px-3 text-xs text-destructive">{clipboardError}</p>}
  </Card></ContextActions>
    {settingsOpen && <ChartSettingsDialog metric={metric} sources={sources} settings={settings} onApply={onSettings}
      onClose={() => setSettingsOpen(false)} onExport={exportPng} canExport={!curve.pending && curve.x.length > 0} />}
  </>;
}
