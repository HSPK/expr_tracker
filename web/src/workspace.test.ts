import {afterEach, expect, it, vi} from "vitest";
import {dissolveGroup, loadWorkspace, saveWorkspace, setGroupVisibility, type Workspace} from "./workspace";
import type {WorkspaceRun} from "./metric-chart";

const run: WorkspaceRun = {
  id: "first", name: "training", project: "demo", root: "/runs/training", bytes: 10, modified: 1,
  color: "#8b9eff", source: "metrics.trainer.jsonl",
  files: [{name: "metrics.trainer.jsonl", kind: "metrics", stream: "trainer", rank: 0}],
};
const workspace: Workspace = {revision: 4, root: run.root, runs: [run], selected: [run.id], groups: []};
afterEach(() => vi.unstubAllGlobals());

it("loads shared runs from the authenticated API without browser storage", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(workspace)));
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("localStorage", {getItem: () => {throw new Error("blocked");}});
  const controller = new AbortController();
  expect(await loadWorkspace(controller.signal)).toEqual(workspace);
  expect(fetch).toHaveBeenCalledWith("/api/workspace", {signal: controller.signal, cache: "no-store"});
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

it("does not disguise server or network failures as an empty workspace", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({error: "Read failed"}), {status: 500})));
  await expect(loadWorkspace()).rejects.toThrow("Read failed");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  await expect(saveWorkspace(workspace)).rejects.toThrow("offline");
});

it("loads older workspaces without groups", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({...workspace, groups: undefined}))));
  expect((await loadWorkspace()).groups).toEqual([]);
});

it("persists aliases and group membership without changing original names", async () => {
  const grouped = {...workspace, groups: [{id: "g", name: "Baselines", style: {color: "#123abc", label: "Baseline curves"}}],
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
