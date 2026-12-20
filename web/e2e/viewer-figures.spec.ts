import {test, expect, type Page} from "@playwright/test";
import {mkdir, unlink, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {setupViewer, addRun, hoverChart, hoverCurve} from "./viewer-fixtures";

let directory: string;
let address: string;
let key: string;
setupViewer(fixture => {({directory, address, key} = fixture);});

async function chooseSource(page: Page, source: string) {
  const dialog = page.getByRole("dialog", {name: "Add figure", exact: true});
  await dialog.getByRole("combobox", {name: "Figure source", exact: true}).click();
  await page.getByRole("option", {name: source, exact: true}).click();
  return dialog;
}

test("strictly defaults to train rank zero and can add metrics found only in another source", async ({page}) => {
  const root = join(directory, "without-train-zero");
  await mkdir(root);
  for (const [file, value] of [["metrics.jsonl", 1], ["metrics.train-r1.jsonl", 2], ["metrics.eval-r0.jsonl", 10]] as const)
    await writeFile(join(root, file), JSON.stringify({_step: 1, _time: 100, eval_only: value}) + "\n");
  const history: string[] = [];
  page.on("request", request => {if (request.url().includes("/api/history/stream")) history.push(request.url());});
  await page.goto(address);
  await addRun(page, root);
  await expect(page.getByText("No figures", {exact: true})).toBeVisible();
  await expect(page.getByRole("status").filter({hasText: "Missing"})).toHaveCount(0);
  await expect(page.locator(".chart-card")).toHaveCount(0);
  expect(history).toEqual([]);
  await page.getByRole("button", {name: "Settings for experiment without-train-zero", exact: true}).click();
  await expect(page.getByRole("dialog").getByRole("combobox")).toHaveCount(0);
  await page.getByRole("button", {name: "Cancel", exact: true}).click();
  await page.getByRole("button", {name: "Add figure", exact: true}).click();
  const dialog = await chooseSource(page, "eval-r0");
  await dialog.getByLabel("Figure metric", {exact: true}).fill("eval_only");
  await dialog.getByRole("button", {name: "Add figure", exact: true}).click();
  await expect(dialog).toBeHidden();
  const chart = page.locator('[data-metric="eval_only"]');
  await expect(chart).toHaveAttribute("data-series-points", "1");
  await hoverCurve(page, "eval_only", 0.5);
  await expect(chart.getByRole("tooltip").locator('[data-tooltip-value="smoothed"]')).toHaveText("10");
  expect(history.every(url => new URL(url).searchParams.get("file") === "metrics.eval-r0.jsonl")).toBe(true);
});

test("refresh discovers newly created training and figure sources without using another log as training history", async ({page}) => {
  const root = join(directory, "late-training");
  await mkdir(root);
  await writeFile(join(root, "metrics.eval-r0.jsonl"), '{"_step":0,"loss":99}\n');
  const history: string[] = [];
  page.on("request", request => {if (request.url().includes("/api/history/stream")) history.push(request.url());});
  await page.goto(address);
  await addRun(page, root);
  await expect(page.getByText("No figures", {exact: true})).toBeVisible();
  await expect(page.getByRole("status").filter({hasText: "Missing"})).toHaveCount(0);
  await expect(page.locator(".chart-card")).toHaveCount(0);
  expect(history).toEqual([]);
  await writeFile(join(root, "metrics.train-r0.jsonl"), '{"_step":0,"loss":1}\n{"_step":1,"loss":2}\n');
  await page.getByRole("button", {name: "Refresh", exact: true}).click();
  const chart = page.locator('[data-figure-id="loss"]');
  await expect(chart).toHaveAttribute("data-series-points", "2");
  expect(history.every(url => new URL(url).searchParams.get("file") === "metrics.train-r0.jsonl")).toBe(true);
  await writeFile(join(root, "metrics.rollout-0.jsonl"), '{"_step":0,"rollout_only":7}\n');
  await page.getByRole("button", {name: "Refresh", exact: true}).click();
  await page.getByRole("button", {name: "Add figure", exact: true}).click();
  const dialog = await chooseSource(page, "rollout-0");
  await dialog.getByLabel("Figure metric", {exact: true}).fill("rollout_only");
  await dialog.getByRole("button", {name: "Add figure", exact: true}).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('[data-metric="rollout_only"]')).toHaveAttribute("data-series-points", "1");
});

