import { expect, test, type Page } from "@playwright/test";
import { serializeGameState, type GameState, type GridPoint } from "@gamify-surgery/game-domain";
import type { DoorSection } from "../../apps/player/src/mobile/build/types";
import {
  activeShopper, actor, addShopper, approvedGiftLane, atPaidDischarge, beginEndoscopy, blockedExit,
  companion, crossingStarts, deviceReopen, dischargeClinic, dischargeShopId, door, doorCells, fixtureAssert,
  giftClinic, giftReceipts, inside, oldDoorId, paidDischargeClinic, publicExit, room, samePoint, serviceExitBound,
  servicePreparationMinutes, serviceVisitor, shopId, shoppingBudget, southCorridor, terminal, travelMinutes,
  trip,
} from "../../packages/game-domain/tests/b024-clinic.fixture";
import { setFastFacilitySpeed } from "./helpers";
import { animationFrames, beginBlueprint, clickTile, enterBuild, leaveBuild, openRemodelClinic,
  reloadRemodelClinic, roomMenu, type Layout } from "./remodel-loading-helpers";
import { readDurableLocalState } from "./ui-density-helpers";

test.setTimeout(180_000);
test.beforeEach(({}, info) => test.skip(!["desktop-chrome", "phone-chrome"].includes(info.project.name),
  "The release gate runs the desktop and native phone layouts."));

interface PaintedActor {
  visible: boolean;
  groundX: number;
  groundY: number;
  supportId?: string;
}
interface Scene {
  worldLayout: { originX: number; originY: number; tileSize: number };
  layout: Scene["worldLayout"];
  time: { now: number };
  scale: { width: number; height: number };
  cameraView: { zoom: number; panX: number; panY: number };
  applyCamera(view: Scene["cameraView"]): void;
  refreshLayout(redraw: boolean): void;
  worldToScreen(point: GridPoint): GridPoint;
  characterBitmapContainers: Map<string, { getByName(name: "actor"): {
    visible: boolean;
    getBounds(): { centerX: number; top: number; height: number };
  } }>;
  inspectText?: { visible: boolean; text: string };
  bridge: {
    viewModel: {
      buildDoorTool?: "place" | "remove" | null;
      placement?: { definitionId: string; movingRoomId?: string; orientation: number } | null;
    };
    mobileBuild?: { doors: readonly DoorSection[] } | null;
  };
}
interface Host extends HTMLElement {
  __facilityGame?: { scene: { getScene(key: string): Scene } };
  __facilityGaitSnapshot?: () => Record<string, PaintedActor>;
}

const canvas = (page: Page) => page.getByTestId("facility-canvas");
const externalKey = (kind: "companion" | "retail_visitor", id: string) => `character:retail-${kind}:${id}`;
const serviceKey = (actorId: string) => `character:service-visitor:${actorId}`;

async function painted(page: Page, keys: readonly string[]) {
  return canvas(page).evaluate((element, ids) => {
    const host = element as Host, scene = host.__facilityGame?.scene.getScene("facility-scene");
    const actors = host.__facilityGaitSnapshot?.();
    if (!scene || !actors) return [];
    const { originX, originY, tileSize } = scene.worldLayout;
    return ids.flatMap(id => {
      const row = actors[id];
      return row?.visible ? [{ id, supportId: row.supportId, tileSize,
        x: (row.groundX - originX) / tileSize, y: (row.groundY - originY) / tileSize }] : [];
    });
  }, keys);
}

async function frame(page: Page, point: GridPoint) {
  await canvas(page).evaluate((element, location) => {
    const scene = (element as Host).__facilityGame!.scene.getScene("facility-scene");
    scene.applyCamera({ ...scene.cameraView, panX: 0, panY: 0 });
    const { originX, originY, tileSize } = scene.layout;
    scene.applyCamera({ ...scene.cameraView,
      panX: scene.scale.width / 2 - originX - (location.x + 0.5) * tileSize,
      panY: scene.scale.height * 0.4 - originY - (location.y + 0.5) * tileSize });
    scene.refreshLayout(true);
  }, point);
  await animationFrames(page, 1);
}

