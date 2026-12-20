import type {WorkspaceRun} from "./metric-chart";
import type {WorkspaceGroup} from "./workspace";

export function applyGroupStyles(runs: WorkspaceRun[], groups: WorkspaceGroup[]): WorkspaceRun[] {
  const byId = new Map(groups.map(group => [group.id, group]));
  return runs.map((run, order) => {
    const group = run.groupId ? byId.get(run.groupId) : undefined;
    return {...run, color: group?.style?.color ?? run.color,
      legendGroup: group?.style ? {id: group.id, label: group.style.label} : undefined,
      trajectoryGroup: group?.merge ? {id: group.id, label: group.style?.label ?? group.name, order} : undefined};
  });
}

export function legendEntries<T extends WorkspaceRun & {dash: number[]}>(runs: T[]): T[] {
  const seen = new Set<string>();
  const entries: T[] = [];
  for (const run of runs) {
    const group = run.legendGroup;
    if (!group) {entries.push(run); continue;}
    if (seen.has(group.id)) continue;
    seen.add(group.id);
    entries.push({...run, id: `group:${group.id}`, name: group.label, dash: []});
  }
  return entries;
}
