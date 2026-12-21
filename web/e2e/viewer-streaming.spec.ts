import {test, expect} from "@playwright/test";
import {appendFile, mkdir, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {setupViewer, addRun, hoverCurve, paintedCurvePixels, inspectRun, setFigureAxis} from "./viewer-fixtures";
import type {Run} from "../src/api";
import type {WorkspaceRun} from "../src/metric-chart";

let directory: string;
let address: string;
let alternate: string;
let key: string;
setupViewer(fixture => { ({directory, address, alternate, key} = fixture); });

test("starts six independent trajectories before any stream finishes", async ({page, context}) => {
  const runs: WorkspaceRun[] = [];
  for (let i = 0; i < 6; i++) {
    const root = join(directory, `parallel-${i}`);
    await mkdir(root);
    await writeFile(join(root, "metrics.train-r0.jsonl"), '{"_step":0,"loss":1}\n{"_step":1,"loss":0.5}\n');
    const response = await context.request.get(`${address}/api/runs`, {params: {root}});
    expect(response.ok()).toBe(true);
    const discovered: Run[] = await response.json();
    runs.push({...discovered[0], color: "#8b9eff", source: "metrics.train-r0.jsonl"});
  }
  const workspace = await (await context.request.get(`${address}/api/workspace`)).json();
  expect((await context.request.put(`${address}/api/workspace`, {data: {...workspace, runs, selected: runs.map(run => run.id)}})).ok()).toBe(true);
  const started = new Set<string>();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {release = resolve;});
  await page.route("**/api/history/stream?*", async route => {
    started.add(new URL(route.request().url()).searchParams.get("run")!);
    await gate;
    await route.continue();
  });
  try {
    await page.goto(address);
    await expect.poll(() => started.size).toBe(6);
  } finally {release();}
  await expect(page.locator('[data-metric="loss"]')).toHaveAttribute("data-series-points", "2,2,2,2,2,2");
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
  await appendFile(join(directory, "demo", "training", "metrics.train-r0.jsonl.parts", "00000001.jsonl"),
    '{"_step":3,"_time":4,"loss":0.125}\n');
  await expect(page.locator('[data-metric="loss"]')).toHaveAttribute("data-plot-points", "3", {timeout: 10_000});
  await hoverCurve(page, "loss");
  await expect(page.locator('[data-metric="loss"]').getByLabel("loss values").locator(".font-mono")).toHaveText("0.125", {timeout: 10_000});
  expect(await canvas!.evaluate(node => node.isConnected)).toBe(true);
  await inspectRun(page, "training");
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
  const file = join(root, "metrics.train-r0.jsonl");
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
    await writeFile(join(path, "metrics.train-r0.jsonl"), rows.join("\n") + "\n");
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
  const html = page.locator("html");
  async function chooseTheme(name: string) {
    await page.getByRole("button", {name: /^Theme:/}).click();
    await page.getByRole("menuitem", {name, exact: true}).click();
  }
  await page.emulateMedia({colorScheme: "light"});
  await expect(page.getByRole("button", {name: "Theme: auto"})).toBeVisible();
  await chooseTheme("Dark");
  await page.reload();
  await expect(html).toHaveCSS("color-scheme", "dark");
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
  await chooseTheme("Light");
  await page.emulateMedia({colorScheme: "dark"});
  await expect(html).toHaveCSS("color-scheme", "light");
  await chooseTheme("Auto");
  await expect(html).toHaveCSS("color-scheme", "dark");
  await page.emulateMedia({colorScheme: "light"});
  await expect(html).toHaveCSS("color-scheme", "light");
  expect(await canvas!.evaluate(node => node.isConnected)).toBe(true);
  await page.getByRole("button", {name: "Sign out", exact: true}).click();
  await expect(page.getByLabel("Access key", {exact: true})).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Access key", {exact: true})).toBeVisible();
  await expect(page.getByRole("button", {name: "Theme: auto"})).toBeVisible();
  await page.emulateMedia({colorScheme: "dark"});
  await expect(html).toHaveCSS("color-scheme", "dark");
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
  await setFigureAxis(page, "loss", "Relative time");
  const peerCursor = await accuracy.locator(".u-cursor-x").getAttribute("style");
  await hoverCurve(page, "loss", 0);
  await expect(loss.getByRole("tooltip")).toContainText("training");
  await expect(loss.getByRole("tooltip")).toContainText("0.2");
  await expect(accuracy.getByRole("tooltip", {includeHidden: true})).not.toBeVisible();
  expect(await accuracy.locator(".u-cursor-x").getAttribute("style")).toBe(peerCursor);
  const tooltip = (await loss.getByRole("tooltip").boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(tooltip.x).toBeGreaterThanOrEqual(0);
  expect(tooltip.x + tooltip.width).toBeLessThanOrEqual(viewport.width);
  expect(tooltip.y).toBeGreaterThanOrEqual(0);
  expect(tooltip.y + tooltip.height).toBeLessThanOrEqual(viewport.height);
  const currentPlot = (await loss.getByRole("img").boundingBox())!;
  expect(tooltip.x >= currentPlot.x + currentPlot.width || tooltip.x + tooltip.width <= currentPlot.x ||
    tooltip.y >= currentPlot.y + currentPlot.height || tooltip.y + tooltip.height <= currentPlot.y).toBe(true);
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
