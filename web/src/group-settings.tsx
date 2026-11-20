import {useState} from "react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Switch} from "@/components/ui/switch";
import {Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle} from "@/components/ui/dialog";
import type {GroupStyle, WorkspaceGroup} from "./workspace";
import {ColorChoices} from "./run-color-picker";

export function GroupSettings({group, defaultColor, onClose, onSave}: {
  group: WorkspaceGroup;
  defaultColor: string;
  onClose: () => void;
  onSave: (style: GroupStyle | undefined) => Promise<boolean>;
}) {
  const [enabled, setEnabled] = useState(!!group.style);
  const [color, setColor] = useState(group.style?.color ?? defaultColor);
  const [label, setLabel] = useState(group.style?.label ?? group.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <Dialog open onOpenChange={open => {if (!open && !busy) onClose();}}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Group settings</DialogTitle>
        <DialogDescription className="sr-only">{group.name}</DialogDescription>
      </DialogHeader>
      <form className="grid gap-4" onSubmit={async event => {
        event.preventDefault(); setBusy(true); setError("");
        const saved = await onSave(enabled ? {color, label: label.trim()} : undefined);
        setBusy(false);
        if (saved) onClose();
        else setError("Unable to save group settings. Check workspace sync and try again.");
      }}>
        <label className="flex items-center justify-between gap-3 text-xs">
          Use group color and label
          <Switch checked={enabled} disabled={busy} onCheckedChange={setEnabled} aria-label="Use group color and label" />
        </label>
        <label className="flex items-center justify-between gap-3 text-xs">
          Group color
          <Input type="color" className="h-8 w-14 cursor-pointer p-1" value={color}
            disabled={busy || !enabled} onChange={event => setColor(event.target.value)} />
        </label>
        <label className="grid gap-2 text-xs">
          Legend label
          <Input value={label} maxLength={200} disabled={busy || !enabled} onChange={event => setLabel(event.target.value)} />
        </label>
        <ColorChoices color={color} disabled={busy || !enabled} onChange={setColor} />
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={busy || (enabled && !label.trim())}>{busy ? "Saving..." : "Save"}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
