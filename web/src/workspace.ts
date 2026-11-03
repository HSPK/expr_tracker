import {useCallback, useEffect, useRef, useState} from "react";
import {get, put} from "./api";
import type {WorkspaceRun} from "./metric-chart";

export interface Workspace {
  revision: number;
  root: string | null;
  runs: WorkspaceRun[];
  selected: string[];
}

export function loadWorkspace(signal?: AbortSignal): Promise<Workspace> {
  return get<Workspace>("/api/workspace", {}, signal);
}

export function saveWorkspace(workspace: Workspace, signal?: AbortSignal): Promise<Workspace> {
  return put<Workspace>("/api/workspace", {
    revision: workspace.revision, root: workspace.root,
    runs: workspace.runs.map(({id, root, name, project, bytes, modified, files, color, source}) =>
      ({id, root, name, project, bytes, modified, color, source,
        files: files.map(({name, kind, stream, rank}) => ({name, kind, stream, rank}))})),
    selected: workspace.selected,
  }, signal);
}

export function useWorkspace() {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const current = useRef<Workspace | null>(null);
  const writing = useRef(false);
  const reading = useRef(false);
  const lifetime = useRef<AbortController | null>(null);

  const accept = useCallback((next: Workspace) => {
    if (!current.current || next.revision > current.current.revision) {
      current.current = next;
      setWorkspace(next);
    }
  }, []);

  const refresh = useCallback(async () => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || reading.current || writing.current) return;
    reading.current = true;
    try {
      const next = await loadWorkspace(signal);
      if (!signal.aborted) {accept(next); setLoadError("");}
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

  const update = useCallback(async (change: (previous: Workspace) => Workspace): Promise<boolean> => {
    const signal = lifetime.current?.signal;
    if (!current.current || !signal || signal.aborted || writing.current) return false;
    writing.current = true;
    setSaving(true);
    setSaveError("");
    const next = change(current.current);
    setWorkspace(next);
    try {
      const saved = await saveWorkspace(next, signal);
      if (signal.aborted) return false;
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
  }, [accept, refresh]);

  return {workspace, saving, update, error: saveError || loadError,
    reload: () => {setSaveError(""); void refresh();}};
}
