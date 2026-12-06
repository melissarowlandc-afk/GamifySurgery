import { expect, test, type Page } from "@playwright/test";
import { getRoomInstanceFootprint } from "@gamify-surgery/game-domain";
import { executiveRoomId, executiveTarget, levelFiveClinic } from "../../packages/game-domain/tests/fixtures/b019-in-use-remodel";
import { enterBuild, openRemodelClinic, roomAt, roomMenu, type Point } from "./remodel-loading-helpers";
import { readDurableLocalState } from "./ui-density-helpers";

test.setTimeout(180_000);
test.beforeEach(({}, info) => test.skip(info.project.name !== "phone-chrome", "Requires native phone touch input."));

interface PhoneMap {
  time: { now: number };
  scale: { width: number; height: number };
  layout: { originX: number; originY: number; tileSize: number };
  cameraView: { zoom: number; panX: number; panY: number };
  bridge: { mobileBuild?: { ghost: (Point & { valid: boolean }) | null } };
}

async function settledMap(page: Page) {
  return page.getByTestId("facility-canvas").evaluate(async host => {
    const game = (host as HTMLElement & { __facilityGame?: { scene: { getScene(key: string): PhoneMap } } }).__facilityGame;
    const scene = game?.scene.getScene("facility-scene");
    const canvas = host.querySelector("canvas");
    const controls = document.querySelector("[data-phone-build-controls]");
    if (!scene || !canvas || !controls) throw new Error("The phone Move preview is missing.");
    const read = () => {
      const { left, top, width, height } = canvas.getBoundingClientRect();
      const { originX, originY, tileSize } = scene.layout;
      const { zoom, panX, panY } = scene.cameraView;
      const ghost = scene.bridge.mobileBuild?.ghost;
      return { bounds: { left, top, width, height },
        scale: { width: scene.scale.width, height: scene.scale.height },
        layout: { originX, originY, tileSize }, camera: { zoom, panX, panY },
        ghost: ghost ? { x: ghost.x, y: ghost.y, valid: ghost.valid } : null,
        status: controls.querySelector(':scope > p[role="status"]')?.textContent ?? "",
        controlsHeight: controls.getBoundingClientRect().height };
    };
    let previous = "", stableFrames = 0, sceneTime = scene.time.now;
    // Wait for the resize observer and the scene to settle. Several browser
    // animation callbacks can occur between phone scene updates.
    for (let frame = 0; frame < 120; frame++) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      if (scene.time.now === sceneTime) continue;
      sceneTime = scene.time.now;
      const sample = read(), signature = JSON.stringify(sample);
      stableFrames = signature === previous ? stableFrames + 1 : 0;
      if (stableFrames === 2) return sample;
      previous = signature;
    }
    throw new Error(`Phone canvas did not settle after the touch: ${previous}`);
  });
}

type MapFrame = Awaited<ReturnType<typeof settledMap>>;

function screenPoint(frame: MapFrame, tile: Point): Point {
  const { bounds, scale, layout } = frame;
  return { x: bounds.left + (layout.originX + tile.x * layout.tileSize) * bounds.width / scale.width,
    y: bounds.top + (layout.originY + tile.y * layout.tileSize) * bounds.height / scale.height };
}

function canvasPoint(frame: MapFrame, finger: Point): Point {
  const { bounds, scale } = frame;
  return { x: (finger.x - bounds.left) * scale.width / bounds.width, y: (finger.y - bounds.top) * scale.height / bounds.height };
}

test("B-027 a phone room drag holds its tile under the finger as the Build status changes", async ({ page }) => {
  // Use a compact portrait phone so the invalid overlap status wraps.
  await page.setViewportSize({ width: 360, height: 839 });
  await openRemodelClinic(page, "phone", levelFiveClinic());
  await enterBuild(page, "phone");
  const before = await readDurableLocalState(page);
  const office = roomAt(before, executiveRoomId);
  expect(office).toMatchObject({ x: 29, y: 19 });
  const { width, height } = getRoomInstanceFootprint(before, office.id)!;
  const grab = { x: width / 2, y: height / 2 };
  const menu = await roomMenu(page, "phone", office.id);
  await menu.getByRole("button", { name: "Move", exact: true }).click();
  const confirm = page.locator('[data-phone-build-confirm="placement"]');
  await expect(confirm).toBeEnabled();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));

  const initial = await settledMap(page);
  expect(initial.ghost).toEqual({ x: office.x, y: office.y, valid: true });
  expect(initial.status).toContain("Ready to place");
  const projectGrab = (frame: MapFrame, tile: Point) => screenPoint(frame, { x: tile.x + grab.x, y: tile.y + grab.y });
  const start = projectGrab(initial, office);
  // Detour one tile south across the hallway, then return to the open row.
  const path = [{ x: 29, y: 20 }, { x: 28, y: 20 }, { x: 27, y: 20 }, { x: 26, y: 20 }, executiveTarget];
  const steps = path.map(tile => ({ tile, finger: projectGrab(initial, tile) }));
  const canvas = page.getByTestId("facility-canvas").locator("canvas");
  expect(await canvas.evaluate((node, points) => points.every(point => document.elementFromPoint(point.x, point.y) === node),
    [start, ...steps.map(step => step.finger)]), "The whole drag starts on the uncovered map").toBe(true);

  const touch = await page.context().newCDPSession(page);
  const contact = (point: Point) => ({ ...point, id: 1, radiusX: 1, radiusY: 1, force: 1 });
  try {
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [contact(start)] });
    try {
      for (const { tile, finger } of steps) {
        await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [contact(finger)] });
        const current = await settledMap(page);
        const point = canvasPoint(current, finger);
        const valid = tile.y === executiveTarget.y;
        const detail = `Drag at (${tile.x}, ${tile.y}) with "${current.status}" and controls ${initial.controlsHeight} → ${current.controlsHeight}px, canvas ${initial.bounds.height} → ${current.bounds.height}px`;
        expect(Math.min(point.x, point.y, current.scale.width - point.x, current.scale.height - point.y),
          "The touch stays outside all edge-pan zones").toBeGreaterThan(48);
        expect(current.camera, detail).toEqual(initial.camera);
        const { originX, originY, tileSize } = current.layout;
        const underFinger = { x: Math.round((point.x - originX) / tileSize - grab.x),
          y: Math.round((point.y - originY) / tileSize - grab.y) };
        expect(underFinger, detail).toEqual(tile);
        expect(current.ghost, detail).toEqual({ ...underFinger, valid });
        const paintedGrab = projectGrab(current, current.ghost!);
        const screenTile = tileSize * Math.min(current.bounds.width / current.scale.width, current.bounds.height / current.scale.height);
        expect(Math.hypot(paintedGrab.x - finger.x, paintedGrab.y - finger.y), detail).toBeLessThanOrEqual(screenTile);
        expect(current.status).toContain(valid ? "Ready to place" : "The room overlaps an existing room.");
      }
    } finally {
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
  } finally {
    await touch.detach();
  }

  expect((await settledMap(page)).ghost).toEqual({ ...executiveTarget, valid: true });
  await expect(confirm).toHaveText(/Move · \$0/);
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect.poll(async () => {
    const state = await readDurableLocalState(page);
    const moved = roomAt(state, office.id);
    return { x: moved.x, y: moved.y, tick: state.facilityTick };
  }, { message: "Move saves the Executive Office exactly where the finger released", timeout: 20_000 })
    .toEqual({ ...executiveTarget, tick: before.facilityTick });
});
