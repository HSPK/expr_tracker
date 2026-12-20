import {expect, it} from "vitest";
import {mergeTrajectory, trajectoryPlan} from "./group-trajectories";
import {applyGroupStyles} from "./group-appearance";
import type {History} from "./api";
import type {WorkspaceRun} from "./metric-chart";

it("joins gaps at original coordinates and lets later finite samples win overlaps", () => {
  const history = (x: number[], values: (number | null)[]): History =>
    ({x, series: [{metric: "loss", values, nonfinite: 0}], total: x.length, warnings: []});
  expect(mergeTrajectory([
    history([0, 2, 4], [1, 2, 4]),
    history([2, 4, 10, 11], [20, null, 0, -1]),
    history([2, 10], [NaN, Infinity]),
    {...history([100], [99]), series: []},
  ], "loss")).toEqual({x: [0, 2, 4, 10, 11], values: [1, 20, 4, 0, -1]});
});

it("merges only enabled groups in workspace order, independent of selection order", () => {
  const runs: WorkspaceRun[] = ["a", "b", "solo", "other"].map((id, index) => ({
    id, name: id, root: `/${id}`, project: "test", bytes: 0, modified: 0, files: [],
    source: "metrics.jsonl", color: "#123456", groupId: index < 2 ? "g" : index === 3 ? "off" : undefined,
  }));
  const styled = applyGroupStyles(runs, [{id: "g", name: "Joined", merge: true}, {id: "off", name: "Separate"}]);
  const selected = [styled[1], styled[2], styled[0], styled[3]];
  const plan = trajectoryPlan(selected);
  expect(plan.runs.map(run => run.name)).toEqual(["Joined", "solo", "other"]);
  expect(plan.lanes).toEqual([[2, 0], [1], [3]]);
  expect(trajectoryPlan(styled.slice(0, 1)).lanes).toEqual([[0]]);
});
