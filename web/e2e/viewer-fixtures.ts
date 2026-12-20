import {test, expect, type Locator, type Page} from "@playwright/test";
import {spawn, type ChildProcess} from "node:child_process";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {resolve, join} from "node:path";
import {createServer} from "node:net";

export type ViewerFixture = {directory: string; address: string; alternate: string; key: string};

export async function inspectRun(page: Page, name: string) {
  await page.getByRole("button", {name: `Actions for ${name}`, exact: true}).click();
  await page.getByRole("menuitem", {name: "Info", exact: true}).click();
}

export async function setFigureSource(page: Page, metric: string, option: string) {
  await page.locator(`[data-figure-id="${metric}"]`).first().getByRole("button", {name: `Settings for ${metric}`, exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Edit chart", exact: true});
  await dialog.getByRole("combobox", {name: "Figure source", exact: true}).click();
  await page.getByRole("option", {name: option, exact: true}).click();
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(dialog).toBeHidden();
}

export async function setFigureAxis(page: Page, metric: string, axis: string) {
  await page.locator(`[data-figure-id="${metric}"]`).first().getByRole("button", {name: `Settings for ${metric}`, exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Edit chart", exact: true});
  const tab = dialog.getByRole("tab", {name: "Appearance", exact: true});
  if (await tab.isVisible()) await tab.click();
  await dialog.getByRole("combobox", {name: "X axis", exact: true}).click();
  await page.getByRole("option", {name: axis, exact: true}).click();
  await dialog.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(dialog).toBeHidden();
}

export async function removeRun(page: Page, name: string) {
  await page.getByRole("button", {name: `Actions for ${name}`, exact: true}).click();
  await page.getByRole("menuitem", {name: "Remove from workspace", exact: true}).click();
}

export function setupViewer(onReady: (fixture: ViewerFixture) => void) {
  let process: ChildProcess;
  let directory: string;
  let address: string;
  let alternate: string;
  let key: string;

  test.beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "et-viewer-browser-"));
    const run = join(directory, "demo", "training");
    await mkdir(join(run, "metrics.train-r0.jsonl.parts"), {recursive: true});
    await writeFile(join(run, "metrics.train-r0.jsonl"), '{"_step":0,"_time":1,"loss":1}\n{"_step":1,"_time":2,"loss":NaN}\n');
    await writeFile(join(run, "metrics.train-r0.jsonl.parts", "00000001.jsonl"), '{"_step":2,"_time":3,"loss":0.25}\n');
    await writeFile(join(run, "config.json"), '{"learning_rate":0.001}');
    await writeFile(join(run, "spans.train-r0.jsonl"), '{"_step":2,"name":"forward","start":3,"dur_ms":4}\n');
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
    const isolatedUi = globalThis.process.env.ET_TEST_WEB_DIR;
    const arguments_ = isolatedUi ? [
      "-c", "import sys; from expr_tracker import _native; _native.serve(sys.argv[1], sys.argv[2], '127.0.0.1', int(sys.argv[3]), auth_file=sys.argv[4])",
      directory, isolatedUi, String(port), join(directory, "viewer-auth.json"),
    ] : [
      "-c", "from expr_tracker.cli import main; main()", "serve",
      "--root", directory, "--port", String(port),
      "--auth-file", join(directory, "viewer-auth.json"),
    ];
    process = spawn(resolve("../.venv/bin/python"), arguments_, {cwd: resolve(".."), stdio: ["ignore", "pipe", "pipe"]});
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
    onReady({directory, address, alternate, key});
  });

  test.beforeEach(async ({context}) => {
    const response = await context.request.post(`${address}/api/login`, {data: {key}});
    expect(response.status()).toBe(204);
    const workspace = await (await context.request.get(`${address}/api/workspace`)).json();
    expect((await context.request.put(`${address}/api/workspace`, {
      data: {...workspace, root: directory, runs: [], selected: [], groups: [], pinned: [], figures: [],
        layout: {columns: 4, sectionRows: {}, sectionColumns: {}, sectionOrder: {}}},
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

  async function reorderRun(page: Page, name: string, count: number): Promise<Locator> {
    await page.setViewportSize({width: 1600, height: 1200});
    const root = join(directory, name);
    await mkdir(root);
    await writeFile(join(root, "metrics.train-r0.jsonl"), JSON.stringify({_step: 0,
      ...Object.fromEntries(Array.from({length: count}, (_, index) => [`train/m${String(index).padStart(2, "0")}`, index])),
    }) + "\n");
    await page.goto(address);
    await addRun(page, root);
    return page.getByRole("region", {name: "train metrics", exact: true});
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

  return {reorderRun, addAggregationRuns};
}

export async function addRun(page: Page, path: string): Promise<void> {
  await page.getByRole("button", {name: "Add run directory", exact: true}).click();
  await page.getByRole("menuitem", {name: "Add experiment", exact: true}).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Server directory path")).toBeEnabled();
  await dialog.getByLabel("Server directory path").fill(path);
  await dialog.getByRole("button", {name: "Go", exact: true}).click();
  await expect(dialog.getByLabel("Server directory path")).toHaveValue(path);
  await dialog.getByRole("button", {name: "Add this run", exact: true}).click();
  await expect(dialog).not.toBeVisible();
}

export async function hoverCurve(page: Page, metric: string, fraction = 0.95): Promise<void> {
  const chart = page.locator(`[data-metric="${metric}"]`);
  await expect(chart).not.toHaveAttribute("data-plot-points", "0");
  await expect(page.getByLabel(`Loading ${metric}`, {exact: true})).toHaveCount(0);
  const surface = chart.locator(".u-over");
  await surface.scrollIntoViewIfNeeded();
  const box = (await surface.boundingBox())!;
  await surface.hover({position: {x: box.width * fraction, y: box.height / 2}});
  await expect(chart.getByRole("tooltip")).toBeVisible();
}

export async function chartOrder(section: Locator): Promise<string[]> {
  return section.locator("[data-metric-slot]").evaluateAll(elements => elements.map(element => element.getAttribute("data-metric-slot")!));
}

export async function startChartDrag(page: Page, section: Locator, metric: string): Promise<void> {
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

export async function dropChart(page: Page, section: Locator, target: string, after: boolean): Promise<void> {
  const box = (await section.locator(`[data-metric-slot="${target}"]`).boundingBox())!;
  await page.mouse.move(box.x + box.width * (after ? 0.7 : 0.3), box.y + 35, {steps: 4});
  await expect(section.locator(`[data-metric-slot="${target}"]`)).toHaveAttribute("data-drop-position", after ? "after" : "before");
  await page.mouse.up();
  await expect(section.getByRole("status").filter({hasText: /^Moving /})).toHaveCount(0);
  await expect(section.locator("[data-chart-drag-preview], [data-chart-insertion], [data-drag-source]")).toHaveCount(0);
}

export function paintedCurvePixels(element: HTMLElement | SVGElement): number {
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

export async function hoverChart(chart: Locator, fraction: number): Promise<Locator> {
  const surface = chart.locator(".u-over");
  await surface.hover();
  await expect.poll(() => chart.locator("canvas").first().evaluate(paintedCurvePixels)).toBeGreaterThan(10);
  const box = (await surface.boundingBox())!;
  await surface.hover({position: {x: box.width * fraction, y: box.height / 2}});
  const tooltip = chart.getByRole("tooltip");
  await expect(tooltip).toBeVisible();
  return tooltip;
}
