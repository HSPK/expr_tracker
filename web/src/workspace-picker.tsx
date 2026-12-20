import {useId, useState} from "react";
import {Check, ChevronDown, Copy, Pencil, Plus} from "lucide-react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle} from "@/components/ui/dialog";
import {Select, SelectContent, SelectItem, SelectTrigger, SelectValue} from "@/components/ui/select";
import {ActionDropdown} from "./action-menu";
import type {Workspace, WorkspaceChange} from "./workspace";

type Edit = "create" | "rename" | "save_to";

export function WorkspacePicker({workspace, saving, syncError, onChange}: {
  workspace: Workspace | null;
  saving: boolean;
  syncError: string;
  onChange: (change: WorkspaceChange) => Promise<boolean>;
}) {
  const entries = workspace?.workspaces ?? [{id: "default", name: "Default"}];
  const active = entries.find(entry => entry.id === workspace?.id) ?? entries[0];
  const [edit, setEdit] = useState<Edit | null>(null);
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const descriptionId = useId();
  function open(mode: Edit) {
    setEdit(mode);
    setName(mode === "rename" ? active.name : "");
    setTarget(entries.find(entry => entry.id !== active.id)?.id ?? "");
    setError("");
  }
  const title = edit === "create" ? "Save workspace as" : edit === "rename" ? "Rename workspace" : "Save to workspace";
  return <>
    <ActionDropdown actions={[
      ...entries.map(entry => ({id: entry.id, label: entry.name, icon: <Check className={entry.id === active.id ? undefined : "invisible"} />,
        disabled: saving || entry.id === active.id, onSelect: () => {void onChange({action: "switch", id: entry.id});}})),
      {label: "Save as new workspace", icon: <Plus />, separatorBefore: true, disabled: saving, onSelect: () => open("create")},
      {label: "Save to workspace", icon: <Copy />, disabled: saving || entries.length < 2, onSelect: () => open("save_to")},
      {label: "Rename workspace", icon: <Pencil />, disabled: saving, onSelect: () => open("rename")},
    ]}>
      <Button variant="ghost" size="sm" className="max-w-44 shrink-0 max-lg:max-w-[40%]" aria-label="Workspace" disabled={!workspace || saving}>
        <span className="truncate">{active.name}</span><ChevronDown />
      </Button>
    </ActionDropdown>
    {edit && <Dialog open onOpenChange={open => {if (!open && !busy) setEdit(null);}}>
      <DialogContent aria-describedby={edit === "save_to" ? descriptionId : undefined}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {edit === "save_to" && <DialogDescription id={descriptionId}>Replace the selected workspace?</DialogDescription>}
        </DialogHeader>
        <form className="grid gap-4" onSubmit={async event => {
          event.preventDefault(); setBusy(true); setError("");
          const saved = await onChange(edit === "save_to" ? {action: edit, id: target} : {action: edit, name: name.trim()});
          setBusy(false);
          if (saved) setEdit(null);
          else setError("Unable to update workspace.");
        }}>
          {edit === "save_to" ? <label className="grid gap-2 text-xs">
            Destination workspace
            <Select value={target} onValueChange={setTarget} disabled={busy}>
              <SelectTrigger aria-label="Destination workspace"><SelectValue /></SelectTrigger>
              <SelectContent>{entries.filter(entry => entry.id !== active.id).map(entry =>
                <SelectItem key={entry.id} value={entry.id}>{entry.name}</SelectItem>)}</SelectContent>
            </Select>
          </label> : <label className="grid gap-2 text-xs">
            Workspace name
            <Input autoFocus value={name} maxLength={200} disabled={busy} onChange={event => setName(event.target.value)} />
          </label>}
          {error && <p role="alert" className="text-xs text-destructive">{syncError || error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setEdit(null)}>Cancel</Button>
            <Button type="submit" disabled={busy || saving || (edit === "save_to" ? !target : !name.trim())}>
              {busy ? "Saving..." : edit === "save_to" ? "Replace and switch" : edit === "rename" ? "Rename" : "Save and switch"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>}
  </>;
}
