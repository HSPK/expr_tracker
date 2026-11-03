import {useEffect, useMemo, useRef, useState} from "react";
import {Activity, Columns2, Info, Loader2, LogOut, Plus, RefreshCw, Rows2, Search, SlidersHorizontal, X} from "lucide-react";
import {get, type Run, type RunDetails} from "./api";
import type {WorkspaceRun} from "./metric-chart";
import {CurveGroups} from "./curve-groups";
import {sourceKey, type RunMetadata} from "./curve-data";
import {runColor, ThemeToggle, useTheme} from "./theme";
import {useWorkspace} from "./workspace";
import {RunPicker} from "./run-picker";
import {Inspector, type StepRange} from "./inspector";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Checkbox} from "@/components/ui/checkbox";
import {Switch} from "@/components/ui/switch";
import {Select, SelectContent, SelectItem, SelectTrigger} from "@/components/ui/select";
import {Tabs, TabsList, TabsTrigger} from "@/components/ui/tabs";

const palette = ["#8b9eff", "#4dd9b0", "#f5b76b", "#d994ef", "#fa8799", "#81c9ef"];
const range: StepRange = {from: "", to: ""};
export function App({onLogout}: {onLogout: () => void}) {
  const {theme} = useTheme();
  const {workspace, saving, update, error: workspaceError, reload: reloadWorkspace} = useWorkspace();
  const [runSearch, setRunSearch] = useState("");
  const [metricSearch, setMetricSearch] = useState("");
  const [axis, setAxis] = useState<"step" | "time">("step");
  const [columns, setColumns] = useState(2);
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
  const [controlsOpen, setControlsOpen] = useState(false);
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
      if (event.key === "/" && !target.closest("input, textarea, select, [contenteditable=true]") &&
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

  return <div className="min-h-svh">
    <header className="flex h-12 items-center justify-between gap-3 border-b px-3">
      <div className="flex items-center gap-3">
        <span className="flex size-8 items-center justify-center rounded-lg bg-primary/15 text-primary"><Activity className="size-5" /></span>
        <span className="font-semibold tracking-tight">Experiment tracker</span>
      </div>
      <div className="flex shrink-0 items-center gap-3">
        <label className="flex items-center gap-2 text-xs"><Switch aria-label="Live" checked={live} onCheckedChange={setLive} />Live</label>
        <Button variant="outline" size="icon" aria-label="Refresh" onClick={() => {setTick(value => value + 1); setGeneration(value => value + 1);}}>
          <RefreshCw className={loading ? "animate-spin" : ""} />
        </Button>
        <ThemeToggle />
        <Button variant="ghost" size="icon" aria-label="Sign out" onClick={onLogout}><LogOut /></Button>
      </div>
    </header>
    <div className="grid min-h-[calc(100svh-3rem)] grid-cols-1 lg:grid-cols-[260px_minmax(0,1fr)]">
      <aside className="min-w-0 border-b bg-sidebar/50 p-2.5 lg:sticky lg:top-0 lg:h-[calc(100svh-3rem)] lg:overflow-y-auto lg:border-r lg:border-b-0">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold">Runs</h2>
          <Button variant="ghost" size="icon" className="ml-auto mr-2 lg:hidden" aria-label="Run and metric controls"
            aria-expanded={controlsOpen} onClick={() => setControlsOpen(value => !value)}><SlidersHorizontal /></Button>
          <Button size="sm" variant="outline" aria-label="Add run directory" disabled={!workspace || saving || !serverRoot || runs.length >= 6} onClick={() => setPicker(serverRoot!)}><Plus />Add run</Button>
        </div>
        <div className={controlsOpen ? "" : "hidden lg:block"}>
        <div className="relative mb-2">
          <Search className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground" />
          <Input className="pl-8" aria-label="Search runs" placeholder="Search runs" value={runSearch} onChange={event => setRunSearch(event.target.value)} />
        </div>
        <div id="runs" className="grid max-h-80 gap-1 overflow-y-auto lg:max-h-none">
          {runs.filter(run => `${run.project}/${run.name}`.toLowerCase().includes(runSearch.toLowerCase())).map(run => {
            const checked = selected.includes(run.id);
            const detail = details[sourceKey(run)];
            const files = detail?.run.files ?? run.files;
            return <div key={run.id} className={`run flex min-w-0 items-center gap-1 rounded-md border px-1.5 py-1 ${checked ? "border-primary/20 bg-primary/5" : "border-transparent"}`}>
                <Checkbox id={`run-${run.id}`} aria-label={run.name} checked={checked} disabled={saving} onCheckedChange={value => toggleRun(run.id, value === true)}
                  style={{borderColor: runColor(run.color, theme), backgroundColor: checked ? runColor(run.color, theme) : undefined}} />
                <label htmlFor={`run-${run.id}`} className="min-w-0 flex-1 cursor-pointer truncate text-xs leading-5 font-medium"
                  title={`${run.name}\n${run.root}\n${detail ? `${detail.rows} steps\n` : ""}Last write: ${new Date((detail?.run.modified ?? run.modified) * 1000).toLocaleString()}`}>{run.name}</label>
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
            </div>;
          })}
        </div>
        </div>
      </aside>
      <main className="min-w-0 p-2">
        <h1 id="title" className="sr-only">Curves</h1>
        <div data-testid="curve-toolbar-sticky" className="sticky top-0 z-10 mb-1 bg-background px-1 py-2">
        <div data-testid="curve-toolbar" className="flex min-h-10 flex-nowrap items-center gap-2 overflow-x-auto scroll-px-2 px-1 py-1">
          <div className="relative min-w-40 flex-1">
            <Search className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground" />
            <Input ref={searchInput} className="pr-8 pl-8" aria-label="Search metrics" placeholder="Filter metrics  /" value={metricSearch}
              onChange={event => {setMetricSearch(event.target.value); setFocused(null);}}
              onKeyDown={event => {if (event.key === "Escape") {setMetricSearch(""); setFocused(null);}}} />
            {metricSearch && <Button variant="ghost" size="icon-xs" aria-label="Clear metric search" className="absolute top-1 right-1"
              onClick={() => {setMetricSearch(""); setFocused(null); searchInput.current?.focus();}}><X /></Button>}
          </div>
          <Tabs value={axis} onValueChange={value => setAxis(value as "step" | "time")}>
            <TabsList><TabsTrigger value="step">Step</TabsTrigger><TabsTrigger value="time">Wall time</TabsTrigger></TabsList>
          </Tabs>
          <Button variant={columns === 2 ? "secondary" : "ghost"} size="icon-sm" aria-label="Two columns" aria-pressed={columns === 2} onClick={() => setColumns(2)}><Columns2 /></Button>
          <Button variant={columns === 1 ? "secondary" : "ghost"} size="icon-sm" aria-label="One column" aria-pressed={columns === 1} onClick={() => setColumns(1)}><Rows2 /></Button>
        </div>
        </div>
        {error && <div id="error" role="alert" className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</div>}
        {workspaceError && <div role="alert" className="mb-3 text-sm text-destructive">
          Unable to sync shared runs: {workspaceError} <Button variant="outline" size="sm" onClick={reloadWorkspace}>Retry workspace sync</Button>
        </div>}
        {!workspace && !workspaceError && <p role="status" className="mb-3 text-sm text-muted-foreground">Loading shared runs...</p>}
        {warnings.length > 0 && <p role="status" className="mb-4 text-xs text-amber-400">{warnings.join(" ")}</p>}
        {!active.length ? <div id="empty" className="grid min-h-80 place-content-center gap-4 text-center">
          <Activity className="mx-auto size-10 text-muted-foreground/40" />
          <h2 className="text-lg text-muted-foreground">No run selected</h2>
          {!runs.length && <Button variant="outline" disabled={!workspace || saving || !serverRoot} onClick={() => setPicker(serverRoot!)}><Plus />Add your first run</Button>}
        </div> : !available.length && loading ? <div className="grid min-h-60 place-content-center"><Loader2 aria-label="Loading curves" className="size-6 animate-spin text-muted-foreground" /></div>
          : !available.length ? <p className="py-20 text-center text-muted-foreground">No metric data in the selected sources</p>
          : <CurveGroups available={available} search={metricSearch} runs={active} details={details} axis={axis} range={range}
            generation={generation} focused={focused} onFocus={setFocused} columns={columns} />}
      </main>
    </div>
    {picker && <RunPicker path={picker} onClose={() => setPicker(null)} onAdd={addRun} />}
    {inspector && <Inspector key={`${inspector.id}/${inspector.source}`} run={inspector} range={range} onClose={() => setInspect(null)} />}
  </div>;
}
