import { expect, test, type Locator, type Page } from "@playwright/test";
import { expectFacilityRenderer, installRememberedLocalAccess, resumeLocalCampaign } from "./helpers";
import { measureRows } from "./ui-density-helpers";

const QA_ORIGIN = "http://127.0.0.1:5184";
const SPLIT_PREFERENCE = "gamify-surgery.ui.workspace-split.v1";
const JOIN_TOLERANCE = 1;
const LAPTOP = { width: 1470, height: 830 };
const TALL = { width: 1440, height: 1000 };
const STAFF_LIST = ".staff-role-list";

type Viewport = { width: number; height: number };
type DeskMode = "Management" | "Build";

test.describe.configure({ timeout: 180_000 });

function separator(page: Page) {
  return page.getByRole("separator", { name: "Resize facility map and clinical desk", exact: true });
}

async function openRunningClinic(page: Page, viewport: Viewport, layout: "desktop" | "phone") {
  await page.setViewportSize(viewport);
  await installRememberedLocalAccess(page);
  await page.goto(`${QA_ORIGIN}/level4-rooms-qa.html?level5=running&layout=${layout}`);
  expect(await page.evaluate(() => location.origin)).toBe(QA_ORIGIN);
  await resumeLocalCampaign(page, "Level 5 M1 synthetic running");
  await expect(page.getByTestId("facility-canvas")).toHaveAttribute("data-clinic-frame", "ready", { timeout: 100_000 });
  await expectFacilityRenderer(page);
  await expect.poll(() => page.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual(viewport);
}

async function desktopGeometry(page: Page) {
  return page.evaluate(async () => {
    // Measure after the mode/viewport change has had a rendering opportunity.
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const main = document.querySelector(".game-grid-workspaces")!;
    const workspace = main.querySelector(".clinic-workspace")!.getBoundingClientRect();
    const map = main.querySelector(".facility-frame")!.getBoundingClientRect();
    const desk = main.querySelector(".desk-workspace")!.getBoundingClientRect();
    const footer = document.querySelector(".footer-bar")!.getBoundingClientRect();
    return {
      viewport: `${innerWidth}x${innerHeight}`,
      workspaceHeight: workspace.height,
      mapHeight: map.height,
      deskHeight: desk.height,
      dividerHeight: desk.top - map.bottom,
      deskToWorkspace: workspace.bottom - desk.bottom,
      workspaceToFooter: footer.top - workspace.bottom,
      mainPaddingBlockEnd: Number.parseFloat(getComputedStyle(main).paddingBlockEnd),
    };
  });
}

async function expectDesktopFill(page: Page, label: string) {
  const geometry = await desktopGeometry(page);
  console.log(`[B-026] ${label} ${JSON.stringify(geometry)}`);
  // Report both signed gaps in the log and collect every mode on the baseline.
  expect.soft(Math.abs(geometry.deskToWorkspace), `${label}: desk bottom meets workspace bottom`).toBeLessThanOrEqual(JOIN_TOLERANCE);
  expect.soft(
    Math.abs(geometry.workspaceToFooter - geometry.mainPaddingBlockEnd),
    `${label}: workspace bottom plus main grid padding meets footer top`,
  ).toBeLessThanOrEqual(JOIN_TOLERANCE);
  return geometry;
}

async function expectRails(page: Page, shown: boolean) {
  for (const selector of [".patient-rail-column", ".operations-column"]) {
    const rail = page.locator(selector);
    if (shown) await expect(rail).toBeInViewport();
    else await expect(rail).toBeHidden();
  }
}

function railToggle(page: Page, shown: boolean) {
  return page.getByRole("button", { name: shown ? "Hide clinic panels" : "Show clinic panels", exact: true });
}

async function expectPausedRails(page: Page, shown: boolean) {
  await expect(railToggle(page, shown)).toHaveAttribute("aria-expanded", String(shown));
  await expectRails(page, shown);
}

function modePanel(page: Page, mode: DeskMode) {
  return page.locator(mode === "Management" ? ".management-panel" : ".build-mode-panel");
}

async function enterMode(page: Page, mode: DeskMode) {
  await page.getByRole("button", { name: `Enter ${mode} Mode`, exact: true }).click();
  await expect(modePanel(page, mode)).toBeVisible();
}

async function exitMode(page: Page, mode: DeskMode) {
  const panel = modePanel(page, mode);
  await panel.getByRole("button", { name: mode === "Management" ? "Done" : "Done / Save", exact: true }).click();
  await expect(panel).toBeHidden();
}

async function expectPlay(page: Page, label: string) {
  await expect(page.getByRole("region", { name: "Clinical desk", exact: true })).toBeVisible();
  await expectRails(page, true);
  return expectDesktopFill(page, label);
}

async function resetScroll(scroller: Locator) {
  await scroller.evaluate(node => { node.scrollTop = 0; });
}

async function expectLocalScroll(scroller: Locator, later: Locator, label: string) {
  const position = () => scroller.evaluate(node => {
    const outerOffsets = [window.scrollY];
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      outerOffsets.push(parent.scrollTop);
    }
    return { top: node.scrollTop, outerOffsets, overflowY: getComputedStyle(node).overflowY };
  });
  const before = await position();
  await later.scrollIntoViewIfNeeded();
  const after = await position();
  expect.soft(before.overflowY, `${label}: panel allows vertical scrolling`).toMatch(/^(auto|scroll)$/);
  expect.soft(after.top, `${label}: later item is reached by scrolling its panel`).toBeGreaterThan(before.top);
  expect.soft(after.outerOffsets, `${label}: outer containers stay in place`).toEqual(before.outerOffsets);
  await expect.soft(later, `${label}: later item is fully in view`).toBeInViewport({ ratio: 1 });
}

