import {expect, it} from "vitest";
import {applyGroupStyles, legendEntries} from "./group-appearance";
import type {WorkspaceRun} from "./metric-chart";
import type {WorkspaceGroup} from "./workspace";

const runs: WorkspaceRun[] = [
  {id: "a", name: "First", root: "/a", project: "demo", modified: 1, bytes: 1, files: [], source: "metrics.jsonl", color: "#123456", groupId: "g"},
  {id: "b", name: "Second", root: "/b", project: "demo", modified: 1, bytes: 1, files: [], source: "metrics.jsonl", color: "#abcdef", groupId: "g"},
  {id: "c", name: "Solo", root: "/c", project: "demo", modified: 1, bytes: 1, files: [], source: "metrics.jsonl", color: "#aabbcc"},
];

it("applies group color without mutating original colors or member names and restores individual styling", () => {
  const groups: WorkspaceGroup[] = [{id: "g", name: "Group", style: {color: "#ff0000", label: "Baselines"}}];
  const styled = applyGroupStyles(runs, groups);
  expect(styled.map(run => run.color)).toEqual(["#ff0000", "#ff0000", "#aabbcc"]);
  expect(styled.map(run => run.name)).toEqual(["First", "Second", "Solo"]);
  expect(runs.map(run => run.color)).toEqual(["#123456", "#abcdef", "#aabbcc"]);
  const restored = applyGroupStyles(runs, [{id: "g", name: "Group"}]);
  expect(restored.map(run => run.color)).toEqual(runs.map(run => run.color));
  expect(restored.every(run => !run.legendGroup)).toBe(true);
});

it("deduplicates styled group legends for normal and overlay/export series without merging data", () => {
  const styled = applyGroupStyles(runs, [{id: "g", name: "Group", style: {color: "#ff0000", label: "Baselines"}}]);
  const entries = legendEntries(styled.map(run => ({...run, dash: []})));
  expect(entries.map(entry => entry.name)).toEqual(["Baselines", "Solo"]);
  expect(styled).toHaveLength(3);
  const overlay = styled.flatMap(run => [0, 1].map(source => ({
    ...run, id: `${run.id}/${source}`, name: `${run.name}/${source}`, dash: [6, 3],
  })));
  expect(legendEntries(overlay).map(entry => entry.name)).toEqual(["Baselines", "Solo/0", "Solo/1"]);
  expect(legendEntries(overlay)[0].dash).toEqual([]);
  expect(overlay).toHaveLength(6);
});

it("keeps distinct groups separate even if their legend labels are equal", () => {
  const styled = applyGroupStyles([{...runs[0], groupId: "one"}, {...runs[1], groupId: "two"}],
    ["one", "two"].map(id => ({id, name: id, style: {color: "#ff0000", label: "Same label"}})));
  const entries = legendEntries(styled.map(run => ({...run, dash: []})));
  expect(entries).toHaveLength(2);
  expect(new Set(entries.map(entry => entry.id)).size).toBe(2);
});
