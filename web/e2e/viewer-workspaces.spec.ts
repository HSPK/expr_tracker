import {test, expect, type Page} from "@playwright/test";
import {setupViewer, addRun} from "./viewer-fixtures";
import {join} from "node:path";

let directory: string;
let address: string;
let key: string;
const {reorderRun} = setupViewer(fixture => {({directory, address, key} = fixture);});

async function menu(page: Page, name: string) {
  await page.getByRole("button", {name: "Workspace", exact: true}).click();
  await page.getByRole("menuitem", {name, exact: true}).click();
}

async function create(page: Page, name: string) {
  await menu(page, "Save as new workspace");
  const dialog = page.getByRole("dialog", {name: "Save workspace as", exact: true});
  await expect(dialog.getByRole("paragraph")).toHaveCount(0);
  await dialog.getByLabel("Workspace name", {exact: true}).fill(name);
  await dialog.getByRole("button", {name: "Save and switch", exact: true}).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", {name: "Workspace", exact: true})).toHaveText(name);
}

test("saves complete workspaces, renames and switches independently per browser while sharing content", async ({page, browser}) => {
  test.setTimeout(60_000);
  await reorderRun(page, "workspace-layout", 6);
  const addFigure = page.getByRole("button", {name: "Add figure", exact: true});
  await expect(addFigure).toHaveText("");
  await expect(addFigure).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
  const toolbar = page.getByTestId("curve-toolbar");
  const workspaceButton = toolbar.getByRole("button", {name: "Workspace", exact: true});
  const workspaceBox = (await workspaceButton.boundingBox())!;
  expect(workspaceBox.x + workspaceBox.width).toBeLessThanOrEqual((await addFigure.boundingBox())!.x);
  const section = page.getByRole("region", {name: "train metrics", exact: true});
  await section.getByRole("combobox", {name: "Columns for train", exact: true}).click();
  await page.getByRole("option", {name: "2 columns", exact: true}).click();
  await expect(workspaceButton).toBeEnabled();
  await page.getByRole("button", {name: "Pin train/m00", exact: true}).click();
  await expect(workspaceButton).toBeEnabled();
  await create(page, "Comparison");
  const namedUrl = page.url();
  expect(new URL(namedUrl).searchParams.get("workspace")).toBeTruthy();
  await expect(page.getByRole("region", {name: "Pinned metrics", exact: true})).toBeVisible();
  await section.getByRole("combobox", {name: "Columns for train", exact: true}).click();
  await page.getByRole("option", {name: "1 column", exact: true}).click();
  await expect(workspaceButton).toBeEnabled();
  await menu(page, "Rename workspace");
  const rename = page.getByRole("dialog", {name: "Rename workspace", exact: true});
  await expect(rename.getByRole("paragraph")).toHaveCount(0);
  await rename.getByLabel("Workspace name", {exact: true}).fill("Renamed comparison");
  await rename.getByRole("button", {name: "Rename", exact: true}).click();
  await expect(rename).toBeHidden();
  const remote = await browser.newContext();
  try {
    expect((await remote.request.post(`${address}/api/login`, {data: {key}})).status()).toBe(204);
    const other = await remote.newPage();
    await other.goto(address);
    await expect(other.getByRole("button", {name: "Workspace", exact: true})).toHaveText("Default");
    await page.getByRole("checkbox", {name: "workspace-layout", exact: true}).uncheck();
    await expect(page.getByText("No run selected", {exact: true})).toBeVisible();
    await expect(other.getByRole("checkbox", {name: "workspace-layout", exact: true})).toBeChecked();
    await page.reload();
    await expect(workspaceButton).toHaveText("Renamed comparison");
    await expect(page.getByText("No run selected", {exact: true})).toBeVisible();
    await menu(page, "Default");
    await expect(section.getByRole("combobox", {name: "Columns for train", exact: true})).toHaveText("2 columns");
    await menu(page, "Renamed comparison");
    await page.getByRole("checkbox", {name: "workspace-layout", exact: true}).check();
    await expect(section.getByRole("combobox", {name: "Columns for train", exact: true})).toHaveText("1 column");
    await other.goto(namedUrl);
    await expect(other.getByRole("button", {name: "Workspace", exact: true})).toHaveText("Renamed comparison");
    await page.getByRole("checkbox", {name: "workspace-layout", exact: true}).uncheck();
    await expect(other.getByRole("checkbox", {name: "workspace-layout", exact: true})).not.toBeChecked();
  } finally {await remote.close();}
});

test("copies into an existing workspace and keeps source state and destination name", async ({page}) => {
  await page.goto(address);
  await addRun(page, join(directory, "demo", "training"));
  await expect(page.getByRole("button", {name: "Workspace", exact: true})).toBeEnabled();
  await create(page, "Destination");
  await page.getByRole("checkbox", {name: "training", exact: true}).uncheck();
  await expect(page.getByRole("button", {name: "Workspace", exact: true})).toBeEnabled();
  await menu(page, "Default");
  await expect(page.getByRole("checkbox", {name: "training", exact: true})).toBeChecked();
  await menu(page, "Save to workspace");
  const dialog = page.getByRole("dialog", {name: "Save to workspace", exact: true});
  await expect(dialog.getByText("Replace the selected workspace?", {exact: true})).toBeVisible();
  await dialog.getByRole("combobox", {name: "Destination workspace", exact: true}).click();
  await page.getByRole("option", {name: "Destination", exact: true}).click();
  await dialog.getByRole("button", {name: "Replace and switch", exact: true}).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", {name: "Workspace", exact: true})).toHaveText("Destination");
  await expect(page.getByRole("checkbox", {name: "training", exact: true})).toBeChecked();
  await menu(page, "Default");
  await expect(page.getByRole("checkbox", {name: "training", exact: true})).toBeChecked();
});

