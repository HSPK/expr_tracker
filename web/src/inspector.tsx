import {useEffect, useState} from "react";
import {Download, Loader2} from "lucide-react";
import {display, get, type Records, type RunDetails} from "./api";
import type {WorkspaceRun} from "./metric-chart";
import {Button} from "@/components/ui/button";
import {Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription} from "@/components/ui/dialog";
import {Tabs, TabsList, TabsTrigger, TabsContent} from "@/components/ui/tabs";

export type StepRange = {from: string; to: string};

function RecordTable({rows}: {rows: Record<string, unknown>[]}) {
  const keys = [...new Set(rows.flatMap(row => Object.keys(row)))];
  if (!rows.length) return <p className="py-8 text-center text-muted-foreground">No records in this range</p>;
  return <div className="table-scroll max-h-[65vh] overflow-auto rounded-lg border">
    <table className="w-full text-left text-xs">
      <thead className="sticky top-0 bg-muted"><tr>{keys.map(key => <th key={key} className="whitespace-nowrap px-3 py-2 font-medium">{key}</th>)}</tr></thead>
      <tbody>{rows.map((row, index) => <tr key={index} className="border-t">{keys.map(key =>
        <td key={key} className="min-w-24 max-w-80 px-3 py-2 align-top break-words whitespace-pre-wrap">{key in row ? display(row[key]) : "—"}</td>)}</tr>)}</tbody>
    </table>
  </div>;
}

export function Inspector({run, range, onClose}: {run: WorkspaceRun; range: StepRange; onClose: () => void}) {
  const [tab, setTab] = useState("config");
  const [details, setDetails] = useState<RunDetails | null>(null);
  const [rows, setRows] = useState<Record<string, unknown>[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [before, setBefore] = useState<string | undefined>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const source = run.files.find(file => file.name === run.source);
  const file = tab === "spans" ? run.files.find(file => file.kind === "spans" &&
    file.stream === source?.stream && file.rank === source?.rank)?.name : run.source;

  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError("");
    if (!before) setRows([]);
    async function load() {
      if (tab === "config") {
        const value = await get<RunDetails>("/api/run", {root: run.root, run: run.id, file: run.source}, controller.signal);
        if (!controller.signal.aborted) {setDetails(value); setWarnings(value.warnings);}
      } else if (file) {
        const value = await get<Records>("/api/records", {
          root: run.root, run: run.id, file, limit: 100, before,
          from_step: range.from || undefined, to_step: range.to || undefined,
        }, controller.signal);
        if (!controller.signal.aborted) {
          setRows(previous => before ? [...previous, ...value.records] : value.records);
          setNext(value.next);
          setWarnings(value.warnings);
        }
      } else {setNext(null); setWarnings([]);}
    }
    void load().catch(error => {if (!controller.signal.aborted) setError(String(error));})
      .finally(() => {if (!controller.signal.aborted) setBusy(false);});
    return () => controller.abort();
  }, [run.id, run.root, run.source, tab, file, before, range.from, range.to]);

  function download() {
    const url = URL.createObjectURL(new Blob([rows.map(row => JSON.stringify(row)).join("\n") + "\n"], {type: "application/x-ndjson"}));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${run.name}-${tab}.jsonl`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  return <Dialog open onOpenChange={open => {if (!open) onClose();}}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-4xl" data-testid="run-info-dialog">
      <DialogHeader className="min-w-0 pr-8">
        <DialogTitle className="break-all">{run.name}</DialogTitle>
        <DialogDescription className="break-all font-mono text-xs">{run.root}</DialogDescription>
        {run.alias && details && <p className="break-all text-xs text-muted-foreground">Original name: {details.run.name}</p>}
      </DialogHeader>
      <Tabs value={tab} onValueChange={value => {setTab(value); setBefore(undefined); setNext(null);}} className="min-w-0 pb-2">
        <TabsList className="mb-4">
          <TabsTrigger value="config">Config & summary</TabsTrigger>
          <TabsTrigger value="records">Records</TabsTrigger>
          <TabsTrigger value="spans">Spans</TabsTrigger>
        </TabsList>
        {error && <div role="alert" className="mb-4 text-sm text-destructive">{error}</div>}
        {warnings.length > 0 && <p className="mb-4 text-xs text-amber-400">{warnings.join(" ")}</p>}
        <TabsContent value="config" id="config">
          {details && ["config", "summary"].map(key => <section key={key} className="mb-6">
            <h3 className="mb-2 text-sm font-medium capitalize">{key}</h3>
            <pre className="max-h-[40vh] overflow-auto rounded-lg border bg-muted/40 p-4 text-xs">{JSON.stringify(details[key as "config" | "summary"], null, 2)}</pre>
          </section>)}
        </TabsContent>
        {["records", "spans"].map(value => <TabsContent key={value} value={value}>
          <div className="mb-3 flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{rows.length} records{value === "spans" && " · Unix seconds"}</span>
            <Button variant="outline" size="sm" disabled={!rows.length} onClick={download}><Download />Download</Button>
          </div>
          <div id={value === "records" ? "table" : "span-table"}><RecordTable rows={rows} /></div>
          {next && <Button variant="outline" className="mt-4" disabled={busy} onClick={() => setBefore(next)}>Older records</Button>}
        </TabsContent>)}
        {busy && <Loader2 aria-label="Loading details" className="my-4 size-5 animate-spin text-muted-foreground" />}
      </Tabs>
    </DialogContent>
  </Dialog>;
}
