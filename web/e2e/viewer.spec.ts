import {test, expect, type Page} from "@playwright/test";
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
  await expect(page.getByRole("switch", {name: "Live"})).toHaveAttribute("aria-checked", "false");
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
  await expect(page.getByRole("switch", {name: "Live"})).toHaveAttribute("aria-checked", "false");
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
  await expect(page.getByRole("switch", {name: "Live"})).toHaveAttribute("aria-checked", "false");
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

test("compact layout keeps run actions and filters usable on mobile", async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.goto(address);
  await expect(page.getByRole("switch", {name: "Live"})).toHaveAttribute("aria-checked", "false");
  await expect(page.locator("aside").getByRole("button", {name: "Add run directory"})).toBeVisible();
  await expect(page.getByRole("heading", {name: "No run selected"})).toBeVisible();
  const toolbarStyle = await page.getByTestId("curve-toolbar").evaluate(element => {
    const style = getComputedStyle(element);
    return {border: style.borderTopWidth, radius: style.borderRadius};
  });
  expect(toolbarStyle).toEqual({border: "0px", radius: "0px"});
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
  await expect(page.getByRole("switch", {name: "Live"})).toHaveAttribute("aria-checked", "false");
  await addRun(page, join(directory, "demo", "training"));
  await addRun(page, join(alternate, "other-run"));
  const loss = page.locator('[data-metric="loss"]');
  await expect(loss.getByLabel("loss legend")).toContainText("training");
  await expect(loss.getByLabel("loss legend")).toContainText("other-run");
  const controlsStarted = Date.now();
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
  await page.getByRole("button", {name: "One column", exact: true}).click();
  await expect(page.getByRole("button", {name: "One column", exact: true})).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("tab", {name: "Wall time", exact: true}).click();
  await expect(loss.locator("canvas").first()).toBeVisible();
  await page.getByLabel("Search metrics").fill("accuracy");
  await expect(page.locator('[data-metric-slot="loss"]')).toHaveCount(0);
  await expect(page.locator(".chart-card")).toHaveCount(1);
  await page.getByLabel("Search metrics").press("Escape");
  await expect(loss).toBeVisible();
  expect(Date.now() - controlsStarted).toBeLessThan(4000);
});

