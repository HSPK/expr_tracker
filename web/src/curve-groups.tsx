import {memo, useEffect, useMemo, useRef, useState} from "react";
import {ChevronDown, ChevronLeft, ChevronRight, Loader2, RefreshCw} from "lucide-react";
import {MetricChart, type WorkspaceRun} from "./metric-chart";
import {emptyCurve, historyRequest, metricGroups, sourceKey, watchCurve, type CurveSnapshot, type HistoryRequest, type RunMetadata} from "./curve-data";
import type {StepRange} from "./inspector";
import {Button} from "@/components/ui/button";
import {loadChartSettings, saveChartSettings, type ChartSettings} from "./chart-settings";

const pageSize = 6;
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
  runs: WorkspaceRun[];
  details: Record<string, RunMetadata>;
  axis: "step" | "time";
  range: StepRange;
  generation: number;
  focused: string | null;
  onFocus: (metric: string | null) => void;
  columns: number;
}

function LoadedCurve({requests, metric, active, ...props}: GroupProps & {requests: (HistoryRequest | null)[]; metric: string; active: boolean}) {
  const key = JSON.stringify(requests.map(request => request?.key));
  const scope = JSON.stringify([metric, requests.map(request => request?.params)]);
  const [state, setState] = useState<{scope: string; curve: CurveSnapshot}>({scope, curve: emptyCurve});
  const [settings, setSettings] = useState(() => loadChartSettings(metric));
  const subscription = useRef<ReturnType<typeof watchCurve> | null>(null);
  useEffect(() => {
    if (!active) return;
    const current = watchCurve(requests, metric, curve => {
      setState(previous => ({
        scope,
        curve: previous.scope === scope && curve.transform.smoothing === previous.curve.transform.smoothing &&
          curve.transform.log === previous.curve.transform.log && curve.pending && curve.x.length < previous.curve.x.length
          ? {...previous.curve, pending: true, error: curve.error} : curve,
      }));
    }, {smoothing: settings.smoothing, log: settings.scale === "log"});
    subscription.current = current;
    return () => {current.stop(); subscription.current = null;};
  }, [key, scope, metric, active]);
  useEffect(() => {
    subscription.current?.configure({smoothing: settings.smoothing, log: settings.scale === "log"});
  }, [settings.smoothing, settings.scale]);
  const curve = state.scope === scope && state.curve.transform.smoothing === settings.smoothing &&
    state.curve.transform.log === (settings.scale === "log") ? state.curve :
    state.scope === scope && state.curve.error ? {...emptyCurve, pending: false, error: state.curve.error} : emptyCurve;
  function applySettings(next: ChartSettings) {
    setSettings(next);
    return saveChartSettings(metric, next);
  }
  return <div className="relative">
    <MetricChart metric={metric} axis={props.axis} runs={props.runs} curve={curve} active={active} settings={settings} onSettings={applySettings}
      expanded={props.focused === metric} onExpand={() => props.onFocus(props.focused === metric ? null : metric)} />
    {curve.pending && active && <Loader2 aria-label={`Loading ${metric}`} className="absolute top-3 right-20 size-4 animate-spin text-muted-foreground" />}
    {curve.error && <div role="alert" className="mt-1 flex items-center justify-between gap-2 text-xs text-destructive">
      <span>{curve.error}</span><Button variant="outline" size="xs" onClick={() => subscription.current?.retry()}><RefreshCw />Retry</Button>
    </div>}
    {curve.warnings.length > 0 && <p role="status" className="mt-1 text-xs text-amber-600 dark:text-amber-400">{curve.warnings.join(" ")}</p>}
  </div>;
}

function CurvePage({metrics, ...props}: GroupProps & {metrics: string[]}) {
  const {ref, visible} = useVisible();
  const [visited, setVisited] = useState(false);
  useEffect(() => {if (visible) setVisited(true);}, [visible]);
  const requests = props.runs.map(run => {
    const detail = props.details[sourceKey(run)];
    return detail && run.files.some(file => file.name === run.source && file.kind === "metrics")
      ? historyRequest(run, detail, metrics, props.axis, props.range, props.generation) : null;
  });
  return <div ref={ref} className={`grid min-w-0 gap-2 ${props.columns === 2 && !props.focused ? "xl:grid-cols-2" : "grid-cols-1"}`}>
    {metrics.map(metric => <div key={metric} data-metric-slot={metric} className="min-w-0">
      {visited ? <LoadedCurve {...props} metric={metric} requests={requests} active={visible} /> :
        <div style={{minHeight: loadChartSettings(metric).height + 64}} className="rounded-lg border bg-card/40 p-3 font-mono text-xs text-muted-foreground">{metric}</div>}
    </div>)}
  </div>;
}

function MetricSection({group, metrics, search, ...props}: GroupProps & {group: string; metrics: string[]; search: string}) {
  const filter = JSON.stringify([search, props.focused]);
  const [position, setPosition] = useState({filter, page: 0});
  const [collapsed, setCollapsed] = useState(false);
  const pages = Math.ceil(metrics.length / pageSize);
  const page = Math.min(position.filter === filter ? position.page : 0, pages - 1);
  const shown = metrics.slice(page * pageSize, (page + 1) * pageSize);
  useEffect(() => setCollapsed(false), [filter]);
  return <section aria-label={`${group} metrics`} data-metric-group={group} className="scroll-mt-16">
    <div className="mb-1.5 flex items-center justify-between gap-2">
      <Button variant="ghost" className="h-7 gap-1.5 pl-2 pr-3.5" aria-expanded={!collapsed} onClick={() => setCollapsed(value => !value)}>
        {collapsed ? <ChevronRight /> : <ChevronDown />}<h2 className="text-sm font-semibold">{group}</h2>
      </Button>
      {pages > 1 && !collapsed && <nav aria-label={`${group} pages`} className="flex items-center gap-2">
        <Button variant="ghost" size="icon-sm" aria-label={`Previous ${group} page`} disabled={page === 0}
          onClick={() => setPosition({filter, page: page - 1})}><ChevronLeft /></Button>
        <span aria-label={`${group} page`} className="text-xs tabular-nums text-muted-foreground">{page + 1} / {pages}</span>
        <Button variant="ghost" size="icon-sm" aria-label={`Next ${group} page`} disabled={page + 1 === pages}
          onClick={() => setPosition({filter, page: page + 1})}><ChevronRight /></Button>
      </nav>}
    </div>
    {!collapsed && <CurvePage key={JSON.stringify(shown)} {...props} metrics={shown} />}
  </section>;
}

export const CurveGroups = memo(function CurveGroups({available, search, ...props}: GroupProps & {available: string[]; search: string}) {
  const groups = useMemo(() => metricGroups(available, search), [available, search]);
  return <div id="charts" className="space-y-3">
    {!groups.size && <p className="py-12 text-center text-muted-foreground">No matching metrics</p>}
    {[...groups].map(([group, metrics]) => {
      const shown = props.focused ? metrics.filter(metric => metric === props.focused) : metrics;
      return shown.length ? <MetricSection key={group} {...props} group={group} metrics={shown} search={search} /> : null;
    })}
  </div>;
});