async function expectEmployees(page: Page, label: string, balanced: boolean) {
  await expect(page.getByRole("tab", { name: "Employees", exact: true })).toHaveAttribute("aria-selected", "true");
  const list = page.locator(STAFF_LIST);
  const headings = list.locator(".staff-role-heading");
  await resetScroll(list);
  const staff = await measureRows(page, STAFF_LIST, ".staff-role-heading");
  expect.soft(staff.completeRows, `${label}: a complete staff role heading is visible`).toBeGreaterThan(0);
  if (balanced) {
    const tops = await headings.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
    const nextRow = tops.findIndex(top => top > tops[0]! + JOIN_TOLERANCE);
    expect(nextRow, `${label}: fixture has a second vertical row of roles`).toBeGreaterThan(0);
    await expect.soft(headings.nth(nextRow), `${label}: a role below the first row is fully in view`).toBeInViewport({ ratio: 1 });
  }
  await expectLocalScroll(list, headings.last(), `${label}: staff list`);
}

async function expectBuildCatalog(page: Page, label: string) {
  const build = modePanel(page, "Build");
  await expect(build.getByRole("tab", { name: "New Rooms", exact: true })).toHaveAttribute("aria-selected", "true");
  const later = build.getByRole("tabpanel", { name: "New Rooms", exact: true }).locator("button.build-card:enabled").last();
  await resetScroll(build);
  await expectLocalScroll(build, later, `${label}: Build catalog`);
  await later.click({ trial: true });
}

async function exerciseRailCycle(page: Page, mode: DeskMode) {
  await enterMode(page, mode);
  for (const [index, shown] of [false, true, false].entries()) {
    if (index > 0) await railToggle(page, !shown).click();
    const label = `${mode}, rails ${shown ? "revealed" : index === 2 ? "collapsed again" : "collapsed"}`;
    await expectPausedRails(page, shown);
    await expectDesktopFill(page, label);
    if (mode === "Management") await expectEmployees(page, label, true);
    else await expectBuildCatalog(page, label);
  }
  await exitMode(page, mode);
  await expectPlay(page, `Play after ${mode}`);
}

type DesktopGeometry = Awaited<ReturnType<typeof desktopGeometry>>;

function storedSplit(page: Page) {
  return page.evaluate(key => localStorage.getItem(key), SPLIT_PREFERENCE);
}

