import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {loadWorkspace, saveWorkspace, workspaceStorageKey} from "./workspace-storage";
import type {WorkspaceRun} from "./metric-chart";

const run: WorkspaceRun = {
  id: "first", name: "training", project: "demo", root: "/runs/training", bytes: 10, modified: 1,
  color: "#8b9eff", source: "metrics.trainer.jsonl",
  files: [{name: "metrics.trainer.jsonl", kind: "metrics", stream: "trainer", rank: 0}],
};
let values: Map<string, string>;

beforeEach(() => {
  values = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
});
afterEach(() => vi.unstubAllGlobals());

it("restores added runs, sources, colors, and selection", () => {
  expect(saveWorkspace([run], [run.id])).toBe(true);
  expect(loadWorkspace()).toEqual({runs: [run], selected: ["first"]});
  saveWorkspace([run], []);
  expect(loadWorkspace().selected).toEqual([]);
  saveWorkspace([], []);
  expect(loadWorkspace()).toEqual({runs: [], selected: []});
});

it("ignores corrupt storage and invalid or duplicate descriptors", () => {
  values.set(workspaceStorageKey, "{broken");
  expect(loadWorkspace().runs).toEqual([]);
  values.set(workspaceStorageKey, JSON.stringify({version: 1, runs: [null, {id: "bad"}, run, run], selected: ["first", "missing"]}));
  expect(loadWorkspace()).toEqual({runs: [run], selected: ["first"]});
});

it("does not save unrelated runtime or credential fields", () => {
  saveWorkspace([{...run, accessKey: "not-for-storage", config: {secret: "private"}} as WorkspaceRun], [run.id]);
  expect(values.get(workspaceStorageKey)).not.toContain("not-for-storage");
  expect(values.get(workspaceStorageKey)).not.toContain("private");
});

it("degrades gracefully when browser storage is unavailable", () => {
  vi.stubGlobal("localStorage", {getItem: () => {throw new Error("blocked");}, setItem: () => {throw new Error("quota");}});
  expect(loadWorkspace()).toEqual({runs: [], selected: []});
  expect(saveWorkspace([run], [])).toBe(false);
});
