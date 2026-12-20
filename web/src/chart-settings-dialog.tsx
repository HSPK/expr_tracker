import {useEffect, useState} from "react";
import {ChevronLeft, ChevronRight, Download, Loader2, RotateCcw} from "lucide-react";
import {chartWidths, defaultChartSettings, settingsError, type ChartSettings} from "./chart-settings";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle} from "@/components/ui/dialog";
import {Select, SelectContent, SelectItem, SelectTrigger, SelectValue} from "@/components/ui/select";
import {Checkbox} from "@/components/ui/checkbox";
import {aggregationLabels, aggregationModes, isAggregationMode, selectedSources, selectionError, sourceLabel} from "./source-aggregation";
import {Tabs, TabsContent, TabsList, TabsTrigger} from "@/components/ui/tabs";

function draftOf(settings: ChartSettings) {
  return {...settings, smoothing: String(settings.smoothing), min: settings.min === null ? "" : String(settings.min),
    max: settings.max === null ? "" : String(settings.max), height: String(settings.height)};
}

export function ChartSettingsDialog({metric, sources, settings, onApply, onClose, onExport, canExport,
  adding = false, metrics = [], loading = false, metadataError = "", onDraftChange}: {
  metric: string;
  sources: string[];
  settings: ChartSettings;
  onApply: (settings: ChartSettings, metric: string) => boolean | Promise<boolean>;
  onClose: () => void;
  onExport: () => Promise<void>;
  canExport: boolean;
  adding?: boolean;
  metrics?: string[];
  loading?: boolean;
  metadataError?: string;
  onDraftChange?: (settings: ChartSettings) => void;
}) {
  const [draft, setDraft] = useState(() => draftOf(settings));
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [chosenMetric, setChosenMetric] = useState(metric);
  const [sourceFilter, setSourceFilter] = useState("");
  const matches = draft.aggregation ? selectedSources(sources, draft.aggregation) : [];
  const matching = new Set(matches);
  const automatic = Boolean(draft.aggregation?.pattern.trim());
  const candidates = automatic ? matches : sources.filter(name => name.toLowerCase().includes(sourceFilter.toLowerCase()));
  const [sourcePage, setSourcePage] = useState(0);
  const pages = Math.max(1, Math.ceil(candidates.length / 8));
  const page = Math.min(sourcePage, pages - 1);
  const [panel, setPanel] = useState("sources");
  useEffect(() => {
    onDraftChange?.({...draft, smoothing: Number(draft.smoothing), height: Number(draft.height),
      min: draft.min.trim() ? Number(draft.min) : null, max: draft.max.trim() ? Number(draft.max) : null});
  }, [draft, onDraftChange]);
  async function apply() {
    const next: ChartSettings = {...draft, smoothing: Number(draft.smoothing), height: Number(draft.height),
      min: draft.min.trim() ? Number(draft.min) : null, max: draft.max.trim() ? Number(draft.max) : null};
    const problem = settingsError(next) || (next.aggregation ? selectionError(matches) : "") ||
      (adding && !metrics.includes(chosenMetric) ? "Select an available metric." : "");
    if (problem) {setError(problem); return;}
    setSaving(true); setError("");
    try {
      if (await onApply(next, chosenMetric)) onClose();
      else setError("Unable to save figure.");
    } catch (error) {setError(String(error));}
    finally {setSaving(false);}
  }
  async function download() {
    setExporting(true);
    setError("");
    try {await onExport();} catch (error) {setError(String(error));}
    finally {setExporting(false);}
  }
  const sourceControls = <fieldset className={`min-w-0 space-y-2 ${draft.aggregation ? "" : "border-b pb-2"}`}>
          <legend className="sr-only">Sources</legend>
          <Select value={draft.aggregation?.mode ?? "single"} onValueChange={value => {
            if (value === "single") {
              setDraft({...draft, aggregation: undefined}); setPanel("sources"); setSourcePage(0); setSourceFilter("");
            }
            else if (isAggregationMode(value)) {
              setDraft({...draft, aggregation: {...draft.aggregation ?? {sources: [], pattern: ""}, mode: value}});
              setPanel("sources");
            }
          }}>
            <SelectTrigger aria-label="Source mode" className="w-full min-w-0"><SelectValue /></SelectTrigger>
            <SelectContent position="popper">
              <SelectItem value="single">Selected source</SelectItem>
              {aggregationModes.map(mode => <SelectItem key={mode} value={mode}>{aggregationLabels[mode]}</SelectItem>)}
            </SelectContent>
          </Select>
          {!draft.aggregation && <Select value={draft.source ?? "__train_rank0__"} onValueChange={source =>
            setDraft({...draft, source: source === "__train_rank0__" ? undefined : source})}>
            <SelectTrigger aria-label="Figure source" className="w-full min-w-0"><SelectValue /></SelectTrigger>
            <SelectContent position="popper">
              <SelectItem value="__train_rank0__">Train rank 0 (default)</SelectItem>
              {[...new Set([...sources, ...(draft.source ? [draft.source] : [])])].map(source =>
                <SelectItem key={source} value={source}>{sourceLabel(source)}</SelectItem>)}
            </SelectContent>
          </Select>}
          {draft.aggregation && <>
            <label className="block space-y-1.5 text-xs font-medium">Source pattern
              <Input aria-label="Source pattern" placeholder="rollout-*"
                value={draft.aggregation.pattern} onChange={event => {
                  if (draft.aggregation) setDraft({...draft, aggregation: {...draft.aggregation, pattern: event.target.value}});
                  setSourcePage(0);
                }} />
            </label>
            {!automatic && <Input aria-label="Filter available sources" placeholder="Filter sources" value={sourceFilter}
              onChange={event => {setSourceFilter(event.target.value); setSourcePage(0);}} />}
            <div className="grid min-w-0 grid-cols-2 gap-0.5 rounded-md border p-1" role="group" aria-label="Sources to combine">
              {candidates.slice(page * 8, (page + 1) * 8).map(name => <label key={name} className="flex min-w-0 items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-muted/50">
                <Checkbox aria-label={`Include source ${sourceLabel(name)}`} checked={matching.has(name)} disabled={automatic} onCheckedChange={checked => {
                  if (!draft.aggregation) return;
                  const sources = draft.aggregation.sources.filter(source => source !== name);
                  setDraft({...draft, aggregation: {...draft.aggregation, sources: checked === true ? [...sources, name] : sources}});
                }} />
                <span className="truncate font-mono" title={name}>{sourceLabel(name)}</span>
              </label>)}
              {!candidates.length && <p className="col-span-2 p-2 text-xs text-muted-foreground">No matching sources</p>}
            </div>
            {pages > 1 && <nav aria-label="Source choices pages" className="flex items-center justify-between gap-2">
              <span className="text-[11px] tabular-nums text-muted-foreground">{page + 1} / {pages}</span>
              <div className="flex gap-1">
                <Button type="button" variant="ghost" size="icon-xs" aria-label="Previous source choices" disabled={page === 0}
                  onClick={() => setSourcePage(page - 1)}><ChevronLeft /></Button>
                <Button type="button" variant="ghost" size="icon-xs" aria-label="Next source choices" disabled={page + 1 === pages}
                  onClick={() => setSourcePage(page + 1)}><ChevronRight /></Button>
              </div>
            </nav>}
          </>}
        </fieldset>;
  const appearanceControls = <fieldset className="min-w-0 space-y-2">
        <legend className="sr-only">Appearance</legend>
        <div className="space-y-1.5"><span className="text-xs font-medium">X axis</span>
          <Select value={draft.axis ?? "step"} onValueChange={axis => {
            if (axis === "step" || axis === "time" || axis === "relative") setDraft({...draft, axis});
          }}>
            <SelectTrigger aria-label="X axis" className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent position="popper">
              <SelectItem value="step">Step</SelectItem><SelectItem value="time">Wall time</SelectItem>
              <SelectItem value="relative">Relative time</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <label htmlFor="chart-ema" className="text-xs font-medium">Smoothing · EMA</label>
          <div className="flex items-center gap-3">
            <input id="chart-ema" type="range" min="0" max="0.99" step="0.01" aria-label="EMA smoothing"
              value={Number(draft.smoothing) || 0} onChange={event => setDraft({...draft, smoothing: event.target.value})} className="min-w-0 flex-1 accent-primary" />
            <Input type="number" aria-label="EMA weight" min="0" max="0.99" step="0.01" className="w-20" value={draft.smoothing}
              onChange={event => setDraft({...draft, smoothing: event.target.value})} />
          </div>
        </div>
        <div className="grid min-w-0 grid-cols-2 gap-2">
          <div className="min-w-0 space-y-1.5"><span className="text-xs font-medium">Width</span>
            <Select value={draft.width ?? ""} onValueChange={width => {
              const choice = chartWidths.find(([value]) => value === width);
              if (choice) setDraft({...draft, width: choice[0]});
            }}>
              <SelectTrigger aria-label="Chart width" className="w-full"><SelectValue placeholder="Section layout" /></SelectTrigger>
              <SelectContent position="popper">{chartWidths.map(([width, label]) => <SelectItem key={width} value={width}>{label}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div className="min-w-0 space-y-1.5"><span className="text-xs font-medium">Y scale</span>
            <Select value={draft.scale} onValueChange={value => setDraft({...draft, scale: value as ChartSettings["scale"]})}>
              <SelectTrigger aria-label="Y scale" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent position="popper"><SelectItem value="linear">Linear</SelectItem><SelectItem value="log">Logarithmic</SelectItem></SelectContent>
            </Select>
          </div>
          <div className="min-w-0 space-y-1.5"><span className="text-xs font-medium">Data points</span>
            <Select value={draft.points} onValueChange={value => setDraft({...draft, points: value as ChartSettings["points"]})}>
              <SelectTrigger aria-label="Data points" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent position="popper"><SelectItem value="auto">Auto</SelectItem><SelectItem value="show">Show</SelectItem><SelectItem value="hide">Hide</SelectItem></SelectContent>
            </Select>
          </div>
          <label className="space-y-1.5 text-xs font-medium">Y minimum<Input aria-label="Y minimum" type="number" step="any" placeholder="Auto"
            value={draft.min} onChange={event => setDraft({...draft, min: event.target.value})} /></label>
          <label className="space-y-1.5 text-xs font-medium">Y maximum<Input aria-label="Y maximum" type="number" step="any" placeholder="Auto"
            value={draft.max} onChange={event => setDraft({...draft, max: event.target.value})} /></label>
          <label className="space-y-1.5 text-xs font-medium">Height (px)<Input aria-label="Chart height" type="number" min="160" max="640"
            value={draft.height} onChange={event => setDraft({...draft, height: event.target.value})} /></label>
        </div>
      </fieldset>;
  return <Dialog open onOpenChange={open => {if (!open && !saving) onClose();}}>
    <DialogContent className={`compact-chart-editor min-w-0 max-h-[calc(100dvh-2rem)] overflow-x-hidden overflow-y-auto sm:max-w-md ${draft.aggregation ? "md:max-w-[min(44rem,calc(100vw-2rem))]" : ""}`}>
      <DialogHeader className="min-w-0"><DialogTitle>{adding ? "Add figure" : "Edit chart"}</DialogTitle>
        <DialogDescription className="sr-only">{metric}</DialogDescription></DialogHeader>
      <form onSubmit={event => {event.preventDefault(); void apply();}} className="min-w-0 space-y-2">
        <fieldset disabled={saving} className="min-w-0 space-y-2">
        {adding && <label className="block space-y-1.5 text-xs font-medium">Metric
          <Input aria-label="Figure metric" list="figure-metrics" value={chosenMetric} onChange={event => setChosenMetric(event.target.value)} />
          <datalist id="figure-metrics">{metrics.map(metric => <option key={metric} value={metric} />)}</datalist>
          {loading && <span role="status">Loading...</span>}
          {metadataError && <span role="alert" className="text-destructive">{metadataError}</span>}
        </label>}
        {draft.aggregation ? <Tabs value={panel} onValueChange={setPanel} className="min-w-0 gap-2">
          <TabsList aria-label="Edit chart panels" className="w-full md:hidden">
            <TabsTrigger value="sources">Sources</TabsTrigger><TabsTrigger value="appearance">Appearance</TabsTrigger>
          </TabsList>
          <div className="grid min-w-0 gap-3 md:grid-cols-2">
            <TabsContent forceMount value="sources" className="min-w-0 data-[state=inactive]:hidden md:data-[state=inactive]:block">{sourceControls}</TabsContent>
            <TabsContent forceMount value="appearance" className="min-w-0 data-[state=inactive]:hidden md:data-[state=inactive]:block">{appearanceControls}</TabsContent>
          </div>
        </Tabs> : <>{sourceControls}{appearanceControls}</>}
        {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
        <div className="flex items-center justify-between gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => {setDraft(draftOf(defaultChartSettings)); setPanel("sources"); setSourcePage(0); setSourceFilter(""); setError("");}}><RotateCcw />Reset</Button>
          {!adding && <Button type="button" variant="outline" size="sm" disabled={exporting || !canExport} onClick={() => void download()}>
            {exporting ? <Loader2 className="animate-spin" /> : <Download />}Export PNG
          </Button>}
        </div>
        <DialogFooter className="mx-0 mb-0 flex-row justify-end rounded-none bg-transparent px-0 pt-2 pb-0">
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button type="submit" disabled={adding && (loading || !!metadataError)}>
            {saving ? "Saving..." : adding ? "Add figure" : "Save changes"}</Button>
        </DialogFooter>
        </fieldset>
      </form>
    </DialogContent>
  </Dialog>;
}
