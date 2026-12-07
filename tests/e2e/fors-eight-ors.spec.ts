import { expect, test, type Page } from "@playwright/test";
import { getBuildExitAccessValidation, getDoorCells, getRoomDefinition, type GridPoint, type PlacedRoom } from "@gamify-surgery/game-domain";
import type { DoorSection } from "../../apps/player/src/mobile/build/types";
import { operatingRoom, orDoor, orNurse, ors, orSites, seedOperatingRooms, surgicalWing } from "../../packages/game-domain/tests/fors-eight-ors.fixture";
import { openFreshLocalCampaign } from "./fixtures/freshLocalCampaign";
import { animationFrames, clickTile, enterBuild, leaveBuild, type Layout } from "./remodel-loading-helpers";
import { readDurableLocalState, showClinicPanels } from "./ui-density-helpers";

test.setTimeout(120_000);
test.beforeEach(({}, info) => test.skip(!["desktop-chrome", "phone-chrome"].includes(info.project.name),
  "The release gate exercises the desktop and native phone layouts."));

interface Scene {
  scale: { width: number; height: number };
  layout: { originX: number; originY: number; tileSize: number };
  cameraView: { zoom: number; panX: number; panY: number };
  bridge: {
    viewModel: { placement?: { definitionId: string } | null; buildDoorTool?: string | null };
    mobileBuild?: { ghost: (GridPoint & { valid: boolean }) | null; doors: readonly DoorSection[] } | null;
  };
  applyCamera(view: Scene["cameraView"]): void;
  refreshLayout(redraw: boolean): void;
}
interface Host extends HTMLElement {
  __facilityGame?: { scene: { getScene(key: string): Scene } };
}

const canvas = (page: Page) => page.getByTestId("facility-canvas");
const orDefinition = getRoomDefinition(operatingRoom)!;

async function orCard(page: Page, layout: Layout) {
  if (layout === "phone") {
    const tab = page.getByRole("tab", { name: "New Rooms", exact: true });
    if (!await tab.isVisible()) await page.getByRole("button", { name: "Room catalog", exact: true }).click();
    await tab.click();
    const card = page.locator(`[data-build-room-option="${operatingRoom}"]`);
    if (!await card.isVisible()) {
      await page.getByRole("tabpanel", { name: "New Rooms", exact: true })
        .locator("summary").filter({ hasText: /^Earlier rooms/ }).click();
    }
    await expect(card).toBeVisible();
    return card;
  }
  await page.getByRole("tab", { name: /^New Rooms\b/ }).click();
  const card = page.locator(`.build-mode-panel [data-room-definition-id="${operatingRoom}"]`);
  if (!await card.isVisible()) {
    const summary = page.locator(".build-mode-panel .build-maximum-rooms:not([open]) > summary")
      .filter({ hasText: /^Rooms Built at Maximum\b/ });
    if (await summary.isVisible()) await summary.click();
  }
  await expect(card).toBeVisible();
  return card;
}

const ghost = (page: Page) => canvas(page).evaluate(element => {
  const scene = (element as Host).__facilityGame?.scene.getScene("facility-scene");
  if (scene?.bridge.viewModel.placement?.definitionId !== "room.ambulatory_or") return null;
  const point = scene.bridge.mobileBuild?.ghost;
  return point ? { x: point.x, y: point.y } : null;
});

async function placePhoneRoom(page: Page, target: GridPoint) {
  await expect.poll(() => ghost(page)).not.toBeNull();
  const initial = (await ghost(page))!;
  const steps = Math.ceil(Math.max(Math.abs(target.x - initial.x), Math.abs(target.y - initial.y)) / 6);
  const waypoint = (i: number) => ({ x: initial.x + Math.round((target.x - initial.x) * i / steps),
    y: initial.y + Math.round((target.y - initial.y) * i / steps) });
  const touch = await page.context().newCDPSession(page);
  try {
    for (let i = 0; i < steps; i++) {
      const from = waypoint(i), to = waypoint(i + 1);
      await canvas(page).evaluate((element, { from, to, size }) => {
        const scene = (element as Host).__facilityGame!.scene.getScene("facility-scene");
        // Reframe between touches so each stroke stays clear of edge-pan.
        scene.applyCamera({ ...scene.cameraView, zoom: Math.min(scene.cameraView.zoom, 0.65) });
        const { originX, originY, tileSize } = scene.layout;
        scene.applyCamera({ ...scene.cameraView,
          panX: scene.cameraView.panX + scene.scale.width * 0.5 - originX - (from.x + to.x + size.width) * tileSize / 2,
          panY: scene.cameraView.panY + scene.scale.height * 0.4 - originY - (from.y + to.y + size.height) * tileSize / 2 });
        scene.refreshLayout(true);
      }, { from, to, size: { width: orDefinition.width, height: orDefinition.height } });
      await animationFrames(page, 2);
      const points = await canvas(page).evaluate((element, { from, to, size }) => {
        const scene = (element as Host).__facilityGame!.scene.getScene("facility-scene");
        const surface = element.querySelector("canvas")!;
        const rect = surface.getBoundingClientRect();
        const { originX, originY, tileSize } = scene.layout;
        const { width, height } = scene.scale;
        const count = Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y));
        return Array.from({ length: count + 1 }, (_, step) => {
          const x = originX + (from.x + size.width / 2 + (to.x - from.x) * step / count) * tileSize;
          const y = originY + (from.y + size.height / 2 + (to.y - from.y) * step / count) * tileSize;
          const point = { x: rect.left + x * rect.width / width, y: rect.top + y * rect.height / height };
          const margin = Math.max(64, (Math.max(size.width, size.height) / 2 + 1) * tileSize + 8);
          if (x < margin || x > width - margin || y < margin || y > height - margin || document.elementFromPoint(point.x, point.y) !== surface) {
            throw new Error(`The OR placement stroke has no uncovered canvas at ${JSON.stringify({ from, to, point })}.`);
          }
          return { ...point, id: 1 };
        });
      }, { from, to, size: { width: orDefinition.width, height: orDefinition.height } });
      const [first, ...moves] = points;
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [first!] });
      try {
        for (const point of moves) {
          await animationFrames(page, 1);
          await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point] });
        }
      } finally {
        await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      }
      await expect.poll(() => ghost(page)).toEqual(to);
    }
  } finally {
    await touch.detach();
  }
  const confirm = page.locator('[data-phone-build-confirm="placement"]');
  await expect(confirm).toBeEnabled();
  await expect(confirm).toContainText("Place");
  await confirm.click();
}

