import {expect, it} from "vitest";
import {availableSources, selectedSources, selectionError} from "./source-aggregation";
import type {Run} from "./api";

it("selects sources by filename or stream-name glob without treating patterns as regular expressions", () => {
  const files = ["metrics.rollout-0.jsonl", "metrics.rollout-1.jsonl", "metrics.rollout-10.jsonl",
    "metrics.trainer-r0.jsonl", "metrics.loss[0].jsonl", "metrics.loss0.jsonl"];
  expect(selectedSources(files, {mode: "overlay", sources: [files[1], files[0]], pattern: ""})).toEqual(files.slice(0, 2));
  expect(selectedSources(files, {mode: "sum", sources: [], pattern: "rollout-?"})).toEqual(files.slice(0, 2));
  expect(selectedSources(files, {mode: "mean", sources: [], pattern: "metrics.trainer-*.jsonl"})).toEqual([files[3]]);
  expect(selectedSources(files, {mode: "min", sources: [], pattern: "loss[0]"})).toEqual([files[4]]);
  expect(selectionError([])).toContain("No selected sources");
  expect(selectionError(Array.from({length: 129}, (_, index) => String(index)))).toContain("128");
});

it("deduplicates source choices across runs and excludes span logs", () => {
  const run: Run = {root: "/run", id: "run", name: "Run", project: "", modified: 1, bytes: 1, files: [
    {name: "metrics.rollout-0.jsonl", kind: "metrics", stream: "rollout-0", rank: 0},
    {name: "spans.trainer-r0.jsonl", kind: "spans", stream: "trainer-r0", rank: 0},
  ]};
  expect(availableSources([run, {...run, id: "other"}])).toEqual(["metrics.rollout-0.jsonl"]);
});
