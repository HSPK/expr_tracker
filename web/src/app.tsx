import {useEffect, useMemo, useRef, useState} from "react";
import {Activity, Loader2, Plus, Search, X} from "lucide-react";
import {get, getRunMetadata, type Run} from "./api";
import type {WorkspaceRun} from "./metric-chart";
import {CurveGroups} from "./curve-groups";
import {sourceKey, type RunMetadata} from "./curve-data";
import {useWorkspace} from "./workspace";
import {RunPicker} from "./run-picker";
import {Inspector, type StepRange} from "./inspector";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {RunManager} from "./run-manager";
import {applyGroupStyles} from "./group-appearance";
import {loadChartLayout, moveMetric, orderedMetrics, type ChartLayout} from "./chart-layout";
import {unusedRunColor} from "./run-colors";
import {defaultChartSettings, loadChartSettings, type ChartSettings} from "./chart-settings";
import {defaultFigure, figureAvailable, figureSources, trainSource, type WorkspaceFigure} from "./figures";
import {AddFigure} from "./add-figure";
import {WorkspacePicker} from "./workspace-picker";

const range: StepRange = {from: "", to: ""};
export function App({onLogout}: {onLogout: () => void}) {
  const [legacyLayout] = useState(loadChartLayout);
  const initialLayout = useMemo(() => ({columns: legacyLayout.columns, sectionRows: legacyLayout.sectionRows,
    sectionColumns: legacyLayout.sectionColumns, sectionOrder: legacyLayout.sectionOrder}), [legacyLayout]);
  const {workspace, saving, update, change, error: workspaceError, reload: reloadWorkspace} = useWorkspace(initialLayout);
  const [runSearch, setRunSearch] = useState("");
  const [metricSearch, setMetricSearch] = useState("");
  const [addingFigure, setAddingFigure] = useState(false);
  const layout: ChartLayout = {...workspace?.layout ?? legacyLayout, pinned: legacyLayout.pinned};
  const pinMigration = useRef(false);
  const figureMigration = useRef("");
  const [focused, setFocused] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [tick, setTick] = useState(0);
  const [loading, setLoading] = useState(false);
  const [details, setDetails] = useState<Record<string, RunMetadata>>({});
  const [latestRuns, setLatestRuns] = useState<Record<string, Run>>({});
  const [generation, setGeneration] = useState(0);
  const [error, setError] = useState("");
  const [bookmarkedRoot, setBookmarkedRoot] = useState<string>();
  const [picker, setPicker] = useState<{path: string; groupId?: string} | null>(null);
  const [inspect, setInspect] = useState<string | null>(null);
  const busy = useRef(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const workspaceId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (workspaceId.current && workspaceId.current !== workspace?.id) {
      setFocused(null); setInspect(null); setPicker(null); setAddingFigure(false);
      setMetricSearch(""); setRunSearch(""); setBookmarkedRoot(undefined);
      pinMigration.current = false; figureMigration.current = "";
    }
    workspaceId.current = workspace?.id;
  }, [workspace?.id]);
  const runs = useMemo<WorkspaceRun[]>(() => applyGroupStyles((workspace?.runs ?? []).map(run => {
    const latest = latestRuns[JSON.stringify([run.root, run.id])];
    return {...run, source: trainSource(latest ?? run) ?? run.source, name: run.alias || latest?.name || run.name,
      project: latest?.project ?? run.project, files: latest?.files ?? run.files};
  }), workspace?.groups ?? []), [workspace, latestRuns]);
  const selected = workspace?.selected ?? [];
  const serverRoot = bookmarkedRoot ?? workspace?.root ?? undefined;
  const active = useMemo(() => selected.map(id => runs.find(run => run.id === id)!).filter(Boolean), [runs, selected]);
  const metadataTargets = active.flatMap(run => [...new Set([trainSource(run) ?? run.source,
    ...(workspace?.figures ?? []).filter(figure => !figure.hidden).flatMap(figure => figureSources(run, figure.settings))])]
    .map(source => ({...run, source})));
  const activeQueryKey = JSON.stringify(metadataTargets.map(run => [run.id, run.root, run.source]));
  const pinned = workspace?.pinned ?? layout.pinned;

  useEffect(() => {
    if (!workspace || workspace.pinned !== null || !layout.pinned.length || saving || workspaceError || pinMigration.current) return;
    pinMigration.current = true;
    void update(previous => ({...previous, pinned: previous.pinned ?? layout.pinned}));
  }, [workspace, layout.pinned, saving, workspaceError, update]);

  function updateLayout(next: ChartLayout) {
    const {columns, sectionRows, sectionColumns, sectionOrder} = next;
    void update(previous => ({...previous, layout: {columns, sectionRows, sectionColumns, sectionOrder}}));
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
      await Promise.all(metadataTargets.map(async run => {
        const value = await getRunMetadata(run, controller.signal);
        if (!controller.signal.aborted) {
          const latest = value?.run ?? {...run, files: []};
          const identity = JSON.stringify([run.root, run.id]);
          setLatestRuns(previous => JSON.stringify(previous[identity]) === JSON.stringify(latest)
            ? previous : {...previous, [identity]: latest});
          setDetails(previous => {
            const key = sourceKey(run);
            if (!value || !value.run.files.some(file => file.name === run.source)) {
              if (!Object.hasOwn(previous, key)) return previous;
              const next = {...previous};
              delete next[key];
              return next;
            }
            const metadata = {run: value.run, metrics: value.metrics, rows: value.rows, warnings: value.warnings, version: value.version};
            return JSON.stringify(previous[key]) === JSON.stringify(metadata) ? previous : {...previous, [key]: metadata};
          });
        }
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
    if (picker?.groupId && !workspace?.groups.some(group => group.id === picker.groupId)) {
      throw new Error("This experiment group was removed.");
    }
    const existing = runs.find(item => item.id === run.id);
    const file = run.files.find(file => file.name === trainSource(run)) ??
      run.files.find(file => file.kind === "metrics") ?? run.files[0];
    const saved = await update(previous => ({
      ...previous, root: run.root,
      runs: existing ? previous.runs.map(item => item.id === run.id && picker?.groupId
        ? {...item, groupId: picker.groupId} : item)
        : [...previous.runs, {...run, source: file.name,
        groupId: picker?.groupId,
        color: unusedRunColor([...previous.runs.map(run => run.color),
          ...previous.groups.flatMap(group => group.style ? [group.style.color] : [])])}],
      selected: previous.selected.includes(run.id) ? previous.selected : [...previous.selected, run.id],
    }));
    if (!saved) throw new Error("Unable to save runs.");
    setBookmarkedRoot(undefined);
    const url = new URL(location.href);
    url.searchParams.delete("root");
    history.replaceState(null, "", url);
    setRunSearch("");
    setError("");
    setPicker(null);
  }

  const trainMetrics = useMemo(() => [...new Set(active.flatMap(run => {
    const source = trainSource(run);
    return source ? details[sourceKey({...run, source})]?.metrics ?? [] : [];
  }))].sort(), [active, details]);
  const figures = useMemo<WorkspaceFigure[]>(() => [...workspace?.figures ?? [], ...trainMetrics
    .filter(metric => !workspace?.figures?.some(figure => figure.automatic && figure.metric === metric))
    .map(metric => defaultFigure(metric, workspace?.figures === null ? loadChartSettings(metric) : defaultChartSettings))],
  [workspace?.figures, trainMetrics]);
  const available = figures.filter(figure => figureAvailable(figure, active) && (!figure.automatic || figure.settings.source ||
    figure.settings.aggregation || trainMetrics.includes(figure.metric))).map(figure => figure.id);
  const missingFigures = trainMetrics.filter(metric => !workspace?.figures?.some(figure => figure.automatic && figure.metric === metric));
  const figureMigrationKey = JSON.stringify(missingFigures);
  useEffect(() => {
    if (!workspace || !missingFigures.length || saving || workspaceError || figureMigration.current === figureMigrationKey) return;
    figureMigration.current = figureMigrationKey;
    void update(previous => ({...previous, figures: [...previous.figures ?? [], ...missingFigures
      .filter(metric => !previous.figures?.some(figure => figure.automatic && figure.metric === metric))
      .map(metric => defaultFigure(metric, previous.figures === null ? loadChartSettings(metric) : defaultChartSettings))]}));
  }, [workspace, figureMigrationKey, saving, workspaceError, update]);
  function saveFigure(id: string, settings: ChartSettings) {
    return update(previous => {
      const current = previous.figures ?? figures;
      const figure = current.find(figure => figure.id === id) ?? defaultFigure(id);
      return {...previous, figures: current.some(figure => figure.id === id)
        ? current.map(figure => figure.id === id ? {...figure, settings} : figure) : [...current, {...figure, settings}]};
    });
  }
  function removeFigure(id: string) {
    setFocused(null);
    void update(previous => ({...previous, figures: (previous.figures ?? figures).flatMap(figure =>
      figure.id !== id ? [figure] : figure.automatic ? [{...figure, hidden: true}] : []),
    pinned: (previous.pinned ?? layout.pinned).filter(pin => pin !== id)}));
  }
  const inspector = runs.find(run => run.id === inspect);
  const warnings = [...new Set(metadataTargets.flatMap(run => details[sourceKey(run)]?.warnings ?? []))];
  return <div className="workspace-canvas">
      <RunManager workspace={workspace} runs={runs} details={details} saving={saving} canAdd={!!workspace && !!serverRoot}
        search={runSearch} onSearch={setRunSearch}
        update={update} onAdd={groupId => {if (serverRoot) setPicker({path: serverRoot, groupId});}}
        onInspect={setInspect} onSelectionChange={() => setFocused(null)}
        live={live} loading={loading} onLiveChange={setLive} onLogout={onLogout}
        onRefresh={() => {setTick(value => value + 1); setGeneration(value => value + 1);}} />
      <main className="min-w-0 flex-1">
        <h1 id="title" className="sr-only">Curves</h1>
        <div data-testid="curve-toolbar-sticky" className="canvas-panel sticky top-3 z-10 mb-4 rounded-2xl p-1.5">
        <div data-testid="curve-toolbar" className="flex min-h-8 flex-nowrap items-center gap-2 overflow-x-auto scroll-px-2 px-0.5 py-0.5">
          <div className="metric-search relative min-w-40 flex-1">
            <Search className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground" />
            <Input ref={searchInput} className="border-transparent bg-transparent pr-8 pl-8 shadow-none dark:bg-transparent" aria-label="Search metrics" placeholder="Metrics" value={metricSearch}
              onChange={event => {setMetricSearch(event.target.value); setFocused(null);}}
              onKeyDown={event => {if (event.key === "Escape") {setMetricSearch(""); setFocused(null);}}} />
            {metricSearch && <Button variant="ghost" size="icon-xs" aria-label="Clear metric search" className="absolute top-1 right-1"
              onClick={() => {setMetricSearch(""); setFocused(null); searchInput.current?.focus();}}><X /></Button>}
          </div>
          <WorkspacePicker key={workspace?.id} workspace={workspace} saving={saving} syncError={workspaceError} onChange={change} />
          <Button variant="ghost" size="icon-sm" aria-label="Add figure" disabled={!workspace || saving || !active.length} onClick={() => setAddingFigure(true)}><Plus /></Button>
        </div>
        </div>
        {error && <div id="error" role="alert" className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</div>}
        {workspaceError && <div role="alert" className="mb-3 text-sm text-destructive">
          Workspace sync failed: {workspaceError} <Button variant="outline" size="sm"
            onClick={() => {pinMigration.current = false; figureMigration.current = ""; reloadWorkspace();}}>Retry workspace sync</Button>
        </div>}
        {!workspace && !workspaceError && <p role="status" className="mb-3 text-sm text-muted-foreground">Loading...</p>}
        {warnings.length > 0 && <p role="status" className="mb-4 text-xs text-amber-400">{warnings.join(" ")}</p>}
        {!active.length ? <div id="empty" className="canvas-panel grid min-h-80 place-content-center gap-4 rounded-2xl p-6 text-center">
          <Activity className="mx-auto size-10 text-muted-foreground/40" />
          <h2 className="text-lg text-muted-foreground">No run selected</h2>
          {!runs.length && <Button variant="outline" disabled={!workspace || saving || !serverRoot} onClick={() => setPicker({path: serverRoot!})}><Plus />Add your first run</Button>}
        </div> : !available.length && loading ? <div className="grid min-h-60 place-content-center"><Loader2 aria-label="Loading curves" className="size-6 animate-spin text-muted-foreground" /></div>
          : !available.length ? <p className="py-20 text-center text-muted-foreground">No figures</p>
          : <CurveGroups key={workspace?.id} available={available} figures={figures} onFigureSettings={saveFigure} onRemoveFigure={removeFigure}
            search={metricSearch} runs={active} details={details} range={range}
            generation={generation} focused={focused} onFocus={setFocused} columns={layout.columns}
            pinned={pinned} pinningDisabled={saving} sectionRows={layout.sectionRows} sectionColumns={layout.sectionColumns} sectionOrder={layout.sectionOrder}
            onColumnsChange={(section, columns) => updateLayout({...layout, sectionColumns: {...layout.sectionColumns, [section]: columns}})}
            onPin={metric => {void update(previous => {
              const pins = previous.pinned ?? layout.pinned;
              return {...previous, pinned: pins.includes(metric) ? pins.filter(value => value !== metric) : [...pins, metric]};
            });}}
            onRowsChange={(section, rows) => updateLayout({...layout, sectionRows: {...layout.sectionRows, [section]: rows}})}
            onMove={(section, metrics, metric, target, after) => {
              if (section === "pinned") void update(previous => ({...previous,
                pinned: moveMetric(previous.pinned ?? layout.pinned, metric, target, after)}));
              else {
                const saved = Object.hasOwn(layout.sectionOrder, section) ? layout.sectionOrder[section] : [];
                const order = orderedMetrics([...new Set([...metrics, ...saved])], saved);
                updateLayout({...layout, sectionOrder: {...layout.sectionOrder, [section]: moveMetric(order, metric, target, after)}});
              }
            }} />}
      </main>
    {picker && <RunPicker path={picker.path} onClose={() => setPicker(null)} onAdd={addRun} />}
    {addingFigure && <AddFigure runs={active} onClose={() => setAddingFigure(false)} onAdd={(metric, settings) =>
      update(previous => ({...previous, figures: [...previous.figures ?? figures,
        {id: `figure:${crypto.randomUUID()}`, metric, automatic: false, settings}]}))} />}
    {inspector && <Inspector key={`${inspector.id}/${inspector.source}`} run={inspector} range={range} onClose={() => setInspect(null)} />}
  </div>;
}
