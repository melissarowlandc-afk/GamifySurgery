import { expect, test, type Page } from "@playwright/test";
import { getFacilityAccessValidation, getRoomDefinition, serializeGameState, type GameState } from "@gamify-surgery/game-domain";
import {
  executiveRoomId, executiveTarget, levelFiveClinic, pediatricRoomId, pediatricTarget, pediatricVisit,
} from "../../packages/game-domain/tests/fixtures/b019-in-use-remodel";
import { waitForPhoneHallwayTool } from "./phone-room-drag-helpers";
import { clickTile, enterBuild, leaveBuild, openRemodelClinic, placeMove, roomAt, roomMenu, type Layout, type Point } from "./remodel-loading-helpers";
import { readDurableLocalState } from "./ui-density-helpers";

test.setTimeout(180_000);
test.beforeEach(({}, info) => {
  test.skip(!["desktop-chrome", "phone-chrome"].includes(info.project.name), "Use the owner's desktop and native phone projects.");
});

const layoutFor = (project: string): Layout => project === "phone-chrome" ? "phone" : "desktop";
const panel = (page: Page, layout: Layout) => page.locator(layout === "phone" ? ".mobile-build-controls" : ".build-mode-panel");
const undo = (page: Page) => page.getByRole("button", { name: /^Undo(?:$|:| \()/ });

interface PaintRow {
  groundX: number;
  groundY: number;
  visible: boolean;
  supportId?: string;
  supportRole?: string;
  supportRoomInstanceId?: string;
  direction?: string;
}

interface VisibleContainer {
  visible: boolean;
  getData?(name: string): unknown;
  getByName?(name: string): { visible: boolean } | null;
}

async function painted(page: Page, key: string) {
  return page.getByTestId("facility-canvas").evaluate((host, key) => {
    const proof = host as HTMLElement & {
      __facilityGaitSnapshot?: () => Record<string, PaintRow>;
      __facilityGame?: { scene: { getScene(key: string): {
        worldLayout: { originX: number; originY: number; tileSize: number };
        children: { list: VisibleContainer[] };
      } } };
    };
    const isActor = (id: unknown) => typeof id === "string" && (id === key || id.endsWith(`:${key.split(":").at(-1)}`));
    const rows = Object.entries(proof.__facilityGaitSnapshot?.() ?? {}).filter(([id, row]) =>
      row.visible && isActor(id));
    const scene = proof.__facilityGame?.scene.getScene("facility-scene");
    if (!scene) return [];
    const layout = scene.worldLayout;
    const paintedBodies = scene.children.list.filter(node => node.visible && isActor(node.getData?.("character-key")) && node.getByName?.("actor")?.visible).length;
    return rows.map(([id, row]) => ({
      id, x: (row.groundX - layout.originX) / layout.tileSize, y: (row.groundY - layout.originY) / layout.tileSize,
      supportId: row.supportId, supportRole: row.supportRole, supportRoomInstanceId: row.supportRoomInstanceId, direction: row.direction,
      paintedBodies,
    }));
  }, key);
}

async function recordPaint(page: Page, state: GameState, roomId: string, keys: string[]) {
  const room = roomAt(state, roomId), size = getRoomDefinition(room.roomDefinitionId)!;
  return Promise.all(keys.map(async key => {
    await expect.poll(async () => (await painted(page, key)).length, { message: `One painted Phaser actor for ${key}` }).toBe(1);
    const [row] = await painted(page, key);
    expect(row!.id).toBe(key);
    expect(row!.paintedBodies).toBe(1);
    expect(row!.x).toBeGreaterThanOrEqual(room.x);
    expect(row!.x).toBeLessThan(room.x + size.width);
    expect(row!.y).toBeGreaterThanOrEqual(room.y);
    expect(row!.y).toBeLessThan(room.y + size.height);
    return row!;
  }));
}

async function expectPaint(page: Page, before: Awaited<ReturnType<typeof recordPaint>>, from: Point, to: Point) {
  for (const row of before) {
    await expect.poll(async () => {
      const latest = await painted(page, row.id);
      return latest.map(actor => ({
        ...actor, dx: Math.round((actor.x - row.x) * 1000) / 1000, dy: Math.round((actor.y - row.y) * 1000) / 1000,
        x: undefined, y: undefined,
      }));
    }, { message: `${row.id} actual Phaser ground contact before Done, exactly one visible body` })
      .toEqual([{ ...row, x: undefined, y: undefined, dx: to.x - from.x, dy: to.y - from.y }]);
  }
}

async function translateRoom(page: Page, layout: Layout, roomId: string, target: Point) {
  if (layout === "phone" && roomId === pediatricRoomId) {
    const myRooms = page.getByRole("tab", { name: "My Rooms", exact: true });
    if (!await myRooms.isVisible()) await page.getByRole("button", { name: "Room catalog", exact: true }).click();
    await myRooms.click();
    const ownedRoom = page.locator(`[data-build-owned-room="${roomId}"]`);
    await expect(ownedRoom).toBeAttached();
    if (!await ownedRoom.isVisible()) await page.locator("details.mobile-earlier-build-rooms > summary").click();
  }
  const menu = await roomMenu(page, layout, roomId);
  const button = menu.getByRole("button", { name: "Move", exact: true });
  await expect(button, "An occupied room must offer Move").toBeEnabled();
  await button.click();
  await placeMove(page, layout, target, false, roomId);
  await expect.poll(async () => roomAt(await readDurableLocalState(page), roomId)).toMatchObject(target);
  await expect(panel(page, layout)).toBeVisible();
  return readDurableLocalState(page);
}

async function open(page: Page, layout: Layout) {
  await openRemodelClinic(page, layout, levelFiveClinic());
  await enterBuild(page, layout);
  const state = await readDurableLocalState(page);
  expect(state.paused).toBe(true);
  expect(getFacilityAccessValidation(state).valid).toBe(true);
  return state;
}

function activePediatricKeys(state: GameState) {
  const visit = pediatricVisit(state);
  expect(visit.patient.phaseEndsAtFacilityTick).toBeGreaterThan(state.facilityTick);
  return [`character:service-visitor:${visit.patient.actorId}`, `character:retail-companion:${visit.parent.id}`, `character:staff:${visit.employee.id}`];
}

function expectSameVisit(before: GameState, moved: GameState, to: Point) {
  const old = pediatricVisit(before), next = pediatricVisit(moved), room = roomAt(before, pediatricRoomId);
  expect(moved.facilityTick).toBe(before.facilityTick);
  expect(moved.paused).toBe(true);
  expect(next.patient).toMatchObject({ id: old.patient.id, status: "in_service", phaseIndex: old.patient.phaseIndex,
    phaseStartedAtFacilityTick: old.patient.phaseStartedAtFacilityTick, phaseEndsAtFacilityTick: old.patient.phaseEndsAtFacilityTick,
    reservedRoomInstanceIds: old.patient.reservedRoomInstanceIds, quoteFee: old.patient.quoteFee });
  for (const key of ["patient", "parent", "employee"] as const) {
    expect(next[key].id).toBe(old[key].id);
    expect(next[key].location!.x).toBeCloseTo(old[key].location!.x + to.x - room.x, 8);
    expect(next[key].location!.y).toBeCloseTo(old[key].location!.y + to.y - room.y, 8);
  }
  expect(moved.serviceIncomeReceipts).toEqual(before.serviceIncomeReceipts);
  expect(moved.learningHistories).toEqual(before.learningHistories);
}

test("B-019 Move carries a busy Pediatric Examination Room on screen and Undo carries it back before Done", async ({ page }, info) => {
  const layout = layoutFor(info.project.name), before = await open(page, layout);
  const oldRoom = roomAt(before, pediatricRoomId);
  const originalPaint = await recordPaint(page, before, pediatricRoomId, activePediatricKeys(before));
  const moved = await translateRoom(page, layout, pediatricRoomId, pediatricTarget);
  expectSameVisit(before, moved, pediatricTarget);
  await expectPaint(page, originalPaint, oldRoom, pediatricTarget);
  await undo(page).click();
  await expect.poll(async () => {
    const saved = await readDurableLocalState(page);
    return serializeGameState(saved) === serializeGameState(before);
  }, { message: "One Undo restores the exact durable state while still in Build Mode" }).toBe(true);
  await expectPaint(page, originalPaint, oldRoom, oldRoom);
  await expect(panel(page, layout)).toBeVisible();
});

test("B-019 temporarily disconnected pediatric Move preserves the visit until the player repairs access", async ({ page }, info) => {
  const layout = layoutFor(info.project.name), before = await open(page, layout);
  const oldRoom = roomAt(before, pediatricRoomId), disconnected = { x: 26, y: 17 };
  const originalPaint = await recordPaint(page, before, pediatricRoomId, activePediatricKeys(before));
  const moved = await translateRoom(page, layout, pediatricRoomId, disconnected);
  expectSameVisit(before, moved, disconnected);
  await expectPaint(page, originalPaint, oldRoom, disconnected);
  expect(getFacilityAccessValidation(moved).unreachableRoomIds).toContain(pediatricRoomId);
  await page.getByRole("button", { name: layout === "phone" ? "Done" : "Done / Save", exact: true }).click();
  await expect(panel(page, layout)).toBeVisible();
  await expect(page.getByText(/Pediatric Examination Room (south wall|needs a reachable door)/i).first()).toBeVisible();
  expectSameVisit(before, await readDurableLocalState(page), disconnected);
  await page.getByRole("button", { name: "Continue Renovating", exact: true }).click();

  if (layout === "phone") await page.getByRole("button", { name: "Room catalog", exact: true }).click();
  await page.getByRole("button", { name: /Build Hallway/i }).click();
  const join = { x: 27, y: 20 };
  const hallway = panel(page, layout).getByRole("status");
  const confirmHallway = page.locator('[data-phone-build-confirm="hallway"]');
  if (layout === "phone") {
    await expect(hallway.filter({ hasText: /^0 new hallway cells\b/ })).toBeVisible();
    await expect(confirmHallway).toBeVisible();
    await waitForPhoneHallwayTool(page);
  }
  await clickTile(page, { x: join.x + 0.25, y: join.y + 0.25 });
  if (layout === "phone") {
    await expect(hallway.filter({ hasText: /^1 new hallway cells\b/ })).toBeVisible();
    await expect(confirmHallway).toBeEnabled();
    await confirmHallway.click();
  }
  await expect.poll(async () => getFacilityAccessValidation(await readDurableLocalState(page)).valid).toBe(true);
  await leaveBuild(page, layout);
  expectSameVisit(before, await readDurableLocalState(page), disconnected);
  await expectPaint(page, originalPaint, oldRoom, disconnected);
});

test("B-019 Executive Office Move translates a pre-painted seated actor even when the move was already allowed", async ({ page }, info) => {
  const layout = layoutFor(info.project.name), before = await open(page, layout);
  const room = roomAt(before, executiveRoomId);
  const executive = before.employees.find(employee => employee.homeRoomInstanceId === room.id)!;
  expect(room).toMatchObject({ x: 29, y: 19 });
  expect(executive.facilityTask ?? null).toBeNull();
  const originalPaint = await recordPaint(page, before, room.id, [`character:staff:${executive.id}`]);
  const moved = await translateRoom(page, layout, room.id, executiveTarget);
  const movedExecutive = moved.employees.find(row => row.id === executive.id)!;
  expect(movedExecutive.location.x).toBeCloseTo(executive.location.x + executiveTarget.x - room.x, 8);
  expect(movedExecutive.location.y).toBeCloseTo(executive.location.y + executiveTarget.y - room.y, 8);
  expect(moved.facilityTick).toBe(before.facilityTick);
  await expectPaint(page, originalPaint, room, executiveTarget);
});
