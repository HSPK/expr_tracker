import {test, expect} from "@playwright/test";
import {mkdir, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {setupViewer, addRun, hoverCurve, inspectRun, setFigureSource, removeRun} from "./viewer-fixtures";

let directory: string;
let address: string;
let alternate: string;
let key: string;
const {reorderRun} = setupViewer(fixture => { ({directory, address, alternate, key} = fixture); });

test("chart fractions persist without replacing canvases and fit narrow viewports", async ({page}) => {
  const run = join(directory, "fractional-widths");
  await mkdir(run);
  await writeFile(join(run, "metrics.train-r0.jsonl"), '{"_step":0,"width/a":1,"width/b":2,"width/c":3,"width/d":4}\n{"_step":1,"width/a":2,"width/b":3,"width/c":4,"width/d":5}\n');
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
  await expect(page.locator(".chart-card")).toContainText("1 non-finite value");
  await inspectRun(page, "training");
  await page.getByRole("tab", {name: "Records", exact: true}).click();
  await expect(page.locator("#table")).toContainText("NaN");
  await expect(page.locator("#table")).toContainText("0.25");
  await page.getByRole("tab", {name: "Config & summary", exact: true}).click();
  await expect(page.locator("#config")).toContainText("learning_rate");
  expect(errors).toEqual([]);
});

test("recovers chart metadata from a proxy HTML response and reports persistent failures explicitly", async ({page}) => {
  let failing = false;
  let injected = false;
  await page.route("**/api/run?**", async route => {
    if (!injected || failing) {
      injected = true;
      await route.fulfill({status: 502, contentType: "text/html", body: "<!DOCTYPE html><title>Bad Gateway</title>"});
    } else await route.continue();
  });
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await expect(page.locator('[data-metric="loss"]')).toHaveAttribute("data-series-points", "2");
  await expect(page.locator("#error")).not.toBeVisible();
  expect(injected).toBe(true);
  failing = true;
  await page.getByRole("button", {name: "Refresh", exact: true}).click();
  await expect(page.locator("#error")).toContainText("/api/run: HTML returned instead of JSON (HTTP 502)");
  await expect(page.locator("#error")).not.toContainText("SyntaxError");
  failing = false;
  await page.getByRole("button", {name: "Refresh", exact: true}).click();
  await expect(page.locator("#error")).not.toBeVisible();
  await expect(page.locator('[data-metric="loss"]')).toHaveAttribute("data-series-points", "2");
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
  await page.getByRole("menuitem", {name: "Add experiment", exact: true}).click();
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
  const syncedSource = other.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === "/api/history/stream" && url.searchParams.get("file") === "metrics.eval.jsonl" && response.ok();
  });
  await setFigureSource(page, "loss", "eval");
  await syncedSource;
  await expect(other.locator('[data-figure-id="loss"]')).not.toContainText("eval · Step");
  await other.getByRole("button", {name: "Settings for loss", exact: true}).click();
  await expect(other.getByRole("combobox", {name: "Figure source", exact: true})).toHaveText("eval");
  await other.getByRole("button", {name: "Cancel", exact: true}).click();
  await page.reload();
  await expect(page.locator(".run")).toHaveCount(2);
  await expect(page.locator(".run [role=checkbox][data-state=checked]")).toHaveCount(1);
  await page.getByRole("button", {name: "Add run directory", exact: true}).click();
  await page.getByRole("menuitem", {name: "Add experiment", exact: true}).click();
  await expect(page.getByLabel("Server directory path")).toHaveValue(join(alternate, "other-run"));
  await page.getByRole("button", {name: "Cancel", exact: true}).click();
  await removeRun(other, "training");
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
  await setFigureSource(page, "loss", "eval");
  await page.getByRole("checkbox", {name: "training", exact: true}).uncheck();
  await expect(page.getByRole("checkbox", {name: "training", exact: true})).toBeEnabled();
  const color = await page.getByRole("checkbox", {name: "other-run", exact: true}).getAttribute("style");
  await page.reload();
  await expect(page.locator(".run")).toHaveCount(2);
  await expect(page.getByRole("checkbox", {name: "training", exact: true})).not.toBeChecked();
  await expect(page.getByRole("checkbox", {name: "other-run", exact: true})).toBeChecked();
  await expect(page.getByRole("checkbox", {name: "other-run", exact: true})).toHaveAttribute("style", color!);
  await page.getByRole("button", {name: "Settings for loss", exact: true}).click();
  await expect(page.getByRole("combobox", {name: "Figure source", exact: true})).toHaveText("eval");
  await page.getByRole("button", {name: "Cancel", exact: true}).click();
  await expect(page.locator('[data-metric="accuracy"]')).toHaveAttribute("data-plot-points", "1");
  await removeRun(page, "training");
  await expect(page.locator(".run")).toHaveCount(1);
  await expect(page.getByRole("checkbox", {name: "other-run", exact: true})).toBeEnabled();
  await page.reload();
  await expect(page.locator(".run")).toHaveCount(1);
  await expect(page.getByRole("checkbox", {name: "other-run", exact: true})).toBeChecked();
});

