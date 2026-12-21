import {test, expect, type Page} from "@playwright/test";
import {join} from "node:path";
import {mkdir, writeFile} from "node:fs/promises";
import {setupViewer, addRun, hoverChart, hoverCurve, inspectRun} from "./viewer-fixtures";

let directory: string;
let alternate: string;
let address: string;
let key: string;
const {addAggregationRuns} = setupViewer(fixture => {({directory, alternate, address, key} = fixture);});

async function createGroup(page: Page, name: string, expand = true) {
  await page.getByRole("button", {name: "Add run directory", exact: true}).hover();
  await page.getByRole("menuitem", {name: "Add experiment group", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Add experiment group", exact: true});
  await dialog.getByLabel("Group name", {exact: true}).fill(name);
  await dialog.getByRole("button", {name: "Save", exact: true}).click();
  await expect(dialog).not.toBeVisible();
  const toggle = page.getByRole("button", {name: `Expand group ${name}`, exact: true});
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  if (expand) await toggle.click();
}

async function moveToGroup(page: Page, run: string, group: string) {
  await page.locator(".run").filter({hasText: run}).click({button: "right"});
  await page.getByRole("menuitem", {name: "Move to group", exact: true}).hover();
  await page.getByRole("menuitem", {name: group, exact: true}).click();
}

test("groups start collapsed and restore independent expansion after reload and temporary search", async ({page}) => {
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await addRun(page, join(alternate, "other-run"));
  await createGroup(page, "First", false);
  await createGroup(page, "Second", false);
  await moveToGroup(page, "training", "First");
  await moveToGroup(page, "other-run", "Second");
  const first = page.getByRole("region", {name: "Experiment group First", exact: true});
  const second = page.getByRole("region", {name: "Experiment group Second", exact: true});
  await expect(first.locator(".run")).toHaveCount(0);
  await expect(second.locator(".run")).toHaveCount(0);
  await expect(page.locator('[data-metric="loss"]')).toHaveAttribute("data-series-points", "2,1");
  await first.getByRole("button", {name: "Expand group First", exact: true}).click();
  await page.reload();
  await expect(first.getByRole("checkbox", {name: "training", exact: true})).toBeChecked();
  await expect(second.getByRole("button", {name: "Expand group Second", exact: true})).toHaveAttribute("aria-expanded", "false");
  const search = page.getByLabel("Search runs", {exact: true});
  await search.fill("other-run");
  await expect(second.getByRole("checkbox", {name: "other-run", exact: true})).toBeVisible();
  await search.clear();
  await expect(second.locator(".run")).toHaveCount(0);
  await first.getByRole("button", {name: "Collapse group First", exact: true}).click();
  await second.getByRole("button", {name: "Expand group Second", exact: true}).click();
  await page.getByRole("button", {name: "Collapse Runs panel", exact: true}).click();
  await page.reload();
  await page.getByRole("button", {name: "Expand Runs panel", exact: true}).click();
  await expect(first.getByRole("button", {name: "Expand group First", exact: true})).toHaveAttribute("aria-expanded", "false");
  await expect(second.getByRole("checkbox", {name: "other-run", exact: true})).toBeChecked();
});

test("group toggles remain usable and warn when expansion cannot be saved", async ({page}) => {
  await page.addInitScript(() => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === "et-run-groups-v1") throw new DOMException("Storage unavailable", "QuotaExceededError");
      save.call(this, key, value);
    };
  });
  await page.goto(address);
  await createGroup(page, "Unsaved", false);
  await expect(page.getByRole("status").filter({hasText: "Unable to save group state"})).toBeVisible();
  await page.getByRole("button", {name: "Expand group Unsaved", exact: true}).click();
  await expect(page.getByRole("button", {name: "Collapse group Unsaved", exact: true})).toBeVisible();
});