async function dragToSplit(page: Page, share: number) {
  const grip = separator(page);
  await expect(grip).toBeVisible();
  const bounds = (await grip.boundingBox())!;
  const geometry = await desktopGeometry(page);
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  const roomForPanes = geometry.workspaceHeight - geometry.dividerHeight;
  await page.mouse.move(x, y);
  await page.mouse.down();
  try {
    await page.mouse.move(x, y + share * roomForPanes - geometry.mapHeight);
  } finally {
    await page.mouse.up();
  }
  await expect.poll(async () => Number(await storedSplit(page))).toBeCloseTo(share, 2);
  return (await storedSplit(page))!;
}

function expectPreferredSplit(geometry: DesktopGeometry, requested: string, label: string) {
  const preferredMapHeight = Number(requested) * (geometry.workspaceHeight - geometry.dividerHeight);
  expect.soft(Math.abs(geometry.mapHeight - preferredMapHeight), `${label}: rendered map returns to the requested split`).toBeLessThanOrEqual(JOIN_TOLERANCE);
}

function expectConstrainedPane(geometry: DesktopGeometry, requested: string, pane: "map" | "desk", floor: number, label: string) {
  const share = Number(requested);
  const wantedHeight = (pane === "map" ? share : 1 - share) * (geometry.workspaceHeight - geometry.dividerHeight);
  const actualHeight = pane === "map" ? geometry.mapHeight : geometry.deskHeight;
  expect.soft(wantedHeight, `${label}: requested ${pane} height crosses its floor`).toBeLessThan(floor);
  expect.soft(Math.abs(actualHeight - floor), `${label}: constrained ${pane} still fits`).toBeLessThanOrEqual(JOIN_TOLERANCE);
}

test.describe("B-026 desktop workspace", () => {
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== "desktop-chrome", "Desktop Chrome supplies the laptop layout cases.");
  });

  for (const viewport of [LAPTOP, { width: 1440, height: 760 }, { width: 1512, height: 900 }, { width: 1280, height: 720 }]) {
    test(`cold open fills ${viewport.width}x${viewport.height} in play, Management and Build`, async ({ page }) => {
      await openRunningClinic(page, viewport, "desktop");
      await expectPlay(page, "Cold play");
      await exerciseRailCycle(page, "Management");
      await exerciseRailCycle(page, "Build");
    });
  }

  for (const { share, pane, floor } of [{ share: 0.77, pane: "desk", floor: 190 }, { share: 0.28, pane: "map", floor: 220 }] as const) {
    test(`a ${Math.round(share * 100)}% preferred map split survives resize and a cold laptop reopen`, async ({ page }) => {
      test.setTimeout(300_000);
      await openRunningClinic(page, TALL, "desktop");
      await enterMode(page, "Management");
      await expectPausedRails(page, false);
      const requested = await dragToSplit(page, share);
      const tall = await expectDesktopFill(page, "Tall Management with preferred split");
      expectPreferredSplit(tall, requested, "Tall Management");

      await page.setViewportSize(LAPTOP);
      const shrunk = await expectDesktopFill(page, "Resized Management with rails collapsed");
      await expectPausedRails(page, false);
      expectConstrainedPane(shrunk, requested, pane, floor, "Resized Management");
      expect.soft(await storedSplit(page), "Shrinking keeps the requested preference").toBe(requested);
      await expectEmployees(page, "Resized Management", false);

      await page.setViewportSize(TALL);
      const regrown = await expectDesktopFill(page, "Regrown Management");
      expectPreferredSplit(regrown, requested, "Regrown Management");
      expect.soft(Math.abs(regrown.mapHeight - tall.mapHeight), "Growing restores the original map height").toBeLessThanOrEqual(JOIN_TOLERANCE);
      expect.soft(await storedSplit(page), "Growing keeps the requested preference").toBe(requested);
      await exitMode(page, "Management");

      // Set the laptop size before loading a new document in the same test context.
      const context = page.context();
      await page.close();
      const reopened = await context.newPage();
      await openRunningClinic(reopened, LAPTOP, "desktop");
      expect.soft(await storedSplit(reopened), "Cold opening keeps the requested preference").toBe(requested);
      const coldPlay = await expectPlay(reopened, "Cold play with tall-window preference");
      expectConstrainedPane(coldPlay, requested, pane, floor, "Cold play");

      await enterMode(reopened, "Management");
      await expectPausedRails(reopened, false);
      const coldManagement = await expectDesktopFill(reopened, "Cold Management with rails collapsed");
      expectConstrainedPane(coldManagement, requested, pane, floor, "Cold Management");
      await expectEmployees(reopened, "Cold Management", false);
      await exitMode(reopened, "Management");

      await enterMode(reopened, "Build");
      await expectPausedRails(reopened, false);
      const coldBuild = await expectDesktopFill(reopened, "Cold Build with rails collapsed");
      expectConstrainedPane(coldBuild, requested, pane, floor, "Cold Build");
      await expectBuildCatalog(reopened, "Cold Build");
      await exitMode(reopened, "Build");
      await expectPlay(reopened, "Cold play after Build");
      expect.soft(await storedSplit(reopened), "Mode changes keep the requested preference").toBe(requested);

      await reopened.setViewportSize(TALL);
      const restored = await expectPlay(reopened, "Regrown play after cold reopen");
      expectPreferredSplit(restored, requested, "Regrown play after cold reopen");
    });
  }
});

