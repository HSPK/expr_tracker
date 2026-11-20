import {useEffect, useRef, useState} from "react";
import {ArrowUp, ChevronRight, Folder, Loader2} from "lucide-react";
import {get, type Run} from "./api";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle} from "@/components/ui/dialog";

interface Listing {
  path: string;
  parent: string | null;
  directories: {name: string; path: string}[];
}

export function RunPicker({path, onClose, onAdd}: {
  path: string;
  onClose: () => void;
  onAdd: (run: Run) => Promise<void>;
}) {
  const [input, setInput] = useState(path);
  const [listing, setListing] = useState<Listing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);

  async function browse(next: string) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    setListing(null);
    try {
      const result = await get<Listing>("/api/directories", {path: next}, controller.signal);
      if (controller.signal.aborted) return;
      setListing(result);
      setInput(result.path);
    } catch (error) {
      if (!controller.signal.aborted) setError(String(error));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    void browse(path);
    return () => request.current?.abort();
  }, [path]);

  async function add() {
    if (!listing) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const runs = await get<Run[]>("/api/runs", {root: listing.path}, controller.signal);
      if (controller.signal.aborted) return;
      if (!runs[0]) throw new Error("No run logs in this directory. Select a run directory.");
      await onAdd(runs[0]);
    } catch (error) {
      if (!controller.signal.aborted) setError(String(error));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <Dialog open onOpenChange={open => {if (!open) onClose();}}>
    <DialogContent className="sm:max-w-xl" aria-describedby={undefined}>
      <DialogHeader><DialogTitle>Add run</DialogTitle></DialogHeader>
      <form className="flex min-w-0 gap-2" onSubmit={event => {event.preventDefault(); void browse(input);}}>
        <Button type="button" variant="outline" size="icon" aria-label="Up" disabled={busy || !listing?.parent}
          onClick={() => void browse(listing!.parent!)}><ArrowUp /></Button>
        <Input aria-label="Server directory path" placeholder="/path/to/run or az://account/container/path" value={input} disabled={busy} onChange={event => {
          setInput(event.target.value);
          setListing(null);
        }} className="min-w-0 font-mono text-xs" autoComplete="off" spellCheck={false} />
        <Button variant="outline" disabled={busy}>Go</Button>
      </form>
      <div className="min-h-36 max-h-[45vh] overflow-auto" aria-busy={busy}>
        {busy ? <div className="flex h-36 items-center justify-center"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>
          : listing?.directories.length ? listing.directories.map(directory =>
            <Button key={directory.path} variant="ghost" className="h-auto min-h-10 w-full justify-start py-2 text-left" onClick={() => void browse(directory.path)}>
              <Folder className="text-muted-foreground" /><span className="min-w-0 flex-1 break-all whitespace-normal">{directory.name}</span><ChevronRight />
            </Button>)
          : listing && <div className="p-4 text-sm text-muted-foreground">No subdirectories</div>}
      </div>
      {error && <div id="directory-error" role="alert" className="text-sm text-destructive">{error}</div>}
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button aria-label="Add this run" disabled={busy || !listing} onClick={() => void add()}>Add run</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
