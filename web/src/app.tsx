import {useEffect, useMemo, useRef, useState} from "react";
import {Activity, Info, Loader2, Plus, Search, X} from "lucide-react";
import {Tooltip as TooltipPrimitive} from "radix-ui";
import {get, type ChartAxis, type Run, type RunDetails} from "./api";
import type {WorkspaceRun} from "./metric-chart";
import {CurveGroups} from "./curve-groups";
import {sourceKey, type RunMetadata} from "./curve-data";
import {runColor, useTheme} from "./theme";
import {useWorkspace} from "./workspace";
import {RunPicker} from "./run-picker";
import {Inspector, type StepRange} from "./inspector";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Checkbox} from "@/components/ui/checkbox";
import {RunsPanel} from "./runs-panel";
import {Select, SelectContent, SelectItem, SelectTrigger} from "@/components/ui/select";
import {Tabs, TabsList, TabsTrigger} from "@/components/ui/tabs";
import {loadChartLayout, moveMetric, orderedMetrics, saveChartLayout, type ChartLayout} from "./chart-layout";

const palette = ["#8b9eff", "#4dd9b0", "#f5b76b", "#d994ef", "#fa8799", "#81c9ef"];
const range: StepRange = {from: "", to: ""};
export function App({onLogout}: {onLogout: () => void}) {
  const {theme} = useTheme();
  const {workspace, saving, update, error: workspaceError, reload: reloadWorkspace} = useWorkspace();
  const [runSearch, setRunSearch] = useState("");
  const [metricSearch, setMetricSearch] = useState("");
  const [axis, setAxis] = useState<ChartAxis>("step");
  const [layout, setLayout] = useState(loadChartLayout);
  const [layoutError, setLayoutError] = useState(false);
  const [focused, setFocused] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [tick, setTick] = useState(0);
  const [loading, setLoading] = useState(false);
  const [details, setDetails] = useState<Record<string, RunMetadata>>({});
  const [generation, setGeneration] = useState(0);
  const [error, setError] = useState("");
  const [bookmarkedRoot, setBookmarkedRoot] = useState<string>();
  const [picker, setPicker] = useState<string | null>(null);
  const [inspect, setInspect] = useState<string | null>(null);
  const busy = useRef(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const runs = useMemo<WorkspaceRun[]>(() => (workspace?.runs ?? []).map(run => {
    const latest = details[sourceKey(run)]?.run;
    return latest ? {...run, name: latest.name, project: latest.project, files: latest.files} : run;
  }), [workspace, details]);
  const selected = workspace?.selected ?? [];
  const serverRoot = bookmarkedRoot ?? workspace?.root ?? undefined;
  const active = useMemo(() => selected.map(id => runs.find(run => run.id === id)!).filter(Boolean), [runs, selected]);
  const activeQueryKey = JSON.stringify(active.map(run => [run.id, run.root, run.source]));

  function updateLayout(next: ChartLayout) {
    setLayout(next);
    setLayoutError(!saveChartLayout(next));
  }

  useEffect(() => {
    const controller = new AbortController();
    async function start() {
      const wanted = new URLSearchParams(location.search).get("root");
      if (wanted !== null) {
        const chosen = await get<{path: string}>("/api/root", {root: wanted}, controller.signal);
        if (!controller.signal.aborted) setBookmarkedRoot(chosen.path);
      }
    }
    void start().catch(error => {if (!controller.signal.aborted) setError(String(error));});
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!active.length) {setLoading(false); return;}
    const controller = new AbortController();
    busy.current = true;
    setLoading(true);
    setError("");
    async function load() {
      await Promise.all(active.map(async run => {
        const value = await get<RunDetails>("/api/run", {root: run.root, run: run.id, file: run.source, metadata_only: "true"}, controller.signal);
        if (!controller.signal.aborted) setDetails(previous => {
          const metadata = {run: value.run, metrics: value.metrics, rows: value.rows, warnings: value.warnings};
          const key = sourceKey(run);
          return JSON.stringify(previous[key]) === JSON.stringify(metadata) ? previous : {...previous, [key]: metadata};
        });
      }));
    }
    void load().catch(error => {if (!controller.signal.aborted) setError(String(error));})
      .finally(() => {if (!controller.signal.aborted) {busy.current = false; setLoading(false);}});
    return () => {controller.abort(); busy.current = false;};
  }, [activeQueryKey, tick]);

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      const target = event.target as HTMLElement;
      if (event.key === "/" && window.matchMedia("(min-width: 1024px)").matches &&
          !target.closest("input, textarea, select, [contenteditable=true]") &&
          !document.querySelector('[role="dialog"]')) {
        event.preventDefault();
        searchInput.current?.focus();
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => {
      if (!document.hidden && !busy.current) setTick(value => value + 1);
    }, 3000);
    return () => clearInterval(timer);
  }, [live]);

  async function addRun(run: Run) {
    const existing = runs.find(item => item.id === run.id);
    if (!existing && runs.length >= 6) {setError("Compare at most six runs. Remove a run to add another."); return;}
    const file = run.files.find(file => file.name === "metrics.jsonl") ??
      run.files.find(file => file.kind === "metrics" && file.stream?.startsWith("trainer")) ??
      run.files.find(file => file.kind === "metrics") ?? run.files[0];
    const saved = await update(previous => ({
      ...previous, root: run.root,
      runs: existing ? previous.runs : [...previous.runs, {...run, source: file.name,
        color: palette.find(color => !previous.runs.some(run => run.color === color))!}],
      selected: previous.selected.includes(run.id) ? previous.selected : [...previous.selected, run.id],
    }));
    if (!saved) throw new Error("Unable to save shared runs. Check the connection and try again.");
    setBookmarkedRoot(undefined);
    const url = new URL(location.href);
    url.searchParams.delete("root");
    history.replaceState(null, "", url);
    setRunSearch("");
    setError("");
    setPicker(null);
  }

  function toggleRun(id: string, checked: boolean) {
    void update(previous => ({...previous, selected: checked
      ? [...new Set([...previous.selected, id])] : previous.selected.filter(value => value !== id)}));
    setFocused(null);
  }

  const available = useMemo(() => [...new Set(active.flatMap(run =>
    run.files.some(file => file.name === run.source && file.kind === "metrics")
      ? details[sourceKey(run)]?.metrics ?? [] : []))].sort(), [active, details]);
  const inspector = runs.find(run => run.id === inspect);
  const warnings = [...new Set(active.flatMap(run => details[sourceKey(run)]?.warnings ?? []))];
  const addRunButton = <Button size="icon" variant="ghost" aria-label="Add run directory" title="Add run"
    disabled={!workspace || saving || !serverRoot || runs.length >= 6} onClick={() => setPicker(serverRoot!)}><Plus /></Button>;
  function runCheckbox(run: WorkspaceRun, id?: string) {
    const checked = selected.includes(run.id);
    return <Checkbox id={id} aria-label={run.name} checked={checked} disabled={saving}
      onCheckedChange={value => toggleRun(run.id, value === true)}
      style={{borderColor: runColor(run.color, theme), backgroundColor: checked ? runColor(run.color, theme) : undefined}} />;
  }

  return <div className="workspace-canvas">
      <RunsPanel live={live} loading={loading} onLiveChange={setLive} onLogout={onLogout}
        rail={<>
          {addRunButton}
          <TooltipPrimitive.Provider delayDuration={200}>
            <div role="group" aria-label="Run selection" className="run-selection">
              {runs.map(run => <TooltipPrimitive.Root key={run.id}>
                <TooltipPrimitive.Trigger asChild>
                  <label data-selected={selected.includes(run.id)} className="run-rail-item">
                    {runCheckbox(run)}
                    <span className="run-rail-name">{run.name}</span>
                  </label>
                </TooltipPrimitive.Trigger>
                <TooltipPrimitive.Portal>
                  <TooltipPrimitive.Content data-slot="run-tooltip" side="right" sideOffset={20}
                    className="pointer-events-none z-50 max-w-xs rounded-lg border border-border bg-card px-2 py-1.5 text-xs break-words text-card-foreground shadow-sm">
                    {run.name}
                  </TooltipPrimitive.Content>
                </TooltipPrimitive.Portal>
              </TooltipPrimitive.Root>)}
            </div>
          </TooltipPrimitive.Provider>
        </>}
        onRefresh={() => {setTick(value => value + 1); setGeneration(value => value + 1);}}>
        <div className="runs-panel-search flex items-center gap-2">
          <div className="run-search-input relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground" />
          <Input className="border-transparent bg-muted/40 pl-8 shadow-none dark:bg-muted/30" aria-label="Search runs" placeholder="Search runs" value={runSearch} onChange={event => setRunSearch(event.target.value)} />
          </div>
          {addRunButton}
        </div>
        <div id="runs" className="run-list min-h-0 flex-1 content-start gap-1.5 overflow-y-auto">
          {runs.map(run => {
            const checked = selected.includes(run.id);
            const detail = details[sourceKey(run)];
            const files = detail?.run.files ?? run.files;
            return <div key={run.id} data-selected={checked}
                data-search-match={`${run.project}/${run.name}`.toLowerCase().includes(runSearch.toLowerCase())}
                className="run relative flex min-w-0 items-center gap-2 rounded-xl border px-2 py-1.5">
                {runCheckbox(run, `run-${run.id}`)}
                <label htmlFor={`run-${run.id}`} className="run-name min-w-0 flex-1 cursor-pointer truncate text-xs leading-5 font-medium"
                  title={`${run.name}\n${run.root}\n${detail ? `${detail.rows} steps\n` : ""}Last write: ${new Date((detail?.run.modified ?? run.modified) * 1000).toLocaleString()}`}>{run.name}</label>
                <div className="run-actions">
                <Select value={run.source} disabled={saving} onValueChange={source => {
                  void update(previous => ({...previous, runs: previous.runs.map(item => item.id === run.id ? {...item, source, files} : item)}));
                  setFocused(null);
                }}>
                  <SelectTrigger aria-label={`Source for ${run.name}`} title={run.source} size="sm"
                    className="w-6 shrink-0 gap-0 border-transparent px-1 dark:bg-transparent"><span className="sr-only">{run.source}</span></SelectTrigger>
                  <SelectContent position="popper" align="start">{files.filter(file => file.kind === "metrics" || !files.some(file => file.kind === "metrics")).map(file =>
                    <SelectItem key={file.name} value={file.name}>{file.stream ?? "default"} · rank {file.rank}</SelectItem>)}</SelectContent>
                </Select>
                <Button variant="ghost" size="icon-xs" aria-label={`Details for ${run.name}`} onClick={() => setInspect(run.id)}><Info /></Button>
                <Button variant="ghost" size="icon-xs" aria-label={`Remove ${run.name}`} disabled={saving} onClick={() => {
                  void update(previous => ({...previous, runs: previous.runs.filter(item => item.id !== run.id),
                    selected: previous.selected.filter(id => id !== run.id)}));
                  setFocused(null);
                }}><X /></Button>
                </div>
            </div>;
          })}
          {runs.length === 0 && <p className="px-2 py-4 text-xs leading-relaxed text-muted-foreground">Add an experiment directory to get started.</p>}
          {runs.length > 0 && !runs.some(run => `${run.project}/${run.name}`.toLowerCase().includes(runSearch.toLowerCase())) &&
            <p className="run-search-empty px-2 py-4 text-xs text-muted-foreground">No matching runs</p>}
        </div>
      </RunsPanel>
      <main className="min-w-0 flex-1">
        <h1 id="title" className="sr-only">Curves</h1>
        <div data-testid="curve-toolbar-sticky" className="canvas-panel sticky top-3 z-10 mb-4 rounded-2xl p-1.5">
        <div data-testid="curve-toolbar" className="flex min-h-8 flex-nowrap items-center gap-2 overflow-x-auto scroll-px-2 px-0.5 py-0.5">
          <div className="metric-search relative min-w-40 flex-1">
            <Search className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground" />
            <Input ref={searchInput} className="border-transparent bg-transparent pr-8 pl-8 shadow-none dark:bg-transparent" aria-label="Search metrics" placeholder="Filter metrics  /" value={metricSearch}
              onChange={event => {setMetricSearch(event.target.value); setFocused(null);}}
              onKeyDown={event => {if (event.key === "Escape") {setMetricSearch(""); setFocused(null);}}} />
            {metricSearch && <Button variant="ghost" size="icon-xs" aria-label="Clear metric search" className="absolute top-1 right-1"
              onClick={() => {setMetricSearch(""); setFocused(null); searchInput.current?.focus();}}><X /></Button>}
          </div>
          <Tabs value={axis} onValueChange={value => {if (value === "step" || value === "time" || value === "relative") setAxis(value);}}>
            <TabsList className="curve-axis-tabs"><TabsTrigger value="step">Step</TabsTrigger><TabsTrigger value="time">Wall time</TabsTrigger><TabsTrigger value="relative">Relative time</TabsTrigger></TabsList>
          </Tabs>
        </div>
        </div>
        {error && <div id="error" role="alert" className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</div>}
        {layoutError && <p role="status" className="mb-3 text-sm text-destructive">Unable to save chart pins and layout in this browser. Changes may be lost on reload.</p>}
        {workspaceError && <div role="alert" className="mb-3 text-sm text-destructive">
          Unable to sync shared runs: {workspaceError} <Button variant="outline" size="sm" onClick={reloadWorkspace}>Retry workspace sync</Button>
        </div>}
        {!workspace && !workspaceError && <p role="status" className="mb-3 text-sm text-muted-foreground">Loading shared runs...</p>}
        {warnings.length > 0 && <p role="status" className="mb-4 text-xs text-amber-400">{warnings.join(" ")}</p>}
        {!active.length ? <div id="empty" className="canvas-panel grid min-h-80 place-content-center gap-4 rounded-2xl p-6 text-center">
          <Activity className="mx-auto size-10 text-muted-foreground/40" />
          <h2 className="text-lg text-muted-foreground">No run selected</h2>
          {!runs.length && <Button variant="outline" disabled={!workspace || saving || !serverRoot} onClick={() => setPicker(serverRoot!)}><Plus />Add your first run</Button>}
        </div> : !available.length && loading ? <div className="grid min-h-60 place-content-center"><Loader2 aria-label="Loading curves" className="size-6 animate-spin text-muted-foreground" /></div>
          : !available.length ? <p className="py-20 text-center text-muted-foreground">No metric data in the selected sources</p>
          : <CurveGroups available={available} search={metricSearch} runs={active} details={details} axis={axis} range={range}
            generation={generation} focused={focused} onFocus={setFocused} columns={layout.columns}
            pinned={layout.pinned} sectionRows={layout.sectionRows} sectionColumns={layout.sectionColumns} sectionOrder={layout.sectionOrder}
            onColumnsChange={(section, columns) => updateLayout({...layout, sectionColumns: {...layout.sectionColumns, [section]: columns}})}
            onPin={metric => updateLayout({...layout, pinned: layout.pinned.includes(metric)
              ? layout.pinned.filter(value => value !== metric) : [...layout.pinned, metric]})}
            onRowsChange={(section, rows) => updateLayout({...layout, sectionRows: {...layout.sectionRows, [section]: rows}})}
            onMove={(section, metrics, metric, target, after) => {
              if (section === "pinned") updateLayout({...layout, pinned: moveMetric(layout.pinned, metric, target, after)});
              else {
                const saved = Object.hasOwn(layout.sectionOrder, section) ? layout.sectionOrder[section] : [];
                const order = orderedMetrics([...new Set([...metrics, ...saved])], saved);
                updateLayout({...layout, sectionOrder: {...layout.sectionOrder, [section]: moveMetric(order, metric, target, after)}});
              }
            }} />}
      </main>
    {picker && <RunPicker path={picker} onClose={() => setPicker(null)} onAdd={addRun} />}
    {inspector && <Inspector key={`${inspector.id}/${inspector.source}`} run={inspector} range={range} onClose={() => setInspect(null)} />}
  </div>;
}
