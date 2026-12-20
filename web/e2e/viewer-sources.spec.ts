import {test, expect, type Locator} from "@playwright/test";
import {mkdir, readFile, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {setupViewer, addRun, hoverCurve, hoverChart, inspectRun, setFigureAxis} from "./viewer-fixtures";

let directory: string;
let address: string;
const {addAggregationRuns} = setupViewer(fixture => { ({directory, address} = fixture); });

test("adds and compares more than six runs with distinct colors and restores them", async ({page, context}) => {
  await page.goto(address);
  for (let i = 0; i < 7; i++) {
    const root = join(directory, `unlimited-${i}`);
    await mkdir(root);
    await writeFile(join(root, "metrics.train-r0.jsonl"), '{"_step":0,"loss":1}\n');
    await addRun(page, root);
  }
  await expect(page.locator('[data-metric="loss"]')).toHaveAttribute("data-series-points", "1,1,1,1,1,1,1");
  await expect(page.getByRole("button", {name: "Add run directory", exact: true}).first()).toBeEnabled();
  const before = await (await context.request.get(`${address}/api/workspace`)).json();
  const colors = before.runs.map((run: {color: string}) => run.color);
  expect(new Set(colors).size).toBe(7);
  await page.reload();
  await expect(page.locator('[data-metric="loss"]')).toHaveAttribute("data-series-points", "1,1,1,1,1,1,1");
  const after = await (await context.request.get(`${address}/api/workspace`)).json();
  expect(after.runs.map((run: {color: string}) => run.color)).toEqual(colors);
});

test("paints single-sample experiments without hovering in Auto and Show, including comparisons and EMA", async ({page}) => {
  const single = join(directory, "single-sample");
  const comparison = join(directory, "single-sample-comparison");
  await mkdir(single);
  await mkdir(comparison);
  await writeFile(join(single, "metrics.train-r0.jsonl"), '{"_step":7,"_time":1700000007,"loss":3}\n');
  await writeFile(join(comparison, "metrics.train-r0.jsonl"), [0, 5, 10].map((step, index) =>
    JSON.stringify({_step: step, _time: 1700000000 + step, loss: [1, 2, 4][index]})).join("\n") + "\n");
  await page.goto(address);
  await addRun(page, single);
  const chart = page.locator('[data-metric="loss"]');
  const paintedPixels = () => chart.evaluate(element => {
    const canvas = element.querySelector("canvas")!;
    const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
    return [...element.querySelectorAll('[aria-label="loss legend"] > div > span:first-child')].map(marker => {
      const rgb = getComputedStyle(marker).backgroundColor.match(/\d+/g)!.slice(0, 3).map(Number);
      let count = 0;
      for (let index = 0; index < pixels.length; index += 4) {
        if (pixels[index + 3] > 64 && rgb.every((value, channel) => Math.abs(value - pixels[index + channel]) < 8)) count++;
      }
      return count;
    });
  });
  await expect(chart).toHaveAttribute("data-series-points", "1");
  await expect.poll(async () => (await paintedPixels())[0]).toBeGreaterThan(0);
  await expect(chart.getByRole("tooltip")).toBeHidden();
  for (const axis of ["Wall time", "Relative time", "Step"]) {
    await setFigureAxis(page, "loss", axis);
    await expect(chart).toHaveAttribute("data-series-points", "1");
    await expect.poll(async () => (await paintedPixels())[0]).toBeGreaterThan(0);
  }
  for (const mode of ["Show", "Hide", "Auto"]) {
    if (mode === "Hide") {
      await addRun(page, comparison);
      await expect(chart).toHaveAttribute("data-series-points", "1,3");
      await expect.poll(async () => (await paintedPixels()).every(count => count > 0)).toBe(true);
    }
    await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
    const dialog = page.getByRole("dialog", {name: "Edit chart"});
    await dialog.getByRole("combobox", {name: "Data points", exact: true}).click();
    await page.getByRole("option", {name: mode, exact: true}).click();
    if (mode === "Auto") await dialog.getByLabel("EMA weight", {exact: true}).fill("0.5");
    await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
    await expect.poll(async () => (await paintedPixels())[0] > 0).toBe(mode !== "Hide");
    if (mode !== "Show") await expect.poll(async () => (await paintedPixels())[1]).toBeGreaterThan(0);
    await expect(chart.getByRole("tooltip")).toBeHidden();
  }
});

test("hover shows and enlarges each run's nearest actual sample without interpolation", async ({page}) => {
  await page.setViewportSize({width: 1600, height: 1000});
  for (const [name, samples] of [
    ["hover-left-first", [[0, 1], [2, 3], [10, 9]]],
    ["hover-left-second", [[4, 20], [8, 40]]],
  ] as const) {
    const root = join(directory, name);
    await mkdir(root);
    await writeFile(join(root, "metrics.train-r0.jsonl"), samples.map(([step, loss]) => JSON.stringify({_step: step, loss})).join("\n") + "\n");
  }
  await page.goto(address);
  await addRun(page, join(directory, "hover-left-first"));
  await addRun(page, join(directory, "hover-left-second"));
  const chart = page.locator('[data-metric="loss"]');
  await expect(chart).toHaveAttribute("data-series-points", "3,2");
  await expect(page.getByLabel("Loading loss", {exact: true})).toHaveCount(0);
  const surface = chart.locator(".u-over");
  const box = (await surface.boundingBox())!;
  const tooltip = chart.getByRole("tooltip");
  for (const [fraction, heading, values] of [
    [0.05, "Step 0", ["1"]],
    [0.35, "Step 4", ["3", "20"]],
    [0.65, "Step 8", ["9", "40"]],
    [0.95, "Step 10", ["9"]],
  ] as const) {
    await surface.hover({position: {x: box.width * fraction, y: box.height / 2}});
    await expect(tooltip).toBeVisible();
    await expect(tooltip.locator(":scope > span")).toHaveText(heading);
    await expect(tooltip.locator(".font-mono:visible")).toHaveText([...values]);
    const tipBox = (await tooltip.boundingBox())!;
    expect(tipBox.x >= box.x + box.width || tipBox.x + tipBox.width <= box.x ||
      tipBox.y >= box.y + box.height || tipBox.y + tipBox.height <= box.y).toBe(true);
  }
  const marker = chart.locator(".u-cursor-pt").first();
  await expect(marker).toBeVisible();
  await expect(chart.locator(".u-cursor-pt").nth(1)).toBeHidden();
  expect((await marker.boundingBox())!.width).toBeGreaterThanOrEqual(9);
});

test("hover omits empty and invalid experiments, preserves zero and clears on scroll", async ({page}) => {
  for (const [name, values] of [["valid-hover", [0, 2]], ["empty-hover", [null, null]]] as const) {
    const root = join(directory, name);
    await mkdir(root);
    await writeFile(join(root, "metrics.train-r0.jsonl"), values.map((loss, step) => JSON.stringify({_step: step, loss})).join("\n") + "\n");
  }
  await page.goto(address);
  await addRun(page, join(directory, "valid-hover"));
  await addRun(page, join(directory, "empty-hover"));
  const chart = page.locator('[data-metric="loss"]');
  await expect(page.getByLabel("Loading loss", {exact: true})).toHaveCount(0);
  const tooltip = await hoverChart(chart, 0.05);
  await expect(tooltip.locator(".font-mono:visible")).toHaveText(["0"]);
  await expect(tooltip.getByText("empty-hover", {exact: true})).toBeHidden();
  await tooltip.hover();
  await page.waitForTimeout(200);
  await expect(tooltip).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("scroll")));
  await expect(tooltip).toBeHidden();
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await page.getByRole("option", {name: "Overlay", exact: true}).click();
  await dialog.getByLabel("Source pattern", {exact: true}).fill("*");
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await hoverChart(chart, 0.05);
  await expect(tooltip.locator(".font-mono:visible")).toHaveText(["0"]);
  await expect(tooltip.getByText("empty-hover", {exact: true})).toBeHidden();
  await page.setViewportSize({width: 390, height: 800});
  await hoverChart(chart, 0.05);
  const plotBox = (await chart.locator(".u-over").boundingBox())!;
  const tipBox = (await tooltip.boundingBox())!;
  expect(tipBox.y >= plotBox.y + plotBox.height || tipBox.y + tipBox.height <= plotBox.y).toBe(true);
  expect(tipBox.x).toBeGreaterThanOrEqual(0);
  expect(tipBox.x + tipBox.width).toBeLessThanOrEqual(390);
  expect(tipBox.y + tipBox.height).toBeLessThanOrEqual(800);
  await page.getByRole("checkbox", {name: "valid-hover", exact: true}).uncheck();
  await expect(tooltip).toBeHidden();
});