test.describe("B-026 phone workspace", () => {
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== "phone-chrome", "Phone Chrome supplies touch input and the phone shell.");
  });

  for (const { orientation, viewport } of [
    { orientation: "portrait", viewport: { width: 390, height: 720 } },
    { orientation: "landscape", viewport: { width: 844, height: 390 } },
  ]) {
    test(`${orientation} keeps the map, navigation, Manage scrolling and Build controls usable`, async ({ page }) => {
      await openRunningClinic(page, viewport, "phone");
      await expect(page.locator(".mobile-shell")).toBeVisible();
      await expect(separator(page)).toHaveCount(0);

      const tabs = page.getByRole("navigation", { name: "Clinic tabs", exact: true });
      const clinic = tabs.getByRole("button", { name: "Clinic", exact: true });
      await expect(clinic).toHaveAttribute("aria-current", "page");
      await page.getByRole("button", { name: "Recenter facility", exact: true }).tap();

      await tabs.getByRole("button", { name: "Manage", exact: true }).tap();
      const manage = page.getByRole("dialog", { name: "Manage", exact: true });
      await expect(manage.getByRole("tab", { name: "Employees", exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(separator(page)).toHaveCount(0);
      // The sparse synthetic clinic has a longer list in the locked-role detail.
      await manage.getByRole("button", { name: "Locked / not built yet", exact: true }).tap();
      const locked = manage.getByRole("dialog", { name: "Locked / not built yet", exact: true });
      const later = locked.getByRole("button", { name: /^Role details for / }).last();
      await expectLocalScroll(locked.locator(".mobile-manage-detail-body"), later, `${orientation} Manage roles`);
      await later.tap();
      await expect(manage.getByRole("button", { name: "Back to locked roles", exact: true })).toBeVisible();
      await manage.locator(".mobile-manage-detail").getByRole("button", { name: "Close Manage", exact: true }).tap();
      await expect(manage).toBeHidden();

      await tabs.getByRole("button", { name: "Build", exact: true }).tap();
      const build = page.getByRole("dialog", { name: "Build", exact: true });
      await build.getByRole("tab", { name: "My Rooms", exact: true }).tap();
      await expect(build.getByRole("tabpanel", { name: "My Rooms", exact: true })).toBeVisible();
      await expect(separator(page)).toHaveCount(0);
      const closeBuild = build.getByRole("button", { name: "Close Build", exact: true });
      await closeBuild.tap();
      await expect(build).toBeHidden();
      await expectFacilityRenderer(page);

      const controls = page.getByRole("complementary", { name: "Build actions", exact: true });
      await controls.getByRole("button", { name: "Room catalog", exact: true }).tap();
      await expect(build.getByRole("tab", { name: "New Rooms", exact: true })).toBeVisible();
      await closeBuild.tap();
      await controls.getByRole("button", { name: "Done", exact: true }).tap();
      await expect(controls).toBeHidden();
      await expect(clinic).toHaveAttribute("aria-current", "page");
      await expectFacilityRenderer(page);
      await expect(separator(page)).toHaveCount(0);
    });
  }
});
