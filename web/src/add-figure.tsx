import {useEffect, useState} from "react";
import {getRunMetadata} from "./api";
import {ChartSettingsDialog} from "./chart-settings-dialog";
import {defaultChartSettings, type ChartSettings} from "./chart-settings";
import {figureSources} from "./figures";
import {availableSources, selectionError, selectedSources} from "./source-aggregation";
import type {WorkspaceRun} from "./metric-chart";

export function AddFigure({runs, onAdd, onClose}: {
  runs: WorkspaceRun[];
  onAdd: (metric: string, settings: ChartSettings) => Promise<boolean>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<ChartSettings>(defaultChartSettings);
  const [catalog, setCatalog] = useState<{key: string; metrics: string[]; error: string}>({key: "", metrics: [], error: ""});
  const sources = availableSources(runs);
  const targets = runs.flatMap(run => figureSources(run, draft).map(source => ({run, source})));
  const key = JSON.stringify(targets.map(({run, source}) => [run.id, run.root, source]));
  const problem = draft.aggregation ? selectionError(selectedSources(sources, draft.aggregation)) : "";
  useEffect(() => {
    const controller = new AbortController();
    if (problem) {setCatalog({key, metrics: [], error: problem}); return () => controller.abort();}
    void Promise.all(targets.map(async ({run, source}) => {
      const metadata = await getRunMetadata({...run, source}, controller.signal);
      return metadata?.run.files.some(file => file.name === source) ? metadata : null;
    }))
      .then(details => {
        if (!controller.signal.aborted) setCatalog({key, metrics: [...new Set(details.flatMap(detail => detail?.metrics ?? []))].sort(),
          error: details.some(Boolean) ? "" : "No matching sources."});
      }).catch(error => {if (!controller.signal.aborted) setCatalog({key, metrics: [], error: String(error)});});
    return () => controller.abort();
  }, [key, problem]);
  return <ChartSettingsDialog adding metric="" sources={sources} settings={defaultChartSettings} onDraftChange={setDraft}
    metrics={catalog.key === key ? catalog.metrics : []} metadataError={catalog.key === key ? catalog.error : ""}
    loading={catalog.key !== key} canExport={false} onExport={async () => {}}
    onApply={(settings, metric) => onAdd(metric, settings)} onClose={onClose} />;
}