test("silently hides missing runs, retains healthy figures and restores saved figures when logs return", async ({page}) => {
  const root = join(directory, "temporarily-missing");
  const log = join(root, "metrics.train-r0.jsonl");
  const data = '{"_step":0,"gone_metric":1}\n{"_step":1,"gone_metric":2}\n';
  await mkdir(root);
  await writeFile(log, data);
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await addRun(page, root);
  const gone = page.locator('[data-figure-id="gone_metric"]');
  await expect(gone).toHaveAttribute("data-series-points", "0,2");
  await gone.getByRole("button", {name: "Pin gone_metric", exact: true}).click();
  await expect(gone).toHaveCount(2);
  await unlink(log);
  await page.getByRole("button", {name: "Refresh", exact: true}).click();
  await expect(gone).toHaveCount(0);
  await expect(page.locator('[data-figure-id="loss"]')).toHaveAttribute("data-series-points", "2,0");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("button", {name: "Add figure", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Add figure", exact: true});
  await expect(dialog.getByRole("status")).toHaveCount(0);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.locator('datalist option[value="loss"]')).toHaveCount(1);
  await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
  await writeFile(log, data);
  await page.getByRole("button", {name: "Refresh", exact: true}).click();
  await expect(gone).toHaveCount(2);
  await expect(gone.first()).toHaveAttribute("data-series-points", "0,2");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.route("**/api/run?*", route => new URL(route.request().url()).searchParams.get("root") === root
    ? route.fulfill({status: 503, json: {error: "Metadata read failed"}}) : route.continue());
  await page.getByRole("button", {name: "Refresh", exact: true}).click();
  await expect(page.locator("#error")).toContainText("Metadata read failed");
});

test("silently skips missing figure sources and restores hidden figures and pins when matching experiments return", async ({page}) => {
  await page.setViewportSize({width: 1600, height: 1100});
  await page.goto(address);
  for (const [name, sources] of [
    ["quiet-full", ["train-r0", "eval-r0", "rollout-0", "rollout-1"]],
    ["quiet-training", ["train-r0"]],
    ["quiet-partial", ["train-r0", "rollout-0"]],
  ] as const) {
    const root = join(directory, name);
    await mkdir(root);
    for (const source of sources) await writeFile(join(root, `metrics.${source}.jsonl`),
      '{"_step":0,"loss":1}\n{"_step":1,"loss":2}\n');
    await addRun(page, root);
  }
  await expect(page.locator('[data-figure-id="loss"]')).toHaveAttribute("data-series-points", "2,2,2");
  await expect(page.getByRole("button", {name: "Add figure", exact: true})).toBeEnabled();
  const workspace = await (await page.request.get(`${address}/api/workspace`)).json();
  const settings = workspace.figures.find((figure: {id: string}) => figure.id === "loss").settings;
  const ids = ["figure:quiet-eval", "figure:quiet-mean", "figure:quiet-overlay"];
  const figures = [
    {id: ids[0], metric: "loss", automatic: false, settings: {...settings, source: "metrics.eval-r0.jsonl"}},
    ...["mean", "overlay"].map((mode, index) => ({id: ids[index + 1], metric: "loss", automatic: false,
      settings: {...settings, aggregation: {mode, pattern: "rollout-*", sources: []}}})),
  ];
  expect((await page.request.put(`${address}/api/workspace`,
    {data: {...workspace, figures: [...workspace.figures, ...figures], pinned: [ids[0]]}})).status()).toBe(200);
  await page.reload();
  await expect(page.locator(`[data-figure-id="${ids[0]}"]`)).toHaveCount(2);
  await expect(page.locator(`[data-figure-id="${ids[1]}"]`)).toHaveAttribute("data-series-points", "2,0,2");
  await expect(page.locator(`[data-figure-id="${ids[2]}"]`)).toHaveAttribute("data-series-points", "2,2,0,0,2,0");
  const missingMessages = page.getByRole("status").filter({hasText: /Missing|No matching sources|empty series/});
  await expect(missingMessages).toHaveCount(0);
  await page.getByRole("checkbox", {name: "quiet-full", exact: true}).uncheck();
  await expect(page.locator(`[data-figure-id="${ids[0]}"]`)).toHaveCount(0);
  await expect(page.locator(`[data-figure-id="${ids[2]}"]`)).toHaveAttribute("data-series-points", "0,2");
  await expect(missingMessages).toHaveCount(0);
  await page.getByRole("checkbox", {name: "quiet-partial", exact: true}).uncheck();
  await expect(page.locator(".chart-card")).toHaveCount(1);
  await expect(page.getByRole("region", {name: "Pinned metrics", exact: true})).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".chart-card")).toHaveCount(1);
  const saved = await (await page.request.get(`${address}/api/workspace`)).json();
  expect(saved.pinned).toEqual([ids[0]]);
  expect(saved.figures.filter((figure: {id: string}) => ids.includes(figure.id))).toHaveLength(3);
  await page.getByRole("checkbox", {name: "quiet-full", exact: true}).check();
  await expect(page.locator(`[data-figure-id="${ids[0]}"]`)).toHaveCount(2);
  for (const id of ids.slice(1)) await expect(page.locator(`[data-figure-id="${id}"]`)).toBeVisible();
  await expect(missingMessages).toHaveCount(0);
});

