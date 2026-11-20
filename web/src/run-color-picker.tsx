import {useEffect, useRef, useState} from "react";
import {Popover} from "radix-ui";
import {Palette} from "lucide-react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {runColors} from "./run-colors";
import {runColor, useTheme} from "./theme";

export function ColorChoices({color, disabled, onChange}: {color: string; disabled?: boolean; onChange: (color: string) => void}) {
  const {theme} = useTheme();
  return <div role="group" aria-label="Preset colors" className="grid grid-cols-8 gap-1.5">
    {runColors.map(value => <button key={value} type="button" aria-label={`Use color ${value}`}
      aria-pressed={color.toLowerCase() === value} disabled={disabled} onClick={() => onChange(value)}
      className="size-6 rounded-full border border-foreground/20 outline-offset-2 hover:scale-110 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40 aria-pressed:ring-2 aria-pressed:ring-foreground aria-pressed:ring-offset-2 aria-pressed:ring-offset-background"
      style={{backgroundColor: runColor(value, theme)}} />)}
  </div>;
}

export function RunColorPicker({name, color, disabled, open, onOpenChange, onSave}: {
  name: string; color: string; disabled: boolean; open: boolean; onOpenChange: (open: boolean) => void;
  onSave: (color: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(color);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current) {setDraft(color); setError("");}
    wasOpen.current = open;
  }, [color, open]);
  async function save(next: string) {
    setBusy(true); setError("");
    const saved = await onSave(next);
    setBusy(false);
    if (saved) onOpenChange(false);
    else setError("Unable to save color. Try again.");
  }
  return <Popover.Root open={open} onOpenChange={value => {if (!busy) onOpenChange(value);}}>
    <Popover.Trigger asChild>
      <Button variant="ghost" size="icon-xs" disabled={disabled} aria-label={`Color for ${name}`}><Palette /></Button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content aria-label={`Color for ${name}`} side="bottom" align="end" sideOffset={8} collisionPadding={8}
        className="z-50 grid max-w-[calc(100vw-1rem)] gap-3 rounded-lg border bg-popover p-3 text-popover-foreground shadow-sm">
        <ColorChoices color={color} disabled={busy || disabled} onChange={value => {void save(value);}} />
        <div className="flex items-center justify-between gap-2">
          <label className="flex items-center gap-2 text-xs">Custom color
            <Input type="color" value={draft} disabled={busy || disabled} className="h-8 w-12 cursor-pointer p-1"
              onChange={event => setDraft(event.target.value)} />
          </label>
          <Button size="sm" disabled={busy || disabled} onClick={() => void save(draft)}>Apply</Button>
        </div>
        {error && <p role="alert" className="max-w-60 text-xs text-destructive">{error}</p>}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
