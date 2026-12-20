import {memo, useCallback, useEffect, useMemo, useRef, useState} from "react";
import {ChevronDown, ChevronLeft, ChevronRight, GripVertical, RefreshCw} from "lucide-react";
import {MetricChart, type WorkspaceRun} from "./metric-chart";
import {emptyCurve, historyRequest, sourceKey, watchCurve, type CurveSnapshot, type HistoryRequest, type RunMetadata} from "./curve-data";
import type {StepRange} from "./inspector";
import {Button} from "@/components/ui/button";
import {type ChartSettings, type CurveTransform} from "./chart-settings";
import {availableSources, selectedSources, selectionError} from "./source-aggregation";
import {Select, SelectContent, SelectItem, SelectTrigger} from "@/components/ui/select";
import {orderedMetrics} from "./chart-layout";
import {useChartDrag, type ChartMoveHandlers} from "./use-chart-drag";
import {trajectoryPlan} from "./group-trajectories";
import {defaultFigure, figureDescription, figureSources, type WorkspaceFigure} from "./figures";

const listeners = new Map<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

function useVisible() {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    let pause: ReturnType<typeof setTimeout> | undefined;
    observer ??= new IntersectionObserver(entries => {
      for (const entry of entries) listeners.get(entry.target)?.(entry.isIntersecting);
    }, {rootMargin: "150px"});
    const element = ref.current!;
    listeners.set(element, near => {
      clearTimeout(pause);
      if (near) setVisible(true);
      else pause = setTimeout(() => setVisible(false), 250);
    });
    observer.observe(element);
    return () => {clearTimeout(pause); observer!.unobserve(element); listeners.delete(element);};
  }, []);
  return {ref, visible};
}

interface GroupProps {
  available: string[];
  runs: WorkspaceRun[];
  details: Record<string, RunMetadata>;
  figures: WorkspaceFigure[];
  onFigureSettings: (id: string, settings: ChartSettings) => Promise<boolean>;
  onRemoveFigure: (id: string) => void;
  range: StepRange;
  generation: number;
  focused: string | null;
  onFocus: (metric: string | null) => void;
  columns: number;
  pinned: string[];
  pinningDisabled: boolean;
  onPin: (metric: string) => void;
}

