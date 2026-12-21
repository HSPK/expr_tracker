import {test, expect, type Page} from "@playwright/test";
import {mkdir, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {setupViewer, addRun, hoverCurve, chartOrder, startChartDrag, dropChart, inspectRun, setFigureSource, setFigureAxis} from "./viewer-fixtures";

let directory: string;
let address: string;
let alternate: string;
let key: string;
const {reorderRun} = setupViewer(fixture => { ({directory, address, alternate, key} = fixture); });

async function interactionChart(page: Page, name: string) {
  const root = join(directory, name);
  await mkdir(root);
  await writeFile(join(root, "metrics.train-r0.jsonl"), Array.from({length: 101}, (_, step) =>
    JSON.stringify({_step: step, "train/policy_loss": Math.sin(step / 10)})).join("\n") + "\n");
  await page.goto(address);
  await addRun(page, root);
  const chart = page.locator('[data-metric="train/policy_loss"]');
  await expect(chart).toHaveAttribute("data-series-points", "101");
  return chart;
}

test("keeps chart headers minimal, copies full names and hides tips over legends", async ({page, context}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {origin: address});
  const chart = await interactionChart(page, "copy-chart-name");
  await expect(chart).not.toContainText("train rank 0");
  await expect(chart).not.toContainText("· Step");
  await chart.click({button: "right"});
  await page.getByRole("menuitem", {name: "Copy chart name", exact: true}).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("train/policy_loss");
  await hoverCurve(page, "train/policy_loss");
  const legend = chart.getByLabel("train/policy_loss legend", {exact: true});
  await expect(legend.locator("[title]")).toHaveCount(0);
  await legend.hover();
  await expect(chart.getByRole("tooltip")).toBeHidden();
});

test("copies chart names without the async clipboard API and reports denied access", async ({page, context}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {origin: address});
  await page.addInitScript(() => {
    const copy = document.execCommand.bind(document);
    Object.defineProperty(navigator, "clipboard", {value: undefined, configurable: true});
    Object.defineProperty(document, "execCommand", {configurable: true, value: (command: string) => {
      const input = document.activeElement;
      if (command !== "copy" || !(input instanceof HTMLTextAreaElement)) return false;
      (window as Window & {copiedChartName: string}).copiedChartName = input.value;
      return copy(command);
    }});
  });
  const chart = await interactionChart(page, "copy-chart-fallback");
  await chart.click({button: "right"});
  await page.getByRole("menuitem", {name: "Copy chart name", exact: true}).click();
  expect(await page.evaluate(() => (window as Window & {copiedChartName: string}).copiedChartName)).toBe("train/policy_loss");
  await expect(chart.getByRole("alert")).toHaveCount(0);
  await expect(page.locator("textarea")).toHaveCount(0);
  await page.evaluate(() => Object.defineProperty(document, "execCommand", {value: () => false}));
  await chart.click({button: "right"});
  await page.getByRole("menuitem", {name: "Copy chart name", exact: true}).click();
  await expect(chart.getByRole("alert")).toContainText("Unable to copy the chart name");
  await expect(page.locator("textarea")).toHaveCount(0);
});

