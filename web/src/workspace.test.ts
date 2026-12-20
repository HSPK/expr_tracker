import {afterEach, expect, it, vi} from "vitest";
import {changeWorkspace, dissolveGroup, loadWorkspace, saveWorkspace, setGroupVisibility, type Workspace} from "./workspace";
import type {WorkspaceRun} from "./metric-chart";

const run: WorkspaceRun = {
  id: "first", name: "training", project: "demo", root: "/runs/training", bytes: 10, modified: 1,
  color: "#8b9eff", source: "metrics.trainer.jsonl",
  files: [{name: "metrics.trainer.jsonl", kind: "metrics", stream: "trainer", rank: 0}],
};
const workspace: Workspace = {revision: 4, root: run.root, runs: [run], selected: [run.id], groups: [], pinned: ["loss", "accuracy"], figures: []};
afterEach(() => vi.unstubAllGlobals());

it("loads shared runs from the authenticated API without browser storage", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(workspace)));
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("localStorage", {getItem: () => {throw new Error("blocked");}});
  const controller = new AbortController();
  expect(await loadWorkspace(controller.signal)).toEqual(workspace);
  expect(fetch).toHaveBeenCalledWith("/api/workspace", {signal: controller.signal, cache: "no-store", headers: {Accept: "application/json"}});
});

it("saves sources, colors and selection with a revision but no runtime or credential fields", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({...workspace, revision: 5})));
  vi.stubGlobal("fetch", fetch);
  const saved = await saveWorkspace({...workspace,
    runs: [{...run, accessKey: "not-for-storage", config: {secret: "private"}} as WorkspaceRun]});
  expect(saved.revision).toBe(5);
  const [path, options] = fetch.mock.calls[0];
  expect(path).toBe("/api/workspace");
  expect(options.method).toBe("PUT");
  expect(JSON.parse(options.body)).toEqual(workspace);
  expect(options.body).not.toContain("not-for-storage");
  expect(options.body).not.toContain("private");
});

it("reports concurrent modifications instead of overwriting another browser", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({error: "Workspace changed"}), {status: 409})));
  await expect(saveWorkspace(workspace)).rejects.toThrow("Workspace changed");
});

it("switches with a workspace-scoped read and guards save-to against destination changes", async () => {
  const target = {...workspace, id: "target", revision: 12};
  const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify(target))));
  vi.stubGlobal("fetch", fetch);
  expect(await changeWorkspace(workspace, {action: "switch", id: "target"})).toEqual(target);
  expect(fetch.mock.calls[0][0]).toBe("/api/workspace?workspace=target");
  fetch.mockClear();
  await changeWorkspace({...workspace, id: "default"}, {action: "save_to", id: "target"});
  expect(fetch.mock.calls[0][0]).toBe("/api/workspace?workspace=target");
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
    action: "save_to", id: "target", workspace: "default", revision: 4, target_revision: 12,
  });
});

it("persists shared chart layout but never submits catalog metadata", async () => {
  const current = {...workspace, id: "named", catalogRevision: 20, workspaces: [{id: "named", name: "Named"}],
    layout: {columns: 3, sectionRows: {train: 2}, sectionColumns: {train: 3}, sectionOrder: {train: ["loss"]}}};
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(current)));
  vi.stubGlobal("fetch", fetch);
  await saveWorkspace(current);
  const body = JSON.parse(fetch.mock.calls[0][1].body);
  expect(body.layout).toEqual(current.layout);
  expect(body.id).toBe("named");
  expect(body).not.toHaveProperty("catalogRevision");
  expect(body).not.toHaveProperty("workspaces");
});

it("does not disguise server or network failures as an empty workspace", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({error: "Read failed"}), {status: 500})));
  await expect(loadWorkspace()).rejects.toThrow("Read failed");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  await expect(saveWorkspace(workspace)).rejects.toThrow("offline");
});

it.each(["load", "save"])("normalizes legacy %s responses without shared figure definitions", async operation => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({...workspace, groups: undefined, pinned: undefined, figures: undefined}))));
  const loaded = await (operation === "load" ? loadWorkspace() : saveWorkspace(workspace));
  expect(loaded.groups).toEqual([]);
  expect(loaded.pinned).toBeNull();
  expect(loaded.figures).toBeNull();
});

it("persists aliases and group membership without changing original names", async () => {
  const grouped = {...workspace, groups: [{id: "g", name: "Baselines", merge: true, style: {color: "#123abc", label: "Baseline curves"}}],
    runs: [{...run, alias: "Alias", groupId: "g"}]};
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(grouped)));
  vi.stubGlobal("fetch", fetch);
  await saveWorkspace(grouped);
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual(grouped);
});

it("toggles all group members without changing other selections and dissolves without removing runs", () => {
  const grouped: Workspace = {...workspace, groups: [{id: "g", name: "Baselines"}],
    runs: [{...run, groupId: "g"}, {...run, id: "second", groupId: "g"}, {...run, id: "other"}],
    selected: ["first", "other"]};
  expect(setGroupVisibility(grouped, "g", false).selected).toEqual(["other"]);
  expect(setGroupVisibility(grouped, "g", true).selected).toEqual(["first", "other", "second"]);
  const dissolved = dissolveGroup(grouped, "g");
  expect(dissolved.groups).toEqual([]);
  expect(dissolved.runs).toHaveLength(3);
  expect(dissolved.runs.every(run => !run.groupId)).toBe(true);
  expect(dissolved.selected).toEqual(grouped.selected);
});