test("retains the current workspace and draft when naming or persistence fails", async ({page}) => {
  await page.goto(address);
  await expect(page.getByRole("button", {name: "Workspace", exact: true})).toBeEnabled();
  await menu(page, "Save as new workspace");
  const dialog = page.getByRole("dialog", {name: "Save workspace as", exact: true});
  await dialog.getByLabel("Workspace name", {exact: true}).fill("Default");
  await dialog.getByRole("button", {name: "Save and switch", exact: true}).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("alert").filter({hasText: "already exists"})).toBeVisible();
  await dialog.getByLabel("Workspace name", {exact: true}).fill("Retry workspace");
  await page.route("**/api/workspaces", route => route.fulfill({status: 500, json: {error: "Workspace write failed"}}));
  await dialog.getByRole("button", {name: "Save and switch", exact: true}).click();
  await expect(page.getByRole("alert").filter({hasText: "Workspace write failed"})).toBeVisible();
  await expect(dialog.getByLabel("Workspace name", {exact: true})).toHaveValue("Retry workspace");
  expect(new URL(page.url()).searchParams.has("workspace")).toBe(false);
  await page.unroute("**/api/workspaces");
  await dialog.getByRole("button", {name: "Save and switch", exact: true}).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", {name: "Workspace", exact: true})).toHaveText("Retry workspace");
});

test("keeps workspace order and aligned names across switching, renaming and reload, with actions separated", async ({page}) => {
  await page.goto(address);
  const workspaceButton = page.getByRole("button", {name: "Workspace", exact: true});
  const actions = ["Save as new workspace", "Save to workspace", "Rename workspace"];
  async function entries() {
    await workspaceButton.click();
    const dropdown = page.getByRole("menu");
    await expect(dropdown.getByRole("separator")).toHaveCount(1);
    await expect(dropdown.getByRole("separator")).toBeVisible();
    const nameOffsets = await dropdown.getByRole("menuitem").evaluateAll(items => items.map(item =>
      item.querySelector("span")!.getBoundingClientRect().left - item.getBoundingClientRect().left));
    expect(nameOffsets[0]).toBeGreaterThan(20);
    for (const offset of nameOffsets) expect(offset).toBeCloseTo(nameOffsets[0], 3);
    const result = await dropdown.locator('[role="menuitem"], [role="separator"]').evaluateAll(elements =>
      elements.map(element => element.getAttribute("role") === "separator" ? "---" : element.textContent));
    await page.keyboard.press("Escape");
    return result;
  }
  const original = (await entries()).slice(0, -4);
  await create(page, "Zulu workspace");
  await create(page, "Alpha workspace");
  await expect.poll(entries).toEqual([...original, "Zulu workspace", "Alpha workspace", "---", ...actions]);
  await menu(page, "Rename workspace");
  const dialog = page.getByRole("dialog", {name: "Rename workspace", exact: true});
  await dialog.getByLabel("Workspace name", {exact: true}).fill("ZZ renamed workspace");
  await dialog.getByRole("button", {name: "Rename", exact: true}).click();
  await expect(dialog).toBeHidden();
  const expected = [...original, "Zulu workspace", "ZZ renamed workspace", "---", ...actions];
  expect(await entries()).toEqual(expected);
  await menu(page, "Default");
  expect(await entries()).toEqual(expected);
  await menu(page, "Zulu workspace");
  expect(await entries()).toEqual(expected);
  await page.reload();
  await expect(workspaceButton).toHaveText("Zulu workspace");
  expect(await entries()).toEqual(expected);
});

test("keeps mobile search and long workspace names visible without scrolling the toolbar", async ({page}) => {
  await page.goto(address);
  await create(page, "A long workspace name that should not crowd out mobile search");
  const toolbar = page.getByTestId("curve-toolbar");
  for (const width of [320, 390, 768, 1023]) {
    await page.setViewportSize({width, height: 844});
    const search = toolbar.getByRole("textbox", {name: "Search metrics", exact: true});
    const workspace = toolbar.getByRole("button", {name: "Workspace", exact: true});
    const add = toolbar.getByRole("button", {name: "Add figure", exact: true});
    for (const control of [search, workspace, add]) await expect(control).toBeInViewport();
    await expect.poll(async () => (await search.boundingBox())!.width).toBeGreaterThanOrEqual(90);
    const searchBox = (await search.boundingBox())!;
    const workspaceBox = (await workspace.boundingBox())!;
    const addBox = (await add.boundingBox())!;
    expect(searchBox.x + searchBox.width).toBeLessThanOrEqual(workspaceBox.x);
    expect(workspaceBox.x + workspaceBox.width).toBeLessThanOrEqual(addBox.x);
    expect(await toolbar.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const panel = page.getByRole("complementary", {name: "Runs panel", exact: true});
    const header = (await panel.locator("header").boundingBox())!;
    for (const name of ["Live", "Refresh", "Sign out", /^Theme:/]) {
      const box = (await panel.getByRole("button", {name, exact: true}).boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(width - 16);
      expect(box.y + box.height / 2).toBeCloseTo(header.y + header.height / 2, 0);
    }
    await workspace.click();
    await expect(page.getByRole("menuitem", {name: "Default", exact: true})).toBeInViewport();
    await page.keyboard.press("Escape");
  }
});
