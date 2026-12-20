import {expect, it} from "vitest";
import {defaultFigure, figureAvailable, figureSources, trainSource} from "./figures";
import type {Run, LogFile} from "./api";

const file = (name: string, stream: string | null, rank = 0): LogFile => ({name, stream, rank, kind: "metrics"});
const run: Run = {id: "a", root: "/a", name: "A", project: "test", bytes: 0, modified: 0, files: [
  file("metrics.jsonl", null), file("metrics.train-r1.jsonl", "train", 1),
  file("metrics.eval-r0.jsonl", "eval"), file("metrics.trainer-r0.jsonl", "trainer"),
]};

it("uses train/trainer rank zero strictly, never unrelated or unranked logs", () => {
  expect(trainSource(run)).toBe("metrics.trainer-r0.jsonl");
  const missing = {...run, files: run.files.slice(0, 3)};
  expect(trainSource(missing)).toBeUndefined();
  expect(figureSources(missing, defaultFigure("loss").settings)).toEqual([]);
  expect(trainSource({...run, files: [file("metrics.train-r0.jsonl", "train-r0")]})).toBe("metrics.train-r0.jsonl");
  expect(trainSource({...run, files: [file("metrics.trainer-r1.jsonl", "trainer-r1")]})).toBeUndefined();
});

it("applies the same explicit source or aggregation to every experiment independently", () => {
  expect(figureSources(run, {...defaultFigure("loss").settings, source: "metrics.eval-r0.jsonl"})).toEqual(["metrics.eval-r0.jsonl"]);
  expect(figureSources({...run, files: []}, {...defaultFigure("loss").settings, source: "metrics.eval-r0.jsonl"})).toEqual([]);
  expect(figureSources(run, {...defaultFigure("loss").settings,
    aggregation: {mode: "mean", pattern: "train*", sources: []}}))
    .toEqual(["metrics.train-r1.jsonl", "metrics.trainer-r0.jsonl"]);
});

it("hides unavailable figures without deleting their definitions or hiding source-limit errors", () => {
  const figure = defaultFigure("loss");
  const missing = {...run, files: [file("metrics.eval-r0.jsonl", "eval")]};
  expect(figureAvailable(figure, [missing])).toBe(false);
  expect(figureAvailable(figure, [missing, run])).toBe(true);
  expect(figureAvailable({...figure, hidden: true}, [run])).toBe(false);
  const explicit = {...figure, settings: {...figure.settings, source: "metrics.eval-r0.jsonl"}};
  expect(figureAvailable(explicit, [{...run, files: []}])).toBe(false);
  expect(figureAvailable(explicit, [missing])).toBe(true);
  const aggregated = {...figure, settings: {...figure.settings,
    aggregation: {mode: "overlay" as const, pattern: "rollout-*", sources: []}}};
  expect(figureAvailable(aggregated, [run])).toBe(false);
  const excessive = {...run, files: Array.from({length: 129}, (_, index) =>
    file(`metrics.rollout-${index}.jsonl`, `rollout-${index}`))};
  expect(figureSources(excessive, aggregated.settings)).toEqual([]);
  expect(figureAvailable(aggregated, [excessive])).toBe(true);
});
