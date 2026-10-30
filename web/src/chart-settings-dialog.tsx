import {useState} from "react";
import {Download, Loader2, RotateCcw} from "lucide-react";
import {defaultChartSettings, settingsError, type ChartSettings} from "./chart-settings";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle} from "@/components/ui/dialog";
import {Select, SelectContent, SelectItem, SelectTrigger, SelectValue} from "@/components/ui/select";

function draftOf(settings: ChartSettings) {
  return {...settings, smoothing: String(settings.smoothing), min: settings.min === null ? "" : String(settings.min),
    max: settings.max === null ? "" : String(settings.max), height: String(settings.height)};
}

export function ChartSettingsDialog({metric, settings, onApply, onClose, onExport, canExport}: {
  metric: string;
  settings: ChartSettings;
  onApply: (settings: ChartSettings) => boolean;
  onClose: () => void;
  onExport: () => Promise<void>;
  canExport: boolean;
}) {
  const [draft, setDraft] = useState(() => draftOf(settings));
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);
  function apply() {
    const next: ChartSettings = {...draft, smoothing: Number(draft.smoothing), height: Number(draft.height),
      min: draft.min.trim() ? Number(draft.min) : null, max: draft.max.trim() ? Number(draft.max) : null};
    const problem = settingsError(next);
    if (problem) {setError(problem); return;}
    if (!onApply(next)) {setError("Applied for this page, but browser storage is unavailable."); return;}
    onClose();
  }
  async function download() {
    setExporting(true);
    setError("");
    try {await onExport();} catch (error) {setError(String(error));}
    finally {setExporting(false);}
  }
  return <Dialog open onOpenChange={open => {if (!open) onClose();}}>
    <DialogContent className="sm:max-w-sm">
      <DialogHeader><DialogTitle>Chart settings</DialogTitle><DialogDescription className="break-all font-mono text-xs">{metric}</DialogDescription></DialogHeader>
      <form onSubmit={event => {event.preventDefault(); apply();}} className="space-y-4">
        <div className="space-y-2">
          <label htmlFor="chart-ema" className="text-xs font-medium">Smoothing · EMA</label>
          <div className="flex items-center gap-3">
            <input id="chart-ema" type="range" min="0" max="0.99" step="0.01" aria-label="EMA smoothing"
              value={Number(draft.smoothing) || 0} onChange={event => setDraft({...draft, smoothing: event.target.value})} className="min-w-0 flex-1 accent-primary" />
            <Input type="number" aria-label="EMA weight" min="0" max="0.99" step="0.01" className="w-20" value={draft.smoothing}
              onChange={event => setDraft({...draft, smoothing: event.target.value})} />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5"><span className="text-xs font-medium">Y scale</span>
            <Select value={draft.scale} onValueChange={value => setDraft({...draft, scale: value as ChartSettings["scale"]})}>
              <SelectTrigger aria-label="Y scale" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent position="popper"><SelectItem value="linear">Linear</SelectItem><SelectItem value="log">Logarithmic</SelectItem></SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5"><span className="text-xs font-medium">Data points</span>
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
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <div className="flex items-center justify-between gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => {setDraft(draftOf(defaultChartSettings)); setError("");}}><RotateCcw />Reset</Button>
          <Button type="button" variant="outline" size="sm" title="Export the currently displayed chart" disabled={exporting || !canExport} onClick={() => void download()}>
            {exporting ? <Loader2 className="animate-spin" /> : <Download />}Export PNG
          </Button>
        </div>
        <DialogFooter><Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button type="submit">Apply settings</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