function LoadedCurve({pageMetrics, metric: figureId, active, onMoveStart, onMoveKey, ...props}: GroupProps & ChartMoveHandlers & {
  pageMetrics: string[]; metric: string; active: boolean;
}) {
  const figure = props.figures.find(figure => figure.id === figureId) ?? defaultFigure(figureId);
  const {metric, settings} = figure;
  const axis = settings.axis ?? "step";
  const requestedMetrics = [...new Set(pageMetrics.map(id => props.figures.find(figure => figure.id === id)?.metric ?? id))].sort();
  const sources = availableSources(props.runs);
  const inputs = settings.aggregation ? selectedSources(sources, settings.aggregation) : [];
  const problem = settings.aggregation ? selectionError(inputs) : "";
  const plan = useMemo(() => trajectoryPlan(props.runs), [props.runs]);
  const lanes = settings.aggregation?.mode === "overlay"
    ? plan.lanes.flatMap(lane => inputs.map((_, source) => lane.map(run => run * inputs.length + source)))
    : plan.lanes;
  const requests: (HistoryRequest | null)[] = props.runs.flatMap(run => {
    const files = figureSources(run, settings);
    const detail = props.details[sourceKey({...run, source: files[0]})];
    if (settings.aggregation?.mode === "overlay") return inputs.map(source => {
      const metadata = props.details[sourceKey({...run, source})];
      return metadata && files.includes(source)
        ? historyRequest({...run, source}, metadata, requestedMetrics, axis, props.range, props.generation) : null;
    });
    if (settings.aggregation) {
      return [detail && files.length ? historyRequest(run, detail, requestedMetrics, axis, props.range,
        props.generation, {files, mode: settings.aggregation.mode}) : null];
    }
    return [detail && files.length
      ? historyRequest({...run, source: files[0]}, detail, requestedMetrics, axis, props.range, props.generation) : null];
  });
  const transform: CurveTransform = {smoothing: settings.smoothing, log: settings.scale === "log"};
  const transformKey = JSON.stringify(transform);
  const key = JSON.stringify([requests.map(request => request?.key), lanes]);
  const scope = JSON.stringify([metric, requests.map(request => request?.params), lanes]);
  const [state, setState] = useState<{key: string; scope: string; curve: CurveSnapshot}>({key, scope, curve: emptyCurve});
  const subscription = useRef<ReturnType<typeof watchCurve> | null>(null);
  useEffect(() => {
    if (!active || problem) return;
    if (state.key === key && !state.curve.pending && !state.curve.error &&
        JSON.stringify(state.curve.transform) === transformKey) return;
    const current = watchCurve(requests, metric, curve => {
      setState(previous => ({
        key, scope,
        curve: previous.scope === scope && JSON.stringify(curve.transform) === JSON.stringify(previous.curve.transform) &&
          curve.pending && curve.x.length < previous.curve.x.length
          ? {...previous.curve, pending: true, error: curve.error} : curve,
      }));
    }, transform, lanes);
    subscription.current = current;
    return () => {current.stop(); subscription.current = null;};
  }, [key, scope, metric, active, problem, transformKey]);
  const curve = problem ? {...emptyCurve, pending: false, error: problem} :
    state.scope === scope && JSON.stringify(state.curve.transform) === transformKey ? state.curve :
    state.scope === scope && state.curve.error ? {...emptyCurve, pending: false, error: state.curve.error} : emptyCurve;
  const emptySeries = curve.counts.filter((count, index) => count === 0 &&
    lanes[index]?.some(input => !!requests[input])).length;
  return <div className="relative">
    <MetricChart metric={metric} figureId={figureId} onRemove={() => props.onRemoveFigure(figureId)}
      sources={sources} axis={axis} runs={plan.runs} curve={curve} active={active} settings={settings}
      onSettings={settings => props.onFigureSettings(figureId, settings)}
      pinned={props.pinned.includes(figureId)} pinningDisabled={props.pinningDisabled} onPin={() => props.onPin(figureId)}
      onMoveStart={event => onMoveStart(figureId, event)} onMoveKey={event => onMoveKey(figureId, event)}
      expanded={props.focused === figureId} onExpand={() => props.onFocus(props.focused === figureId ? null : figureId)} />
    {curve.pending && active && <span role="status" aria-label={`Loading ${metric}`} className="sr-only">Refreshing chart</span>}
    {curve.error && <div role="alert" className="mt-1 flex items-center justify-between gap-2 text-xs text-destructive">
      <span>{curve.error}</span><Button variant="outline" size="xs" onClick={() => subscription.current?.retry()}><RefreshCw />Retry</Button>
    </div>}
    {curve.warnings.length > 0 && <p role="status" className="mt-1 text-xs text-amber-600 dark:text-amber-400">{curve.warnings.join(" ")}</p>}
    {settings.aggregation && !problem && !curve.pending && !curve.error && !curve.counts.some(count => count > 0) &&
      <p role="status" className="mt-1 text-xs text-muted-foreground">No data</p>}
    {settings.aggregation?.mode === "overlay" && !curve.pending && !curve.error && curve.counts.some(count => count > 0) && emptySeries > 0 &&
      <p role="status" className="mt-1 text-xs text-muted-foreground">
        {emptySeries} empty series
      </p>}
  </div>;
}

function CurvePage({metrics, dragMetric, dragTarget, dragAfter, ...props}: GroupProps & ChartMoveHandlers & {
  metrics: string[]; dragMetric: string | null; dragTarget: string | null; dragAfter: boolean;
}) {
  const {ref, visible} = useVisible();
  const [visited, setVisited] = useState(false);
  useEffect(() => {if (visible) setVisited(true);}, [visible]);
  return <div ref={ref} className="curve-page grid min-w-0 grid-cols-[repeat(60,minmax(0,1fr))] gap-4">
    {metrics.map(metric => {
      const figure = props.figures.find(figure => figure.id === metric) ?? defaultFigure(metric);
      const width = figure.settings.width;
      const span = props.focused ? 60 : width ? {quarter: 15, third: 20, half: 30, wide: 60}[width] : 60 / props.columns;
      return <div key={metric} data-metric-slot={metric} data-chart-width={width} data-drop-position={dragTarget === metric ? dragAfter ? "after" : "before" : undefined}
      data-drag-source={dragMetric === metric || undefined} className="relative min-w-0 rounded-2xl" style={{gridColumn: `span ${span}`}}>
      {dragTarget === metric && <div aria-hidden data-chart-insertion className={`pointer-events-none absolute z-10 rounded-full bg-primary/80 ${
        props.columns === 1 ? `inset-x-1 h-0.5 ${dragAfter ? "-bottom-[9px]" : "-top-[9px]"}`
          : `inset-y-1 w-0.5 ${dragAfter ? "-right-[9px]" : "-left-[9px]"}`}`} />}
      <div className={`transition-opacity duration-150 motion-reduce:transition-none ${dragMetric === metric ? "opacity-35" : ""}`}>
        {visited ? <LoadedCurve {...props} metric={metric} pageMetrics={metrics} active={visible} /> :
          <div style={{minHeight: figure.settings.height + 64}} className="canvas-panel rounded-2xl p-3 font-mono text-xs text-muted-foreground">{figure.metric}</div>}
      </div>
    </div>;})}
  </div>;
}