async function inspectCompanion(page: Page, layout: Layout, id: string, location: GridPoint, name: string) {
  const key = externalKey("companion", id);
  await frame(page, location);
  await expect.poll(async () => (await painted(page, [key])).length).toBe(1);
  const point = await canvas(page).evaluate((element, characterKey) => {
    const scene = (element as Host).__facilityGame!.scene.getScene("facility-scene");
    const sprite = scene.characterBitmapContainers.get(characterKey)?.getByName("actor");
    if (!sprite?.visible) return null;
    const bounds = sprite.getBounds(), rect = element.querySelector("canvas")!.getBoundingClientRect();
    const anchor = scene.worldToScreen({ x: bounds.centerX, y: bounds.top + bounds.height * 0.55 });
    return { x: rect.left + anchor.x * rect.width / scene.scale.width, y: rect.top + anchor.y * rect.height / scene.scale.height };
  }, key);
  expect(point, "The companion has a real sprite to inspect").not.toBeNull();
  if (layout === "phone") {
    await page.touchscreen.tap(point!.x, point!.y);
    const details = page.getByTestId("mobile-map-inspector");
    await expect(details).toBeVisible();
    const dialog = page.getByRole("dialog").filter({ has: details });
    await expect(dialog.getByRole("heading")).toContainText(name);
    const label = await details.innerText();
    await dialog.getByRole("button", { name: /^Close / }).click();
    return label.includes(blockedExit);
  }
  await page.mouse.move(point!.x, point!.y);
  // Desktop hover advertises the action; clicking opens the live activity text.
  await page.mouse.click(point!.x, point!.y);
  const text = () => canvas(page).evaluate(element => {
    const inspect = (element as Host).__facilityGame!.scene.getScene("facility-scene").inspectText;
    return inspect?.visible ? inspect.text : "";
  });
  await expect.poll(text).toContain(name);
  return (await text()).includes(blockedExit);
}

async function play(page: Page, fast = true) {
  if (fast && await page.locator(".mobile-shell").isVisible()) {
    const cycle = (speed: number) => page.getByRole("button", { name: `Facility speed ${speed}x. Cycle speed`, exact: true });
    for (const [from, to] of [[1, 2], [2, 4]] as const) {
      if (await cycle(from).isVisible()) {
        await cycle(from).click();
        await expect(cycle(to)).toBeVisible();
      }
    }
    await expect(cycle(4)).toBeVisible();
  } else if (fast) {
    await setFastFacilitySpeed(page);
  }
  const resume = page.getByRole("button", { name: "Resume facility time", exact: true });
  if (await resume.isVisible()) await resume.click();
  await expect.poll(async () => (await readDurableLocalState(page)).paused).toBe(false);
}

async function pause(page: Page) {
  const stop = page.getByRole("button", { name: "Pause facility time", exact: true });
  if (await stop.isVisible()) await stop.click();
  await expect.poll(async () => (await readDurableLocalState(page)).paused).toBe(true);
}

async function reopenDeviceSave(page: Page) {
  const saved = await readDurableLocalState(page);
  expect(saved.paused).toBe(true);
  const reopened = await reloadRemodelClinic(page);
  expect(serializeGameState(reopened) === serializeGameState(saved)).toBe(true);
  return reopened;
}

function procedureBeforeDischarge() {
  const clinic = dischargeClinic(true), id = beginEndoscopy(clinic);
  fixtureAssert(clinic.advanceUntil(state => {
    const work = serviceVisitor(state, id);
    return work.status === "in_service" && work.phaseIndex === 2 && work.phaseEndsAtFacilityTick === state.facilityTick + 1;
  }, servicePreparationMinutes(clinic.state)), "Endoscopy must be one minute from its scheduled discharge");
  clinic.pause();
  return { state: deviceReopen(clinic.state), id };
}