test("combines the same metric across wildcard sources independently per run", async ({page}) => {
  const queries: URL[] = [];
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => {const url = new URL(request.url()); if (url.pathname === "/api/history/stream") queries.push(url);});
  const chart = await addAggregationRuns(page, "aggregation-operations");
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  let dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await page.getByRole("option", {name: "Sum", exact: true}).click();
  await dialog.getByLabel("Source pattern", {exact: true}).fill("missing-*");
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(dialog.getByRole("alert")).toContainText("No matching sources.");
  await dialog.getByLabel("Source pattern", {exact: true}).fill("rollout-*");
  await expect(dialog.getByRole("checkbox", {checked: true})).toHaveCount(8);
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(chart).toHaveAttribute("data-aggregation", "sum");
  await expect(chart).toHaveAttribute("data-series-points", "3,3");
  await expect(page.getByLabel("Loading loss", {exact: true})).toHaveCount(0);
  let tooltip = await hoverChart(chart, 2 / 3);
  await expect(tooltip.locator(".font-mono")).toHaveText(["33", "66"]);
  await expect(tooltip.locator(":scope > span")).toHaveText("Step 2");
  for (const [mode, name, values] of [
    ["mean", "Mean", ["4.71429", "9.42857"]],
    ["max", "Maximum", ["8", "16"]],
    ["min", "Minimum", ["0", "0"]],
    ["sum", "Sum", ["33", "66"]],
  ] as const) {
    await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
    dialog = page.getByRole("dialog", {name: "Edit chart"});
    await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
    await page.getByRole("option", {name, exact: true}).click();
    await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
    await expect(chart).toHaveAttribute("data-aggregation", mode);
    await expect(chart).toHaveAttribute("data-series-points", "3,3");
    tooltip = await hoverChart(chart, 2 / 3);
    await expect(tooltip.locator(".font-mono")).toHaveText([...values]);
  }
  const reductions = queries.filter(url => url.searchParams.has("files"));
  expect(reductions.length).toBeGreaterThan(0);
  expect(reductions.every(url => JSON.parse(url.searchParams.get("files")!).length === 8 &&
    !url.searchParams.has("file") && JSON.parse(url.searchParams.get("metrics")!).includes("loss"))).toBe(true);
  await page.getByRole("button", {name: "Settings for experiment aggregation-operations-1", exact: true}).click();
  await expect(page.getByRole("combobox", {name: /Source for/})).toHaveCount(0);
  await page.getByRole("button", {name: "Cancel", exact: true}).click();
  expect(errors).toEqual([]);
});

