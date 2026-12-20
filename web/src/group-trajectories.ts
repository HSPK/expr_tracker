import type {History} from "./api";
import type {WorkspaceRun} from "./metric-chart";

export function trajectoryPlan(runs: WorkspaceRun[]) {
  const lanes: number[][] = [];
  const groups = new Map<string, number>();
  runs.forEach((run, index) => {
    const group = run.trajectoryGroup;
    const lane = group ? groups.get(group.id) : undefined;
    if (lane !== undefined) lanes[lane].push(index);
    else {
      if (group) groups.set(group.id, lanes.length);
      lanes.push([index]);
    }
  });
  lanes.forEach(lane => lane.sort((a, b) => (runs[a].trajectoryGroup?.order ?? a) - (runs[b].trajectoryGroup?.order ?? b)));
  const displayed = lanes.map(lane => {
    const run = runs[lane[0]];
    const group = run.trajectoryGroup;
    return group ? {...run, id: `merged:${group.id}`, name: group.label} : run;
  });
  return {runs: displayed, lanes};
}

export function mergeTrajectory(histories: History[], metric: string) {
  const points = new Map<number, number>();
  for (const history of histories) {
    const values = history.series.find(series => series.metric === metric)?.values ?? [];
    values.forEach((value, index) => {
      const x = history.x[index];
      if (typeof value === "number" && Number.isFinite(value) && Number.isFinite(x)) points.set(x, value);
    });
  }
  const x = [...points.keys()].sort((a, b) => a - b);
  return {x, values: x.map(x => points.get(x)!)};
}
