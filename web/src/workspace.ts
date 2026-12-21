import {useCallback, useEffect, useRef, useState} from "react";
import {get, put} from "./api";
import type {WorkspaceRun} from "./metric-chart";
import type {WorkspaceFigure} from "./figures";
import type {ChartLayout} from "./chart-layout";

export type WorkspaceLayout = Omit<ChartLayout, "pinned">;
export interface WorkspaceSummary {id: string; name: string}
export type WorkspaceChange = {action: "create" | "rename"; name: string} | {action: "switch" | "save_to"; id: string};

export interface GroupStyle {
  color: string;
  label: string;
}

export interface WorkspaceGroup {
  id: string;
  name: string;
  style?: GroupStyle;
  merge?: boolean;
}

export interface Workspace {
  revision: number;
  id?: string;
  catalogRevision?: number;
  workspaces?: WorkspaceSummary[];
  layout?: WorkspaceLayout | null;
  root: string | null;
  runs: WorkspaceRun[];
  selected: string[];
  groups: WorkspaceGroup[];
  pinned: string[] | null;
  figures: WorkspaceFigure[] | null;
}

function normalizeWorkspace(value: Workspace): Workspace {
  return {...value, groups: value.groups ?? [], pinned: value.pinned ?? null, figures: value.figures ?? null};
}

export async function loadWorkspace(signal?: AbortSignal, id?: string): Promise<Workspace> {
  return normalizeWorkspace(await get<Workspace>("/api/workspace", {workspace: id === "default" ? undefined : id}, signal));
}

export async function saveWorkspace(workspace: Workspace, signal?: AbortSignal): Promise<Workspace> {
  return normalizeWorkspace(await put<Workspace>("/api/workspace", {
    revision: workspace.revision, root: workspace.root,
    id: workspace.id, layout: workspace.layout,
    runs: workspace.runs.map(({id, root, name, project, bytes, modified, files, color, source, alias, groupId}) =>
      ({id, root, name, project, bytes, modified, color, source, alias, groupId,
        files: files.map(({name, kind, stream, rank}) => ({name, kind, stream, rank}))})),
    selected: workspace.selected,
    pinned: workspace.pinned,
    figures: workspace.figures,
    groups: workspace.groups.map(({id, name, style, merge}) => ({id, name, merge,
      style: style ? {color: style.color, label: style.label} : undefined})),
  }, signal));
}

export async function changeWorkspace(workspace: Workspace, change: WorkspaceChange, signal?: AbortSignal): Promise<Workspace> {
  if (change.action === "switch") return loadWorkspace(signal, change.id);
  const destination = change.action === "save_to" ? await loadWorkspace(signal, change.id) : undefined;
  return normalizeWorkspace(await put<Workspace>("/api/workspaces", {
    ...change, workspace: workspace.id, revision: workspace.revision, layout: workspace.layout,
    target_revision: destination?.revision,
  }, signal));
}

export function setGroupVisibility(workspace: Workspace, groupId: string, visible: boolean): Workspace {
  const members = new Set(workspace.runs.filter(run => run.groupId === groupId).map(run => run.id));
  return {...workspace, selected: visible ? [...new Set([...workspace.selected, ...members])]
    : workspace.selected.filter(id => !members.has(id))};
}

export function dissolveGroup(workspace: Workspace, groupId: string): Workspace {
  return {...workspace, groups: workspace.groups.filter(group => group.id !== groupId),
    runs: workspace.runs.map(run => run.groupId === groupId ? {...run, groupId: undefined} : run)};
}

export function useWorkspace(initialLayout?: WorkspaceLayout) {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const current = useRef<Workspace | null>(null);
  const writing = useRef(false);
  const reading = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  const selected = useRef(new URLSearchParams(location.search).get("workspace") ?? "default");

  const accept = useCallback((next: Workspace) => {
    if (!current.current || next.id !== current.current.id || next.revision > current.current.revision ||
        (next.catalogRevision ?? 0) > (current.current.catalogRevision ?? 0)) {
      const accepted = {...next, layout: next.layout ?? initialLayout};
      current.current = accepted;
      setWorkspace(accepted);
    }
  }, [initialLayout]);

  const refresh = useCallback(async () => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || reading.current || writing.current) return;
    reading.current = true;
    const id = selected.current;
    try {
      const next = await loadWorkspace(signal, id);
      if (!signal.aborted && !writing.current && selected.current === id) {accept(next); setLoadError("");}
    } catch (error) {
      if (!signal.aborted) setLoadError(String(error));
    } finally {reading.current = false;}
  }, [accept]);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void refresh();
    const visible = () => {if (!document.hidden) void refresh();};
    const timer = setInterval(visible, 3000);
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refresh]);

  const write = useCallback(async (operation: (previous: Workspace, signal: AbortSignal) => Promise<Workspace>,
    optimistic?: (previous: Workspace) => Workspace): Promise<boolean> => {
    const signal = lifetime.current?.signal;
    if (!current.current || !signal || signal.aborted || writing.current) return false;
    if (workspace?.id !== current.current.id) {
      setSaveError("Workspace changed. Retry.");
      return false;
    }
    writing.current = true;
    setSaving(true);
    setSaveError("");
    try {
      const next = optimistic ? optimistic(current.current) : current.current;
      if (optimistic) setWorkspace(next);
      const saved = await operation(next, signal);
      if (signal.aborted) return false;
      if (saved.id && saved.id !== selected.current) {
        const url = new URL(location.href);
        if (saved.id === "default") url.searchParams.delete("workspace");
        else url.searchParams.set("workspace", saved.id);
        history.replaceState(history.state, "", url);
        selected.current = saved.id;
      }
      accept(saved);
      return true;
    } catch (error) {
      if (!signal.aborted) {
        setWorkspace(current.current);
        setSaveError(String(error));
      }
      return false;
    } finally {
      writing.current = false;
      if (!signal.aborted) {
        setSaving(false);
        void refresh();
      }
    }
  }, [accept, refresh, workspace?.id]);

  const update = useCallback((change: (previous: Workspace) => Workspace) =>
    write((next, signal) => saveWorkspace(next, signal), change), [write]);
  const change = useCallback((action: WorkspaceChange) =>
    write((previous, signal) => changeWorkspace(previous, action, signal)), [write]);

  return {workspace, saving, update, change, error: saveError || loadError,
    reload: () => {setSaveError(""); void refresh();}};
}