for (const reopen of [false, true]) {
  test(`B-024: the paid Endoscopy pair walks off the map ${reopen ? "after reopening the device save" : "on the stable floor"}`, async ({ page }, info) => {
    const layout: Layout = info.project.name === "phone-chrome" ? "phone" : "desktop";
    let id: string;
    if (reopen) {
      const checkpoint = paidDischargeClinic();
      id = checkpoint.id;
      checkpoint.clinic.pause();
      await openRemodelClinic(page, layout, deviceReopen(checkpoint.clinic.state));
      await reopenDeviceSave(page);
    } else {
      const checkpoint = procedureBeforeDischarge();
      id = checkpoint.id;
      await openRemodelClinic(page, layout, checkpoint.state);
      await play(page, false);
      await expect.poll(async () => atPaidDischarge(await readDurableLocalState(page), id),
        { timeout: 60_000 }).toBe(true);
      await pause(page);
    }
    const paid = await readDurableLocalState(page), visitor = serviceVisitor(paid, id), paired = companion(paid, id)!;
    expect(visitor.status).toBe("leaving");
    expect(inside(room(paid, dischargeShopId), visitor.location)).toBe(true);
    const limit = serviceExitBound(paid, id).minutes;
    const sawExitWait = await inspectCompanion(page, layout, paired.id, paired.location!, paired.displayName);
    const pair = [serviceKey(visitor.actorId), externalKey("companion", paired.id)];
    await expect.poll(async () => (await painted(page, pair)).length).toBe(2);
    const firstPaint = await painted(page, pair);
    let previous = paid, visitorMoved = false, companionMoved = false, firstExitLeg = false;
    const repainted = new Set<string>();
    await play(page);
    await expect.poll(async () => {
      const live = await readDurableLocalState(page), freshVisitor = serviceVisitor(live, id), freshCompanion = companion(live, id);
      for (const sprite of await painted(page, pair)) {
        const atStart = firstPaint.find(start => start.id === sprite.id)!;
        if (!samePoint(atStart, sprite)) repainted.add(sprite.id);
      }
      if (freshVisitor.location && !samePoint(freshVisitor.location, visitor.location)) visitorMoved = true;
      if (freshCompanion?.location && !samePoint(freshCompanion.location, paired.location)) companionMoved = true;
      const proof = () => ({ visitorMoved, companionMoved, firstExitLeg, paintedMovement: repainted.size });
      if (freshVisitor.path.length > 1 || serviceVisitor(previous, id).path.length > 1) {
        const cursor = freshVisitor.path.length > 1 ? freshVisitor : serviceVisitor(previous, id);
        firstExitLeg ||= samePoint(cursor.path.at(-1), visitor.visitorTravel!.offscreenEndpoint);
      }
      if (!freshCompanion?.location && freshVisitor.status === "completed") {
        return { phase: "departed", ...proof() };
      }
      if (live.facilityTick - paid.facilityTick > limit) {
        return { phase: `still present at minute ${live.facilityTick}, visitor ${JSON.stringify(freshVisitor.location)}, exit tooltip ${sawExitWait}`,
          ...proof() };
      }
      previous = live;
      return { phase: freshVisitor.status, ...proof() };
    }, { timeout: 50_000 }).toEqual({ phase: "departed", visitorMoved: true, companionMoved: true, firstExitLeg: true, paintedMovement: 2 });
    await expect.poll(async () => (await painted(page, pair)).length).toBe(0);
    const completed = await readDurableLocalState(page);
    expect(completed.serviceIncomeReceipts).toEqual(paid.serviceIncomeReceipts);
    expect(completed.learningHistories).toEqual(paid.learningHistories);
  });
}

async function openDoorTool(page: Page, layout: Layout) {
  const actions = await roomMenu(page, layout, shopId);
  await actions.locator('[data-build-tool="room-doors"]').click();
  if (layout === "phone") {
    await expect(page.locator('[data-phone-anchor="doors-active"]')).toBeVisible();
  } else {
    await expect.poll(() => canvas(page).evaluate(element =>
      (element as Host).__facilityGame?.scene.getScene("facility-scene").bridge.viewModel.buildDoorTool)).toBe("place");
  }
}

async function chooseDoor(page: Page, layout: Layout, opening: ReturnType<typeof door>, placed: ReturnType<typeof room>,
  action: "add" | "remove") {
  const { inside, outside } = doorCells(opening, placed);
  const center = { x: (inside.x + outside.x) / 2, y: (inside.y + outside.y) / 2 };
  if (layout === "desktop") {
    await clickTile(page, { x: center.x + 0.5, y: center.y + 0.5 });
    return;
  }

  await expect.poll(() => canvas(page).evaluate((element, { opening, action }) => {
    const scene = (element as Host).__facilityGame?.scene.getScene("facility-scene");
    return scene?.bridge.mobileBuild?.doors.some(section => section.roomId === opening.roomId &&
      section.side === opening.side && section.offset === opening.offset && section.validation.valid &&
      (section.request.kind === "remove" ? action === "remove" && section.request.doorId === opening.id : action === "add"));
  }, { opening, action }), { message: `The phone Doors tool exposes the Gift Shop ${opening.side} section for ${action}` }).toBe(true);

  await frame(page, center);
  const point = await canvas(page).evaluate(async (element, center) => {
    const scene = (element as Host).__facilityGame!.scene.getScene("facility-scene");
    const surface = element.querySelector("canvas")!;
    let previous = "", stableFrames = 0, sceneTime = scene.time.now;
    // The Doors controls can resize the phone viewport as the tool opens.
    // Wait for the rendered projection before delivering the actual touch.
    for (let i = 0; i < 120; i++) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      if (scene.time.now === sceneTime) continue;
      sceneTime = scene.time.now;
      const { originX, originY, tileSize } = scene.worldLayout;
      const rect = surface.getBoundingClientRect();
      const screen = scene.worldToScreen({ x: originX + (center.x + 0.5) * tileSize, y: originY + (center.y + 0.5) * tileSize });
      const point = { x: rect.left + screen.x * rect.width / scene.scale.width,
        y: rect.top + screen.y * rect.height / scene.scale.height };
      const signature = JSON.stringify([point, rect.width, rect.height, scene.cameraView, scene.layout]);
      stableFrames = signature === previous ? stableFrames + 1 : 0;
      if (stableFrames >= 2 && document.elementFromPoint(point.x, point.y) === surface) return point;
      previous = signature;
    }
    return null;
  }, center);
  expect(point, "The intended Gift Shop wall is exposed on the settled phone canvas").not.toBeNull();
  await page.touchscreen.tap(point!.x, point!.y);
}