test("pages each namespace by six, filters instantly, and reuses completed pages", async ({page}) => {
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
  await expect(page.getByRole("switch", {name: "Live"})).toHaveAttribute("aria-checked", "false");
  await addRun(page, join(directory, "demo", "training"));
  await expect(page.locator("[data-metric-slot]")).toHaveCount(13);
  await expect(page.getByRole("region", {name: "train metrics"}).locator("[data-metric-slot]")).toHaveCount(6);
  await expect(page.getByRole("region", {name: "eval metrics"}).locator("[data-metric-slot]")).toHaveCount(6);
  await expect(page.getByRole("region", {name: "Other metrics"}).locator("[data-metric-slot]")).toHaveCount(1);
  await expect(page.locator(".chart-card canvas").first()).toBeVisible();
  const retainedCanvas = await page.locator('[data-metric="eval/m00"] canvas').first().elementHandle();
  await page.getByRole("button", {name: "Next train page", exact: true}).click();
  await expect(page.getByLabel("train page", {exact: true})).toHaveText("2 / 5");
  const sticky = page.getByTestId("curve-toolbar-sticky");
  const spacing = await sticky.evaluate(element => {
    const style = getComputedStyle(element);
    return {top: parseFloat(style.paddingTop), bottom: parseFloat(style.paddingBottom), left: parseFloat(style.paddingLeft)};
  });
  expect(spacing.top).toBeGreaterThanOrEqual(8);
  expect(spacing.bottom).toBeGreaterThanOrEqual(8);
  expect(spacing.left).toBeGreaterThan(0);
  await page.getByLabel("Search metrics").focus();
  const fieldBox = (await page.getByLabel("Search metrics").boundingBox())!;
  const toolbarBox = (await page.getByTestId("curve-toolbar").boundingBox())!;
  expect(fieldBox.x - toolbarBox.x).toBeGreaterThanOrEqual(4);
  expect(fieldBox.y - toolbarBox.y).toBeGreaterThanOrEqual(4);
  await page.getByRole("button", {name: "Previous train page", exact: true}).click();
  await page.locator('[data-metric="eval/m00"]').scrollIntoViewIfNeeded();
  expect(await retainedCanvas!.evaluate(node => node.isConnected)).toBe(true);
  expect(await page.locator(".chart-card").count()).toBeLessThan(48);
  expect(requests.every(batch => batch.length <= 6)).toBe(true);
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
  await expect(page.locator("[data-metric-slot]")).toHaveCount(13);
  const loaded = requests.length;
  await page.getByLabel("Search metrics").fill("train/m28");
  await expect(page.locator('[data-metric="train/m28"]')).toContainText("skipped");
  expect(requests.length).toBe(loaded);
  const row = page.locator(".run").first();
  expect((await row.boundingBox())!.height).toBeLessThan(42);
  await page.getByLabel("Search metrics").press("Escape");
  await expect(page.getByLabel("train page", {exact: true})).toHaveText("1 / 5");
  await page.getByRole("button", {name: "Next train page", exact: true}).click();
  await expect(page.getByLabel("train page", {exact: true})).toHaveText("2 / 5");
  await expect(page.locator('[data-metric-slot="train/m06"]')).toBeVisible();
  await page.getByRole("button", {name: "Previous train page", exact: true}).click();
  await expect(page.getByLabel("train page", {exact: true})).toHaveText("1 / 5");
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
  await expect(page.getByRole("switch", {name: "Live"})).toHaveAttribute("aria-checked", "false");
  await addRun(page, root);
  const loss = page.locator('[data-metric="loss"]');
  await expect(loss).toHaveAttribute("data-series-points", "3");
  await expect(page.getByLabel("Loading loss", {exact: true})).toHaveCount(0);
  await expect.poll(async () => Number(await loss.locator(".uplot").getAttribute("data-y-max"))).toBeGreaterThan(5);
  expect(Number(await loss.locator(".uplot").getAttribute("data-y-min"))).toBeLessThan(1);
  const initialRequests = historyRequests;
  await page.getByRole("button", {name: "Settings for loss", exact: true}).click();
  let dialog = page.getByRole("dialog", {name: "Chart settings"});
  await dialog.getByLabel("EMA weight", {exact: true}).fill("0.5");
  await dialog.getByLabel("Y minimum", {exact: true}).fill("0");
  await dialog.getByLabel("Y maximum", {exact: true}).fill("6");
  await dialog.getByLabel("Chart height", {exact: true}).fill("320");
  await dialog.getByRole("combobox", {name: "Data points", exact: true}).click();
  await page.getByRole("option", {name: "Show", exact: true}).click();
  await dialog.getByRole("button", {name: "Apply settings", exact: true}).click();
  await expect(dialog).not.toBeVisible();
  await expect(loss).toHaveAttribute("data-smoothing", "0.5");
  await expect(loss).toHaveAttribute("data-points", "show");
  await hoverCurve(page, "loss");
  await expect(loss.getByRole("tooltip")).toContainText("3.5");
  await expect(loss.getByRole("tooltip")).toContainText("EMA 0.5");
  await expect(loss.locator(".uplot")).toHaveAttribute("data-y-min", "0");
  await expect(loss.locator(".uplot")).toHaveAttribute("data-y-max", "6");
  expect((await loss.locator(".uplot").boundingBox())!.height).toBe(320);
  await expect(page.locator('[data-metric="reward"]')).toHaveAttribute("data-smoothing", "0");
  expect(historyRequests).toBe(initialRequests);
  await page.getByRole("button", {name: "Settings for loss", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Chart settings"});
  const downloadEvent = page.waitForEvent("download");
  await dialog.getByRole("button", {name: "Export PNG", exact: true}).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe("loss.png");
  expect((await readFile((await download.path())!)).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
  await page.reload();
  await expect(page.getByRole("switch", {name: "Live"})).toHaveAttribute("aria-checked", "false");
  await expect(loss).toHaveAttribute("data-smoothing", "0.5");
  await hoverCurve(page, "loss");
  await expect(loss.getByRole("tooltip")).toContainText("3.5");
  const requestsBeforeLog = historyRequests;
  await page.getByRole("button", {name: "Settings for log_metric", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Chart settings"});
  await dialog.getByRole("combobox", {name: "Y scale", exact: true}).click();
  await page.getByRole("option", {name: "Logarithmic", exact: true}).click();
  await dialog.getByLabel("Y minimum", {exact: true}).fill("0");
  await dialog.getByRole("button", {name: "Apply settings", exact: true}).click();
  await expect(dialog.getByRole("alert")).toContainText("positive");
  await dialog.getByLabel("Y minimum", {exact: true}).fill("");
  await dialog.getByRole("button", {name: "Apply settings", exact: true}).click();
  const logarithmic = page.locator('[data-metric="log_metric"]');
  await expect(logarithmic).toHaveAttribute("data-y-scale", "log");
  await expect(logarithmic).toHaveAttribute("data-series-points", "1");
  await hoverCurve(page, "log_metric");
  await expect(logarithmic.getByRole("tooltip")).toContainText("10");
  expect(Number(await logarithmic.locator(".uplot").getAttribute("data-y-min"))).toBeGreaterThan(0);
  expect(historyRequests).toBe(requestsBeforeLog);
  await page.getByRole("button", {name: "Settings for loss", exact: true}).click();
  dialog = page.getByRole("dialog", {name: "Chart settings"});
  await dialog.getByRole("button", {name: "Reset", exact: true}).click();
  await dialog.getByRole("button", {name: "Apply settings", exact: true}).click();
  await expect(loss).toHaveAttribute("data-smoothing", "0");
  await hoverCurve(page, "loss");
  await expect(loss.getByRole("tooltip")).toContainText("5");
  await expect.poll(async () => Number(await loss.locator(".uplot").getAttribute("data-y-max"))).toBeGreaterThan(5);
  expect((await loss.locator(".uplot").boundingBox())!.height).toBe(220);
  expect(errors).toEqual([]);
});

test("live appends update existing charts and do not reset the details panel", async ({page}) => {
  let historyRequests = 0;
  page.on("request", request => {if (new URL(request.url()).pathname === "/api/history/stream") historyRequests++;});
  await page.goto(address);
  await page.getByRole("switch", {name: "Live"}).click();
  await expect(page.getByRole("switch", {name: "Live"})).toHaveAttribute("aria-checked", "true");
  await addRun(page, join(directory, "demo", "training"));
  await hoverCurve(page, "loss");
  await expect(page.getByLabel("loss values")).toContainText("0.25");
  const canvas = await page.locator('[data-metric="loss"] canvas').first().elementHandle();
  const initialRequests = historyRequests;
  await page.waitForTimeout(3200);
  expect(historyRequests).toBe(initialRequests);
  await appendFile(join(directory, "demo", "training", "metrics.jsonl.parts", "00000001.jsonl"),
    '{"_step":3,"_time":4,"loss":0.125}\n');
  await expect(page.locator('[data-metric="loss"]')).toHaveAttribute("data-plot-points", "3", {timeout: 10_000});
  await hoverCurve(page, "loss");
  await expect(page.locator('[data-metric="loss"]').getByLabel("loss values")).toContainText("0.125", {timeout: 10_000});
  expect(await canvas!.evaluate(node => node.isConnected)).toBe(true);
  await page.getByRole("button", {name: "Details for training", exact: true}).click();
  await page.getByRole("tab", {name: "Spans", exact: true}).click();
  await expect(page.locator("#span-table")).toContainText("forward");
  await page.waitForTimeout(3200);
  await expect(page.getByRole("tab", {name: "Spans", exact: true})).toHaveAttribute("data-state", "active");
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
  await expect(page.getByRole("switch", {name: "Live"})).toHaveAttribute("aria-checked", "false");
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
  await expect(page.locator("[data-metric-slot]")).toHaveCount(6);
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
  await expect(page.locator('[data-metric="train/m006"]')).toHaveAttribute("data-series-points", "6001,6001", {timeout: 30_000});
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
  await expect(page.getByRole("heading", {name: "Runs", exact: true})).toBeVisible();
  const sessionCookie = (await context.cookies()).find(cookie => cookie.name.startsWith("et_session_"))!;
  expect(sessionCookie.httpOnly).toBe(true);
  expect(sessionCookie.sameSite).toBe("Strict");
  expect(sessionCookie.expires).toBeGreaterThan(Date.now() / 1000 + 20 * 24 * 60 * 60);
  expect(await page.evaluate(() => document.cookie)).not.toContain("et_session");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(key);
  await page.reload();
  await expect(page.getByRole("heading", {name: "Runs", exact: true})).toBeVisible();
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
  await expect(page.getByRole("switch", {name: "Live"})).toHaveAttribute("aria-checked", "false");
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
  const peerCursor = await accuracy.locator(".u-cursor-x").getAttribute("style");
  await hoverCurve(page, "loss");
  await expect(loss.getByRole("tooltip")).toContainText("training");
  await expect(loss.getByRole("tooltip")).toContainText("0.2");
  await expect(accuracy.getByRole("tooltip", {includeHidden: true})).not.toBeVisible();
  expect(await accuracy.locator(".u-cursor-x").getAttribute("style")).toBe(peerCursor);
  const tooltip = (await loss.getByRole("tooltip").boundingBox())!;
  expect(tooltip.x).toBeGreaterThanOrEqual(plot.x);
  expect(tooltip.x + tooltip.width).toBeLessThanOrEqual(plot.x + plot.width);
  await page.getByRole("heading", {name: "Runs", exact: true}).hover();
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
  await expect(page.getByRole("switch", {name: "Live"})).toHaveAttribute("aria-checked", "false");
  await addRun(page, root);
  await expect(page.getByRole("checkbox", {name: "actual-r15-run", exact: true})).toBeVisible();
  const card = page.locator(`[data-metric="${metric}"]`);
  await expect(card).toHaveAttribute("data-series-points", "31");
  await expect.poll(async () => card.locator("canvas").first().evaluate(canvas => {
    const legend = canvas.closest("[data-metric]")!.querySelector('[aria-label$=" legend"] span')!;
    const rgb = getComputedStyle(legend).backgroundColor.match(/\d+/g)!.slice(0, 3).map(Number);
    const ctx = (canvas as HTMLCanvasElement).getContext("2d")!;
    const pixels = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data;
    let matching = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] > 100 && rgb.every((value, channel) => Math.abs(value - pixels[i + channel]) < 15)) matching++;
    }
    return matching;
  })).toBeGreaterThan(50);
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
    await expect(page.getByRole("switch", {name: "Live"})).toHaveAttribute("aria-checked", "false");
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
    await expect(page.getByRole("switch", {name: "Live"})).toHaveAttribute("aria-checked", "false");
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