function MetricSection({group, metrics, search, rows, configuredColumns, onColumnsChange, onRowsChange, onMove, ...props}: GroupProps & {
  group: string; metrics: string[]; search: string; rows: number; onRowsChange: (rows: number) => void;
  configuredColumns: number; onColumnsChange: (columns: number) => void;
  onMove: (metric: string, target: string, after: boolean) => void;
}) {
  const pageSize = props.columns * rows;
  const filter = JSON.stringify([search, props.focused, props.columns, rows]);
  const [position, setPosition] = useState({filter, page: 0});
  const [collapsed, setCollapsed] = useState(false);
  const pages = Math.ceil(metrics.length / pageSize);
  const page = Math.min(position.filter === filter ? position.page : 0, pages - 1);
  const shown = metrics.slice(page * pageSize, (page + 1) * pageSize);
  const changePage = useCallback((page: number) => setPosition({filter, page}), [filter]);
  const drag = useChartDrag(metrics, props.columns, page, pages, rows, changePage, onMove);
  useEffect(() => setCollapsed(false), [filter]);
  return <section ref={drag.ref} aria-label={`${group} metrics`} data-metric-group={group} data-dragging={drag.drag?.active || undefined} className="relative scroll-mt-16"
    onPointerMove={drag.move} onPointerUp={drag.finish} onPointerCancel={drag.cancel} onLostPointerCapture={drag.cancel}>
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      <Button variant="ghost" className="section-toggle h-7 gap-1.5 pl-0 pr-3.5" aria-expanded={!collapsed} onClick={() => setCollapsed(value => !value)}>
        {collapsed ? <ChevronRight /> : <ChevronDown />}<h2 className="text-sm font-semibold">{group}</h2>
      </Button>
      <div className="ml-auto flex items-center gap-2">
      <Select value={String(configuredColumns)} disabled={props.pinningDisabled} onValueChange={value => onColumnsChange(Number(value))}>
        <SelectTrigger aria-label={`Columns for ${group}`} className="section-layout-control" size="sm"><span>{configuredColumns} {configuredColumns === 1 ? "column" : "columns"}</span></SelectTrigger>
        <SelectContent position="popper" align="end">{[1, 2, 3, 4, 5].map(count =>
          <SelectItem key={count} value={String(count)}>{count} {count === 1 ? "column" : "columns"}</SelectItem>)}</SelectContent>
      </Select>
      <Select value={String(rows)} disabled={props.pinningDisabled} onValueChange={value => onRowsChange(Number(value))}>
        <SelectTrigger aria-label={`Rows for ${group}`} className="section-layout-control" size="sm"><span>{rows} {rows === 1 ? "row" : "rows"}</span></SelectTrigger>
        <SelectContent position="popper" align="end">{[1, 2, 3, 4, 5].map(count =>
          <SelectItem key={count} value={String(count)}>{count} {count === 1 ? "row" : "rows"}</SelectItem>)}</SelectContent>
      </Select>
      {pages > 1 && !collapsed && <nav aria-label={`${group} pages`} className="flex items-center gap-1">
        <Button variant="ghost" size="icon-sm" aria-label={`Previous ${group} page`} disabled={page === 0}
          onClick={() => setPosition({filter, page: page - 1})}><ChevronLeft /></Button>
        <span aria-label={`${group} page`} className="text-xs tabular-nums text-muted-foreground">{page + 1} / {pages}</span>
        <Button variant="ghost" size="icon-sm" aria-label={`Next ${group} page`} disabled={page + 1 === pages}
          onClick={() => setPosition({filter, page: page + 1})}><ChevronRight /></Button>
      </nav>}
      </div>
    </div>
    {!collapsed && <CurvePage {...props} metrics={shown} onMoveStart={drag.start} onMoveKey={drag.keyDown}
      dragMetric={drag.drag?.active ? drag.drag.metric : null}
      dragTarget={drag.drag?.active && drag.drag.target !== drag.drag.metric ? drag.drag.target : null} dragAfter={drag.drag?.after ?? false} />}
    {drag.drag?.active && <>
      {((drag.drag.edge === -1 && page > 0) || (drag.drag.edge === 1 && page + 1 < pages)) &&
        <div key={`${page}:${drag.drag.edge}`} aria-hidden data-chart-page-hint
          className={`pointer-events-none absolute inset-y-10 z-30 flex items-center ${drag.drag.edge === -1 ? "left-1" : "right-1"}`}>
          <span className="relative flex size-8 items-center justify-center rounded-full bg-popover text-muted-foreground shadow-sm ring-1 ring-border">
            <svg viewBox="0 0 32 32" className="absolute inset-0 size-8 -rotate-90 text-primary/70">
              <circle className="chart-page-progress" cx="16" cy="16" r="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="88" strokeDashoffset="88" />
            </svg>
            {drag.drag.edge === -1 ? <ChevronLeft className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          </span>
        </div>}
      <div aria-hidden data-chart-drag-preview className="pointer-events-none fixed z-50 flex items-center gap-2 rounded-lg bg-card px-2.5 py-2 text-card-foreground shadow-lg shadow-black/10 ring-1 ring-foreground/10"
        style={{maxWidth: "min(15rem, calc(50vw - 1.5rem))",
          left: drag.drag.x > window.innerWidth / 2 ? Math.min(drag.drag.x - 16, window.innerWidth - 8) : Math.max(8, drag.drag.x + 16),
          top: Math.max(8, Math.min(drag.drag.y + 16, window.innerHeight - 48)),
          transform: drag.drag.x > window.innerWidth / 2 ? "translateX(-100%)" : undefined}}>
        <GripVertical className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate font-mono text-xs font-medium">{drag.drag.metric}</span>
      </div>
      <span role="status" className="sr-only">Moving {drag.drag.metric}{drag.drag.edge && (drag.drag.edge < 0 ? page > 0 : page + 1 < pages) ? " · Hold to turn page" : ""}</span>
    </>}
  </section>;
}

export const CurveGroups = memo(function CurveGroups({available, search, sectionRows, sectionColumns, sectionOrder, onColumnsChange, onRowsChange, onMove, ...props}: GroupProps & {
  available: string[]; search: string; sectionRows: Record<string, number>; sectionColumns: Record<string, number>; sectionOrder: Record<string, string[]>;
  onColumnsChange: (section: string, columns: number) => void;
  onRowsChange: (section: string, rows: number) => void;
  onMove: (section: string, metrics: string[], metric: string, target: string, after: boolean) => void;
}) {
  function figureGroups(search: string) {
    const terms = search.trim().toLowerCase().split(/\s+/);
    const result = new Map<string, string[]>();
    for (const id of available) {
      const figure = props.figures.find(figure => figure.id === id) ?? defaultFigure(id);
      if (!terms.every(term => `${figure.metric} ${figureDescription(figure)}`.toLowerCase().includes(term))) continue;
      const group = figure.metric.includes("/") ? figure.metric.split("/")[0] || "Other" : "Other";
      result.set(group, [...result.get(group) ?? [], id]);
    }
    return result;
  }
  const groups = figureGroups(search);
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 680px)").matches);
  useEffect(() => {
    const media = window.matchMedia("(min-width: 680px)");
    const change = () => setWide(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  const matching = new Set([...groups.values()].flat());
  const allGroups = figureGroups("");
  const sections = [
    {id: "pinned", group: "Pinned", metrics: props.pinned.filter(metric => matching.has(metric))},
    ...[...groups].map(([group, metrics]) => ({id: `group:${group}`, group,
      metrics: orderedMetrics(metrics, Object.hasOwn(sectionOrder, `group:${group}`) ? sectionOrder[`group:${group}`] : [])})),
  ];
  return <div id="charts" className="space-y-4">
    {!groups.size && <p className="py-12 text-center text-muted-foreground">No matching metrics</p>}
    {sections.map(({id, group, metrics}) => {
      if (props.focused && id !== "pinned" && props.pinned.includes(props.focused)) return null;
      const shown = props.focused ? metrics.filter(metric => metric === props.focused) : metrics;
      const configuredColumns = Object.hasOwn(sectionColumns, id) ? sectionColumns[id] : props.columns;
      return shown.length ? <MetricSection key={id} {...props} available={available} columns={wide ? configuredColumns : 1} group={group} metrics={shown} search={search}
        configuredColumns={configuredColumns} onColumnsChange={columns => onColumnsChange(id, columns)}
        rows={Object.hasOwn(sectionRows, id) ? sectionRows[id] : 2} onRowsChange={rows => onRowsChange(id, rows)}
        onMove={(metric, target, after) => onMove(id, id === "pinned" ? props.pinned : allGroups.get(group) ?? [], metric, target, after)} /> : null;
    })}
  </div>;
});