test("groups experiments, toggles mixed selections, and dissolves without removing members", async ({page}) => {
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await addRun(page, join(alternate, "other-run"));
  await createGroup(page, "Baselines");
  await moveToGroup(page, "training", "Baselines");
  await moveToGroup(page, "other-run", "Baselines");
  const group = page.getByRole("region", {name: "Experiment group Baselines", exact: true});
  await expect(group.locator(".run")).toHaveCount(2);
  await group.getByRole("checkbox", {name: "training", exact: true}).uncheck();
  await expect(group.getByRole("checkbox", {name: "Show group Baselines", exact: true})).toHaveAttribute("aria-checked", "mixed");
  await group.getByRole("button", {name: "Actions for group Baselines", exact: true}).click();
  await page.getByRole("menuitem", {name: "Hide group", exact: true}).click();
  await expect(group.locator(".run [role=checkbox][data-state=checked]")).toHaveCount(0);
  await group.getByRole("checkbox", {name: "Show group Baselines", exact: true}).check();
  await expect(group.locator(".run [role=checkbox][data-state=checked]")).toHaveCount(2);
  await page.reload();
  await expect(group.locator(".run")).toHaveCount(2);
  await expect(group.getByRole("checkbox", {name: "Show group Baselines", exact: true})).toBeChecked();
  await group.getByRole("button", {name: "Collapse group Baselines", exact: true}).click({button: "right"});
  await page.getByRole("menuitem", {name: "Rename group", exact: true}).click();
  await page.getByRole("dialog").getByLabel("Group name", {exact: true}).fill("Renamed");
  await page.getByRole("dialog").getByRole("button", {name: "Save", exact: true}).click();
  const renamed = page.getByRole("region", {name: "Experiment group Renamed", exact: true});
  await renamed.getByRole("button", {name: "Actions for group Renamed", exact: true}).click();
  await page.getByRole("menuitem", {name: "Dissolve group (keep experiments)", exact: true}).click();
  await expect(renamed).toHaveCount(0);
  await expect(page.locator(".run")).toHaveCount(2);
  await expect(page.locator(".run [role=checkbox][data-state=checked]")).toHaveCount(2);
});

test("sidebar selection stays interactive while saves and metadata are blocked", async ({page}) => {
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await addRun(page, join(alternate, "other-run"));
  await createGroup(page, "Immediate");
  await moveToGroup(page, "training", "Immediate");
  await moveToGroup(page, "other-run", "Immediate");
  const group = page.getByRole("checkbox", {name: "Show group Immediate", exact: true});
  const training = page.getByRole("checkbox", {name: "training", exact: true});
  const other = page.getByRole("checkbox", {name: "other-run", exact: true});
  const workspace = page.getByRole("button", {name: "Workspace", exact: true});
  await expect(workspace).toBeEnabled();
  let resume!: () => void;
  const blocked = new Promise<void>(resolve => {resume = resolve;});
  let saves = 0;
  await page.route("**/api/workspace", async route => {
    if (route.request().method() === "PUT" && ++saves === 1) await blocked;
    await route.continue();
  });
  await page.route("**/api/run?**", async route => {await blocked; await route.continue();});
  try {
    await training.uncheck();
    await expect.poll(() => saves).toBe(1);
    await expect(group).toHaveAttribute("aria-checked", "mixed");
    await expect(training).toBeEnabled();
    await expect(training).toHaveCSS("transition-duration", "0s");
    await other.uncheck();
    await expect(group).not.toBeChecked();
    await group.check();
    await expect(training).toBeChecked();
    await expect(other).toBeChecked();
    await other.uncheck();
    await expect(group).toHaveAttribute("aria-checked", "mixed");
    await expect(other).not.toBeChecked();
    expect(saves).toBe(1);
  } finally {resume();}
  await expect.poll(() => saves).toBe(2);
  await expect(workspace).toBeEnabled();
  await page.reload();
  await expect(training).toBeChecked();
  await expect(other).not.toBeChecked();
  await expect(group).toHaveAttribute("aria-checked", "mixed");
});

