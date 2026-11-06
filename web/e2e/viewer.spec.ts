import {test, expect, type Locator, type Page} from "@playwright/test";
import {spawn, type ChildProcess} from "node:child_process";
import {appendFile, mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {resolve, join} from "node:path";
import {createServer} from "node:net";

let process: ChildProcess;
let directory: string;
let address: string;
let alternate: string;
let key: string;

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "et-viewer-browser-"));
  const run = join(directory, "demo", "training");
  await mkdir(join(run, "metrics.jsonl.parts"), {recursive: true});
  await writeFile(join(run, "metrics.jsonl"), '{"_step":0,"_time":1,"loss":1}\n{"_step":1,"_time":2,"loss":NaN}\n');
  await writeFile(join(run, "metrics.jsonl.parts", "00000001.jsonl"), '{"_step":2,"_time":3,"loss":0.25}\n');
  await writeFile(join(run, "config.json"), '{"learning_rate":0.001}');
  await writeFile(join(run, "spans.jsonl"), '{"_step":2,"name":"forward","start":3,"dur_ms":4}\n');
  alternate = await mkdtemp(join(tmpdir(), "et-viewer-alternate-"));
  await mkdir(join(alternate, "other-run"));
  await writeFile(join(alternate, "other-run", "metrics.trainer.jsonl"), '{"_step":7,"_time":8,"accuracy":0.9,"loss":0.2}\n');
  await writeFile(join(alternate, "other-run", "metrics.eval.jsonl"), '{"_step":8,"_time":9,"accuracy":0.95,"loss":0.1}\n');
  const socket = createServer();
  const port = await new Promise<number>(resolve => socket.listen(0, "127.0.0.1", () => {
    const bound = socket.address();
    if (bound === null || typeof bound === "string") throw new Error("No reserved port");
    resolve(bound.port);
  }));
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  address = `http://127.0.0.1:${port}`;
  process = spawn(resolve("../.venv/bin/python"), [
    "-c", "from expr_tracker.cli import main; main()", "serve",
    "--root", directory, "--port", String(port),
    "--auth-file", join(directory, "viewer-auth.json"),
  ], {cwd: resolve(".."), stdio: ["ignore", "pipe", "pipe"]});
  let diagnostics = "";
  let lastError = "";
  process.stderr?.on("data", chunk => {diagnostics += chunk.toString();});
  const deadline = Date.now() + 15_000;
  while (true) {
    if (process.exitCode !== null) throw new Error(`Viewer exited: ${diagnostics}`);
    try {
      const response = await fetch(`${address}/api/runs`);
      const match = diagnostics.match(/Access key \(username et\): (\S+)/);
      if (response.status === 401 && match) {
        key = match[1];
        break;
      }
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      lastError = error.message;
    }
    if (Date.now() > deadline) throw new Error(`Viewer did not start: ${diagnostics} ${lastError}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
});

test.beforeEach(async ({context}) => {
  const response = await context.request.post(`${address}/api/login`, {data: {key}});
  expect(response.status()).toBe(204);
  const workspace = await (await context.request.get(`${address}/api/workspace`)).json();
  expect((await context.request.put(`${address}/api/workspace`, {
    data: {...workspace, root: directory, runs: [], selected: []},
  })).status()).toBe(200);
});

test.afterAll(async () => {
  if (process && process.exitCode === null) {
    process.kill("SIGTERM");
    await new Promise<void>(resolve => process.once("exit", () => resolve()));
  }
  if (directory) await rm(directory, {recursive: true, force: true});
  if (alternate) await rm(alternate, {recursive: true, force: true});
});

async function addRun(page: Page, path: string): Promise<void> {
  await page.getByRole("button", {name: "Add run directory", exact: true}).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Server directory path")).toBeEnabled();
  await dialog.getByLabel("Server directory path").fill(path);
  await dialog.getByRole("button", {name: "Go", exact: true}).click();
  await expect(dialog.getByLabel("Server directory path")).toHaveValue(path);
  await dialog.getByRole("button", {name: "Add this run", exact: true}).click();
  await expect(dialog).not.toBeVisible();
}

async function hoverCurve(page: Page, metric: string): Promise<void> {
  const chart = page.locator(`[data-metric="${metric}"]`);
  await expect(chart).not.toHaveAttribute("data-plot-points", "0");
  await expect(page.getByLabel(`Loading ${metric}`, {exact: true})).toHaveCount(0);
  const surface = chart.locator(".u-over");
  await surface.scrollIntoViewIfNeeded();
  const box = (await surface.boundingBox())!;
  await surface.hover({position: {x: box.width * 0.95, y: box.height / 2}});
  await expect(chart.getByRole("tooltip")).toBeVisible();
}

test("chart fractions persist without replacing canvases and fit narrow viewports", async ({page}) => {
  const run = join(directory, "fractional-widths");
  await mkdir(run);
  await writeFile(join(run, "metrics.jsonl"), '{"_step":0,"width/a":1,"width/b":2,"width/c":3,"width/d":4}\n{"_step":1,"width/a":2,"width/b":3,"width/c":4,"width/d":5}\n');
  await page.setViewportSize({width: 1440, height: 900});
  await page.goto(address);
  await addRun(page, run);
  const chart = page.locator('[data-metric="width/a"]'), slot = page.locator('[data-metric-slot="width/a"]');
  await expect(chart.locator("canvas")).toBeVisible();
  const canvas = await chart.locator("canvas").elementHandle();
  for (const [width, fraction] of [["quarter", .25], ["third", 1 / 3], ["half", .5], ["wide", 1]] as const) {
    await chart.getByRole("button", {name: "Settings for width/a", exact: true}).click();
    const dialog = page.getByRole("dialog", {name: "Edit chart", exact: true});
    await dialog.getByRole("combobox", {name: "Chart width", exact: true}).click();
    await expect(page.getByRole("option")).toHaveText(["1/4", "1/3", "1/2", "1/1"]);
    await page.getByRole("option", {name: {"quarter": "1/4", "third": "1/3", "half": "1/2", "wide": "1/1"}[width], exact: true}).click();
    await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
    await expect(slot).toHaveAttribute("data-chart-width", width);
    const full = await slot.evaluate(node => node.parentElement!.getBoundingClientRect().width);
    expect((await slot.boundingBox())!.width).toBeCloseTo(full * fraction - 16, 0);
    expect(await canvas!.evaluate(node => node.isConnected)).toBe(true);
  }
  await chart.getByRole("button", {name: "Settings for width/a", exact: true}).click();
  let dialog = page.getByRole("dialog", {name: "Edit chart", exact: true});
  await dialog.getByRole("combobox", {name: "Chart width", exact: true}).click();
  await page.getByRole("option", {name: "1/4", exact: true}).click();
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await page.reload();
  await expect(slot).toHaveAttribute("data-chart-width", "quarter");
  await hoverCurve(page, "width/a");
  await expect(chart.getByRole("tooltip")).toHaveCSS("box-shadow", "none");
  for (const width of [679, 390, 320]) {
    await page.setViewportSize({width, height: 844});
    const full = await slot.evaluate(node => node.parentElement!.getBoundingClientRect().width);
    expect((await slot.boundingBox())!.width).toBeCloseTo(full - 16, 0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await chart.getByRole("button", {name: "Settings for width/a", exact: true}).click();
    dialog = page.getByRole("dialog", {name: "Edit chart", exact: true});
    await expect(dialog.getByRole("button", {name: "Save changes", exact: true})).toBeInViewport({ratio: 1});
    await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
  }
});

async function reorderRun(page: Page, name: string, count: number): Promise<Locator> {
  await page.setViewportSize({width: 1600, height: 1200});
  const root = join(directory, name);
  await mkdir(root);
  await writeFile(join(root, "metrics.jsonl"), JSON.stringify({_step: 0,
    ...Object.fromEntries(Array.from({length: count}, (_, index) => [`train/m${String(index).padStart(2, "0")}`, index])),
  }) + "\n");
  await page.goto(address);
  await addRun(page, root);
  return page.getByRole("region", {name: "train metrics", exact: true});
}

async function chartOrder(section: Locator): Promise<string[]> {
  return section.locator("[data-metric-slot]").evaluateAll(elements => elements.map(element => element.getAttribute("data-metric-slot")!));
}

async function startChartDrag(page: Page, section: Locator, metric: string): Promise<void> {
  const handle = section.getByRole("button", {name: `Move ${metric}`, exact: true});
  await handle.scrollIntoViewIfNeeded();
  await expect(handle).toHaveCSS("cursor", "grab");
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 8, box.y + box.height / 2);
  await expect(section.getByRole("status").filter({hasText: /^Moving /})).toContainText(`Moving ${metric}`);
  await expect(section.locator("[data-chart-drag-preview]")).toHaveText(metric);
  await expect(section.locator("[data-drag-source]")).toHaveAttribute("data-metric-slot", metric);
}

async function dropChart(page: Page, section: Locator, target: string, after: boolean): Promise<void> {
  const box = (await section.locator(`[data-metric-slot="${target}"]`).boundingBox())!;
  await page.mouse.move(box.x + box.width * (after ? 0.7 : 0.3), box.y + 35, {steps: 4});
  await expect(section.locator(`[data-metric-slot="${target}"]`)).toHaveAttribute("data-drop-position", after ? "after" : "before");
  await page.mouse.up();
  await expect(section.getByRole("status").filter({hasText: /^Moving /})).toHaveCount(0);
  await expect(section.locator("[data-chart-drag-preview], [data-chart-insertion], [data-drag-source]")).toHaveCount(0);
}

async function addAggregationRuns(page: Page, prefix: string, factors = [1, 2]): Promise<Locator> {
  await page.setViewportSize({width: 1600, height: 1100});
  await page.goto(address);
  for (const factor of factors) {
    const root = join(directory, `${prefix}-${factor}`);
    await mkdir(root);
    for (let index = 0; index < 8; index++) {
      await writeFile(join(root, `metrics.rollout-${index}.jsonl`), [0, 1, 2, 3].map(step => JSON.stringify({
        _step: step, _time: 1700000000 + factor * 10000 + index * 2 + step * 60, decoy: 10000,
        loss: step === 1 || (step === 2 && index === 1) ? null :
          (step === 2 && index === 0 ? 0 : index + (step === 3 ? 2 : 1)) * factor,
      })).join("\n") + "\n");
    }
    await writeFile(join(root, "metrics.trainer-r0.jsonl"), [0, 1, 2, 3].map(step => JSON.stringify({
      _step: step, _time: 1700000000 + factor * 10000 + step * 60, loss: 999 * factor, decoy: 10000,
    })).join("\n") + "\n");
    await addRun(page, root);
  }
  const chart = page.locator('[data-metric="loss"]');
  await expect(chart).toHaveAttribute("data-series-points", factors.map(() => "4").join(","));
  return chart;
}

function paintedCurvePixels(element: HTMLElement | SVGElement): number {
  if (!(element instanceof HTMLCanvasElement)) throw new Error("Expected a chart canvas");
  const marker = element.closest("[data-metric]")?.querySelector(
    '[data-legend-source] > span[style], [aria-label$=" legend"] > div > span[style]');
  if (!marker) throw new Error("Chart legend has no series color");
  const rgb = getComputedStyle(marker).backgroundColor.match(/\d+/g)!.slice(0, 3).map(Number);
  const context = element.getContext("2d");
  if (!context) throw new Error("Chart canvas is unavailable");
  const pixels = context.getImageData(0, 0, element.width, element.height).data;
  let matching = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index + 3] > 100 && rgb.every((value, channel) => Math.abs(value - pixels[index + channel]) < 15)) matching++;
  }
  return matching;
}

async function hoverChart(chart: Locator, fraction: number): Promise<Locator> {
  const surface = chart.locator(".u-over");
  await surface.hover();
  await expect.poll(() => chart.locator("canvas").first().evaluate(paintedCurvePixels)).toBeGreaterThan(10);
  const box = (await surface.boundingBox())!;
  await surface.hover({position: {x: box.width * fraction, y: box.height / 2}});
  const tooltip = chart.getByRole("tooltip");
  await expect(tooltip).toBeVisible();
  return tooltip;
}

test("startup and refresh never load runs before manual selection", async ({page}) => {
  const queries: string[] = [];
  page.on("request", request => {
    if (/\/api\/(runs|run|history|records)(\?|$)/.test(request.url())) queries.push(request.url());
  });
  await page.goto(address);
  await expect(page.getByRole("button", {name: "Add run directory", exact: true})).toBeEnabled();
  await page.getByRole("button", {name: "Refresh", exact: true}).click();
  await page.waitForTimeout(3200);
  await expect(page.locator(".run")).toHaveCount(0);
  expect(queries).toEqual([]);
  const icon = page.locator('link[rel="icon"]');
  await expect(icon).toHaveAttribute("href", "/favicon.svg");
  const response = await page.request.get(`${address}/favicon.svg`);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("image/svg+xml");
  const iconPaths = await page.evaluate(svg =>
    [...new DOMParser().parseFromString(svg, "image/svg+xml").querySelectorAll("path")].map(path => path.getAttribute("d")),
    await response.text());
  expect(iconPaths).toEqual(await page.locator("header .lucide-activity path").evaluateAll(paths =>
    paths.map(path => path.getAttribute("d"))));
});

test("workspace loading failures cannot overwrite saved runs or use local storage", async ({page}) => {
  let writes = 0;
  let unavailable = true;
  await page.addInitScript(() => localStorage.setItem("et-workspace-v1", JSON.stringify({
    version: 1, runs: [{id: "stale-browser-run"}], selected: ["stale-browser-run"],
  })));
  await page.route("**/api/workspace", async route => {
    if (route.request().method() === "PUT") writes++;
    if (unavailable) await route.fulfill({status: 503, json: {error: "Workspace unavailable"}});
    else await route.continue();
  });
  await page.goto(address);
  await expect(page.getByRole("alert")).toContainText("Workspace unavailable");
  await expect(page.getByRole("button", {name: "Add run directory", exact: true})).toBeDisabled();
  expect(writes).toBe(0);
  unavailable = false;
  await page.getByRole("button", {name: "Retry workspace sync"}).click();
  await expect(page.getByRole("button", {name: "Add run directory", exact: true})).toBeEnabled();
  await expect(page.locator(".run")).toHaveCount(0);
  expect(writes).toBe(0);
});

test("failed server saves remain visible and do not change the workspace", async ({page}) => {
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await page.route("**/api/workspace", async route => {
    if (route.request().method() === "PUT") await route.fulfill({status: 500, json: {error: "Unable to persist"}});
    else await route.continue();
  });
  await page.getByRole("checkbox", {name: "training", exact: true}).click();
  await expect(page.getByRole("alert")).toContainText("Unable to persist");
  await expect(page.getByRole("checkbox", {name: "training", exact: true})).toBeChecked();
  await page.unroute("**/api/workspace");
  await page.getByRole("checkbox", {name: "training", exact: true}).uncheck();
  await expect(page.getByRole("checkbox", {name: "training", exact: true})).not.toBeChecked();
  await expect(page.getByRole("checkbox", {name: "training", exact: true})).toBeEnabled();
  await page.reload();
  await expect(page.getByRole("checkbox", {name: "training", exact: true})).not.toBeChecked();
});

test("opens manually added rotated logs, renders charts and inspects exact records", async ({page}) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(address);
  await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "false");
  await addRun(page, join(directory, "demo", "training"));
  await expect(page.locator(".chart-card")).toContainText("loss");
  await expect(page.locator(".uplot canvas").first()).toBeVisible();
  await expect(page.locator(".chart-card")).toContainText("1 non-finite observations skipped");
  await page.getByRole("button", {name: "Details for training", exact: true}).click();
  await page.getByRole("tab", {name: "Records", exact: true}).click();
  await expect(page.locator("#table")).toContainText("NaN");
  await expect(page.locator("#table")).toContainText("0.25");
  await page.getByRole("tab", {name: "Config & summary", exact: true}).click();
  await expect(page.locator("#config")).toContainText("learning_rate");
  expect(errors).toEqual([]);
});

test("syncs added directories, sources, selection and removals across browsers", async ({page, browser}) => {
  await page.goto(address);
  await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "false");
  await addRun(page, join(directory, "demo", "training"));
  await expect(page.locator(".chart-card")).toContainText("loss");
  const remote = await browser.newContext();
  expect((await remote.request.post(`${address}/api/login`, {data: {key}})).status()).toBe(204);
  const other = await remote.newPage();
  await other.goto(address);
  await expect(other.getByRole("button", {name: "Add run directory", exact: true})).toBeEnabled();
  await expect(other.locator(".run")).toHaveCount(1);
  await page.getByRole("button", {name: "Add run directory", exact: true}).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Server directory path")).toHaveValue(join(directory, "demo", "training"));
  await dialog.getByRole("button", {name: "Up", exact: true}).click();
  await expect(dialog.getByLabel("Server directory path")).toHaveValue(join(directory, "demo"));
  await dialog.getByRole("button", {name: "Add this run"}).click();
  await expect(dialog.locator("#directory-error")).toContainText("No run logs in this directory");
  await dialog.getByLabel("Server directory path").fill(join(alternate, "missing"));
  await dialog.getByRole("button", {name: "Go", exact: true}).click();
  await expect(dialog.locator("#directory-error")).toBeVisible();
  await expect(dialog.getByRole("button", {name: "Add this run"})).toBeDisabled();
  await dialog.getByLabel("Server directory path").fill(alternate);
  await dialog.getByRole("button", {name: "Go", exact: true}).click();
  await expect(dialog.getByLabel("Server directory path")).toHaveValue(alternate);
  await dialog.getByRole("button", {name: "other-run", exact: true}).click();
  await expect(dialog.getByLabel("Server directory path")).toHaveValue(join(alternate, "other-run"));
  await dialog.getByRole("button", {name: "Add this run"}).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.locator(".run")).toHaveCount(2);
  await expect(page.locator(".run [role=checkbox][data-state=checked]")).toHaveCount(2);
  await page.getByRole("button", {name: "Refresh", exact: true}).click();
  await expect(page.locator(".run [role=checkbox][data-state=checked]")).toHaveCount(2);
  await page.locator(".run").filter({hasText: "training"}).getByRole("checkbox").uncheck();
  await expect(page.locator('[data-metric="accuracy"]')).toBeVisible();
  await addRun(page, join(alternate, "other-run"));
  await expect(page.locator(".run")).toHaveCount(2);
  await expect(other.locator(".run")).toHaveCount(2);
  await expect(other.getByRole("checkbox", {name: "training", exact: true})).not.toBeChecked();
  await page.getByRole("combobox", {name: "Source for other-run"}).click();
  await page.getByRole("option", {name: "eval · rank 0", exact: true}).click();
  await expect(other.getByRole("combobox", {name: "Source for other-run"})).toHaveAttribute("title", "metrics.eval.jsonl");
  await page.reload();
  await expect(page.locator(".run")).toHaveCount(2);
  await expect(page.locator(".run [role=checkbox][data-state=checked]")).toHaveCount(1);
  await page.getByRole("button", {name: "Add run directory", exact: true}).click();
  await expect(page.getByLabel("Server directory path")).toHaveValue(join(alternate, "other-run"));
  await page.getByRole("button", {name: "Cancel", exact: true}).click();
  await other.getByRole("button", {name: "Remove training", exact: true}).click();
  await expect(page.locator(".run")).toHaveCount(1);
  expect(await page.evaluate(() => localStorage.getItem("et-workspace-v1"))).toBeNull();
  expect(await other.evaluate(() => localStorage.getItem("et-workspace-v1"))).toBeNull();
  await remote.close();
});

test("restores run selection and source on reload and persists removals", async ({page}) => {
  await page.goto(address);
  await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "false");
  await addRun(page, join(directory, "demo", "training"));
  await addRun(page, join(alternate, "other-run"));
  await page.getByRole("combobox", {name: "Source for other-run"}).click();
  await page.getByRole("option", {name: "eval · rank 0", exact: true}).click();
  await page.getByRole("checkbox", {name: "training", exact: true}).uncheck();
  await expect(page.getByRole("checkbox", {name: "training", exact: true})).toBeEnabled();
  const color = await page.getByRole("checkbox", {name: "other-run", exact: true}).getAttribute("style");
  await page.reload();
  await expect(page.locator(".run")).toHaveCount(2);
  await expect(page.getByRole("checkbox", {name: "training", exact: true})).not.toBeChecked();
  await expect(page.getByRole("checkbox", {name: "other-run", exact: true})).toBeChecked();
  await expect(page.getByRole("checkbox", {name: "other-run", exact: true})).toHaveAttribute("style", color!);
  await expect(page.getByRole("combobox", {name: "Source for other-run"})).toHaveAttribute("title", "metrics.eval.jsonl");
  await expect(page.locator('[data-metric="accuracy"]')).toHaveAttribute("data-plot-points", "1");
  await page.getByRole("button", {name: "Remove training", exact: true}).click();
  await expect(page.locator(".run")).toHaveCount(1);
  await expect(page.getByRole("checkbox", {name: "other-run", exact: true})).toBeEnabled();
  await page.reload();
  await expect(page.locator(".run")).toHaveCount(1);
  await expect(page.getByRole("checkbox", {name: "other-run", exact: true})).toBeChecked();
});

test("cancelling directory selection leaves the active root unchanged", async ({page}) => {
  await page.goto(address);
  await page.getByRole("button", {name: "Add run directory", exact: true}).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Server directory path")).toHaveValue(directory);
  await dialog.getByLabel("Server directory path").fill(alternate);
  await dialog.getByRole("button", {name: "Go", exact: true}).click();
  await expect(dialog.getByLabel("Server directory path")).toHaveValue(alternate);
  await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
  await expect(page.locator(".run")).toHaveCount(0);
  await page.getByRole("button", {name: "Add run directory", exact: true}).click();
  await expect(dialog.getByLabel("Server directory path")).toHaveValue(directory);
});

test("a failed bookmarked path remains recoverable through the picker", async ({page}) => {
  await page.goto(`${address}/?root=${encodeURIComponent(join(alternate, "missing"))}`);
  await expect(page.locator("#error")).toContainText("Cannot access server directory");
  await addRun(page, join(directory, "demo", "training"));
  await expect(page.locator(".run")).toContainText("training");
  await expect(page.locator("#error")).not.toBeVisible();
});

test("canvas panels resize horizontally without replacing charts and preserve keyboard and cancelled sizing", async ({page}) => {
  const section = await reorderRun(page, "canvas-panels", 10);
  const panel = page.getByRole("complementary", {name: "Runs panel", exact: true});
  await expect(panel.locator("header")).toContainText("Experiment tracker");
  await expect(section.locator("[data-metric-slot]")).toHaveCount(8);
  const cards = section.locator(".chart-card");
  await expect(cards.first().locator("canvas")).toBeVisible();
  const canvas = await cards.first().locator("canvas").elementHandle();
  const radius = await panel.evaluate(element => getComputedStyle(element).borderRadius);
  expect(parseFloat(radius)).toBeGreaterThanOrEqual(10);
  expect(parseFloat(radius)).toBeLessThanOrEqual(12);
  expect(await cards.first().evaluate(element => getComputedStyle(element).borderRadius)).toBe(radius);
  const slots = await section.locator("[data-metric-slot]").evaluateAll(elements => elements.map(element => {
    const box = element.getBoundingClientRect();
    return {x: box.x, y: box.y, right: box.right, bottom: box.bottom};
  }));
  expect(slots[1].x - slots[0].right).toBeGreaterThanOrEqual(16);
  expect(slots[4].y - slots[0].bottom).toBeGreaterThanOrEqual(16);
  const search = (await panel.getByLabel("Search runs", {exact: true}).boundingBox())!;
  const list = (await panel.locator("#runs").boundingBox())!;
  const footer = (await panel.locator("footer").boundingBox())!;
  expect(search.y).toBeLessThan(list.y);
  expect(list.y + list.height).toBeLessThan(footer.y);
  const add = panel.getByRole("button", {name: "Add run directory", exact: true});
  const addBounds = (await add.boundingBox())!;
  expect(addBounds.x).toBeGreaterThan(search.x + search.width);
  expect(addBounds.y + addBounds.height / 2).toBeCloseTo(search.y + search.height / 2, 0);
  await expect(add).toHaveText("");
  await expect(panel.getByRole("switch")).toHaveCount(0);
  const footerCenters = await panel.locator("footer button").evaluateAll(elements =>
    elements.map(element => {const box = element.getBoundingClientRect(); return box.y + box.height / 2;}));
  expect(Math.max(...footerCenters) - Math.min(...footerCenters)).toBeLessThanOrEqual(1);
  const before = (await panel.boundingBox())!;
  const plotWidth = (await cards.first().locator(".uplot").boundingBox())!.width;
  const handle = panel.getByRole("button", {name: "Resize Runs panel", exact: true});
  await expect(panel.getByRole("heading", {name: /^Runs/})).toHaveCount(0);
  await page.mouse.move(1200, 20);
  await expect.poll(() => handle.evaluate(element => getComputedStyle(element, "::after").opacity)).toBe("0");
  const grip = (await handle.boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await expect.poll(() => handle.evaluate(element => getComputedStyle(element, "::after").opacity)).toBe("0.7");
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 + 96, grip.y + grip.height / 2 - 160, {steps: 8});
  await expect(handle).toHaveCSS("outline-style", "none");
  await expect(handle).toHaveCSS("border-right-width", "0px");
  await expect(handle).toHaveCSS("box-shadow", "none");
  await page.mouse.up();
  await expect.poll(async () => (await panel.boundingBox())!.width).toBeCloseTo(before.width + 96, 0);
  expect((await panel.boundingBox())!.height).toBeCloseTo(before.height, 0);
  await expect.poll(async () => (await cards.first().locator(".uplot").boundingBox())!.width).toBeLessThan(plotWidth);
  expect(await canvas!.evaluate(element => element.isConnected)).toBe(true);
  await handle.press("ArrowRight");
  expect((await panel.boundingBox())!.width).toBeCloseTo(before.width + 112, 0);
  await handle.press("ArrowUp");
  expect((await panel.boundingBox())!.height).toBeCloseTo(before.height, 0);
  await handle.press("Home");
  expect((await panel.boundingBox())!.width).toBeCloseTo(before.width, 0);
  expect((await panel.boundingBox())!.height).toBeCloseTo(before.height, 0);
  const resetGrip = (await handle.boundingBox())!;
  await page.mouse.move(resetGrip.x + 8, resetGrip.y + 8);
  await page.mouse.down();
  await page.mouse.move(resetGrip.x + 88, resetGrip.y - 72, {steps: 4});
  await page.keyboard.press("Escape");
  await page.mouse.up();
  expect((await panel.boundingBox())!.width).toBeCloseTo(before.width, 0);
  expect((await panel.boundingBox())!.height).toBeCloseTo(before.height, 0);
  await handle.press("ArrowLeft");
  await handle.press("ArrowLeft");
  await handle.press("ArrowLeft");
  expect((await panel.boundingBox())!.width).toBe(248);
  await page.setViewportSize({width: 390, height: 844});
  await expect(handle).not.toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("collapses Runs into a narrow rail and restores its resized width without reloading charts", async ({page}) => {
  const section = await reorderRun(page, "runs-rail", 10);
  const panel = page.getByRole("complementary", {name: "Runs panel", exact: true});
  const handle = panel.getByRole("button", {name: "Resize Runs panel", exact: true});
  const collapse = panel.getByRole("button", {name: "Collapse Runs panel", exact: true});
  const title = (await panel.locator(".runs-panel-name").boundingBox())!;
  const toggle = (await collapse.boundingBox())!;
  expect(toggle.x).toBeGreaterThanOrEqual(title.x + title.width);
  expect(toggle.y + toggle.height / 2).toBeCloseTo(title.y + title.height / 2, 0);
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await handle.press("Shift+ArrowRight");
  await handle.press("Shift+ArrowRight");
  const before = (await panel.boundingBox())!;
  const chart = section.locator(".chart-card").first();
  await expect(chart.locator("canvas")).toBeVisible();
  await expect(page.getByLabel(/^Loading train\//)).toHaveCount(0);
  const canvas = await chart.locator("canvas").elementHandle();
  const plotWidth = (await chart.locator(".uplot").boundingBox())!.width;
  const checkboxY = (await panel.getByRole("checkbox", {name: "runs-rail", exact: true}).boundingBox())!.y;
  await page.mouse.move(1500, 1150);
  const toggleStyle = await collapse.evaluate(element => {
    const box = element.getBoundingClientRect();
    return {width: box.width, height: box.height, y: box.y, background: getComputedStyle(element).backgroundColor};
  });
  const requests: string[] = [];
  page.on("request", request => {if (/\/api\/(run|history)\?/.test(request.url()) || request.url().includes("/api/history/stream?")) requests.push(request.url());});
  await collapse.click();
  const expand = panel.getByRole("button", {name: "Expand Runs panel", exact: true});
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await page.mouse.move(1500, 1150);
  expect(await expand.evaluate(element => {
    const box = element.getBoundingClientRect();
    return {width: box.width, height: box.height, y: box.y, background: getComputedStyle(element).backgroundColor};
  })).toEqual(toggleStyle);
  expect((await panel.getByRole("checkbox", {name: "runs-rail", exact: true}).boundingBox())!.y).toBe(checkboxY);
  const rail = (await panel.boundingBox())!;
  expect(rail.width).toBeGreaterThanOrEqual(48);
  expect(rail.width).toBeLessThanOrEqual(72);
  expect(rail.height).toBe(before.height);
  await expect(panel.getByLabel("Search runs", {exact: true})).not.toBeVisible();
  await expect(panel.locator(".run")).not.toBeVisible();
  await expect(panel.getByRole("checkbox", {name: "runs-rail", exact: true})).toBeChecked();
  await expect(panel.getByRole("button", {name: "Add run directory", exact: true})).toBeVisible();
  await expect(handle).not.toBeVisible();
  await expect.poll(async () => (await chart.locator(".uplot").boundingBox())!.width).toBeGreaterThan(plotWidth);
  await expect.poll(() => section.locator(".uplot").evaluateAll(elements =>
    elements.every(element => Math.abs(element.getBoundingClientRect().width - element.parentElement!.clientWidth) <= 1))).toBe(true);
  expect(await canvas!.evaluate(element => element.isConnected)).toBe(true);
  for (const name of ["Live", "Refresh", "Sign out"]) {
    const control = panel.getByRole("button", {name, exact: true});
    await expect(control).toBeVisible();
    const box = (await control.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(rail.x);
    expect(box.x + box.width).toBeLessThanOrEqual(rail.x + rail.width);
  }
  await expect(panel.getByRole("button", {name: /Switch to .* theme/})).toBeVisible();
  await expect(panel.getByRole("button", {name: "Workspace settings", exact: true})).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expand.press("Enter");
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  expect((await panel.boundingBox())!.width).toBe(before.width);
  await expect(panel.getByLabel("Search runs", {exact: true})).toBeVisible();
  await expect(panel.getByRole("checkbox", {name: "runs-rail", exact: true})).toBeChecked();
  await expect(handle).toBeVisible();
  await expect.poll(() => section.locator(".uplot").evaluateAll(elements =>
    elements.every(element => Math.abs(element.getBoundingClientRect().width - element.parentElement!.clientWidth) <= 1))).toBe(true);
  expect(await canvas!.evaluate(element => element.isConnected)).toBe(true);
  expect(requests).toEqual([]);
  await collapse.press("Space");
  await expect(expand).toBeVisible();
  await page.setViewportSize({width: 390, height: 844});
  await expect(expand).not.toBeVisible();
  await expect(panel.getByLabel("Search runs", {exact: true})).not.toBeVisible();
  await panel.getByRole("button", {name: "Run and metric controls", exact: true}).click();
  await expect(panel.getByRole("checkbox", {name: "runs-rail", exact: true})).toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({width: 1600, height: 1200});
  await expect(expand).toBeVisible();
  expect((await panel.boundingBox())!.width).toBe(rail.width);
  await expand.click();
  expect((await panel.boundingBox())!.width).toBe(before.width);
});

test("persists independent desktop and mobile panel states and offers mobile run chips without search focus", async ({page}) => {
  await page.setViewportSize({width: 1600, height: 1000});
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await addRun(page, join(alternate, "other-run"));
  const panel = page.getByRole("complementary", {name: "Runs panel", exact: true});
  await panel.getByRole("button", {name: "Collapse Runs panel", exact: true}).click();
  await page.reload();
  const expand = panel.getByRole("button", {name: "Expand Runs panel", exact: true});
  await expect(expand).toBeVisible();
  await expect(panel.getByRole("checkbox")).toHaveCount(2);
  await expand.click();
  await page.reload();
  await expect(panel.getByRole("button", {name: "Collapse Runs panel", exact: true})).toBeVisible();
  await panel.getByLabel("Search runs", {exact: true}).fill("training");
  await panel.getByRole("button", {name: "Collapse Runs panel", exact: true}).click();
  await page.setViewportSize({width: 390, height: 844});
  for (const name of ["Search runs", "Search metrics"]) await expect(page.getByLabel(name, {exact: true})).not.toBeVisible();
  await expect(panel.getByRole("checkbox")).toHaveCount(2);
  await expect(panel.getByRole("button", {name: "Details for training", exact: true})).toHaveCount(0);
  const chip = panel.locator(".run-rail-item").filter({hasText: "other-run"});
  await chip.locator(".run-rail-name").click();
  await expect(chip.getByRole("checkbox")).not.toBeChecked();
  await chip.locator(".run-rail-name").click();
  await expect(chip.getByRole("checkbox")).toBeChecked();
  await page.keyboard.press("/");
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe("INPUT");
  expect((await panel.boundingBox())!.x).toBeGreaterThanOrEqual(16);
  expect(await page.evaluate(() => innerWidth - document.querySelector("main")!.getBoundingClientRect().right)).toBeGreaterThanOrEqual(16);
  const manage = panel.getByRole("button", {name: "Run and metric controls", exact: true});
  await manage.click();
  await expect(manage).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("checkbox")).toHaveCount(2);
  await expect(panel.getByRole("button", {name: "Details for other-run", exact: true})).toBeVisible();
  await page.reload();
  await expect(manage).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("button", {name: "Details for training", exact: true})).toBeVisible();
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe("INPUT");
  await manage.click();
  await page.reload();
  await expect(manage).toHaveAttribute("aria-expanded", "false");
  await expect(panel.getByRole("checkbox")).toHaveCount(2);
  await page.setViewportSize({width: 1600, height: 1000});
  await expect(expand).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("panel toggles remain usable and warn when panel state cannot be saved", async ({page}) => {
  await page.addInitScript(() => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === "et-runs-panel-v1") throw new DOMException("Storage unavailable", "QuotaExceededError");
      save.call(this, key, value);
    };
  });
  await page.goto(address);
  await expect(page.getByRole("status").filter({hasText: "Unable to save panel state"})).toBeVisible();
  await page.getByRole("button", {name: "Collapse Runs panel", exact: true}).click();
  await expect(page.getByRole("button", {name: "Expand Runs panel", exact: true})).toBeVisible();
  await page.getByRole("button", {name: "Expand Runs panel", exact: true}).click();
  await expect(page.getByRole("button", {name: "Collapse Runs panel", exact: true})).toBeVisible();
});

for (const colorScheme of ["light", "dark"] as const) test(`indicates each refreshing chart with a neutral border instead of a spinner without shifting layout (${colorScheme})`, async ({page}) => {
  await page.emulateMedia({colorScheme});
  await page.setViewportSize({width: 1600, height: 1000});
  const root = join(directory, `refresh-border-${colorScheme}`);
  await mkdir(root);
  await writeFile(join(root, "metrics.jsonl"), '{"_step":0,"train/loss":1,"eval/reward":0.2}\n{"_step":1,"train/loss":0.5,"eval/reward":0.4}\n');
  await page.goto(address);
  await addRun(page, root);
  await expect(page.getByLabel(/^Loading (train|eval)\//)).toHaveCount(0);
  const panel = page.getByRole("complementary", {name: "Runs panel", exact: true});
  const chart = page.locator('.chart-card[data-metric="train/loss"]');
  await expect(chart).not.toHaveAttribute("data-refreshing");
  const sections = await page.locator("#charts > section").evaluateAll(elements => elements.map(element => element.getBoundingClientRect().toJSON()));
  expect(sections).toHaveLength(2);
  expect(sections[1].top - sections[0].bottom).toBeLessThan(24);
  expect(sections[1].top - sections[0].bottom).toBeGreaterThanOrEqual(12);
  const before = await chart.boundingBox();
  const idleBorder = await chart.evaluate(element => getComputedStyle(element).borderColor);
  const borderIsNeutral = (element: Element) => {
    const context = document.createElement("canvas").getContext("2d")!;
    context.fillStyle = getComputedStyle(element).borderTopColor;
    context.fillRect(0, 0, 1, 1);
    const channels = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
    return Math.max(...channels) - Math.min(...channels) <= 1;
  };
  let release = () => {};
  const held = new Promise<void>(resolve => {release = resolve;});
  let streaming = false;
  await page.route("**/api/history/stream?**", async route => {
    streaming = true;
    await held;
    await route.continue();
  });
  try {
    const metadata = page.waitForResponse(response => response.url().includes("/api/run?") && response.ok());
    await panel.getByRole("button", {name: "Refresh", exact: true}).click();
    await metadata;
    await expect.poll(() => streaming).toBe(true);
    await expect(chart).toHaveAttribute("aria-busy", "true");
    await expect(page.locator(".chart-card[data-refreshing]")).toHaveCount(2);
    await expect(chart.locator("svg.animate-spin")).toHaveCount(0);
    expect(await chart.evaluate(element => getComputedStyle(element).animationName)).toBe("chart-refresh");
    expect(await chart.evaluate(borderIsNeutral)).toBe(true);
    expect(await chart.boundingBox()).toEqual(before);
    await page.emulateMedia({reducedMotion: "reduce"});
    expect(await chart.evaluate(element => getComputedStyle(element).animationName)).toBe("none");
    expect(await chart.evaluate(element => getComputedStyle(element).borderColor)).not.toBe(idleBorder);
    expect(await chart.evaluate(borderIsNeutral)).toBe(true);
    release();
    await expect(page.getByLabel(/^Loading (train|eval)\//)).toHaveCount(0);
    await expect(page.locator(".chart-card[data-refreshing]")).toHaveCount(0);
    await expect(chart).toHaveAttribute("aria-busy", "false");
    expect(await chart.boundingBox()).toEqual(before);
    expect(await chart.evaluate(element => getComputedStyle(element).borderColor)).toBe(idleBorder);
  } finally {
    release();
  }
});

test("collapsed rail replaces the brand with expand, adds runs, and selects every run with hover names", async ({page, context}) => {
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await addRun(page, join(alternate, "other-run"));
  const panel = page.getByRole("complementary", {name: "Runs panel", exact: true});
  const brand = (await panel.locator(".runs-panel-brand").boundingBox())!;
  await panel.getByLabel("Search runs", {exact: true}).fill("training");
  await expect(panel.getByRole("checkbox", {name: "other-run", exact: true})).toHaveCount(0);
  await panel.getByRole("button", {name: "Collapse Runs panel", exact: true}).click();
  const expand = panel.getByRole("button", {name: "Expand Runs panel", exact: true});
  const expandBounds = (await expand.boundingBox())!;
  const rail = (await panel.boundingBox())!;
  expect(expandBounds.x + expandBounds.width / 2).toBeCloseTo(rail.x + rail.width / 2, 0);
  expect(expandBounds.y).toBeCloseTo(brand.y, 0);
  await expect(panel.locator(".runs-panel-brand")).not.toBeVisible();
  await expect(panel.locator("header button:visible")).toHaveCount(1);
  await expect(panel.getByLabel("Search runs", {exact: true})).not.toBeVisible();
  const add = panel.getByRole("button", {name: "Add run directory", exact: true});
  const other = panel.getByRole("checkbox", {name: "other-run", exact: true});
  const training = panel.getByRole("checkbox", {name: "training", exact: true});
  await expect(panel.getByRole("checkbox")).toHaveCount(2);
  await expect(other).toBeChecked();
  expect((await add.boundingBox())!.y).toBeGreaterThan(expandBounds.y + expandBounds.height);
  expect((await training.boundingBox())!.y).toBeGreaterThan((await add.boundingBox())!.y + (await add.boundingBox())!.height);
  await other.hover();
  await expect(page.getByRole("tooltip")).toHaveText("other-run");
  const tooltip = (await page.locator('[data-slot="run-tooltip"]').boundingBox())!;
  expect(tooltip.x).toBeGreaterThanOrEqual(rail.x + rail.width);
  await page.mouse.move(1200, 20);
  await training.focus();
  await expect(page.getByRole("tooltip")).toHaveText("training");
  await other.uncheck();
  await expect(other).not.toBeChecked();
  const workspace = await (await context.request.get(`${address}/api/workspace`)).json();
  expect(workspace.selected).toHaveLength(1);
  await other.check();
  await expect(other).toBeChecked();
  await expand.click();
  await expect(panel.getByLabel("Search runs", {exact: true})).toHaveValue("training");
  await expect(panel.getByRole("checkbox")).toHaveCount(1);
  await panel.getByRole("button", {name: "Collapse Runs panel", exact: true}).click();
  const extra = join(directory, "rail-added");
  await mkdir(extra);
  await writeFile(join(extra, "metrics.jsonl"), '{"_step":0,"loss":0.5}\n');
  await addRun(page, extra);
  await expect(panel.getByRole("checkbox")).toHaveCount(3);
  await expect(panel.getByRole("checkbox", {name: "rail-added", exact: true})).toBeChecked();
  await expand.click();
  await expect(panel.getByLabel("Search runs", {exact: true})).toHaveValue("");
  await expect(panel.getByRole("checkbox")).toHaveCount(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("plots open axes with outward ticks, balanced label margins and unclipped X endpoints", async ({page}) => {
  await page.addInitScript(() => {
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    const clearRect = CanvasRenderingContext2D.prototype.clearRect;
    const beginPath = CanvasRenderingContext2D.prototype.beginPath;
    const moveTo = CanvasRenderingContext2D.prototype.moveTo;
    const lineTo = CanvasRenderingContext2D.prototype.lineTo;
    const stroke = CanvasRenderingContext2D.prototype.stroke;
    const paths = new WeakMap<CanvasRenderingContext2D, {x: number; y: number; lines: number[][]}>();
    CanvasRenderingContext2D.prototype.clearRect = function(x, y, width, height) {
      if (this.canvas instanceof HTMLCanvasElement) {
        this.canvas.dataset.drawnLabels = "[]";
        this.canvas.dataset.drawnStrokes = "[]";
      }
      clearRect.call(this, x, y, width, height);
    };
    CanvasRenderingContext2D.prototype.fillText = function(text, x, y, maxWidth) {
      if (this.canvas instanceof HTMLCanvasElement) {
        const width = this.measureText(text).width;
        const left = this.textAlign === "center" ? x - width / 2 : this.textAlign === "right" ? x - width : x;
        const labels = JSON.parse(this.canvas.dataset.drawnLabels ?? "[]");
        labels.push({text, left, right: left + width, y, align: this.textAlign});
        this.canvas.dataset.drawnLabels = JSON.stringify(labels);
      }
      if (maxWidth === undefined) fillText.call(this, text, x, y);
      else fillText.call(this, text, x, y, maxWidth);
    };
    CanvasRenderingContext2D.prototype.beginPath = function() {
      paths.set(this, {x: 0, y: 0, lines: []});
      beginPath.call(this);
    };
    CanvasRenderingContext2D.prototype.moveTo = function(x, y) {
      const path = paths.get(this);
      if (path) {path.x = x; path.y = y;}
      moveTo.call(this, x, y);
    };
    CanvasRenderingContext2D.prototype.lineTo = function(x, y) {
      const path = paths.get(this);
      if (path) {
        path.lines.push([path.x, path.y, x, y]);
        path.x = x; path.y = y;
      }
      lineTo.call(this, x, y);
    };
    CanvasRenderingContext2D.prototype.stroke = function(path?: Path2D) {
      const lines = paths.get(this)?.lines;
      if (this.canvas instanceof HTMLCanvasElement && !path && lines?.length) {
        const strokes = JSON.parse(this.canvas.dataset.drawnStrokes ?? "[]");
        strokes.push({color: this.strokeStyle, lines});
        this.canvas.dataset.drawnStrokes = JSON.stringify(strokes);
      }
      if (path) stroke.call(this, path);
      else stroke.call(this);
    };
  });
  const root = join(directory, "endpoint-labels");
  await mkdir(root);
  const loss = new Map([[3, 0.1], [11, 0.2], [26, 0.3], [47, 0.4]]);
  const zeroBased = new Map([[0, 0.1], [100, 1.3], [200, 2.1], [239, 2.3]]);
  await writeFile(join(root, "metrics.jsonl"), [0, 3, 11, 26, 47, 100, 200, 239].map(step =>
    JSON.stringify({_step: step, _time: 1700000000 + step * 30, "train/loss": loss.get(step),
      "train/zero_based": zeroBased.get(step)})).join("\n") + "\n");
  await page.setViewportSize({width: 1600, height: 1000});
  await page.goto(address);
  await addRun(page, root);
  const chart = page.locator('.chart-card[data-metric="train/loss"]');
  const canvas = chart.locator("canvas");
  async function expectLabels(labels: string[], target = canvas) {
    await expect.poll(() => target.evaluate((element, expected) => {
      if (!(element instanceof HTMLCanvasElement)) throw new Error("Expected a chart canvas");
      const drawn: {text: string; left: number; right: number; y: number}[] = JSON.parse(element.dataset.drawnLabels ?? "[]");
      return drawn.every(label => label.left >= 0 && label.right <= element.width) &&
        expected.every(text => drawn.some(label => label.text === text && label.y >= 0 && label.y < element.height));
    }, labels)).toBe(true);
  }
  await expectLabels(["3", "20", "47"]);
  await expectLabels(["0", "100", "239"], page.locator('.chart-card[data-metric="train/zero_based"] canvas'));
  await expect.poll(() => canvas.evaluate(element => {
    if (!(element instanceof HTMLCanvasElement)) throw new Error("Expected a chart canvas");
    const strokes: {color: string; lines: number[][]}[] = JSON.parse(element.dataset.drawnStrokes ?? "[]");
    const axes = strokes.filter(stroke => stroke.color === "#e2e6ed").flatMap(stroke => stroke.lines);
    const labels: {left: number; right: number; align: string}[] = JSON.parse(element.dataset.drawnLabels ?? "[]");
    const yLabels = labels.filter(label => label.align === "right");
    const xLabels = labels.filter(label => label.align === "center");
    const ratio = element.width / element.getBoundingClientRect().width;
    const verticalBorders = axes.filter(([x1, y1, x2, y2]) => x1 === x2 && Math.abs(y2 - y1) > 20 * ratio);
    if (verticalBorders.length !== 1 || !yLabels.length || !xLabels.length) return false;
    const [left, top, , bottom] = verticalBorders[0];
    const horizontalBorders = axes.filter(([x1, y1, x2, y2]) => y1 === bottom && y1 === y2 && Math.abs(x2 - x1) > 20 * ratio);
    if (horizontalBorders.length !== 1) return false;
    const grids = axes.filter(([x1, y1, x2, y2]) => y1 > top && y1 < bottom && y1 === y2 && Math.abs(x2 - x1) > 20 * ratio);
    const right = Math.max(horizontalBorders[0][0], horizontalBorders[0][2]);
    const outwardYTicks = axes.filter(([x1, y1, x2, y2]) => y1 === y2 && x1 === left && Math.abs(x1 - x2 - 4 * ratio) < 1);
    const outwardXTicks = axes.filter(([x1, y1, x2, y2]) => x1 === x2 && y1 === bottom && Math.abs(y2 - y1 - 4 * ratio) < 1);
    const leftMargin = Math.min(...yLabels.map(label => label.left)) / ratio;
    const rightMargin = (element.width - Math.max(...xLabels.map(label => label.right))) / ratio;
    const context = element.getContext("2d")!;
    const borderPixels = [[left, (top + bottom) / 2], [(left + right) / 2, bottom]].every(([x, y]) => {
      const pixel = context.getImageData(Math.ceil(x), Math.ceil(y), 1, 1).data;
      return pixel[3] > 200 && Math.abs(pixel[0] - 226) < 10 && Math.abs(pixel[1] - 230) < 10 && Math.abs(pixel[2] - 237) < 10;
    });
    return borderPixels && grids.length > 0 && grids.every(([, y1, , y2]) => y1 === y2) &&
      outwardYTicks.length > 1 && outwardXTicks.length > 1 && left / ratio < 55 &&
      leftMargin >= 3 && leftMargin <= 6 && Math.abs(leftMargin - rightMargin) <= 2;
  })).toBe(true);
  await page.getByRole("tab", {name: "Relative time", exact: true}).click();
  await expectLabels(["1.5 min", "23.5 min"]);
  await page.getByRole("tab", {name: "Wall time", exact: true}).click();
  const times = await page.evaluate(() => [3, 47].map(step =>
    new Intl.DateTimeFormat(undefined, {hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false})
      .format(new Date((1700000000 + step * 30) * 1000))));
  await expectLabels(times);
  await page.setViewportSize({width: 1280, height: 1000});
  const handle = page.getByRole("button", {name: "Resize Runs panel", exact: true});
  for (let index = 0; index < 4; index++) await handle.press("Shift+ArrowRight");
  await page.getByRole("combobox", {name: "Columns for train", exact: true}).click();
  await page.getByRole("option", {name: "5 columns", exact: true}).click();
  await expectLabels(times);
  expect(await canvas.evaluate((element, expected) => {
    const labels: {text: string; left: number; right: number; y: number}[] = JSON.parse(element.dataset.drawnLabels ?? "[]");
    const first = labels.find(label => label.text === expected[0])!;
    const last = labels.find(label => label.text === expected[1])!;
    return first.right <= last.left || last.right <= first.left || Math.abs(first.y - last.y) >= 12;
  }, times)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("run and chart actions appear on hover or keyboard focus and remain available on touch screens", async ({page, browser, context}) => {
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  const row = page.locator(".run").first();
  const actions = row.locator(".run-actions");
  await page.getByLabel("Search metrics", {exact: true}).focus();
  await page.mouse.move(1200, 20);
  await expect(actions).toHaveCSS("opacity", "0");
  await row.hover();
  await expect(actions).toHaveCSS("opacity", "1");
  await row.getByRole("combobox", {name: "Source for training", exact: true}).click();
  await page.mouse.move(1200, 20);
  await expect(actions).toHaveCSS("opacity", "1");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await page.getByLabel("Search metrics", {exact: true}).focus();
  await expect(actions).toHaveCSS("opacity", "0");
  await row.getByRole("button", {name: "Details for training", exact: true}).focus();
  await expect(actions).toHaveCSS("opacity", "1");
  const chart = page.locator('.chart-card[data-metric="loss"]');
  const chartActions = chart.locator(".chart-actions");
  await page.getByLabel("Search metrics", {exact: true}).focus();
  await expect(chartActions).toHaveCSS("opacity", "0");
  await chart.hover();
  await expect(chartActions).toHaveCSS("opacity", "1");
  await page.mouse.move(1200, 20);
  await expect(chartActions).toHaveCSS("opacity", "0");
  await chart.getByRole("button", {name: "Pin loss", exact: true}).focus();
  await expect(chartActions).toHaveCSS("opacity", "1");
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  await page.mouse.move(1200, 20);
  await expect(chartActions).toHaveCSS("opacity", "1");
  await page.getByRole("button", {name: "Cancel", exact: true}).click();
  const touch = await browser.newContext({hasTouch: true, viewport: {width: 390, height: 844}});
  try {
    await touch.addCookies(await context.cookies());
    const mobile = await touch.newPage();
    await mobile.goto(address);
    await mobile.getByRole("button", {name: "Run and metric controls", exact: true}).click();
    await expect(mobile.locator(".run-actions")).toHaveCSS("opacity", "1");
    await expect(mobile.locator(".chart-actions")).toHaveCSS("opacity", "1");
    await mobile.getByRole("button", {name: "Settings for loss", exact: true}).click();
    await expect(mobile.getByRole("dialog", {name: "Edit chart", exact: true})).toBeVisible();
    await mobile.getByRole("button", {name: "Cancel", exact: true}).click();
    await mobile.getByRole("button", {name: "Details for training", exact: true}).click();
    await expect(mobile.getByRole("dialog")).toBeVisible();
    expect(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await touch.close();
  }
});

test("compact search focus and dropdown menus match the panel surfaces", async ({page}) => {
  const section = await reorderRun(page, "compact-controls", 3);
  const panel = page.getByRole("complementary", {name: "Runs panel", exact: true});
  for (const name of ["Search runs", "Search metrics"]) {
    const input = page.getByLabel(name, {exact: true});
    const before = await input.boundingBox();
    await input.click();
    await expect(input).toHaveCSS("outline-style", "none");
    await expect(input).toHaveCSS("box-shadow", /1px inset/);
    expect(await input.boundingBox()).toEqual(before);
  }
  const surface = await panel.evaluate(element => getComputedStyle(element).backgroundColor);
  const triggers = [panel.getByRole("combobox").first(),
    section.getByRole("combobox", {name: "Columns for train", exact: true}),
    section.getByRole("combobox", {name: "Rows for train", exact: true})];
  await section.getByRole("button", {name: "Settings for train/m00", exact: true}).click();
  for (const name of ["Source mode", "Y scale", "Data points"]) {
    const trigger = page.getByRole("combobox", {name, exact: true});
    await trigger.click();
    await expect(page.getByRole("listbox")).toHaveCSS("background-color", surface);
    await expect(page.getByRole("listbox")).toHaveCSS("border-top-width", "1px");
    await expect(page.getByRole("listbox")).toHaveCSS("outline-style", "none");
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("listbox").locator("[data-highlighted]")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox")).toHaveCount(0);
  }
  await page.getByRole("button", {name: "Cancel", exact: true}).click();
  for (const trigger of triggers) {
    await trigger.click();
    const menu = page.getByRole("listbox");
    await expect(menu).toHaveCSS("background-color", surface);
    await expect(menu).toHaveCSS("border-top-width", "1px");
    await expect(menu).toHaveCSS("outline-style", "none");
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  }
});

test("compact layout keeps run actions and filters usable on mobile", async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.goto(address);
  await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("aside").getByRole("button", {name: "Add run directory"})).toBeVisible();
  await expect(page.getByRole("heading", {name: "No run selected"})).toBeVisible();
  const toolbarStyle = await page.getByTestId("curve-toolbar-sticky").evaluate(element => {
    const style = getComputedStyle(element);
    return {border: style.borderTopWidth, radius: style.borderRadius};
  });
  expect(toolbarStyle.border).toBe("1px");
  expect(parseFloat(toolbarStyle.radius)).toBeGreaterThanOrEqual(10);
  expect(parseFloat(toolbarStyle.radius)).toBeLessThanOrEqual(12);
  await addRun(page, join(directory, "demo", "training"));
  await expect(page.locator(".uplot canvas").first()).toBeVisible();
  expect((await page.locator(".uplot").first().boundingBox())!.height).toBe(220);
  const sectionHeading = page.getByRole("region", {name: "Other metrics"}).getByRole("button", {name: "Other", exact: true});
  expect(await sectionHeading.evaluate(element => parseFloat(getComputedStyle(element).paddingRight))).toBeGreaterThanOrEqual(12);
  await expect(page.getByLabel("From step", {exact: true})).toHaveCount(0);
  await expect(page.getByLabel("To step (exclusive)", {exact: true})).toHaveCount(0);
  await expect(page.getByRole("button", {name: "Apply", exact: true})).toHaveCount(0);
  await page.getByRole("button", {name: "Run and metric controls", exact: true}).click();
  await page.getByRole("button", {name: "Details for training", exact: true}).click();
  await page.getByRole("tab", {name: "Records", exact: true}).click();
  await expect(page.locator("#table tbody tr")).toHaveCount(3);
  await expect(page.locator("#table")).toContainText("0.25");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("compares independent sources, switches metrics, and focuses a curve", async ({page}) => {
  await page.goto(address);
  await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "false");
  await addRun(page, join(directory, "demo", "training"));
  await addRun(page, join(alternate, "other-run"));
  const loss = page.locator('[data-metric="loss"]');
  await expect(loss.getByLabel("loss legend")).toContainText("training");
  await expect(loss.getByLabel("loss legend")).toContainText("other-run");
  const controlsStarted = Date.now();
  await page.getByRole("tab", {name: "Relative time", exact: true}).click();
  await page.getByRole("combobox", {name: "Source for other-run"}).click();
  await page.getByRole("option", {name: "trainer · rank 0", exact: true}).click();
  await hoverCurve(page, "loss");
  await expect(loss.getByLabel("loss values")).toContainText("0.2");
  await page.getByRole("combobox", {name: "Source for other-run"}).click();
  await page.getByRole("option", {name: "eval · rank 0", exact: true}).click();
  await hoverCurve(page, "loss");
  await expect(loss.getByLabel("loss values")).toContainText("0.1");
  await page.getByRole("button", {name: "Expand loss", exact: true}).click();
  await expect(page.locator(".chart-card")).toHaveCount(1);
  await page.getByRole("button", {name: "Collapse loss", exact: true}).click();
  await expect(page.locator(".chart-card")).toHaveCount(2);
  await page.getByRole("combobox", {name: "Columns for Other", exact: true}).click();
  await page.getByRole("option", {name: "1 column", exact: true}).click();
  await expect(page.getByRole("combobox", {name: "Columns for Other", exact: true})).toHaveText("1 column");
  await page.getByRole("tab", {name: "Wall time", exact: true}).click();
  await expect(loss.locator("canvas").first()).toBeVisible();
  await page.getByLabel("Search metrics").fill("accuracy");
  await expect(page.locator('[data-metric-slot="loss"]')).toHaveCount(0);
  await expect(page.locator(".chart-card")).toHaveCount(1);
  await page.getByLabel("Search metrics").press("Escape");
  await expect(loss).toBeVisible();
  expect(Date.now() - controlsStarted).toBeLessThan(4000);
});

test("pages each namespace by two rows, filters instantly, and reuses completed pages", async ({page}) => {
  const metrics = [...Array.from({length: 29}, (_, i) => `train/m${String(i).padStart(2, "0")}`),
    ...Array.from({length: 18}, (_, i) => `eval/m${String(i).padStart(2, "0")}`), "loss"];
  const requests: string[][] = [];
  let metadataRequests = 0;
  await page.route("**/api/run?*", async route => {
    metadataRequests++;
    const response = await route.fetch();
    await route.fulfill({json: {...await response.json(), metrics}});
  });
  await page.route("**/api/history/stream?*", async route => {
    const requested: string[] = JSON.parse(new URL(route.request().url()).searchParams.get("metrics")!);
    requests.push(requested);
    await route.fulfill({contentType: "application/x-ndjson", body: [
      {type: "start", metrics: requested, total: 3, warnings: []},
      {type: "points", x: [0, 1, 2], ys: requested.map(() => [1, null, 0])},
      {type: "end", nonfinite: requested.map(() => 1), warnings: []},
    ].map(frame => JSON.stringify(frame)).join("\n") + "\n"});
  });
  await page.goto(address);
  await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "false");
  await addRun(page, join(directory, "demo", "training"));
  await expect(page.locator("[data-metric-slot]")).toHaveCount(17);
  await expect(page.getByRole("region", {name: "train metrics"}).locator("[data-metric-slot]")).toHaveCount(8);
  await expect(page.getByRole("region", {name: "eval metrics"}).locator("[data-metric-slot]")).toHaveCount(8);
  await expect(page.getByRole("region", {name: "Other metrics"}).locator("[data-metric-slot]")).toHaveCount(1);
  await expect(page.locator(".chart-card canvas").first()).toBeVisible();
  const retainedCanvas = await page.locator('[data-metric="eval/m00"] canvas').first().elementHandle();
  await page.getByRole("button", {name: "Next train page", exact: true}).click();
  await expect(page.getByLabel("train page", {exact: true})).toHaveText("2 / 4");
  const sticky = page.getByTestId("curve-toolbar-sticky");
  const spacing = await sticky.evaluate(element => {
    const style = getComputedStyle(element);
    return {top: parseFloat(style.paddingTop), bottom: parseFloat(style.paddingBottom), left: parseFloat(style.paddingLeft)};
  });
  expect(spacing.top).toBeGreaterThan(0);
  expect(spacing.top).toBeLessThanOrEqual(8);
  expect(spacing.bottom).toBeGreaterThan(0);
  expect(spacing.bottom).toBeLessThanOrEqual(8);
  expect(spacing.left).toBeGreaterThan(0);
  await page.getByLabel("Search metrics").focus();
  const fieldBox = (await page.getByLabel("Search metrics").boundingBox())!;
  const toolbarBox = (await page.getByTestId("curve-toolbar").boundingBox())!;
  expect(fieldBox.x - toolbarBox.x).toBeGreaterThan(0);
  expect(fieldBox.y - toolbarBox.y).toBeGreaterThan(0);
  await page.getByRole("button", {name: "Previous train page", exact: true}).click();
  await page.locator('[data-metric="eval/m00"]').scrollIntoViewIfNeeded();
  expect(await retainedCanvas!.evaluate(node => node.isConnected)).toBe(true);
  expect(await page.locator(".chart-card").count()).toBeLessThan(48);
  expect(requests.every(batch => batch.length <= 8)).toBe(true);
  expect(new Set(requests.flat()).size).toBeLessThan(48);
  const before = metadataRequests;
  await page.keyboard.press("/");
  await expect(page.getByLabel("Search metrics")).toBeFocused();
  await page.getByLabel("Search metrics").fill("TRAIN m28");
  await expect(page.locator("[data-metric-slot]")).toHaveCount(1);
  await expect(page.locator('[data-metric="train/m28"]')).toContainText("skipped");
  await hoverCurve(page, "train/m28");
  await expect(page.getByLabel("train/m28 values")).toContainText("0");
  expect(metadataRequests).toBe(before);
  await page.getByLabel("Search metrics").press("Escape");
  await expect(page.locator("[data-metric-slot]")).toHaveCount(17);
  const loaded = requests.length;
  await page.getByLabel("Search metrics").fill("train/m28");
  await expect(page.locator('[data-metric="train/m28"]')).toContainText("skipped");
  expect(requests.length).toBe(loaded);
  const row = page.locator(".run").first();
  expect((await row.boundingBox())!.height).toBeLessThan(42);
  await page.getByLabel("Search metrics").press("Escape");
  await expect(page.getByLabel("train page", {exact: true})).toHaveText("1 / 4");
  await page.getByRole("button", {name: "Next train page", exact: true}).click();
  await expect(page.getByLabel("train page", {exact: true})).toHaveText("2 / 4");
  await expect(page.locator('[data-metric-slot="train/m08"]')).toBeVisible();
  await page.getByRole("button", {name: "Previous train page", exact: true}).click();
  await expect(page.getByLabel("train page", {exact: true})).toHaveText("1 / 4");
});

test("sizes pages by independent section columns and rows, including after reload and resize", async ({page}) => {
  await page.setViewportSize({width: 1600, height: 1000});
  const root = join(directory, "layout-controls");
  await mkdir(root);
  const metrics = [...Array.from({length: 25}, (_, index) => `train/m${String(index).padStart(2, "0")}`),
    ...Array.from({length: 10}, (_, index) => `eval/m${String(index).padStart(2, "0")}`)];
  await writeFile(join(root, "metrics.jsonl"), JSON.stringify({_step: 0, ...Object.fromEntries(metrics.map(metric => [metric, 1]))}) + "\n");
  await page.goto(address);
  await addRun(page, root);
  const train = page.getByRole("region", {name: "train metrics", exact: true});
  const evaluation = page.getByRole("region", {name: "eval metrics", exact: true});
  await expect(train.locator("[data-metric-slot]")).toHaveCount(8);
  await expect(train.getByRole("combobox", {name: "Rows for train", exact: true})).toHaveText("2 rows");
  await expect(page.getByRole("combobox", {name: "Chart width", exact: true})).toHaveCount(0);
  const heading = train.getByRole("button", {name: "train", exact: true});
  await heading.hover();
  await expect(heading).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  for (const columns of [3, 2, 1, 5, 4]) {
    await train.getByRole("combobox", {name: "Columns for train", exact: true}).click();
    await page.getByRole("option", {name: `${columns} ${columns === 1 ? "column" : "columns"}`, exact: true}).click();
    await expect(train.locator("[data-metric-slot]")).toHaveCount(columns * 2);
    await expect.poll(() => train.locator("[data-metric-slot]").evaluateAll(slots =>
      slots.filter(slot => Math.abs(slot.getBoundingClientRect().top - slots[0].getBoundingClientRect().top) < 1).length)).toBe(columns);
    await expect(evaluation.getByRole("combobox", {name: "Columns for eval", exact: true})).toHaveText("4 columns");
  }
  await evaluation.getByRole("button", {name: "Next eval page", exact: true}).click();
  await expect(evaluation.getByLabel("eval page", {exact: true})).toHaveText("2 / 2");
  for (const rows of [1, 2, 3, 4, 5]) {
    await train.getByRole("combobox", {name: "Rows for train", exact: true}).click();
    await page.getByRole("option", {name: `${rows} ${rows === 1 ? "row" : "rows"}`, exact: true}).click();
    await expect(train.locator("[data-metric-slot]")).toHaveCount(rows * 4);
    await expect(evaluation.getByLabel("eval page", {exact: true})).toHaveText("2 / 2");
  }
  await train.getByRole("button", {name: "Next train page", exact: true}).click();
  await expect(train.locator("[data-metric-slot]")).toHaveCount(5);
  await train.getByRole("combobox", {name: "Rows for train", exact: true}).click();
  await page.getByRole("option", {name: "3 rows", exact: true}).click();
  await expect(train.getByLabel("train page", {exact: true})).toHaveText("1 / 3");
  await evaluation.getByRole("combobox", {name: "Columns for eval", exact: true}).click();
  await page.getByRole("option", {name: "2 columns", exact: true}).click();
  await page.reload();
  await expect(train.getByRole("combobox", {name: "Columns for train", exact: true})).toHaveText("4 columns");
  await expect(evaluation.getByRole("combobox", {name: "Columns for eval", exact: true})).toHaveText("2 columns");
  await expect(train.getByRole("combobox", {name: "Rows for train", exact: true})).toHaveText("3 rows");
  await expect(train.locator("[data-metric-slot]")).toHaveCount(12);
  await expect(evaluation.getByRole("combobox", {name: "Rows for eval", exact: true})).toHaveText("2 rows");
  await page.setViewportSize({width: 390, height: 844});
  await expect(train.locator("[data-metric-slot]")).toHaveCount(3);
  await expect(evaluation.locator("[data-metric-slot]")).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("pins persistent copies at the top while keeping charts in their original sections", async ({page}) => {
  const root = join(directory, "pinned-charts");
  await mkdir(root);
  await writeFile(join(root, "metrics.jsonl"),
    '{"_step":0,"train/loss":1,"train/reward":2,"eval/accuracy":0.9,"eval/loss":0.5}\n');
  await page.goto(address);
  await addRun(page, root);
  const pinned = page.getByRole("region", {name: "Pinned metrics", exact: true});
  await expect(pinned).toHaveCount(0);
  for (const metric of ["train/loss", "eval/accuracy", "train/reward"]) {
    await page.getByRole("button", {name: `Pin ${metric}`, exact: true}).click();
    await expect(pinned.locator(`[data-metric="${metric}"]`)).toBeVisible();
    await expect(page.locator(`[data-metric-slot="${metric}"]`)).toHaveCount(2);
    const original = page.getByRole("region", {name: `${metric.split("/")[0]} metrics`, exact: true});
    await expect(original.locator(`[data-metric-slot="${metric}"]`)).toHaveCount(1);
  }
  await expect(page.locator("#charts > section").first()).toHaveAttribute("data-metric-group", "Pinned");
  await expect(pinned.locator("[data-metric-slot]")).toHaveCount(3);
  await pinned.getByRole("button", {name: "Expand train/loss", exact: true}).click();
  await expect(page.locator(".chart-card")).toHaveCount(1);
  await pinned.getByRole("button", {name: "Collapse train/loss", exact: true}).click();
  await pinned.getByRole("combobox", {name: "Columns for Pinned", exact: true}).click();
  await page.getByRole("option", {name: "1 column", exact: true}).click();
  await expect(pinned.locator("[data-metric-slot]")).toHaveCount(2);
  await pinned.getByRole("button", {name: "Next Pinned page", exact: true}).click();
  await expect(pinned.locator('[data-metric-slot="train/reward"]')).toBeVisible();
  await pinned.getByRole("combobox", {name: "Rows for Pinned", exact: true}).click();
  await page.getByRole("option", {name: "3 rows", exact: true}).click();
  await expect(pinned.locator("[data-metric-slot]")).toHaveCount(3);
  await page.reload();
  await expect(pinned.locator("[data-metric-slot]")).toHaveCount(3);
  await expect(pinned.getByRole("combobox", {name: "Rows for Pinned", exact: true})).toHaveText("3 rows");
  expect(await pinned.locator("[data-metric-slot]").evaluateAll(elements => elements.map(element => element.getAttribute("data-metric-slot"))))
    .toEqual(["train/loss", "eval/accuracy", "train/reward"]);
  await page.getByLabel("Search metrics").fill("accuracy");
  await expect(pinned.locator("[data-metric-slot]")).toHaveCount(1);
  await expect(page.locator("#charts > section")).toHaveCount(2);
  await page.getByLabel("Search metrics").press("Escape");
  await pinned.getByRole("button", {name: "Unpin train/loss", exact: true}).click();
  await page.getByRole("region", {name: "train metrics", exact: true}).locator('[data-metric-slot="train/loss"]').scrollIntoViewIfNeeded();
  await expect(page.getByRole("region", {name: "train metrics", exact: true}).locator('[data-metric="train/loss"]')).toBeVisible();
  await pinned.getByRole("button", {name: "Unpin eval/accuracy", exact: true}).click();
  await pinned.getByRole("button", {name: "Unpin train/reward", exact: true}).click();
  await expect(pinned).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", {name: "Pin train/loss", exact: true})).toBeVisible();
  await expect(pinned).toHaveCount(0);
});

test("pinning remains usable with an explicit warning when browser storage is unavailable", async ({page}) => {
  await page.addInitScript(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === "et-chart-layout-v1") throw new Error("Storage unavailable");
      original.call(this, key, value);
    };
  });
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await page.getByRole("button", {name: "Pin loss", exact: true}).click();
  await expect(page.getByRole("region", {name: "Pinned metrics", exact: true}).locator('[data-metric="loss"]')).toBeVisible();
  await expect(page.getByRole("status").filter({hasText: "Unable to save chart pins and layout"})).toBeVisible();
});

test("reorders titles with mouse and keyboard, preserving independent pinned order and shared settings", async ({page}) => {
  const train = await reorderRun(page, "title-reordering", 12);
  await startChartDrag(page, train, "train/m00");
  await dropChart(page, train, "train/m02", true);
  expect((await chartOrder(train)).slice(0, 4)).toEqual(["train/m01", "train/m02", "train/m00", "train/m03"]);
  await page.getByLabel("Search metrics").fill("train/m0");
  await startChartDrag(page, train, "train/m02");
  await dropChart(page, train, "train/m01", false);
  await page.getByLabel("Search metrics").press("Escape");
  expect((await chartOrder(train)).slice(0, 4)).toEqual(["train/m02", "train/m01", "train/m00", "train/m03"]);
  for (const metric of ["train/m02", "train/m01"]) await train.getByRole("button", {name: `Pin ${metric}`, exact: true}).click();
  const pinned = page.getByRole("region", {name: "Pinned metrics", exact: true});
  await pinned.getByRole("button", {name: "Move train/m02", exact: true}).press("ArrowRight");
  expect(await chartOrder(pinned)).toEqual(["train/m01", "train/m02"]);
  expect((await chartOrder(train)).slice(0, 3)).toEqual(["train/m02", "train/m01", "train/m00"]);
  await pinned.getByRole("button", {name: "Settings for train/m02", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByLabel("Chart height", {exact: true}).fill("260");
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect.poll(() => page.locator('[data-metric="train/m02"] .uplot')
    .evaluateAll(elements => elements.map(element => element.getBoundingClientRect().height))).toEqual([260, 260]);
  await page.reload();
  await expect.poll(() => chartOrder(pinned)).toEqual(["train/m01", "train/m02"]);
  expect((await chartOrder(train)).slice(0, 4)).toEqual(["train/m02", "train/m01", "train/m00", "train/m03"]);
  await train.getByRole("button", {name: "Next train page", exact: true}).click();
  expect(await chartOrder(train)).toEqual(["train/m08", "train/m09", "train/m10", "train/m11"]);
});

test("turns pages in either direction while holding a dragged title and persists a cross-page drop", async ({page}) => {
  const train = await reorderRun(page, "cross-page-reordering", 18);
  await startChartDrag(page, train, "train/m00");
  const box = (await train.boundingBox())!;
  const y = box.y + 70;
  await page.mouse.move(box.x + box.width - 12, y, {steps: 5});
  await expect(train.getByLabel("train page", {exact: true})).toHaveText("2 / 3");
  await expect(train.getByLabel("train page", {exact: true})).toHaveText("3 / 3");
  await page.waitForTimeout(750);
  await expect(train.getByLabel("train page", {exact: true})).toHaveText("3 / 3");
  await page.mouse.move(box.x + 12, y, {steps: 5});
  await expect(train.getByLabel("train page", {exact: true})).toHaveText("2 / 3");
  await expect(train.getByLabel("train page", {exact: true})).toHaveText("1 / 3");
  await page.waitForTimeout(750);
  await expect(train.getByLabel("train page", {exact: true})).toHaveText("1 / 3");
  await page.mouse.move(box.x + box.width - 12, y, {steps: 5});
  await expect(train.getByLabel("train page", {exact: true})).toHaveText("2 / 3");
  await dropChart(page, train, "train/m10", true);
  expect((await chartOrder(train)).slice(0, 4)).toEqual(["train/m09", "train/m10", "train/m00", "train/m11"]);
  await page.waitForTimeout(750);
  await expect(train.getByLabel("train page", {exact: true})).toHaveText("2 / 3");
  await page.reload();
  await expect(train.locator('[data-metric-slot="train/m00"]')).toHaveCount(0);
  await train.getByRole("button", {name: "Next train page", exact: true}).click();
  expect((await chartOrder(train)).slice(0, 4)).toEqual(["train/m09", "train/m10", "train/m00", "train/m11"]);
  await train.getByRole("button", {name: "Move train/m09", exact: true}).press("ArrowLeft");
  await expect(train.getByLabel("train page", {exact: true})).toHaveText("1 / 3");
  await expect(train.getByRole("button", {name: "Move train/m09", exact: true})).toBeFocused();
  await train.getByRole("button", {name: "Move train/m09", exact: true}).press("ArrowRight");
  await expect(train.getByLabel("train page", {exact: true})).toHaveText("2 / 3");
  expect((await chartOrder(train)).slice(0, 4)).toEqual(["train/m09", "train/m10", "train/m00", "train/m11"]);
});

test("cancels dragging without changing order or leaving an edge-pagination timer", async ({page}) => {
  const train = await reorderRun(page, "cancel-title-reordering", 10);
  const initial = await chartOrder(train);
  await startChartDrag(page, train, "train/m00");
  await expect(train.locator("[data-chart-page-hint]")).toHaveCount(0);
  const box = (await train.boundingBox())!;
  await page.mouse.move(box.x + box.width - 12, box.y + 70);
  await expect(train.locator("[data-chart-page-hint]")).toHaveCount(1);
  await page.mouse.move(box.x + box.width / 2, box.y - 20);
  await expect(train.locator("[data-chart-page-hint]")).toHaveCount(0);
  await page.mouse.up();
  await page.waitForTimeout(750);
  await expect(train.getByLabel("train page", {exact: true})).toHaveText("1 / 2");
  expect(await chartOrder(train)).toEqual(initial);
  await startChartDrag(page, train, "train/m00");
  await page.mouse.move(box.x + box.width - 12, box.y + 70);
  await expect(train.getByLabel("train page", {exact: true})).toHaveText("2 / 2");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(train.getByRole("status").filter({hasText: /^Moving /})).toHaveCount(0);
  await train.getByRole("button", {name: "Previous train page", exact: true}).click();
  expect(await chartOrder(train)).toEqual(initial);
  await page.waitForTimeout(750);
  await expect(train.getByLabel("train page", {exact: true})).toHaveText("1 / 2");
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("et-chart-layout-v1") ?? "{}").sectionOrder ?? {})).toEqual({});
});

test("hover shows and enlarges each run's nearest actual sample without interpolation", async ({page}) => {
  await page.setViewportSize({width: 1600, height: 1000});
  for (const [name, samples] of [
    ["hover-left-first", [[0, 1], [2, 3], [10, 9]]],
    ["hover-left-second", [[4, 20], [8, 40]]],
  ] as const) {
    const root = join(directory, name);
    await mkdir(root);
    await writeFile(join(root, "metrics.jsonl"), samples.map(([step, loss]) => JSON.stringify({_step: step, loss})).join("\n") + "\n");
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
    [0.05, "Step 0", ["1", "20"]],
    [0.35, "Step 4", ["3", "20"]],
    [0.65, "Step 8", ["9", "40"]],
    [0.95, "Step 10", ["9", "40"]],
  ] as const) {
    await surface.hover({position: {x: box.width * fraction, y: box.height / 2}});
    await expect(tooltip).toBeVisible();
    await expect(tooltip.locator(":scope > span")).toHaveText(heading);
    await expect(tooltip.locator(".font-mono")).toHaveText([...values]);
  }
  const marker = chart.locator(".u-cursor-pt").first();
  await expect(marker).toBeVisible();
  expect((await marker.boundingBox())!.width).toBeGreaterThanOrEqual(9);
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
  await expect(dialog.getByRole("alert")).toContainText("No selected sources match");
  await dialog.getByLabel("Source pattern", {exact: true}).fill("rollout-*");
  await expect(dialog).toContainText("8 sources matched");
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
  await expect(page.getByRole("combobox", {name: "Source for aggregation-operations-1", exact: true})).toHaveAttribute("title", "metrics.trainer-r0.jsonl");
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
  expect(new Set(queries.filter(url => !url.searchParams.has("files")).map(url => url.searchParams.get("file"))).size).toBe(9);
  await expect(page.locator('[data-metric="decoy"]')).toHaveAttribute("data-aggregation", "single");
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
  await page.getByRole("tab", {name: "Relative time", exact: true}).click();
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
  await expect(chart.locator("..").getByRole("status")).toContainText("2 selected sources have no recorded values");
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  await dialog.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await page.getByRole("option", {name: "Overlay", exact: true}).click();
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(chart).toHaveAttribute("data-series-points", "3,0,0");
  await expect((await hoverChart(chart, 0.95)).locator(".font-mono")).toHaveText(["6", "—", "—"]);
  await expect(chart.locator("..").getByRole("status")).toContainText("2 run/source series have no finite values");
});

test("loads 128 sources independently of metric page size and rejects a growing wildcard explicitly", async ({page}) => {
  const root = join(directory, "aggregation-limit");
  await mkdir(root);
  for (let index = 0; index < 128; index++) await writeFile(join(root, `metrics.rollout-${String(index).padStart(3, "0")}.jsonl`),
    [0, 1, 2].map(step => JSON.stringify({_step: step, loss: index})).join("\n") + "\n");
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
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem("et-chart-settings-v1")!);
    saved.metrics.loss.aggregation.mode = "overlay";
    localStorage.setItem("et-chart-settings-v1", JSON.stringify(saved));
  });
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
  await expect(dialog).toContainText("2 sources selected");
  await dialog.getByLabel("Filter available sources", {exact: true}).fill("rollout-17-");
  await expect(dialog.getByRole("checkbox", {name: `Include source ${sources[17]}`, exact: true})).toBeChecked();
  await expect(dialog.getByRole("group", {name: "Sources to combine", exact: true}).getByRole("checkbox")).toHaveCount(1);
  await expect(dialog.getByRole("navigation", {name: "Source choices pages"})).toHaveCount(0);
  await dialog.getByLabel("Filter available sources", {exact: true}).fill("");
  await expect(dialog.getByRole("checkbox", {name: `Include source ${sources[0]}`, exact: true})).toBeChecked();
  await dialog.getByLabel("Filter available sources", {exact: true}).fill("rollout-17-");
  await dialog.getByLabel("Source pattern", {exact: true}).fill("rollout-0*");
  await expect(dialog).toContainText("10 sources matched");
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
  await expect(page.locator('[data-slot="dialog-overlay"]')).toHaveCSS("backdrop-filter", "none");
  await page.getByRole("dialog").getByRole("button", {name: "Cancel", exact: true}).click();
  await page.getByRole("button", {name: "Run and metric controls", exact: true}).click();
  await page.getByRole("button", {name: "Details for settings-mobile-1", exact: true}).click();
  await expect(page.getByRole("dialog", {name: "settings-mobile-1", exact: true})).toBeVisible();
  await expect(page.locator('[data-slot="sheet-overlay"]')).toHaveCSS("backdrop-filter", "none");
});

test("supports section column counts and per-run relative time alignment", async ({page}) => {
  await page.setViewportSize({width: 1600, height: 1000});
  for (const [name, start] of [["elapsed-first", 1700000000], ["elapsed-second", 1800000000]] as const) {
    const root = join(directory, name);
    await mkdir(root);
    await writeFile(join(root, "metrics.jsonl"), [0, 60, 120].map((elapsed, index) => JSON.stringify({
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
  await page.getByRole("tab", {name: "Relative time", exact: true}).click();
  await expect(page.locator('[data-metric="a"]')).toHaveAttribute("data-plot-points", "3");
  await expect(page.locator('[data-metric="a"]')).toHaveAttribute("data-series-points", "3,3");
  await hoverCurve(page, "a");
  await expect(page.locator('[data-metric="a"]').getByRole("tooltip")).toContainText(/Elapsed .* min/);
  await page.getByRole("button", {name: "Expand a", exact: true}).click();
  await expect(cards).toHaveCount(1);
  expect((await cards.first().boundingBox())!.width).toBeGreaterThan(boxes[0].width * 3);
  await page.getByRole("button", {name: "Collapse a", exact: true}).click();
  await page.getByRole("tab", {name: "Wall time", exact: true}).click();
  await expect(page.locator('[data-metric="a"]')).toHaveAttribute("data-plot-points", "6");
  await page.getByRole("combobox", {name: "Columns for Other", exact: true}).click();
  await page.getByRole("option", {name: "2 columns", exact: true}).click();
  await expect(page.getByRole("combobox", {name: "Columns for Other", exact: true})).toHaveText("2 columns");
  await page.getByRole("combobox", {name: "Columns for Other", exact: true}).click();
  await page.getByRole("option", {name: "1 column", exact: true}).click();
  await expect(page.getByRole("combobox", {name: "Columns for Other", exact: true})).toHaveText("1 column");
});

test("persists independent chart settings, transforms cached data, and exports PNG", async ({page}) => {
  const root = join(directory, "chart-settings-run");
  await mkdir(root);
  await writeFile(join(root, "metrics.jsonl"), [1, 3, 5].map((loss, index) => JSON.stringify({
    _step: index, _time: index + 1, loss, reward: index / 5, log_metric: [-1, 0, 10][index],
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
  await hoverCurve(page, "loss");
  await expect(loss.getByRole("tooltip").locator(".font-mono")).toHaveText("3.5");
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
  await expect(loss.getByRole("tooltip").locator(".font-mono")).toHaveText("3.5");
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
  await page.getByRole("button", {name: "Settings for loss", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Edit chart"});
  await dialog.getByRole("button", {name: "Reset", exact: true}).click();
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(loss).toHaveAttribute("data-smoothing", "0");
  await hoverCurve(page, "loss");
  await expect(loss.getByRole("tooltip").locator(".font-mono")).toHaveText("5");
  await expect.poll(async () => Number(await loss.locator(".uplot").getAttribute("data-y-max"))).toBeGreaterThan(5);
  expect((await loss.locator(".uplot").boundingBox())!.height).toBe(220);
  expect(errors).toEqual([]);
});

test("live appends update existing charts and do not reset the details panel", async ({page}) => {
  let historyRequests = 0;
  page.on("request", request => {if (new URL(request.url()).pathname === "/api/history/stream") historyRequests++;});
  await page.goto(address);
  await page.getByRole("button", {name: "Live", exact: true}).click();
  await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "true");
  await addRun(page, join(directory, "demo", "training"));
  await hoverCurve(page, "loss");
  await expect(page.getByLabel("loss values").locator(".font-mono")).toHaveText("0.25");
  const canvas = await page.locator('[data-metric="loss"] canvas').first().elementHandle();
  const initialRequests = historyRequests;
  await page.waitForTimeout(3200);
  expect(historyRequests).toBe(initialRequests);
  await appendFile(join(directory, "demo", "training", "metrics.jsonl.parts", "00000001.jsonl"),
    '{"_step":3,"_time":4,"loss":0.125}\n');
  await expect(page.locator('[data-metric="loss"]')).toHaveAttribute("data-plot-points", "3", {timeout: 10_000});
  await hoverCurve(page, "loss");
  await expect(page.locator('[data-metric="loss"]').getByLabel("loss values").locator(".font-mono")).toHaveText("0.125", {timeout: 10_000});
  expect(await canvas!.evaluate(node => node.isConnected)).toBe(true);
  await page.getByRole("button", {name: "Details for training", exact: true}).click();
  await page.getByRole("tab", {name: "Spans", exact: true}).click();
  await expect(page.locator("#span-table")).toContainText("forward");
  await page.waitForTimeout(3200);
  await expect(page.getByRole("tab", {name: "Spans", exact: true})).toHaveAttribute("data-state", "active");
});

test("reuses completed curves and canvases while scrolling and refreshes changed offscreen data", async ({page}) => {
  await page.setViewportSize({width: 1600, height: 900});
  await page.addInitScript(() => {
    const stats = {tracking: false, subscriptions: 0, draws: 0};
    Object.assign(window, {scrollReuse: stats});
    const OriginalWorker = window.Worker;
    window.Worker = class extends OriginalWorker {
      postMessage(message: unknown, options?: Transferable[] | StructuredSerializeOptions) {
        if (stats.tracking && message && typeof message === "object" && "type" in message && message.type === "subscribe")
          stats.subscriptions++;
        if (Array.isArray(options)) super.postMessage(message, options);
        else super.postMessage(message, options);
      }
    };
    const clear = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function(x, y, width, height) {
      if (stats.tracking) stats.draws++;
      clear.call(this, x, y, width, height);
    };
  });
  const groups = Array.from({length: 6}, (_, index) => `scroll${index}`);
  const metrics = groups.flatMap(group => Array.from({length: 4}, (_, index) => `${group}/metric${index}`));
  const root = join(directory, "scroll-reuse");
  await mkdir(root);
  const file = join(root, "metrics.jsonl");
  await writeFile(file, Array.from({length: 1001}, (_, step) => JSON.stringify({
    _step: step, ...Object.fromEntries(metrics.map((metric, index) => [metric, Math.sin(step / 20) + index])),
  })).join("\n") + "\n");
  await page.goto(address);
  await addRun(page, root);
  for (const group of groups) {
    const section = page.getByRole("region", {name: `${group} metrics`, exact: true});
    await section.scrollIntoViewIfNeeded();
    await expect(section.locator(".chart-card")).toHaveCount(4);
    await expect.poll(() => section.locator(".chart-card").evaluateAll(elements =>
      elements.every(element => element.getAttribute("data-series-points") === "1001"))).toBe(true);
    await expect(section.getByLabel(/^Loading /)).toHaveCount(0);
  }
  const first = page.locator(`.chart-card[data-metric="${metrics[0]}"]`);
  const canvas = await first.locator("canvas").elementHandle();
  await page.getByRole("region", {name: `${groups[0]} metrics`, exact: true}).scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const stats = (window as unknown as {scrollReuse: {tracking: boolean; draws: number; subscriptions: number}}).scrollReuse;
    Object.assign(stats, {tracking: true, draws: 0, subscriptions: 0});
  });
  for (const group of [...groups, ...groups.toReversed()]) {
    await page.getByRole("region", {name: `${group} metrics`, exact: true}).scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
  }
  const stats = await page.evaluate(() => {
    const stats = (window as unknown as {scrollReuse: {tracking: boolean; draws: number; subscriptions: number}}).scrollReuse;
    stats.tracking = false;
    return stats;
  });
  expect(stats.subscriptions).toBe(0);
  expect(stats.draws).toBe(0);
  expect(await canvas!.evaluate(element => element.isConnected)).toBe(true);
  await page.getByRole("region", {name: `${groups.at(-1)} metrics`, exact: true}).scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await appendFile(file, JSON.stringify({_step: 1001, ...Object.fromEntries(metrics.map(metric => [metric, 50]))}) + "\n");
  await page.getByRole("button", {name: "Refresh", exact: true}).click();
  await expect(page.locator(`.chart-card[data-metric="${groups.at(-1)}/metric0"]`)).toHaveAttribute("data-series-points", "1002");
  await page.getByRole("region", {name: `${groups[0]} metrics`, exact: true}).scrollIntoViewIfNeeded();
  await expect(first).toHaveAttribute("data-series-points", "1002");
  await expect.poll(async () => Number(await first.locator(".uplot").getAttribute("data-y-max"))).toBeGreaterThan(50);
  expect(await canvas!.evaluate(element => element.isConnected)).toBe(true);
});

test("streams two runs with 120 metrics and 6001 points without blocking interaction", async ({page}) => {
  test.setTimeout(90_000);
  const metrics = Array.from({length: 120}, (_, index) => `train/m${String(index).padStart(3, "0")}`);
  for (const name of ["large-a", "large-b"]) {
    const path = join(directory, name);
    await mkdir(path);
    const rows = Array.from({length: 6001}, (_, step) => JSON.stringify({
      _step: step, _time: step + 1,
      ...Object.fromEntries(metrics.map((metric, index) => [metric, Math.sin(step / 100) + index + (name === "large-b" ? 0.1 : 0)])),
    }));
    await writeFile(join(path, "metrics.jsonl"), rows.join("\n") + "\n");
  }
  await page.goto(address);
  await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "false");
  await addRun(page, join(directory, "large-a"));
  // Start measuring after the initial page setup, while the second run is loading.
  await page.evaluate(() => {
    const stats = {maxFrameGap: 0, frames: 0, longTasks: [] as number[]};
    Object.assign(window, {curvePerformance: stats});
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) stats.longTasks.push(entry.duration);
    }).observe({type: "longtask", buffered: false});
    let last = performance.now();
    function frame(now: number) {
      stats.maxFrameGap = Math.max(stats.maxFrameGap, now - last);
      stats.frames++;
      last = now;
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  });
  await addRun(page, join(directory, "large-b"));
  await expect(page.locator("[data-metric-slot]")).toHaveCount(8);
  await expect(page.locator('[data-metric="train/m000"]')).toHaveAttribute("data-plot-points", "6001", {timeout: 30_000});
  await expect(page.locator('[data-metric="train/m000"]')).toHaveAttribute("data-series-points", "6001,6001", {timeout: 30_000});
  expect(await page.locator(".chart-card").count()).toBeLessThan(12);
  const canvas = await page.locator('[data-metric="train/m000"] canvas').first().elementHandle();
  await page.locator('[data-metric-slot="train/m005"]').scrollIntoViewIfNeeded();
  await page.locator('[data-metric-slot="train/m000"]').scrollIntoViewIfNeeded();
  expect(await canvas!.evaluate(node => node.isConnected)).toBe(true);
  const started = Date.now();
  await page.getByLabel("Search metrics").fill("train/m119");
  await expect(page.locator("[data-metric-slot]")).toHaveCount(1);
  const searchMs = Date.now() - started;
  expect(searchMs).toBeLessThan(500);
  await expect(page.locator('[data-metric="train/m119"]')).toHaveAttribute("data-plot-points", "6001", {timeout: 30_000});
  await expect(page.locator('[data-metric="train/m119"]')).toHaveAttribute("data-series-points", "6001,6001", {timeout: 30_000});
  await expect(page.getByLabel("train/m119 legend")).toContainText("large-b");
  await page.getByLabel("Search metrics").press("Escape");
  await page.getByRole("button", {name: "Next train page", exact: true}).click();
  await expect(page.locator('[data-metric="train/m008"]')).toHaveAttribute("data-series-points", "6001,6001", {timeout: 30_000});
  await page.getByRole("button", {name: "Previous train page", exact: true}).click();
  await page.getByLabel("Search metrics").fill("train/m000");
  await expect(page.locator('[data-metric="train/m000"]')).toHaveAttribute("data-plot-points", "6001", {timeout: 30_000});
  const timing = await page.evaluate(() => (window as unknown as {curvePerformance: {maxFrameGap: number; frames: number; longTasks: number[]}}).curvePerformance);
  console.log(`Streaming performance: ${JSON.stringify({searchMs, ...timing})}`);
  expect(timing.frames).toBeGreaterThan(10);
  expect(timing.maxFrameGap).toBeLessThan(250);
  expect((await page.getByTestId("curve-toolbar").boundingBox())!.height).toBeLessThanOrEqual(48);
  expect((await page.locator(".run").first().boundingBox())!.height).toBeLessThan(42);
  await expect(page.locator("aside").getByRole("heading", {name: /Metrics/})).toHaveCount(0);
  console.log(`120 metrics × 6001 points × 2 runs: search ${searchMs}ms, maximum frame gap ${timing.maxFrameGap.toFixed(1)}ms`);
});

test("login, sign out, and persisted themes work without Basic-auth prompts", async ({page, context}) => {
  await context.clearCookies();
  await page.goto(address);
  await expect(page.getByLabel("Access key", {exact: true})).toBeVisible();
  expect((await context.request.get(`${address}/api/root`)).status()).toBe(401);
  const wasDark = await page.locator("html").evaluate(element => element.classList.contains("dark"));
  await page.getByRole("button", {name: `Switch to ${wasDark ? "light" : "dark"} theme`}).click();
  await page.reload();
  expect(await page.locator("html").evaluate(element => element.classList.contains("dark"))).toBe(!wasDark);
  await page.getByLabel("Access key", {exact: true}).fill("incorrect-key");
  await page.getByRole("button", {name: "Sign in", exact: true}).click();
  await expect(page.getByRole("alert")).toContainText("Invalid access key");
  await page.getByLabel("Access key", {exact: true}).fill(key);
  await page.getByRole("button", {name: "Sign in", exact: true}).click();
  await expect(page.getByRole("complementary", {name: "Runs panel", exact: true})).toBeVisible();
  const sessionCookie = (await context.cookies()).find(cookie => cookie.name.startsWith("et_session_"))!;
  expect(sessionCookie.httpOnly).toBe(true);
  expect(sessionCookie.sameSite).toBe("Strict");
  expect(sessionCookie.expires).toBeGreaterThan(Date.now() / 1000 + 20 * 24 * 60 * 60);
  expect(await page.evaluate(() => document.cookie)).not.toContain("et_session");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(key);
  await page.reload();
  await expect(page.getByRole("complementary", {name: "Runs panel", exact: true})).toBeVisible();
  await addRun(page, join(directory, "demo", "training"));
  const canvas = await page.locator(".chart-card canvas").first().elementHandle();
  await page.getByRole("button", {name: `Switch to ${wasDark ? "dark" : "light"} theme`}).click();
  expect(await canvas!.evaluate(node => node.isConnected)).toBe(true);
  await page.getByRole("button", {name: "Sign out", exact: true}).click();
  await expect(page.getByLabel("Access key", {exact: true})).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Access key", {exact: true})).toBeVisible();
  expect((await context.request.get(`${address}/api/root`)).status()).toBe(401);
});

test("keeps legends above plots and shows hover values only on the current chart", async ({page}) => {
  await page.goto(address);
  await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "false");
  await addRun(page, join(directory, "demo", "training"));
  await addRun(page, join(alternate, "other-run"));
  const loss = page.locator('[data-metric="loss"]');
  const accuracy = page.locator('[data-metric="accuracy"]');
  await expect(loss).not.toHaveAttribute("data-plot-points", "0");
  await expect(accuracy).not.toHaveAttribute("data-plot-points", "0");
  await expect(page.getByLabel("Loading loss", {exact: true})).toHaveCount(0);
  await expect(page.getByLabel("Loading accuracy", {exact: true})).toHaveCount(0);
  await expect(loss.getByRole("tooltip", {includeHidden: true})).not.toBeVisible();
  await expect(loss.locator('[data-slot="card-header"]')).not.toContainText(/Step \d/);
  expect(await loss.innerText()).not.toContain("0.25");
  const legend = (await loss.getByLabel("loss legend").boundingBox())!;
  const plot = (await loss.getByRole("img").boundingBox())!;
  expect(legend.y + legend.height).toBeLessThanOrEqual(plot.y);
  await page.getByRole("tab", {name: "Relative time", exact: true}).click();
  const peerCursor = await accuracy.locator(".u-cursor-x").getAttribute("style");
  await hoverCurve(page, "loss");
  await expect(loss.getByRole("tooltip")).toContainText("training");
  await expect(loss.getByRole("tooltip")).toContainText("0.2");
  await expect(accuracy.getByRole("tooltip", {includeHidden: true})).not.toBeVisible();
  expect(await accuracy.locator(".u-cursor-x").getAttribute("style")).toBe(peerCursor);
  const tooltip = (await loss.getByRole("tooltip").boundingBox())!;
  expect(tooltip.x).toBeGreaterThanOrEqual(plot.x);
  expect(tooltip.x + tooltip.width).toBeLessThanOrEqual(plot.x + plot.width);
  await page.getByRole("complementary", {name: "Runs panel", exact: true}).locator("header").hover();
  await expect(loss.getByRole("tooltip", {includeHidden: true})).not.toBeVisible();
});

test("names tracker directories from metadata and paints near-one sampler mass", async ({page}) => {
  const root = join(directory, "named-run", "tracker");
  await mkdir(root, {recursive: true});
  await writeFile(join(root, "config.trainer-r0.json"), JSON.stringify({tracker: {name: "actual-r15-run", project: "terminal_agent"}}));
  const metric = "algorithm/sc/sampler_mass/mean";
  const values = Array.from({length: 31}, () => 1);
  values[26] = 0.9999999403987407;
  values[28] = 1.0000000570938445;
  await writeFile(join(root, "metrics.trainer-r0.jsonl"), values.map((value, index) =>
    JSON.stringify({_step: index + 6, _time: index + 1, [metric]: value})).join("\n") + "\n");
  await page.goto(address);
  await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "false");
  await addRun(page, root);
  await expect(page.getByRole("checkbox", {name: "actual-r15-run", exact: true})).toBeVisible();
  const card = page.locator(`[data-metric="${metric}"]`);
  await expect(card).toHaveAttribute("data-series-points", "31");
  await expect.poll(() => card.locator("canvas").first().evaluate(paintedCurvePixels)).toBeGreaterThan(50);
  await writeFile(join(root, "config.trainer-r0.json"), JSON.stringify({tracker: {name: "renamed-r15-run", project: "terminal_agent"}}));
  await page.reload();
  await expect(page.getByRole("checkbox", {name: "renamed-r15-run", exact: true})).toBeVisible();
});

test("recovers stream failures while rapidly searching reward", async ({page}) => {
    const attempts = new Map<string, number>();
    await page.route("**/api/run?*", async route => {
      const response = await route.fetch();
      await route.fulfill({json: {...await response.json(), metrics: ["train/loss", "train/reward", "eval/reward"]}});
    });
    await page.route("**/api/history/stream?*", async route => {
      const url = new URL(route.request().url());
      const metrics: string[] = JSON.parse(url.searchParams.get("metrics")!);
      const key = `${url.searchParams.get("run")}:${metrics.join(",")}`;
      const count = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, count);
      if (count === 1) {
        if (url.searchParams.get("root")?.endsWith("/training")) {
          await route.fulfill({contentType: "application/x-ndjson", body: [
            {type: "start", metrics, total: 3, warnings: []},
            {type: "points", x: [0, 1], ys: metrics.map(() => [1, 2])},
          ].map(frame => JSON.stringify(frame)).join("\n") + "\n"});
        } else await route.abort("failed");
        return;
      }
      await route.fulfill({contentType: "application/x-ndjson", body: [
        {type: "start", metrics, total: 3, warnings: []},
        {type: "points", x: [0, 1, 2], ys: metrics.map(() => [1, 2, 3])},
        {type: "end", nonfinite: metrics.map(() => 0), warnings: []},
      ].map(frame => JSON.stringify(frame)).join("\n") + "\n"});
    });
    await page.goto(address);
    await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "false");
    await addRun(page, join(directory, "demo", "training"));
    await addRun(page, join(alternate, "other-run"));
    await page.getByLabel("Search metrics").pressSequentially("reward", {delay: 20});
    await expect(page.locator("[data-metric-slot]")).toHaveCount(2);
    for (const metric of ["train/reward", "eval/reward"]) {
      await expect(page.locator(`[data-metric="${metric}"]`)).toHaveAttribute("data-series-points", "3,3");
      await expect(page.locator(`[data-metric="${metric}"]`)).toHaveAttribute("data-plot-points", "3");
    }
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect([...attempts.values()].some(count => count >= 2)).toBe(true);
  });

test("deduplicates persistent failures and retries without reloading the workspace", async ({page}) => {
    let fail = false;
    let failures = 0;
    await page.route("**/api/run?*", async route => {
      const response = await route.fetch();
      await route.fulfill({json: {...await response.json(), metrics: ["reward"]}});
    });
    await page.route("**/api/history/stream?*", async route => {
      if (fail) {failures++; await route.abort("failed"); return;}
      await route.fulfill({contentType: "application/x-ndjson", body: [
        {type: "start", metrics: ["reward"], total: 3, warnings: []},
        {type: "points", x: [0, 1, 2], ys: [[1, 2, 3]]},
        {type: "end", nonfinite: [0], warnings: []},
      ].map(frame => JSON.stringify(frame)).join("\n") + "\n"});
    });
    await page.goto(address);
    await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "false");
    await addRun(page, join(directory, "demo", "training"));
    await addRun(page, join(alternate, "other-run"));
    const chart = page.locator('[data-metric="reward"]');
    await expect(chart).toHaveAttribute("data-series-points", "3,3");
    await expect(page.getByLabel("Loading reward", {exact: true})).toHaveCount(0);
    fail = true;
    await page.getByRole("button", {name: "Refresh", exact: true}).click();
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("Connection interrupted");
    await expect(page.getByLabel("Loading reward", {exact: true})).toHaveCount(0);
    expect((await alert.innerText()).match(/Connection interrupted/g)).toHaveLength(1);
    expect(failures).toBe(6);
    fail = false;
    await alert.getByRole("button", {name: "Retry", exact: true}).click();
    await expect(chart).toHaveAttribute("data-series-points", "3,3");
    await expect(alert).toHaveCount(0);
    await expect(page.locator(".run")).toHaveCount(2);
});
