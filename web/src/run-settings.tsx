import {useState} from "react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle} from "@/components/ui/dialog";
import {ColorChoices} from "./run-color-picker";
import type {WorkspaceRun} from "./metric-chart";

export function RunSettings({run, groupColor, onGroupSettings, onClose, onSave}: {
  run: WorkspaceRun;
  groupColor: boolean;
  onGroupSettings: () => void;
  onClose: () => void;
  onSave: (settings: {alias: string | undefined; color: string}) => Promise<boolean>;
}) {
  const [alias, setAlias] = useState(run.alias ?? "");
  const [color, setColor] = useState(run.color);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <Dialog open onOpenChange={open => {if (!open && !busy) onClose();}}>
    <DialogContent aria-describedby={undefined}>
      <DialogHeader><DialogTitle>Experiment settings</DialogTitle></DialogHeader>
      <form className="grid gap-4" onSubmit={async event => {
        event.preventDefault(); setBusy(true); setError("");
        const saved = await onSave({alias: alias.trim() || undefined, color});
        setBusy(false);
        if (saved) onClose();
        else setError("Unable to save experiment settings.");
      }}>
        <label className="grid gap-2 text-xs">Alias
          <Input value={alias} maxLength={200} disabled={busy} placeholder="Original name"
            onChange={event => setAlias(event.target.value)} />
        </label>
        {groupColor ? <Button type="button" variant="outline" disabled={busy} onClick={onGroupSettings}>Edit group color</Button> : <>
          <label className="flex items-center justify-between gap-3 text-xs">Color
            <Input type="color" value={color} disabled={busy} className="h-8 w-14 p-1" onChange={event => setColor(event.target.value)} />
          </label>
          <ColorChoices color={color} disabled={busy} onChange={setColor} />
        </>}
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={busy}>{busy ? "Saving..." : "Save"}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