async function expectCheckoutDeparture(page: Page, before: GameState, opening: ReturnType<typeof doorCells>, minutes: number) {
  const accepted = trip(before);
  await play(page);
  await expect.poll(async () => {
    const state = await readDurableLocalState(page), current = trip(state);
    if (!terminal(current) && state.facilityTick - before.facilityTick <= minutes) return { status: "moving" };
    const walked = current.path.slice(0, current.pathIndex + 1);
    const usedDoor = walked.some((point, index) => samePoint(point, opening.inside) &&
      walked.slice(index + 1).some(outside => samePoint(outside, opening.outside)));
    return { status: current.status, usedDoor, departed: actor(state)?.lifecycle === "departed", gifts: giftReceipts(state).length };
  }, { timeout: 60_000 }).toEqual({ status: "completed", usedDoor: true, departed: true, gifts: 1 });
  const state = await readDurableLocalState(page);
  expect(trip(state).id).toBe(accepted.id);
  expect(giftReceipts(state)[0]).toMatchObject({ actorId: accepted.actorId, grossAmount: accepted.quoteGross, stockCost: accepted.quoteStockCost });
}

function paidExitMinutes(state: GameState, original: ReturnType<typeof room>, segment: string, cells: ReturnType<typeof doorCells>) {
  const visit = trip(state);
  const native = approvedGiftLane(original, room(state), segment);
  const tail = publicExit(state, cells.outside);
  return Math.max(0, (visit.purchaseEndsAtFacilityTick ?? state.facilityTick) - state.facilityTick) +
    travelMinutes([...native, ...tail]);
}

test("B-024: Done refuses a closed Gift Shop, then the same checkout uses the repaired opening", async ({ page }, info) => {
  const layout: Layout = info.project.name === "phone-chrome" ? "phone" : "desktop";
  const clinic = activeShopper("purchasing");
  clinic.pause();
  const seeded = deviceReopen(clinic.state);
  await openRemodelClinic(page, layout, seeded);
  await enterBuild(page, layout);
  await openDoorTool(page, layout);
  await chooseDoor(page, layout, door(seeded, oldDoorId), room(seeded), "remove");
  await expect.poll(async () => (await readDurableLocalState(page)).doors,
    { message: "Only the intended Gift Shop opening is removed" }).toEqual(seeded.doors.filter(row => row.id !== oldDoorId));
  await page.getByRole("button", { name: layout === "phone" ? "Done" : "Done / Save", exact: true }).click();
  await expect(page.getByRole("listitem").filter({ hasText: /^Gift Shop needs a reachable door\./i })).toBeVisible();
  expect(await readDurableLocalState(page)).toMatchObject({ paused: true, facilityTick: seeded.facilityTick });
  await page.getByRole("button", { name: "Continue Renovating", exact: true }).click();
  const wall = { id: "expected.wall", roomId: shopId, side: "west" as const, offset: 1, exterior: false };
  const cells = doorCells(wall, room(seeded));
  await openDoorTool(page, layout);
  await chooseDoor(page, layout, wall, room(seeded), "add");
  await expect.poll(async () => (await readDurableLocalState(page)).doors.some(row =>
    row.roomId === shopId && row.side === wall.side && row.offset === wall.offset)).toBe(true);
  const repaired = await readDurableLocalState(page);
  expect(repaired.facilityTick).toBe(seeded.facilityTick);
  expect(trip(repaired)).toMatchObject({ id: trip(seeded).id, status: "purchasing",
    purchaseEndsAtFacilityTick: trip(seeded).purchaseEndsAtFacilityTick, location: trip(seeded).location });
  await leaveBuild(page, layout);
  await expectCheckoutDeparture(page, repaired, cells, paidExitMinutes(repaired, room(seeded), "WB", cells));
});

