import type {WorkspaceRun} from "./metric-chart";

export const workspaceStorageKey = "et-workspace-v1";
export interface Workspace {
  runs: WorkspaceRun[];
  selected: string[];
}

function isRun(value: unknown): value is WorkspaceRun {
  if (!value || typeof value !== "object") return false;
  const run = value as WorkspaceRun;
  return ["id", "root", "name", "project", "source", "color"].every(key =>
    typeof run[key as keyof WorkspaceRun] === "string" && String(run[key as keyof WorkspaceRun]).length > 0) &&
    /^#[0-9a-f]{6}$/i.test(run.color) &&
    typeof run.bytes === "number" && Number.isFinite(run.bytes) &&
    typeof run.modified === "number" && Number.isFinite(run.modified) &&
    Array.isArray(run.files) && run.files.every(file => file && typeof file.name === "string" &&
      ["metrics", "spans"].includes(file.kind) && (file.stream === null || typeof file.stream === "string") &&
      Number.isSafeInteger(file.rank) && file.rank >= 0);
}

export function loadWorkspace(): Workspace {
  try {
    const saved = JSON.parse(localStorage.getItem(workspaceStorageKey) ?? "null");
    if (!saved || saved.version !== 1 || !Array.isArray(saved.runs) || !Array.isArray(saved.selected)) {
      return {runs: [], selected: []};
    }
    const runs: WorkspaceRun[] = [];
    for (const run of saved.runs) {
      if (isRun(run) && !runs.some(item => item.id === run.id || item.root === run.root) && runs.length < 6) runs.push(run);
    }
    const ids: unknown[] = saved.selected;
    const selected = [...new Set(ids.filter((id): id is string => typeof id === "string" && runs.some(run => run.id === id)))];
    return {runs, selected};
  } catch {
    return {runs: [], selected: []};
  }
}

export function saveWorkspace(runs: WorkspaceRun[], selected: string[]): boolean {
  try {
    // Persist only run descriptors, never query results, config, or credentials.
    localStorage.setItem(workspaceStorageKey, JSON.stringify({
      version: 1,
      runs: runs.map(({id, root, name, project, bytes, modified, files, color, source}) =>
        ({id, root, name, project, bytes, modified, color, source,
          files: files.map(({name, kind, stream, rank}) => ({name, kind, stream, rank}))})),
      selected,
    }));
    return true;
  } catch {
    return false;
  }
}