test("cancelling directory selection leaves the active root unchanged", async ({page}) => {
  await page.goto(address);
  await page.getByRole("button", {name: "Add run directory", exact: true}).click();
  await page.getByRole("menuitem", {name: "Add experiment", exact: true}).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Server directory path")).toHaveValue(directory);
  await dialog.getByLabel("Server directory path").fill(alternate);
  await dialog.getByRole("button", {name: "Go", exact: true}).click();
  await expect(dialog.getByLabel("Server directory path")).toHaveValue(alternate);
  await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
  await expect(page.locator(".run")).toHaveCount(0);
  await page.getByRole("button", {name: "Add run directory", exact: true}).click();
  await page.getByRole("menuitem", {name: "Add experiment", exact: true}).click();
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
  await panel.getByRole("button", {name: "Resize Runs panel", exact: true}).press("Shift+ArrowRight");
  const width = (await panel.boundingBox())!.width;
  await panel.getByRole("button", {name: "Collapse Runs panel", exact: true}).click();
  await page.reload();
  const expand = panel.getByRole("button", {name: "Expand Runs panel", exact: true});
  await expect(expand).toBeVisible();
  await expect(panel.getByRole("checkbox")).toHaveCount(2);
  await expand.click();
  expect((await panel.boundingBox())!.width).toBe(width);
  await page.reload();
  await expect(panel.getByRole("button", {name: "Collapse Runs panel", exact: true})).toBeVisible();
  expect((await panel.boundingBox())!.width).toBe(width);
  await panel.getByLabel("Search runs", {exact: true}).fill("training");
  await panel.getByRole("button", {name: "Collapse Runs panel", exact: true}).click();
  await page.setViewportSize({width: 390, height: 844});
  await expect(page.getByLabel("Search runs", {exact: true})).not.toBeVisible();
  await expect(page.getByLabel("Search metrics", {exact: true})).toBeVisible();
  await expect(panel.getByRole("checkbox")).toHaveCount(2);
  await expect(panel.getByRole("button", {name: "Settings for experiment training", exact: true})).toHaveCount(0);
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
  await expect(panel.getByRole("button", {name: "Settings for experiment other-run", exact: true})).toBeVisible();
  await page.reload();
  await expect(manage).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("button", {name: "Settings for experiment training", exact: true})).toBeVisible();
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
  await writeFile(join(root, "metrics.train-r0.jsonl"), '{"_step":0,"train/loss":1,"eval/reward":0.2}\n{"_step":1,"train/loss":0.5,"eval/reward":0.4}\n');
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
    context.fillStyle = "#000";
    context.fillRect(0, 0, 1, 1);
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
  await writeFile(join(extra, "metrics.train-r0.jsonl"), '{"_step":0,"loss":0.5}\n');
  await addRun(page, extra);
  await expect(panel.getByRole("checkbox")).toHaveCount(3);
  await expect(panel.getByRole("checkbox", {name: "rail-added", exact: true})).toBeChecked();
  await expand.click();
  await expect(panel.getByLabel("Search runs", {exact: true})).toHaveValue("");
  await expect(panel.getByRole("checkbox")).toHaveCount(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