async function connectEighthRoom(page: Page, layout: Layout, room: PlacedRoom) {
  if (layout === "phone") {
    await expect(page.locator('[data-phone-anchor="doors-active"]')).toBeVisible();
    await expect.poll(() => canvas(page).evaluate((element, request) => {
      const scene = (element as Host).__facilityGame?.scene.getScene("facility-scene");
      return scene?.bridge.mobileBuild?.doors.some(section => section.roomId === request.roomId &&
        section.side === request.side && section.offset === request.offset && section.validation.valid && section.request.kind === "add");
    }, { roomId: room.id, ...orDoor })).toBe(true);
    await animationFrames(page, 2);
  } else {
    const tool = page.getByRole("navigation", { name: "Build Mode tools" }).getByRole("button", { name: "Doors", exact: true });
    if (await tool.getAttribute("aria-pressed") !== "true") await tool.click();
    await expect.poll(() => canvas(page).evaluate(element =>
      (element as Host).__facilityGame?.scene.getScene("facility-scene").bridge.viewModel.buildDoorTool)).toBe("place");
  }
  const { inside, outside } = getDoorCells({ id: "preview", roomId: room.id, exterior: false, ...orDoor }, room, orDefinition)!;
  await clickTile(page, { x: (inside.x + outside.x + 1) / 2, y: (inside.y + outside.y + 1) / 2 });
  await expect.poll(async () => (await readDurableLocalState(page)).doors.filter(door => door.roomId === room.id))
    .toEqual([expect.objectContaining(orDoor)]);
}

test("Build places a connected eighth OR, refuses a ninth inline, and Management shows eight positions", async ({ page }, info) => {
  const layout = info.project.name === "phone-chrome" ? "phone" : "desktop";
  const clinic = seedOperatingRooms(surgicalWing(), 7);
  expect(getBuildExitAccessValidation(clinic.state).valid).toBe(true);
  await page.addInitScript(mode => localStorage.setItem("gamify-surgery.presentation-layout.v1", mode), layout);
  await openFreshLocalCampaign(page, clinic.state, "Synthetic eight-OR clinic");
  await expect.poll(async () => ors(await readDurableLocalState(page)).length).toBe(7);
  await expect(canvas(page)).toBeVisible();
  await enterBuild(page, layout);

  const card = await orCard(page, layout);
  await expect(card, "Build offers the eighth OR when seven are installed").toBeEnabled();
  await expect(card).toContainText("7 / 8 built");
  await card.click();
  await expect.poll(() => canvas(page).evaluate(element =>
    (element as Host).__facilityGame?.scene.getScene("facility-scene").bridge.viewModel.placement?.definitionId)).toBe(operatingRoom);
  const target = orSites[7]!;
  if (layout === "phone") await placePhoneRoom(page, target);
  else await clickTile(page, { x: target.x + 0.5, y: target.y + 0.5 });
  await expect.poll(async () => ors(await readDurableLocalState(page)).length).toBe(8);
  const built = await readDurableLocalState(page);
  const eighth = ors(built).find(room => room.x === target.x && room.y === target.y);
  expect(eighth, "The eighth OR was built at the mapped site").toBeDefined();
  expect(built.cashCents).toBe(clinic.state.cashCents - orDefinition.constructionCost * 100);
  await connectEighthRoom(page, layout, eighth!);

  const full = await orCard(page, layout);
  await expect(full).toContainText("8 / 8 built");
  await expect(full).toBeDisabled();
  await expect(full).toContainText("Maximum 8 built.");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  const settled = await readDurableLocalState(page);
  expect(ors(settled)).toHaveLength(8);
  expect(settled.cashCents).toBe(built.cashCents);
  expect(getBuildExitAccessValidation(settled).valid).toBe(true);
  await leaveBuild(page, layout);

  if (layout === "desktop") await showClinicPanels(page);
  await page.getByRole("button", { name: layout === "phone" ? "Manage" : "Enter Management Mode", exact: true }).click();
  const management = page.locator(layout === "phone" ? ".mobile-manage" : ".management-panel");
  if (layout === "phone") await management.getByRole("tab", { name: "Employees", exact: true }).click();
  await expect(management.locator(`[data-staff-role-id="${orNurse}"]`)).toContainText("0/8");
});