test("tracks selection past every axis, coalesces moves and releases or cancels cleanly", async ({page}) => {
  await page.emulateMedia({colorScheme: "dark"});
  await page.setViewportSize({width: 1500, height: 1000});
  const chart = await interactionChart(page, "selection-boundaries");
  const plot = chart.locator(".uplot");
  const over = chart.locator(".u-over");
  const selection = chart.locator(".u-select");
  const box = (await over.boundingBox())!;
  const start = {x: box.x + box.width * 0.25, y: box.y + box.height * 0.25};
  const width = () => selection.evaluate(element => parseFloat((element as HTMLElement).style.width));
  const height = () => selection.evaluate(element => parseFloat((element as HTMLElement).style.height));
  await hoverCurve(page, "train/policy_loss");
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await expect(plot).toHaveAttribute("data-selecting", "true");
  await expect(chart.getByRole("tooltip")).toBeHidden();
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height + 30);
  await expect.poll(width).toBeGreaterThan(box.width * 0.3);
  await expect(selection).toBeVisible();
  await expect(selection).toHaveCSS("box-shadow", /inset/);
  await expect(selection).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0.07)");
  await page.mouse.move(box.x + box.width * 0.85, box.y + box.height + 30);
  await expect.poll(width).toBeGreaterThan(box.width * 0.55);
  await expect.poll(height).toBeLessThanOrEqual(box.height * 0.75 + 1);
  await page.mouse.move(box.x - 30, box.y + box.height * 0.6);
  await expect.poll(height).toBeLessThan(box.height * 0.4);
  await page.mouse.move(box.x - 30, box.y + box.height * 0.9);
  await expect.poll(height).toBeGreaterThan(box.height * 0.6);
  await expect.poll(width).toBeLessThanOrEqual(box.width * 0.25 + 1);
  await page.mouse.move(box.x + box.width + 30, box.y + box.height * 0.7);
  await expect.poll(width).toBeGreaterThan(box.width * 0.7);
  await expect.poll(width).toBeLessThanOrEqual(box.width * 0.75 + 1);
  await page.mouse.move(box.x + box.width * 0.7, box.y - 30);
  await expect.poll(height).toBeLessThanOrEqual(box.height * 0.25 + 1);
  await expect.poll(width).toBeLessThan(box.width * 0.5);
  const mutations = await selection.evaluate(async (element, bounds) => {
    let changes = 0;
    const observer = new MutationObserver(records => {changes += records.length;});
    observer.observe(element, {attributes: true, attributeFilter: ["style"]});
    for (let index = 0; index < 200; index++) document.dispatchEvent(new MouseEvent("mousemove", {
      clientX: bounds.x + bounds.width * (0.5 + index / 1000), clientY: bounds.y + bounds.height + 30, buttons: 1,
    }));
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    observer.disconnect();
    return changes;
  }, box);
  expect(mutations).toBeGreaterThan(0);
  expect(mutations).toBeLessThanOrEqual(8);
  await page.mouse.move(box.x + box.width * 0.5, box.y - 30);
  await page.mouse.up();
  await expect(plot).not.toHaveAttribute("data-selecting");
  await expect.poll(width).toBe(0);
  await expect.poll(async () => Number(await plot.getAttribute("data-x-min"))).toBeGreaterThan(0);
  await expect.poll(async () => Number(await plot.getAttribute("data-x-max"))).toBeLessThan(100);
  await over.dblclick();
  await expect(plot).toHaveAttribute("data-x-min", "0");
  await expect(plot).toHaveAttribute("data-x-max", "100");
  for (const cancel of ["Escape", "blur"]) {
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.8);
    await expect.poll(width).toBeGreaterThan(0);
    if (cancel === "Escape") await page.keyboard.press("Escape");
    else await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(plot).not.toHaveAttribute("data-selecting");
    await expect.poll(width).toBe(0);
    await page.mouse.up();
    await expect(plot).toHaveAttribute("data-x-min", "0");
    await expect(plot).toHaveAttribute("data-x-max", "100");
  }
  await hoverCurve(page, "train/policy_loss");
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
  await writeFile(join(root, "metrics.train-r0.jsonl"), [0, 3, 11, 26, 47, 100, 200, 239].map(step =>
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
  await setFigureAxis(page, "train/loss", "Relative time");
  await expectLabels(["1.5 min", "23.5 min"]);
  await setFigureAxis(page, "train/loss", "Wall time");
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
  await expect(actions.getByRole("button")).toHaveCount(2);
  await row.getByRole("button", {name: "Actions for training", exact: true}).click();
  await page.mouse.move(1200, 20);
  await expect(actions).toHaveCSS("opacity", "1");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(row.getByRole("button", {name: "Actions for training", exact: true})).toBeFocused();
  await page.getByLabel("Search metrics", {exact: true}).focus();
  await page.mouse.move(1200, 20);
  await expect(actions).toHaveCSS("opacity", "0");
  await row.getByRole("button", {name: "Settings for experiment training", exact: true}).focus();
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
    await inspectRun(mobile, "training");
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
  const triggers = [section.getByRole("combobox", {name: "Columns for train", exact: true}),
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
  await section.getByRole("button", {name: "Settings for train/m00", exact: true}).click();
  await page.getByRole("combobox", {name: "Figure source", exact: true}).click();
  await expect(page.getByRole("listbox")).toHaveCSS("background-color", surface);
  await expect(page.getByRole("listbox")).toHaveCSS("border-top-width", "1px");
  await expect(page.getByRole("listbox")).toHaveCSS("outline-style", "none");
});

test("compact layout keeps run actions and filters usable on mobile", async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.goto(address);
  await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "false");
  const panel = page.getByRole("complementary", {name: "Runs panel", exact: true});
  await expect(panel.locator(".runs-panel-name")).not.toBeVisible();
  const header = (await panel.locator("header").boundingBox())!;
  for (const name of ["Live", "Refresh", "Sign out", "Run and metric controls", /^Theme:/]) {
    const control = panel.getByRole("button", {name, exact: true});
    await expect(control).toBeVisible();
    const box = (await control.boundingBox())!;
    expect(box.y + box.height / 2).toBeCloseTo(header.y + header.height / 2, 0);
  }
  const metricSearch = page.getByRole("textbox", {name: "Search metrics", exact: true});
  await expect(metricSearch).toBeVisible();
  const searchBox = (await metricSearch.boundingBox())!;
  const workspaceBox = (await page.getByRole("button", {name: "Workspace", exact: true}).boundingBox())!;
  expect(searchBox.x + searchBox.width).toBeLessThanOrEqual(workspaceBox.x);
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
  await metricSearch.fill("missing-metric");
  await expect(page.locator("[data-metric-slot]")).toHaveCount(0);
  await metricSearch.fill("loss");
  await expect(page.locator('[data-metric="loss"] canvas')).toBeVisible();
  await page.getByRole("button", {name: "Clear metric search", exact: true}).click();
  await expect(metricSearch).toHaveValue("");
  await page.getByRole("button", {name: "Live", exact: true}).click();
  await expect(page.getByRole("button", {name: "Live", exact: true})).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", {name: "Live", exact: true}).click();
  expect((await page.locator(".uplot").first().boundingBox())!.height).toBe(220);
  const sectionHeading = page.getByRole("region", {name: "Other metrics"}).getByRole("button", {name: "Other", exact: true});
  expect(await sectionHeading.evaluate(element => parseFloat(getComputedStyle(element).paddingRight))).toBeGreaterThanOrEqual(12);
  await expect(page.getByLabel("From step", {exact: true})).toHaveCount(0);
  await expect(page.getByLabel("To step (exclusive)", {exact: true})).toHaveCount(0);
  await expect(page.getByRole("button", {name: "Apply", exact: true})).toHaveCount(0);
  await page.getByRole("button", {name: "Run and metric controls", exact: true}).click();
  await inspectRun(page, "training");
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
  await setFigureAxis(page, "loss", "Relative time");
  await setFigureSource(page, "loss", "trainer");
  await hoverCurve(page, "loss", 0);
  await expect(loss.getByLabel("loss values")).toContainText("0.2");
  await setFigureSource(page, "loss", "eval");
  await hoverCurve(page, "loss", 0);
  await expect(loss.getByLabel("loss values")).toContainText("0.1");
  await page.getByRole("button", {name: "Expand loss", exact: true}).click();
  await expect(page.locator(".chart-card")).toHaveCount(1);
  await page.getByRole("button", {name: "Collapse loss", exact: true}).click();
  await expect(page.locator(".chart-card")).toHaveCount(2);
  await page.getByRole("combobox", {name: "Columns for Other", exact: true}).click();
  await page.getByRole("option", {name: "1 column", exact: true}).click();
  await expect(page.getByRole("combobox", {name: "Columns for Other", exact: true})).toHaveText("1 column");
  await setFigureAxis(page, "loss", "Wall time");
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
  await expect(page.locator('[data-metric="train/m28"]')).toContainText("1 non-finite value");
  await hoverCurve(page, "train/m28");
  await expect(page.getByLabel("train/m28 values")).toContainText("0");
  expect(metadataRequests).toBe(before);
  await page.getByLabel("Search metrics").press("Escape");
  await expect(page.locator("[data-metric-slot]")).toHaveCount(17);
  const loaded = requests.filter(batch => batch.includes("train/m28")).length;
  await page.getByLabel("Search metrics").fill("train/m28");
  await expect(page.locator('[data-metric="train/m28"]')).toContainText("1 non-finite value");
  expect(requests.filter(batch => batch.includes("train/m28")).length).toBe(loaded);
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
  await writeFile(join(root, "metrics.train-r0.jsonl"), JSON.stringify({_step: 0, ...Object.fromEntries(metrics.map(metric => [metric, 1]))}) + "\n");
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
  for (const width of [680, 768, 1024, 1180]) {
    await page.setViewportSize({width, height: 1180});
    await expect(train.locator("[data-metric-slot]")).toHaveCount(12);
    await expect(evaluation.locator("[data-metric-slot]")).toHaveCount(4);
    await expect.poll(() => train.locator("[data-metric-slot]").evaluateAll(slots =>
      slots.filter(slot => Math.abs(slot.getBoundingClientRect().top - slots[0].getBoundingClientRect().top) < 1).length)).toBe(4);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await train.getByRole("combobox", {name: "Columns for train", exact: true}).click();
  await page.getByRole("option", {name: "2 columns", exact: true}).click();
  await page.reload();
  await expect(train.getByRole("combobox", {name: "Columns for train", exact: true})).toHaveText("2 columns");
  await expect(train.locator("[data-metric-slot]")).toHaveCount(6);
  await expect.poll(() => train.locator("[data-metric-slot]").evaluateAll(slots =>
    slots.filter(slot => Math.abs(slot.getBoundingClientRect().top - slots[0].getBoundingClientRect().top) < 1).length)).toBe(2);
  for (const width of [679, 390]) {
    await page.setViewportSize({width, height: 844});
    await expect(train.locator("[data-metric-slot]")).toHaveCount(3);
    await expect(evaluation.locator("[data-metric-slot]")).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.setViewportSize({width: 820, height: 1180});
  await expect(train.locator("[data-metric-slot]")).toHaveCount(6);
  await expect.poll(() => train.locator("[data-metric-slot]").evaluateAll(slots =>
    slots.filter(slot => Math.abs(slot.getBoundingClientRect().top - slots[0].getBoundingClientRect().top) < 1).length)).toBe(2);
});

test("pins persistent copies at the top while keeping charts in their original sections", async ({page}) => {
  const root = join(directory, "pinned-charts");
  await mkdir(root);
  await writeFile(join(root, "metrics.train-r0.jsonl"),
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

test("pins and shared layout persist without browser storage", async ({page}) => {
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
  const pinned = page.getByRole("region", {name: "Pinned metrics", exact: true});
  await expect(pinned.locator('[data-metric="loss"]')).toBeVisible();
  await expect(page.getByRole("button", {name: "Unpin loss", exact: true}).first()).toBeEnabled();
  await page.reload();
  await expect(pinned.locator('[data-metric="loss"]')).toBeVisible();
  await expect(page.getByRole("status").filter({hasText: "Unable to save chart layout"})).toHaveCount(0);
  await pinned.getByRole("combobox", {name: "Columns for Pinned", exact: true}).click();
  await page.getByRole("option", {name: "1 column", exact: true}).click();
  await expect(page.getByRole("status").filter({hasText: "Unable to save chart layout"})).toHaveCount(0);
  await page.reload();
  await expect(pinned.getByRole("combobox", {name: "Columns for Pinned", exact: true})).toHaveText("1 column");
});

test("synchronizes pinning, order and unpinning between independent browsers", async ({page, browser}) => {
  const train = await reorderRun(page, "shared-pins", 3);
  await train.getByRole("button", {name: "Pin train/m00", exact: true}).click();
  const otherContext = await browser.newContext();
  try {
    expect((await otherContext.request.post(`${address}/api/login`, {data: {key}})).status()).toBe(204);
    const other = await otherContext.newPage();
    await other.goto(address);
    expect(await other.evaluate(() => localStorage.getItem("et-chart-layout-v1"))).toBeNull();
    const pinned = page.getByRole("region", {name: "Pinned metrics", exact: true});
    const otherPinned = other.getByRole("region", {name: "Pinned metrics", exact: true});
    await expect.poll(() => chartOrder(otherPinned)).toEqual(["train/m00"]);
    await other.getByRole("button", {name: "Pin train/m01", exact: true}).click();
    await page.bringToFront();
    await expect.poll(() => chartOrder(pinned)).toEqual(["train/m00", "train/m01"]);
    await pinned.getByRole("button", {name: "Move train/m00", exact: true}).press("ArrowRight");
    await other.bringToFront();
    await expect.poll(() => chartOrder(otherPinned)).toEqual(["train/m01", "train/m00"]);
    await otherPinned.getByRole("button", {name: "Unpin train/m00", exact: true}).click();
    await page.bringToFront();
    await expect.poll(() => chartOrder(pinned)).toEqual(["train/m01"]);
    await pinned.getByRole("button", {name: "Unpin train/m01", exact: true}).click();
    await other.bringToFront();
    await expect(otherPinned).toHaveCount(0);
    await page.reload();
    await expect(train.locator('[data-metric="train/m00"]')).toBeVisible();
    await expect(pinned).toHaveCount(0);
  } finally {await otherContext.close();}
});

test("retries legacy pin migration without restoring explicitly cleared pins", async ({page}) => {
  let legacy = true;
  let failMigration = true;
  await page.route("**/api/workspace", async route => {
    if (route.request().method() === "PUT" && failMigration)
      return route.fulfill({status: 500, json: {error: "Pin migration failed"}});
    if (route.request().method() !== "GET" || !legacy) return route.continue();
    const response = await route.fetch();
    legacy = false;
    await route.fulfill({response, json: {...await response.json(), pinned: undefined}});
  });
  await page.addInitScript(() => localStorage.setItem("et-chart-layout-v1",
    JSON.stringify({version: 1, pinned: ["loss"]})));
  await page.goto(address);
  await expect(page.getByRole("alert").filter({hasText: "Pin migration failed"})).toBeVisible();
  expect((await (await page.request.get(`${address}/api/workspace`)).json()).pinned).toEqual([]);
  failMigration = false;
  await page.getByRole("button", {name: "Retry workspace sync", exact: true}).click();
  await expect.poll(async () => (await (await page.request.get(`${address}/api/workspace`)).json()).pinned).toEqual(["loss"]);
  await addRun(page, join(directory, "demo", "training"));
  const pinned = page.getByRole("region", {name: "Pinned metrics", exact: true});
  await expect(pinned.locator('[data-metric="loss"]')).toBeVisible();
  await pinned.getByRole("button", {name: "Unpin loss", exact: true}).click();
  await expect(page.getByRole("button", {name: "Pin loss", exact: true})).toBeEnabled();
  await page.reload();
  await expect(page.getByRole("button", {name: "Pin loss", exact: true})).toBeVisible();
  await expect(pinned).toHaveCount(0);
  expect((await (await page.request.get(`${address}/api/workspace`)).json()).pinned).toEqual([]);
});

test("rolls back failed shared pin saves and allows retry", async ({page}) => {
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await page.route("**/api/workspace", route => route.request().method() === "PUT"
    ? route.fulfill({status: 500, json: {error: "Pin save failed"}}) : route.continue());
  await page.getByRole("button", {name: "Pin loss", exact: true}).click();
  await expect(page.getByRole("alert").filter({hasText: "Pin save failed"})).toBeVisible();
  await expect(page.getByRole("region", {name: "Pinned metrics", exact: true})).toHaveCount(0);
  await page.unroute("**/api/workspace");
  await page.getByRole("button", {name: "Pin loss", exact: true}).click();
  await expect(page.getByRole("button", {name: "Unpin loss", exact: true}).first()).toBeEnabled();
  expect((await (await page.request.get(`${address}/api/workspace`)).json()).pinned).toEqual(["loss"]);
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
  await expect(pinned.getByRole("button", {name: "Move train/m02", exact: true})).toBeEnabled();
  await pinned.getByRole("button", {name: "Move train/m02", exact: true}).press("ArrowRight");
  await expect(pinned.getByRole("button", {name: "Move train/m02", exact: true})).toBeFocused();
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