test("aliases survive metadata refresh and Info opens centered with the original name", async ({page}) => {
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await page.getByRole("button", {name: "Settings for experiment training", exact: true}).click();
  const settings = page.getByRole("dialog", {name: "Experiment settings", exact: true});
  await settings.getByLabel("Alias", {exact: true}).fill("Baseline A");
  await settings.getByRole("button", {name: "Save", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Rename experiment alias", exact: true});
  await expect(dialog.locator('[data-slot="dialog-description"]:visible')).toHaveCount(0);
  await expect(page.locator(".run-name")).toHaveText("Baseline A");
  await page.getByRole("button", {name: "Refresh", exact: true}).click();
  await page.reload();
  await expect(page.locator(".run-name")).toHaveText("Baseline A");
  await expect(page.getByLabel("loss legend", {exact: true})).toContainText("Baseline A");
  await inspectRun(page, "Baseline A");
  const info = page.getByRole("dialog", {name: "Baseline A", exact: true});
  await expect(info).toContainText("Original name: training");
  await expect(page.locator('[data-slot="sheet-content"]')).toHaveCount(0);
  const bounds = (await info.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(bounds.x + bounds.width / 2).toBeCloseTo(viewport.width / 2, 0);
  expect(bounds.y + bounds.height / 2).toBeCloseTo(viewport.height / 2, 0);
  await info.getByRole("button", {name: "Close", exact: true}).click();
  await page.getByRole("button", {name: "Actions for Baseline A", exact: true}).click();
  await page.getByRole("menuitem", {name: "Rename alias", exact: true}).click();
  await dialog.getByLabel("Alias", {exact: true}).fill("");
  await dialog.getByRole("button", {name: "Save", exact: true}).click();
  await expect(page.locator(".run-name")).toHaveText("training");
});

test("adds directly into a group and preserves menu access on mobile", async ({page}) => {
  await page.goto(address);
  await createGroup(page, "New group");
  const group = page.getByRole("region", {name: "Experiment group New group", exact: true});
  await group.getByRole("button", {name: "Add experiment", exact: true}).click();
  const picker = page.getByRole("dialog", {name: "Add run", exact: true});
  await expect(picker.getByLabel("Server directory path")).toBeEnabled();
  await picker.getByLabel("Server directory path").fill(join(directory, "demo", "training"));
  await picker.getByRole("button", {name: "Go", exact: true}).click();
  await picker.getByRole("button", {name: "Add this run", exact: true}).click();
  await expect(group.locator(".run")).toHaveCount(1);
  await page.setViewportSize({width: 390, height: 844});
  await page.getByRole("button", {name: "Run and metric controls", exact: true}).click();
  await group.getByRole("button", {name: "Actions for training", exact: true}).click();
  await page.getByRole("menuitem", {name: "Info", exact: true}).click();
  await expect(page.getByRole("dialog", {name: "training", exact: true})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("context actions reuse chart controls and leave inputs native", async ({page}) => {
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  const chart = page.locator('[data-metric="loss"]').first();
  await chart.click({button: "right"});
  await page.getByRole("menuitem", {name: "Pin chart", exact: true}).click();
  await expect(page.getByRole("region", {name: "Pinned metrics", exact: true})).toBeVisible();
  await page.getByRole("region", {name: "Pinned metrics", exact: true}).locator(".chart-card").click({button: "right"});
  await page.getByRole("menuitem", {name: "Chart settings", exact: true}).click();
  await expect(page.getByRole("dialog", {name: "Edit chart", exact: true})).toBeVisible();
  await page.getByRole("dialog").getByRole("button", {name: "Cancel", exact: true}).click();
  await page.getByLabel("Search runs", {exact: true}).click({button: "right"});
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.locator("#runs").dispatchEvent("contextmenu", {button: 2, clientX: 120, clientY: 220});
  await page.getByRole("menuitem", {name: "Hide all experiments", exact: true}).click();
  await expect(page.locator("#empty")).toBeVisible();
});

test("keyboard menus report failed alias saves and allow retry without losing the original name", async ({page}) => {
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  const actions = page.getByRole("button", {name: "Actions for training", exact: true});
  await actions.focus();
  await actions.press("ArrowDown");
  await page.getByRole("menuitem", {name: "Rename alias", exact: true}).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", {name: "Rename experiment alias", exact: true});
  await dialog.getByLabel("Alias", {exact: true}).fill("Retry alias");
  await page.route("**/api/workspace", async route => {
    if (route.request().method() === "PUT") await route.fulfill({status: 500, json: {error: "Save unavailable"}});
    else await route.continue();
  });
  await dialog.getByRole("button", {name: "Save", exact: true}).click();
  await expect(dialog.getByRole("alert")).toContainText("Unable to save");
  await expect(page.locator(".run-name")).toHaveText("training");
  await page.unroute("**/api/workspace");
  await dialog.getByRole("button", {name: "Save", exact: true}).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.locator(".run-name")).toHaveText("Retry alias");
  const other = await page.context().newPage();
  await other.goto(address);
  await expect(other.locator(".run-name")).toHaveText("Retry alias");
  await other.close();
});

test("group rows match experiment spacing and hover actions while the rail shows only groups and solo runs", async ({page}) => {
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await addRun(page, join(alternate, "other-run"));
  await createGroup(page, "Baselines");
  await moveToGroup(page, "training", "Baselines");
  const panel = page.getByRole("complementary", {name: "Runs panel", exact: true});
  const group = page.getByRole("region", {name: "Experiment group Baselines", exact: true});
  const header = group.locator(".group-row");
  await page.mouse.move(1100, 20);
  await expect(header.locator(".run-actions")).toHaveCSS("opacity", "0");
  await header.hover();
  await expect(header.locator(".run-actions")).toHaveCSS("opacity", "1");
  const groupBox = (await header.boundingBox())!;
  const memberBox = (await group.locator(".run").boundingBox())!;
  const soloBox = (await page.locator(".run").filter({hasText: "other-run"}).boundingBox())!;
  expect(groupBox.height).toBe(memberBox.height);
  expect(soloBox.height).toBe(memberBox.height);
  expect(memberBox.y - groupBox.y - groupBox.height).toBeCloseTo(soloBox.y - memberBox.y - memberBox.height, 0);
  await expect(panel.getByText("Ungrouped", {exact: true})).toHaveCount(0);
  await panel.getByRole("button", {name: "Collapse Runs panel", exact: true}).click();
  await expect(panel.getByRole("checkbox")).toHaveCount(2);
  await expect(panel.getByRole("checkbox", {name: "training", exact: true})).toHaveCount(0);
  const checkbox = panel.getByRole("checkbox", {name: "Show group Baselines", exact: true});
  await checkbox.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Baselines");
  await checkbox.uncheck();
  await expect(panel.getByRole("checkbox", {name: "other-run", exact: true})).toBeChecked();
  await checkbox.check();
  await panel.getByRole("button", {name: "Expand Runs panel", exact: true}).click();
  await expect(group.getByRole("checkbox", {name: "training", exact: true})).toBeChecked();
});

test("group settings persist one legend and color while preserving independent curves and original styles", async ({page, context}) => {
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await addRun(page, join(alternate, "other-run"));
  await createGroup(page, "Baselines");
  await moveToGroup(page, "training", "Baselines");
  await moveToGroup(page, "other-run", "Baselines");
  const before = await (await context.request.get(`${address}/api/workspace`)).json();
  const group = page.getByRole("region", {name: "Experiment group Baselines", exact: true});
  await group.getByRole("button", {name: "Settings for group Baselines", exact: true}).click();
  const settings = page.getByRole("dialog", {name: "Group settings", exact: true});
  await expect(settings.locator('[data-slot="dialog-description"]')).toHaveClass(/sr-only/);
  await settings.getByRole("switch", {name: "Use group color and label", exact: true}).check();
  await settings.getByLabel("Group color", {exact: true}).fill("#123abc");
  await settings.getByLabel("Legend label", {exact: true}).fill("Baseline curves");
  await settings.getByRole("button", {name: "Save", exact: true}).click();
  await expect(settings).not.toBeVisible();
  const legend = page.getByLabel("loss legend", {exact: true});
  await expect(legend).toHaveText("Baseline curves");
  await expect(page.locator('[data-metric="loss"]')).toHaveAttribute("data-series-points", "2,1");
  await hoverCurve(page, "loss");
  await expect(page.getByLabel("loss values", {exact: true})).toContainText("training");
  await expect(page.getByLabel("loss values", {exact: true})).toContainText("other-run");
  const after = await (await context.request.get(`${address}/api/workspace`)).json();
  expect(after.groups[0].style).toEqual({color: "#123abc", label: "Baseline curves"});
  expect(after.runs.map((run: {color: string}) => run.color)).toEqual(before.runs.map((run: {color: string}) => run.color));
  await page.reload();
  await expect(legend).toHaveText("Baseline curves");
  await group.getByRole("button", {name: "Settings for group Baselines", exact: true}).click();
  await expect(settings.getByLabel("Group color", {exact: true})).toHaveValue("#123abc");
  await settings.getByRole("switch", {name: "Use group color and label", exact: true}).uncheck();
  await settings.getByRole("button", {name: "Save", exact: true}).click();
  await expect(legend).toContainText("training");
  await expect(legend).toContainText("other-run");
  await expect(legend).not.toContainText("Baseline curves");
});

test("a unified group keeps overlay trajectories separate and exports a single group label", async ({page}) => {
  const chart = await addAggregationRuns(page, "styled-overlay");
  await createGroup(page, "Overlay group");
  await moveToGroup(page, "styled-overlay-1", "Overlay group");
  await moveToGroup(page, "styled-overlay-2", "Overlay group");
  await page.getByRole("button", {name: "Settings for group Overlay group", exact: true}).click();
  const groupSettings = page.getByRole("dialog", {name: "Group settings", exact: true});
  await groupSettings.getByRole("switch", {name: "Use group color and label", exact: true}).check();
  await groupSettings.getByRole("button", {name: "Save", exact: true}).click();
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  const chartSettings = page.getByRole("dialog", {name: "Edit chart", exact: true});
  await expect(chartSettings.locator('[data-slot="dialog-description"]')).toHaveClass(/sr-only/);
  await expect(chartSettings.locator("legend")).toHaveClass([/sr-only/, /sr-only/]);
  await chartSettings.getByRole("combobox", {name: "Source mode", exact: true}).click();
  await page.getByRole("option", {name: "Overlay", exact: true}).click();
  await chartSettings.getByLabel("Source pattern", {exact: true}).fill("rollout-*");
  await chartSettings.getByRole("button", {name: "Save changes", exact: true}).click();
  await expect(chart).toHaveAttribute("data-series-points", "3,2,3,3,3,3,3,3,3,2,3,3,3,3,3,3");
  await expect(chart.getByLabel("loss legend", {exact: true})).toHaveText("Overlay group");
  await page.evaluate(() => {
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    const labels: string[] = [];
    Object.assign(window, {exportedLabels: labels});
    CanvasRenderingContext2D.prototype.fillText = function(text, x, y, maxWidth) {
      labels.push(text);
      if (maxWidth === undefined) fillText.call(this, text, x, y);
      else fillText.call(this, text, x, y, maxWidth);
    };
  });
  await chart.click({button: "right"});
  const download = page.waitForEvent("download");
  await page.getByRole("menuitem", {name: "Export PNG", exact: true}).click();
  expect((await download).suggestedFilename()).toBe("loss.png");
  const labels = await page.evaluate(() => Reflect.get(window, "exportedLabels") as string[]);
  expect(labels.filter(label => label === "Overlay group")).toHaveLength(1);
  expect(labels.some(label => label.includes("styled-overlay"))).toBe(false);
  await page.getByRole("button", {name: "Settings for group Overlay group", exact: true}).click();
  await page.getByRole("switch", {name: "Merge trajectories into one continuous line", exact: true}).check();
  await page.getByRole("dialog", {name: "Group settings", exact: true}).getByRole("button", {name: "Save", exact: true}).click();
  await expect(chart).toHaveAttribute("data-series-points", "3,2,3,3,3,3,3,3");
  await hoverCurve(page, "loss");
  await expect(chart.getByRole("tooltip").locator('[data-tooltip-value="smoothed"]'))
    .toHaveText(["4", "6", "8", "10", "12", "14", "16", "18"]);
});

test("experiment colors support quick presets, custom colors and group overrides", async ({page, context}) => {
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  const row = page.locator(".run").filter({has: page.getByText("training", {exact: true})});
  await row.hover();
  await row.getByRole("button", {name: "Settings for experiment training", exact: true}).click();
  const picker = page.getByRole("dialog", {name: "Experiment settings", exact: true});
  await picker.getByRole("button", {name: "Use color #e5c76b", exact: true}).click();
  await picker.getByRole("button", {name: "Save", exact: true}).click();
  await expect(picker).toBeHidden();
  let workspace = await (await context.request.get(`${address}/api/workspace`)).json();
  expect(workspace.runs[0].color).toBe("#e5c76b");
  await row.click({button: "right"});
  await page.getByRole("menuitem", {name: "Change color", exact: true}).click();
  await picker.getByLabel("Color", {exact: true}).fill("#123abc");
  await picker.getByRole("button", {name: "Save", exact: true}).click();
  await expect(picker).toBeHidden();
  await page.reload();
  await page.setViewportSize({width: 390, height: 800});
  await page.getByRole("button", {name: "Run and metric controls", exact: true}).click();
  await row.hover();
  await row.getByRole("button", {name: "Settings for experiment training", exact: true}).click();
  await expect(picker.getByLabel("Color", {exact: true})).toHaveValue("#123abc");
  const box = (await picker.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await page.route("**/api/workspace", async route => {
    if (route.request().method() === "PUT") await route.fulfill({status: 500, json: {error: "Save unavailable"}});
    else await route.continue();
  });

  await picker.getByRole("button", {name: "Use color #e5c76b", exact: true}).click();
  await picker.getByRole("button", {name: "Save", exact: true}).click();
  await expect(picker.getByRole("alert")).toContainText("Unable to save experiment settings");
  workspace = await (await context.request.get(`${address}/api/workspace`)).json();
  expect(workspace.runs[0].color).toBe("#123abc");
  await page.unroute("**/api/workspace");
  await picker.getByLabel("Color", {exact: true}).fill("#123abc");
  await picker.getByRole("button", {name: "Save", exact: true}).click();
  await expect(picker).toBeHidden();
  await page.setViewportSize({width: 1280, height: 900});
  await createGroup(page, "Colors");
  await moveToGroup(page, "training", "Colors");
  await page.getByRole("button", {name: "Settings for group Colors", exact: true}).click();
  const settings = page.getByRole("dialog", {name: "Group settings", exact: true});
  await settings.getByRole("switch", {name: "Use group color and label", exact: true}).check();
  await settings.getByRole("button", {name: "Use color #4dd9b0", exact: true}).click();
  await settings.getByRole("button", {name: "Save", exact: true}).click();
  await row.hover();
  await row.getByRole("button", {name: "Settings for experiment training", exact: true}).click();
  await picker.getByLabel("Alias", {exact: true}).fill("Color alias");
  await picker.getByRole("button", {name: "Save", exact: true}).click();
  await page.getByRole("button", {name: "Settings for experiment Color alias", exact: true}).click();
  await picker.getByRole("button", {name: "Edit group color", exact: true}).click();
  await expect(settings).toBeVisible();
  workspace = await (await context.request.get(`${address}/api/workspace`)).json();
  expect(workspace.groups[0].style.color).toBe("#4dd9b0");
  expect(workspace.runs[0].color).toBe("#123abc");
});

test("merges group trajectories continuously with later-run precedence, shared persistence and post-merge EMA", async ({page, browser}) => {
  await page.setViewportSize({width: 1600, height: 1000});
  await page.goto(address);
  for (const [name, points] of [
    ["segment-first", [[0, 2], [2, 4]]],
    ["segment-later", [[2, 8], [4, 10]]],
    ["segment-last", [[10, 20], [11, 22]]],
  ] as const) {
    const root = join(directory, name);
    await mkdir(root);
    await writeFile(join(root, "metrics.train-r0.jsonl"), points.map(([step, loss]) =>
      JSON.stringify({_step: step, _time: step + 100, loss})).join("\n") + "\n");
    await addRun(page, root);
  }
  await createGroup(page, "Continuous");
  for (const name of ["segment-first", "segment-later", "segment-last"]) await moveToGroup(page, name, "Continuous");
  const group = page.getByRole("region", {name: "Experiment group Continuous", exact: true});
  for (const row of await group.locator(".run").all()) await expect(row.locator(".run-actions button")).toHaveCount(2);
  const chart = page.locator('[data-metric="loss"]');
  await expect(chart).toHaveAttribute("data-series-points", "2,2,2");
  await page.getByRole("button", {name: "Settings for group Continuous", exact: true}).click();
  const settings = page.getByRole("dialog", {name: "Group settings", exact: true});
  await settings.getByRole("switch", {name: "Merge trajectories into one continuous line", exact: true}).check();
  await page.route("**/api/workspace", route => route.request().method() === "PUT"
    ? route.fulfill({status: 500, json: {error: "Merge save failed"}}) : route.continue());
  await settings.getByRole("button", {name: "Save", exact: true}).click();
  await expect(settings.getByRole("alert")).toContainText("Unable to save group settings");
  await expect(chart).toHaveAttribute("data-series-points", "2,2,2");
  await page.unroute("**/api/workspace");
  await settings.getByRole("button", {name: "Save", exact: true}).click();
  await expect(chart).toHaveAttribute("data-series-points", "5");
  await expect(chart.getByLabel("loss legend", {exact: true})).toHaveText("Continuous");
  await hoverChart(chart, 2 / 11);
  await expect(chart.locator(".uplot")).toHaveAttribute("data-x-max", "11");
  await expect(chart.getByRole("tooltip").locator('[data-tooltip-value="smoothed"]')).toHaveText("8");
  await page.getByLabel("Search metrics", {exact: true}).focus();
  await expect.poll(() => chart.locator("canvas").evaluate(element => {
    if (!(element instanceof HTMLCanvasElement)) throw new Error("Missing chart canvas");
    const card = element.closest("[data-metric]")!;
    const over = card.querySelector(".u-over")!.getBoundingClientRect();
    const canvas = element.getBoundingClientRect();
    const rgb = getComputedStyle(card.querySelector('[aria-label="loss legend"] > div > span[style]')!)
      .backgroundColor.match(/\d+/g)!.slice(0, 3).map(Number);
    const ratio = element.width / canvas.width;
    const x = Math.round((over.left - canvas.left + over.width * 7 / 11) * ratio);
    const y = Math.round((over.top - canvas.top) * ratio);
    const pixels = element.getContext("2d")!.getImageData(x, y, 1, Math.floor(over.height * ratio)).data;
    let matches = 0;
    for (let i = 0; i < pixels.length; i += 4)
      if (pixels[i + 3] > 100 && rgb.every((value, channel) => Math.abs(value - pixels[i + channel]) < 20)) matches++;
    return matches;
  })).toBeGreaterThan(0);
  await group.getByRole("checkbox", {name: "segment-first", exact: true}).uncheck();
  await group.getByRole("checkbox", {name: "segment-first", exact: true}).check();
  await hoverChart(chart, 2 / 11);
  await expect(chart.locator(".uplot")).toHaveAttribute("data-x-max", "11");
  await expect(chart.getByRole("tooltip").locator('[data-tooltip-value="smoothed"]')).toHaveText("8");
  await chart.getByRole("button", {name: "Settings for loss", exact: true}).click();
  const appearance = page.getByRole("dialog", {name: "Edit chart", exact: true});
  await appearance.getByLabel("EMA weight", {exact: true}).fill("0.5");
  await appearance.getByRole("button", {name: "Save changes", exact: true}).click();
  await hoverChart(chart, 0.99);
  await expect(chart.getByRole("tooltip").locator('[data-tooltip-value="smoothed"]')).toHaveText("17.875");
  await expect(chart.getByRole("tooltip").locator('[data-tooltip-value="raw"]')).toHaveText("22");
  await page.reload();
  await expect(chart).toHaveAttribute("data-series-points", "5");
  const remote = await browser.newContext();
  try {
    expect((await remote.request.post(`${address}/api/login`, {data: {key}})).status()).toBe(204);
    const other = await remote.newPage();
    await other.goto(address);
    await expect(other.locator('[data-metric="loss"]')).toHaveAttribute("data-series-points", "5");
    await other.getByRole("button", {name: "Settings for group Continuous", exact: true}).click();
    await other.getByRole("switch", {name: "Merge trajectories into one continuous line", exact: true}).uncheck();
    await other.getByRole("dialog", {name: "Group settings", exact: true}).getByRole("button", {name: "Save", exact: true}).click();
    await page.bringToFront();
    await expect(chart).toHaveAttribute("data-series-points", "2,2,2");
  } finally {await remote.close();}
});