test("overlays source colors and run styles, and exports and restores the chart", async ({page}) => {
  const queries: URL[] = [];
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => {const url = new URL(request.url()); if (url.pathname === "/api/history/stream") queries.push(url);});
  const chart = await addAggregationRuns(page, "aggregation-overlay");
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  let dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await page.getByRole("option", {name: "Sum", exact: true}).click();
  await dialog.getByLabel("Source pattern", {exact: true}).fill("rollout-*");
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(chart).toHaveAttribute("data-series-points", "3,3");
  await expect(page.getByLabel("Loading loss", {exact: true})).toHaveCount(0);
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await page.getByRole("option", {name: "Overlay", exact: true}).click();
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(chart).toHaveAttribute("data-series-points", "3,2,3,3,3,3,3,3,3,2,3,3,3,3,3,3");
  const legend = chart.getByLabel("loss legend", {exact: true});
  await expect(legend.locator("[title]")).toHaveCount(0);
  await expect(legend).toContainText("aggregation-overlay-1");
  await expect(legend).toContainText("aggregation-overlay-2");
  await expect(legend).toContainText("rollout-7");
  const colors = await legend.locator("[data-legend-source] > span[style]").evaluateAll(elements => elements.map(element => getComputedStyle(element).backgroundColor));
  expect(new Set(colors).size).toBe(8);
  const styles = await legend.locator("[data-legend-run] > span[style]").evaluateAll(elements => elements.map(element => getComputedStyle(element).borderTopStyle));
  expect(new Set(styles)).toEqual(new Set(["solid", "dashed"]));
  const tooltip = await hoverChart(chart, 0.95);
  await expect(tooltip.locator(".font-mono")).toHaveText(["2", "4", "3", "6", "4", "8", "5", "10",
    "6", "12", "7", "14", "8", "16", "9", "18"]);
  await legend.hover();
  await expect(tooltip).toBeHidden();
  expect(new Set(queries.filter(url => !url.searchParams.has("files")).map(url => url.searchParams.get("file"))).size).toBe(9);
  await expect(page.locator('[data-metric="decoy"]')).toHaveAttribute("data-aggregation", "single");
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByLabel("EMA weight", {exact: true}).fill("0.5");
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await hoverChart(chart, 0.95);
  await expect(tooltip.locator('[data-tooltip-value="smoothed"]').first()).toHaveText("1.25");
  await expect(tooltip.locator('[data-tooltip-value="raw"]')).toHaveText(["2", "4", "3", "6", "4", "8", "5", "10",
    "6", "12", "7", "14", "8", "16", "9", "18"]);
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Edit chart"});
  const downloadEvent = page.waitForEvent("download");
  await dialog.getByRole("button", {name: "Export PNG", exact: true}).click();
  const download = await downloadEvent;
  expect((await readFile((await download.path())!)).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
  await page.reload();
  await expect(chart).toHaveAttribute("data-aggregation", "overlay");
  await expect(chart).toHaveAttribute("data-series-points", "3,2,3,3,3,3,3,3,3,2,3,3,3,3,3,3");
  expect(errors).toEqual([]);
});