test("shares independent same-metric figures, per-figure sources, aggregation, axes, pins and deletion", async ({page, browser}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({width: 1600, height: 1100});
  await page.goto(address);
  for (const factor of [1, 2]) {
    const root = join(directory, `figures-${factor}`);
    await mkdir(root);
    for (const [source, values] of [["train-r0", [1, 3]], ["eval-r0", [10, 30]],
      ["rollout-0", [2, 6]], ["rollout-1", [4, 8]]] as const)
      await writeFile(join(root, `metrics.${source}.jsonl`), values.map((value, index) =>
        JSON.stringify({_step: index, _time: factor * 1000 + index * 60, loss: value * factor})).join("\n") + "\n");
    await addRun(page, root);
  }
  const automatic = page.locator('[data-figure-id="loss"]');
  await expect(automatic).toHaveAttribute("data-series-points", "2,2");
  await expect((await hoverChart(automatic, 0.95)).locator('[data-tooltip-value="smoothed"]')).toHaveText(["3", "6"]);
  await page.getByRole("button", {name: "Add figure", exact: true}).click();
  let dialog = await chooseSource(page, "eval-r0");
  await dialog.getByLabel("Figure metric", {exact: true}).fill("loss");
  await dialog.getByRole("combobox", {name: "X axis", exact: true}).click();
  await page.getByRole("option", {name: "Wall time", exact: true}).click();
  await dialog.getByRole("button", {name: "Add figure", exact: true}).click();
  await expect(dialog).toBeHidden();
  const addedChart = page.locator('.chart-card[data-metric="loss"]:not([data-figure-id="loss"])');
  await expect(addedChart).toHaveAttribute("data-series-points", "2,2");
  const evalId = (await addedChart.getAttribute("data-figure-id"))!;
  const evalChart = page.locator(`[data-figure-id="${evalId}"]`);
  await page.getByRole("button", {name: "Add figure", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Add figure", exact: true});
  await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await page.getByRole("option", {name: "Mean", exact: true}).click();
  await dialog.getByLabel("Source pattern", {exact: true}).fill("rollout-*");
  await dialog.getByLabel("Figure metric", {exact: true}).fill("loss");
  await dialog.getByRole("combobox", {name: "X axis", exact: true}).click();
  await page.getByRole("option", {name: "Relative time", exact: true}).click();
  await dialog.getByLabel("EMA weight", {exact: true}).fill("0.5");
  await dialog.getByRole("button", {name: "Add figure", exact: true}).click();
  await expect(dialog).toBeHidden();
  const meanChart = page.locator(`.chart-card[data-metric="loss"]:not([data-figure-id="loss"]):not([data-figure-id="${evalId}"])`);
  await expect(meanChart).toHaveAttribute("data-series-points", "2,2");
  const meanId = (await meanChart.getAttribute("data-figure-id"))!;
  const tooltip = await hoverChart(meanChart, 0.95);
  await expect(tooltip.locator('[data-tooltip-value="smoothed"]')).toHaveText(["5", "10"]);
  await expect(tooltip.locator('[data-tooltip-value="raw"]')).toHaveText(["7", "14"]);
  await expect(automatic).toHaveAttribute("data-smoothing", "0");
  await evalChart.getByRole("button", {name: "Pin loss", exact: true}).click();
  await expect(page.locator(`[data-figure-id="${evalId}"]`)).toHaveCount(2);
  await expect(page.locator(`[data-figure-id="${meanId}"]`)).toHaveCount(1);
  const remote = await browser.newContext();
  try {
    expect((await remote.request.post(`${address}/api/login`, {data: {key}})).status()).toBe(204);
    const other = await remote.newPage();
    await other.goto(address);
    await expect(other.locator(`[data-figure-id="${evalId}"]`)).toHaveCount(2);
    await expect(other.locator(`[data-figure-id="${meanId}"]`)).toHaveAttribute("data-smoothing", "0.5");
    await other.locator(`[data-figure-id="${meanId}"]`).getByRole("button", {name: "Settings for loss", exact: true}).click();
    const editor = other.getByRole("dialog", {name: "Edit chart", exact: true});
    await editor.getByLabel("EMA weight", {exact: true}).fill("0");
    await editor.getByRole("button", {name: "Save changes", exact: true}).click();
    await page.bringToFront();
    await expect(meanChart).toHaveAttribute("data-smoothing", "0");
    await evalChart.first().click({button: "right"});
    await page.getByRole("menuitem", {name: "Remove figure", exact: true}).click();
    await expect(page.locator(`[data-figure-id="${evalId}"]`)).toHaveCount(0);
    await other.bringToFront();
    await expect(other.locator(`[data-figure-id="${evalId}"]`)).toHaveCount(0);
    await expect(other.locator('[data-figure-id="loss"]')).toHaveCount(1);
    await page.reload();
    await expect(page.locator(`[data-figure-id="${meanId}"]`)).toHaveCount(1);
    await expect(page.locator(`[data-figure-id="${evalId}"]`)).toHaveCount(0);
  } finally {await remote.close();}
});

test("failed figure creation keeps its draft and shared figures do not depend on browser settings storage", async ({page}) => {
  await page.addInitScript(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === "et-chart-settings-v1") throw new Error("blocked");
      original.call(this, key, value);
    };
  });
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await page.getByRole("button", {name: "Add figure", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Add figure", exact: true});
  await dialog.getByLabel("Figure metric", {exact: true}).fill("loss");
  await dialog.getByLabel("EMA weight", {exact: true}).fill("0.5");
  await page.route("**/api/workspace", route => route.request().method() === "PUT"
    ? route.fulfill({status: 500, json: {error: "Figure save failed"}}) : route.continue());
  await dialog.getByRole("button", {name: "Add figure", exact: true}).click();
  await expect(dialog.getByRole("alert")).toContainText("Unable to save figure");
  await expect(page.locator('[data-metric="loss"]')).toHaveCount(1);
  await expect(dialog.getByLabel("Figure metric", {exact: true})).toHaveValue("loss");
  await page.unroute("**/api/workspace");
  await dialog.getByRole("button", {name: "Add figure", exact: true}).click();
  await expect(dialog).toBeHidden();
  await page.reload();
  await expect(page.locator('[data-metric="loss"]')).toHaveCount(2);
  await expect(page.locator('[data-metric="loss"][data-smoothing="0.5"]')).toHaveCount(1);
  const automatic = page.locator('[data-figure-id="loss"]');
  await automatic.click({button: "right"});
  await page.getByRole("menuitem", {name: "Remove figure", exact: true}).click();
  await page.reload();
  await expect(page.locator('[data-figure-id="loss"]')).toHaveCount(0);
  await expect(page.locator('[data-metric="loss"]')).toHaveCount(1);
});

test("retries legacy figure migration and keeps shared settings ahead of other browsers' local preferences", async ({page, browser}) => {
  let legacy = true;
  let failMigration = true;
  await page.addInitScript(() => localStorage.setItem("et-chart-settings-v1", JSON.stringify({
    version: 1, metrics: {loss: {smoothing: 0.5, scale: "linear", min: null, max: null, points: "show", height: 260}},
  })));
  await page.route("**/api/workspace", async route => {
    if (route.request().method() === "PUT" && route.request().postDataJSON().figures?.length) {
      if (failMigration) return route.fulfill({status: 500, json: {error: "Figure migration failed"}});
      legacy = false;
    }
    if (!legacy) return route.continue();
    const response = await route.fetch();
    await route.fulfill({response, json: {...await response.json(), figures: undefined}});
  });
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await expect(page.getByRole("alert").filter({hasText: "Figure migration failed"})).toBeVisible();
  expect((await (await page.request.get(`${address}/api/workspace`)).json()).figures).toEqual([]);
  failMigration = false;
  await page.getByRole("button", {name: "Retry workspace sync", exact: true}).click();
  await expect.poll(async () => (await (await page.request.get(`${address}/api/workspace`)).json())
    .figures?.find((figure: {id: string}) => figure.id === "loss")?.settings.smoothing).toBe(0.5);
  const automatic = page.locator('[data-figure-id="loss"]');
  await expect(automatic).toHaveAttribute("data-smoothing", "0.5");
  const remote = await browser.newContext();
  try {
    expect((await remote.request.post(`${address}/api/login`, {data: {key}})).status()).toBe(204);
    await remote.addInitScript(() => localStorage.setItem("et-chart-settings-v1", JSON.stringify({
      version: 1, metrics: {loss: {smoothing: 0.9, scale: "linear", min: null, max: null, points: "hide", height: 320}},
    })));
    const other = await remote.newPage();
    await other.goto(address);
    await expect(other.locator('[data-figure-id="loss"]')).toHaveAttribute("data-smoothing", "0.5");
    await page.bringToFront();
    await automatic.click({button: "right"});
    await page.getByRole("menuitem", {name: "Remove figure", exact: true}).click();
    await other.bringToFront();
    await expect(other.locator('[data-figure-id="loss"]')).toHaveCount(0);
    await other.reload();
    await expect(other.getByText("No figures", {exact: true})).toBeVisible();
    await expect(other.locator('[data-figure-id="loss"]')).toHaveCount(0);
  } finally {await remote.close();}
});