test("B-025: the occupied Gift Shop keeps its fixed orientation in Blueprint", async ({ page }, info) => {
  const layout: Layout = info.project.name === "phone-chrome" ? "phone" : "desktop";
  const clinic = activeShopper("purchasing", "blueprint");
  clinic.pause();
  await openRemodelClinic(page, layout, deviceReopen(clinic.state));
  await enterBuild(page, layout);
  const before = await readDurableLocalState(page), previous = room(before), original = trip(before);
  const key = externalKey("retail_visitor", original.actorId);
  await frame(page, original.location);
  await expect.poll(async () => (await painted(page, [key]))[0]?.supportId).toBe("pay");
  expect(original).toMatchObject({ status: "purchasing", giftCheckout: { contactId: "pay" } });
  expect(previous.orientation).toBe(0);

  await beginBlueprint(page, layout);
  const blueprint = page.getByRole("region", { name: "Blueprint remodel", exact: true });
  await blueprint.getByRole("combobox", { name: "Room to remodel", exact: true }).selectOption(shopId);
  await expect.poll(() => canvas(page).evaluate(element => (element as Host).__facilityGame?.scene.getScene("facility-scene")
    .bridge.viewModel.placement), { message: "The occupied Gift Shop is selectable in the Blueprint preview" })
    .toMatchObject({ definitionId: previous.roomDefinitionId, movingRoomId: shopId, orientation: 0 });
  const placement = layout === "phone" ? page.getByRole("complementary", { name: "Build actions", exact: true })
    : page.locator(".build-placement-status");
  await expect(placement.getByRole("button", { name: /\bRotate\b/ })).toHaveCount(0);
  await expect(blueprint.getByRole("button", { name: "Apply remodel", exact: true })).toBeDisabled();
  await blueprint.getByRole("button", { name: "Cancel blueprint", exact: true }).click();
  await expect(blueprint).toBeHidden();
  expect(serializeGameState(await readDurableLocalState(page)) === serializeGameState(before),
    "The fixed-orientation preview preserves the exact checkout and save").toBe(true);
});

for (const contention of [true, false]) {
  test(`B-025: ${contention ? "two opposite aisle claims" : "three corridor arrivals"} keep distinct sprites and settle in order`, async ({ page }, info) => {
    const layout: Layout = info.project.name === "phone-chrome" ? "phone" : "desktop";
    const clinic = giftClinic();
    const starts = contention ? crossingStarts : [southCorridor, southCorridor, southCorridor];
    const accepted = starts.map((point, index) => addShopper(clinic, `b024.browser.${index}`, point));
    const bound = shoppingBudget(clinic.state, accepted);
    if (contention) {
      for (const [index, point] of starts.entries()) {
        const solo = giftClinic();
        const purchase = addShopper(solo, `b024.browser.solo.${index}`, point);
        const soloBound = shoppingBudget(solo.state, [purchase]);
        solo.play();
        expect(solo.advanceUntil(state => terminal(trip(state, purchase.actorId)), soloBound)).toBe(true);
        expect(giftReceipts(solo.state)).toHaveLength(1);
      }
    }
    const initial = deviceReopen(clinic.state);
    const keys = accepted.map(row => externalKey("retail_visitor", row.actorId));
    await openRemodelClinic(page, layout, initial);
    await frame(page, { x: 35, y: 19.6 });
    if (contention) await expect.poll(async () => {
      const rows = await painted(page, keys);
      return rows.length === 2 && !samePoint(rows[0], rows[1]);
    }, { message: "Both accepted shoppers are painted at their distinct initial aisle points" }).toBe(true);

    const moved = new Set<string>();
    let overlapped = false;
    await play(page);
    await expect.poll(async () => {
      const now = await readDurableLocalState(page);
      const active = (await painted(page, keys)).filter(row => inside(room(initial), { x: row.x - 0.5, y: row.y - 0.5 }));
      overlapped ||= active.some((row, i) => active.slice(i + 1).some(peer => samePoint(row, peer)));
      for (const row of accepted) {
        if (!samePoint(actor(now, row.actorId)?.location, row.location) && actor(now, row.actorId)?.location) moved.add(row.actorId);
      }
      const settled = accepted.every(row => actor(now, row.actorId)?.lifecycle === "departed");
      return { settled, moved: moved.size, overlapped, receipts: giftReceipts(now).map(receipt => receipt.actorId),
        withinBudget: now.facilityTick - initial.facilityTick <= bound };
    }, { timeout: 60_000 }).toEqual({
      settled: true, moved: accepted.length, overlapped: false, receipts: accepted.map(row => row.actorId), withinBudget: true,
    });
    await expect.poll(async () => (await painted(page, keys)).length).toBe(0);
  });
}