test("saves manual source selection, preserves zero and missing rows, and shares aggregation with pinned copies", async ({page}) => {
  const chart = await addAggregationRuns(page, "aggregation-manual");
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  let dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await page.getByRole("option", {name: "Sum", exact: true}).click();
  for (const source of ["rollout-0", "rollout-1"]) await dialog.getByRole("checkbox", {name: `Include source ${source}`, exact: true}).check();
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(chart).toHaveAttribute("data-series-points", "3,3");
  await expect((await hoverChart(chart, 2 / 3)).locator(".font-mono")).toHaveText(["0", "0"]);
  await expect((await hoverChart(chart, 0.95)).locator(".font-mono")).toHaveText(["5", "10"]);
  await setFigureAxis(page, "loss", "Relative time");
  await expect(chart).toHaveAttribute("data-series-points", "3,3");
  await expect((await hoverChart(chart, 2 / 3)).locator(".font-mono")).toHaveText(["0", "0"]);
  await chart.getByRole("button", {name: "Pin loss", exact: true}).click();
  const pinned = page.getByRole("region", {name: "Pinned metrics", exact: true});
  await expect(pinned.locator('[data-metric="loss"]')).toHaveAttribute("data-aggregation", "sum");
  await pinned.getByRole("button", {name: "Settings for loss", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await page.getByRole("option", {name: "Maximum", exact: true}).click();
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(page.locator('[data-metric="loss"]')).toHaveCount(2);
  await expect.poll(() => page.locator('[data-metric="loss"]').evaluateAll(elements => elements.map(element => element.getAttribute("data-aggregation"))))
    .toEqual(["max", "max"]);
  await page.reload();
  const original = page.getByRole("region", {name: "Other metrics", exact: true}).locator('[data-metric="loss"]');
  await original.scrollIntoViewIfNeeded();
  await expect(original).toHaveAttribute("data-series-points", "3,3");
  await expect((await hoverChart(original, 0.95)).locator(".font-mono")).toHaveText(["3", "6"]);
  await original.getByRole("button", {name: "Settings for loss", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Edit chart"});
  await expect(dialog.getByRole("checkbox", {name: "Include source rollout-0", exact: true})).toBeChecked();
  await expect(dialog.getByRole("checkbox", {name: "Include source rollout-1", exact: true})).toBeChecked();
  await expect(dialog.getByRole("checkbox", {name: "Include source rollout-2", exact: true})).not.toBeChecked();
  await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await page.getByRole("option", {name: "Selected source", exact: true}).click();
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(original).toHaveAttribute("data-aggregation", "single");
  await expect(original).toHaveAttribute("data-series-points", "4,4");
  await expect((await hoverChart(original, 0.95)).locator(".font-mono")).toHaveText(["999", "1,998"]);
});

test("ignores timestamp-only and unrelated-metric sources instead of diluting the mean", async ({page}) => {
  const root = join(directory, "aggregation-empty-sources");
  await mkdir(root);
  for (let rank = 0; rank < 3; rank++) await writeFile(join(root, `metrics.trainer-r${rank}.jsonl`),
    [0, 1, 2].map(step => JSON.stringify({_step: step, _time: 100 + step + rank,
      ...(rank === 0 ? {loss: (step + 1) * 2} : rank === 2 ? {decoy: 9000} : {}),
    })).join("\n") + "\n");
  await page.goto(address);
  await addRun(page, root);
  const chart = page.locator('[data-metric="loss"]');
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await page.getByRole("option", {name: "Mean", exact: true}).click();
  await dialog.getByLabel("Source pattern", {exact: true}).fill("trainer-*");
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(chart).toHaveAttribute("data-series-points", "3");
  await expect((await hoverChart(chart, 0.95)).locator(".font-mono")).toHaveText("6");
  await expect(chart.locator("..").getByRole("status")
    .filter({hasText: "selected sources have no recorded values"})).toHaveCount(0);
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await page.getByRole("option", {name: "Overlay", exact: true}).click();
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(chart).toHaveAttribute("data-series-points", "3,0,0");
  await expect((await hoverChart(chart, 0.95)).locator(".font-mono")).toHaveText(["6", "—", "—"]);
  await expect(chart.locator("..").getByRole("status")).toContainText("2 empty series");
});

test("loads 128 sources independently of metric page size and rejects a growing wildcard explicitly", async ({page}) => {
  const root = join(directory, "aggregation-limit");
  await mkdir(root);
  for (let index = 0; index < 128; index++) await writeFile(join(root, `metrics.rollout-${String(index).padStart(3, "0")}.jsonl`),
    [0, 1, 2].map(step => JSON.stringify({_step: step, loss: index})).join("\n") + "\n");
  await writeFile(join(root, "metrics.train-r0.jsonl"), '{"_step":0,"loss":0}\n');
  const querySizes: number[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === "/api/history/stream" && url.searchParams.has("files")) querySizes.push(JSON.parse(url.searchParams.get("files")!).length);
  });
  await page.setViewportSize({width: 1600, height: 1100});
  await page.goto(address);
  await addRun(page, root);
  const chart = page.locator('[data-metric="loss"]');
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await page.getByRole("option", {name: "Sum", exact: true}).click();
  await dialog.getByLabel("Source pattern", {exact: true}).fill("rollout-*");
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(chart).toHaveAttribute("data-series-points", "3");
  await hoverCurve(page, "loss");
  await expect(chart.getByRole("tooltip").locator(".font-mono")).toHaveText("8,128");
  expect(querySizes).toContain(128);
  await writeFile(join(root, "metrics.rollout-128.jsonl"), '{"_step":1,"loss":1}\n');
  await page.getByRole("button", {name: "Refresh", exact: true}).click();
  await expect(chart.locator("..").getByRole("alert")).toContainText("at most 128");
  expect(querySizes.every(size => size <= 128)).toBe(true);
  const workspace = await (await page.request.get(`${address}/api/workspace`)).json();
  workspace.figures.find((figure: {id: string}) => figure.id === "loss").settings.aggregation.mode = "overlay";
  expect((await page.request.put(`${address}/api/workspace`, {data: workspace})).status()).toBe(200);
  await page.reload();
  await expect(chart.locator("..").getByRole("alert")).toContainText("at most 128");
  await expect(chart.locator("[data-legend-source]")).toHaveCount(0);
});

async function expectSettingsFit(dialog: Locator): Promise<void> {
  await expect.poll(() => dialog.evaluate(element =>
    element.getAnimations().filter(animation => animation.playState === "running").length,
  )).toBe(0);
  await expect.poll(() => dialog.evaluate(element => ({
    x: element.scrollWidth - element.clientWidth, y: element.scrollHeight - element.clientHeight,
  }))).toEqual({x: 0, y: 0});
  expect(await dialog.locator("form, fieldset, [aria-label='Sources to combine']").evaluateAll(elements =>
    elements.filter(element => element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1).length,
  )).toBe(0);
  await expect(dialog).toBeInViewport({ratio: 1});
  await expect(dialog.getByRole("button", {name: "Cancel", exact: true})).toBeInViewport({ratio: 1});
  await expect(dialog.getByRole("button", {name: "Save changes", exact: true})).toBeInViewport({ratio: 1});
}

test("resizes chart settings without overflow and paginates long source choices", async ({page}) => {
  const root = join(directory, "settings-layout");
  const sources = Array.from({length: 18}, (_, i) => `rollout-${String(i).padStart(2, "0")}-${"long_source_name_".repeat(6)}`);
  const longMetric = `train/${"long_metric_name_".repeat(6)}`;
  await mkdir(root);
  for (const source of sources) await writeFile(join(root, `metrics.${source}.jsonl`),
    JSON.stringify({_step: 0, "train/base": 1, [longMetric]: 2}) + "\n");
  await writeFile(join(root, "metrics.train-r0.jsonl"), JSON.stringify({_step: 0, "train/base": 1, [longMetric]: 2}) + "\n");
  await page.setViewportSize({width: 1280, height: 720});
  await page.goto(address);
  await addRun(page, root);
  await page.getByRole("button", {name: "Settings for train/base", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Edit chart"});
  await expectSettingsFit(dialog);
  const singleWidth = (await dialog.boundingBox())!.width;
  for (const mode of ["Overlay", "Sum", "Mean", "Maximum", "Minimum", "Selected source"]) {
    await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
    await page.getByRole("option", {name: mode, exact: true}).click();
    await expectSettingsFit(dialog);
    const width = (await dialog.boundingBox())!.width;
    if (mode === "Selected source") expect(width).toBeCloseTo(singleWidth, 0);
    else {
      expect(width).toBeGreaterThan(singleWidth * 1.5);
      await expect(dialog.getByRole("group", {name: "Sources to combine", exact: true}).getByRole("checkbox")).toHaveCount(8);
      await expect(dialog.getByLabel("EMA weight", {exact: true})).toBeVisible();
    }
  }
  await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await page.getByRole("option", {name: "Overlay", exact: true}).click();
  await dialog.getByRole("checkbox", {name: `Include source ${sources[0]}`, exact: true}).check();
  await dialog.getByRole("button", {name: "Next source choices", exact: true}).click();
  await dialog.getByRole("button", {name: "Next source choices", exact: true}).click();
  await dialog.getByRole("checkbox", {name: `Include source ${sources[17]}`, exact: true}).check();
  await dialog.getByLabel("Filter available sources", {exact: true}).fill("rollout-17-");
  await expect(dialog.getByRole("checkbox", {name: `Include source ${sources[17]}`, exact: true})).toBeChecked();
  await expect(dialog.getByRole("group", {name: "Sources to combine", exact: true}).getByRole("checkbox")).toHaveCount(1);
  await expect(dialog.getByRole("navigation", {name: "Source choices pages"})).toHaveCount(0);
  await dialog.getByLabel("Filter available sources", {exact: true}).fill("");
  await expect(dialog.getByRole("checkbox", {name: `Include source ${sources[0]}`, exact: true})).toBeChecked();
  await dialog.getByLabel("Filter available sources", {exact: true}).fill("rollout-17-");
  await dialog.getByLabel("Source pattern", {exact: true}).fill("rollout-0*");
  await expect(dialog.getByRole("checkbox", {checked: true})).toHaveCount(8);
  await expect(dialog.getByRole("group", {name: "Sources to combine", exact: true}).getByRole("checkbox")).toHaveCount(8);
  await expectSettingsFit(dialog);
  await page.setViewportSize({width: 768, height: 768});
  await expectSettingsFit(dialog);
  const box = (await dialog.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(15);
  expect(box.x + box.width).toBeLessThanOrEqual(753);
  await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
  await page.getByRole("button", {name: `Settings for ${longMetric}`, exact: true}).click();
  await expectSettingsFit(dialog);
  await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
});

test("keeps mobile settings reachable and removes dialog and sheet backdrop blur", async ({page}) => {
  const chart = await addAggregationRuns(page, "settings-mobile", [1]);
  await page.setViewportSize({width: 390, height: 844});
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Edit chart"});
  await expectSettingsFit(dialog);
  await expect(page.locator('[data-slot="dialog-overlay"]')).toHaveCSS("backdrop-filter", "none");
  await expect(dialog).toHaveCSS("filter", "none");
  await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await expect(page.getByRole("listbox")).toHaveCSS("backdrop-filter", "none");
  await page.getByRole("option", {name: "Overlay", exact: true}).click();
  await expectSettingsFit(dialog);
  await dialog.getByRole("checkbox", {name: "Include source rollout-0", exact: true}).check();
  await dialog.getByRole("checkbox", {name: "Include source rollout-1", exact: true}).check();
  await dialog.getByRole("tab", {name: "Appearance", exact: true}).click();
  await expectSettingsFit(dialog);
  await dialog.getByLabel("EMA weight", {exact: true}).fill("0.5");
  await dialog.getByRole("tab", {name: "Sources", exact: true}).click();
  await expect(dialog.getByRole("checkbox", {name: "Include source rollout-1", exact: true})).toBeChecked();
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(chart).toHaveAttribute("data-aggregation", "overlay");
  await expect(chart).toHaveAttribute("data-smoothing", "0.5");
  await page.getByRole("button", {name: "Add run directory", exact: true}).click();
  await page.getByRole("menuitem", {name: "Add experiment", exact: true}).click();
  await expect(page.locator('[data-slot="dialog-overlay"]')).toHaveCSS("backdrop-filter", "none");
  await page.getByRole("dialog").getByRole("button", {name: "Cancel", exact: true}).click();
  await page.getByRole("button", {name: "Run and metric controls", exact: true}).click();
  await inspectRun(page, "settings-mobile-1");
  await expect(page.getByRole("dialog", {name: "settings-mobile-1", exact: true})).toBeVisible();
  await expect(page.locator('[data-slot="dialog-overlay"]')).toHaveCSS("backdrop-filter", "none");
});

test("supports section column counts and per-run relative time alignment", async ({page}) => {
  await page.setViewportSize({width: 1600, height: 1000});
  for (const [name, start] of [["elapsed-first", 1700000000], ["elapsed-second", 1800000000]] as const) {
    const root = join(directory, name);
    await mkdir(root);
    await writeFile(join(root, "metrics.train-r0.jsonl"), [0, 60, 120].map((elapsed, index) => JSON.stringify({
      _step: index, _time: start + elapsed, a: index, b: index, c: index, d: index,
    })).join("\n") + "\n");
  }
  await page.goto(address);
  await addRun(page, join(directory, "elapsed-first"));
  await addRun(page, join(directory, "elapsed-second"));
  await expect(page.getByRole("combobox", {name: "Columns for Other", exact: true})).toHaveText("4 columns");
  const cards = page.locator(".chart-card");
  await expect(cards).toHaveCount(4);
  const boxes = await cards.evaluateAll(elements => elements.map(element => {
    const {x, y, width} = element.getBoundingClientRect();
    return {x, y, width};
  }));
  expect(new Set(boxes.map(box => Math.round(box.y))).size).toBe(1);
  expect(boxes[3].x).toBeGreaterThan(boxes[0].x + boxes[0].width * 2);
  await setFigureAxis(page, "a", "Relative time");
  await expect(page.locator('[data-metric="a"]')).toHaveAttribute("data-plot-points", "3");
  await expect(page.locator('[data-metric="a"]')).toHaveAttribute("data-series-points", "3,3");
  await hoverCurve(page, "a");
  await expect(page.locator('[data-metric="a"]').getByRole("tooltip")).toContainText(/Elapsed .* min/);
  await page.getByRole("button", {name: "Expand a", exact: true}).click();
  await expect(cards).toHaveCount(1);
  expect((await cards.first().boundingBox())!.width).toBeGreaterThan(boxes[0].width * 3);
  await page.getByRole("button", {name: "Collapse a", exact: true}).click();
  await setFigureAxis(page, "a", "Wall time");
  await expect(page.locator('[data-metric="a"]')).toHaveAttribute("data-plot-points", "6");
  await page.getByRole("combobox", {name: "Columns for Other", exact: true}).click();
  await page.getByRole("option", {name: "2 columns", exact: true}).click();
  await expect(page.getByRole("combobox", {name: "Columns for Other", exact: true})).toHaveText("2 columns");
  await page.getByRole("combobox", {name: "Columns for Other", exact: true}).click();
  await page.getByRole("option", {name: "1 column", exact: true}).click();
  await expect(page.getByRole("combobox", {name: "Columns for Other", exact: true})).toHaveText("1 column");
});

test("persists independent chart settings, transforms cached data, and exports PNG", async ({page}) => {
  await page.addInitScript(() => {
    const stroke = CanvasRenderingContext2D.prototype.stroke;
    CanvasRenderingContext2D.prototype.stroke = function(path?: Path2D) {
      const alphas = new Set((this.canvas.dataset.strokeAlphas ?? "").split(",").filter(Boolean));
      alphas.add(String(this.globalAlpha));
      this.canvas.dataset.strokeAlphas = [...alphas].join(",");
      if (path) stroke.call(this, path);
      else stroke.call(this);
    };
  });
  const root = join(directory, "chart-settings-run");
  await mkdir(root);
  await writeFile(join(root, "metrics.train-r0.jsonl"), [1, 3, 5].map((loss, index) => JSON.stringify({
    _step: index, _time: index + 1, loss, reward: index / 5, log_metric: [-1, 0, 10][index],
    log_hover: [4, 8, -2][index],
  })).join("\n") + "\n");
  let historyRequests = 0;
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => {if (new URL(request.url()).pathname === "/api/history/stream") historyRequests++;});
  await page.goto(address);
  await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "false");
  await addRun(page, root);
  const loss = page.locator('[data-metric="loss"]');
  await expect(loss).toHaveAttribute("data-series-points", "3");
  await expect(page.getByLabel("Loading loss", {exact: true})).toHaveCount(0);
  await expect.poll(async () => Number(await loss.locator(".uplot").getAttribute("data-y-max"))).toBeGreaterThan(5);
  expect(Number(await loss.locator(".uplot").getAttribute("data-y-min"))).toBeLessThan(1);
  const initialRequests = historyRequests;
  await page.getByRole("button", {name: "Settings for loss", exact: true}).click();
  let dialog = page.getByRole("dialog", {name: "Edit chart"});
  await expect(dialog).toBeFocused();
  await expect(dialog.getByLabel("EMA weight", {exact: true})).not.toBeFocused();
  await dialog.getByLabel("EMA weight", {exact: true}).fill("0.5");
  await dialog.getByLabel("Y minimum", {exact: true}).fill("0");
  await dialog.getByLabel("Y maximum", {exact: true}).fill("6");
  await dialog.getByLabel("Chart height", {exact: true}).fill("320");
  await dialog.getByRole("combobox", {name: "Data points", exact: true}).click();
  await page.getByRole("option", {name: "Show", exact: true}).click();
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(dialog).not.toBeVisible();
  await expect(loss).toHaveAttribute("data-smoothing", "0.5");
  await expect(loss).toHaveAttribute("data-points", "show");
  await expect(loss.locator("canvas")).toHaveAttribute("data-stroke-alphas", /(?:^|,)0\.2(?:,|$)/);
  await expect(loss.locator("canvas")).toHaveAttribute("data-stroke-alphas", /(?:^|,)1(?:,|$)/);
  await hoverCurve(page, "loss");
  await expect(loss.getByRole("tooltip").locator('[data-tooltip-value="smoothed"]')).toHaveText("3.5");
  await expect(loss.getByRole("tooltip").locator('[data-tooltip-value="raw"]')).toHaveText("5");
  await expect(loss.getByRole("tooltip")).toContainText("EMA 0.5");
  await expect(loss.locator(".uplot")).toHaveAttribute("data-y-min", "0");
  await expect(loss.locator(".uplot")).toHaveAttribute("data-y-max", "6");
  expect((await loss.locator(".uplot").boundingBox())!.height).toBe(320);
  await expect(page.locator('[data-metric="reward"]')).toHaveAttribute("data-smoothing", "0");
  expect(historyRequests).toBe(initialRequests);
  await page.getByRole("button", {name: "Settings for loss", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Edit chart"});
  const downloadEvent = page.waitForEvent("download");
  await dialog.getByRole("button", {name: "Export PNG", exact: true}).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe("loss.png");
  expect((await readFile((await download.path())!)).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
  await page.reload();
  await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "false");
  await expect(loss).toHaveAttribute("data-smoothing", "0.5");
  await hoverCurve(page, "loss");
  await expect(loss.getByRole("tooltip").locator('[data-tooltip-value="smoothed"]')).toHaveText("3.5");
  await expect(loss.getByRole("tooltip").locator('[data-tooltip-value="raw"]')).toHaveText("5");
  const requestsBeforeLog = historyRequests;
  await page.getByRole("button", {name: "Settings for log_metric", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByRole("combobox", {name: "Y scale", exact: true}).click();
  await page.getByRole("option", {name: "Logarithmic", exact: true}).click();
  await dialog.getByLabel("Y minimum", {exact: true}).fill("0");
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(dialog.getByRole("alert")).toContainText("positive");
  await dialog.getByLabel("Y minimum", {exact: true}).fill("");
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  const logarithmic = page.locator('[data-metric="log_metric"]');
  await expect(logarithmic).toHaveAttribute("data-y-scale", "log");
  await expect(logarithmic).toHaveAttribute("data-series-points", "1");
  await hoverCurve(page, "log_metric");
  await expect(logarithmic.getByRole("tooltip")).toContainText("10");
  expect(Number(await logarithmic.locator(".uplot").getAttribute("data-y-min"))).toBeGreaterThan(0);
  expect(historyRequests).toBe(requestsBeforeLog);
  await page.getByRole("button", {name: "Settings for log_hover", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByLabel("EMA weight", {exact: true}).fill("0.5");
  await dialog.getByRole("combobox", {name: "Y scale", exact: true}).click();
  await page.getByRole("option", {name: "Logarithmic", exact: true}).click();
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await hoverCurve(page, "log_hover");
  const logHover = page.locator('[data-metric="log_hover"]').getByRole("tooltip");
  await expect(logHover.locator('[data-tooltip-value="smoothed"]')).toHaveText("2");
  await expect(logHover.locator('[data-tooltip-value="raw"]')).toHaveText("-2");
  await page.getByRole("button", {name: "Settings for loss", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByRole("button", {name: "Reset", exact: true}).click();
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(loss).toHaveAttribute("data-smoothing", "0");
  await hoverCurve(page, "loss");
  await expect(loss.locator("canvas")).not.toHaveAttribute("data-stroke-alphas", /(?:^|,)0\.2(?:,|$)/);
  await expect(loss.getByRole("tooltip").locator(".font-mono")).toHaveText("5");
  await expect(loss.getByRole("tooltip").locator('[data-tooltip-value="raw"]')).toHaveCount(0);
  await expect.poll(async () => Number(await loss.locator(".uplot").getAttribute("data-y-max"))).toBeGreaterThan(5);
  expect((await loss.locator(".uplot").boundingBox())!.height).toBe(220);
  await page.getByRole("button", {name: "Settings for log_metric", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByLabel("EMA weight", {exact: true}).fill("0.99");
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(logarithmic).toHaveAttribute("data-series-points", "0");
  await expect(logarithmic).toHaveAttribute("data-plot-points", "1");
  await expect(logarithmic.locator("canvas")).toHaveAttribute("data-stroke-alphas", /(?:^|,)0\.2(?:,|$)/);
  await page.getByRole("button", {name: "Settings for log_metric", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Edit chart"});
  await expect(dialog.getByRole("button", {name: "Export PNG", exact: true})).toBeEnabled();
  await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
  expect(errors).toEqual([]);
});
