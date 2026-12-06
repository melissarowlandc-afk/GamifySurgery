import { expect, type Page } from "@playwright/test";
import { getRoomDefinition, getRotatedFootprint, type PlacedRoom } from "@gamify-surgery/game-domain";
import { animationFrames, type Point } from "./remodel-loading-helpers";

type Footprint = { width: number; height: number };
type BuildTool = { kind: "hallway" } | { kind: "move"; roomId: string; from: Point; to: Point; footprint: Footprint };

interface PhoneBuildScene {
  time: { now: number };
  scale: Footprint;
  layout: { originX: number; originY: number; tileSize: number };
  cameraView: { zoom: number; panX: number; panY: number };
  bridge: {
    viewModel: { placement?: { movingRoomId?: string } | null };
    mobileBuild?: { ghost: Point | null; hallway: unknown };
  };
  applyCamera(camera: PhoneBuildScene["cameraView"]): void;
  refreshLayout(force: boolean): void;
}

interface PhoneBuildHost extends HTMLElement {
  __facilityGame?: { scene: { getScene(key: string): PhoneBuildScene } };
}

async function settlePhoneBuild(page: Page, tool: BuildTool) {
  return page.getByTestId("facility-canvas").evaluate(async (host, tool) => {
    const scene = (host as PhoneBuildHost).__facilityGame?.scene.getScene("facility-scene");
    const canvas = host.querySelector("canvas");
    if (!scene || !canvas) throw new Error("The phone Build canvas is missing.");

    const settledView = async () => {
      let previous = "", stableFrames = 0, sceneTime = scene.time.now;
      // Browser frames can outpace scene updates. Give the active tool and
      // the controls' resize observer time to reach the same projection.
      for (let frame = 0; frame < 120; frame++) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        if (scene.time.now === sceneTime) continue;
        sceneTime = scene.time.now;
        const build = scene.bridge.mobileBuild;
        const ready = tool.kind === "hallway" ? build?.hallway :
          scene.bridge.viewModel.placement?.movingRoomId === tool.roomId && build?.ghost;
        if (!ready) {
          previous = "";
          stableFrames = 0;
          continue;
        }
        const { left, top, width, height } = canvas.getBoundingClientRect();
        const { originX, originY, tileSize } = scene.layout;
        const scale = { width: scene.scale.width, height: scene.scale.height };
        const ghost = build?.ghost ? { x: build.ghost.x, y: build.ghost.y } : null;
        const view = { bounds: { left, top, width, height }, scale, originX, originY, tileSize, ghost };
        const signature = JSON.stringify(view);
        stableFrames = signature === previous ? stableFrames + 1 : 0;
        if (stableFrames === 2) return view;
        previous = signature;
      }
      throw new Error(`Phone ${tool.kind} tool did not settle: ${previous}`);
    };

    const initial = await settledView();
    if (tool.kind === "hallway") return null;
    const { footprint, from, to } = tool;
    if (initial.ghost?.x !== from.x || initial.ghost?.y !== from.y) {
      throw new Error(`Phone stroke missed its starting ghost: ${JSON.stringify({ expected: from, actual: initial.ghost })}`);
    }

    // Set up the view between touches, then use real input to move the ghost.
    if (scene.cameraView.zoom > 0.65) scene.applyCamera({ ...scene.cameraView, zoom: 0.65 });
    const { originX, originY, tileSize } = scene.layout;
    const midpoint = { x: (from.x + to.x + footprint.width) / 2, y: (from.y + to.y + footprint.height) / 2 };
    scene.applyCamera({ ...scene.cameraView,
      panX: scene.cameraView.panX + scene.scale.width / 2 - (originX + midpoint.x * tileSize),
      panY: scene.cameraView.panY + scene.scale.height * 0.4 - (originY + midpoint.y * tileSize) });
    scene.refreshLayout(true);

    const view = await settledView();
    const { bounds, scale } = view;
    const project = (tile: Point) => ({
      x: view.originX + (tile.x + footprint.width / 2) * view.tileSize,
      y: view.originY + (tile.y + footprint.height / 2) * view.tileSize,
    });
    const start = project(from), end = project(to);
    const marginX = Math.max(64, (footprint.width / 2 + 1) * view.tileSize + 8);
    const marginY = Math.max(64, (footprint.height / 2 + 1) * view.tileSize + 8);
    const moves = Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y));
    const points = Array.from({ length: moves + 1 }, (_, index) => {
      const x = start.x + (end.x - start.x) * index / moves;
      const y = start.y + (end.y - start.y) * index / moves;
      const point = { x: bounds.left + x * bounds.width / scale.width, y: bounds.top + y * bounds.height / scale.height };
      if (x < marginX || x > scale.width - marginX || y < marginY || y > scale.height - marginY ||
          document.elementFromPoint(point.x, point.y) !== canvas) {
        throw new Error(`Phone stroke needs uncovered canvas clear of the edges: ${JSON.stringify({ from, to, point, view })}`);
      }
      return { ...point, id: 1, radiusX: 1, radiusY: 1, force: 1 };
    });
    return points;
  }, tool);
}

export async function waitForPhoneHallwayTool(page: Page) {
  await settlePhoneBuild(page, { kind: "hallway" });
}

export async function placePhoneRoomMove(page: Page, room: PlacedRoom, target: Point) {
  const definition = getRoomDefinition(room.roomDefinitionId);
  if (!definition) throw new Error(`Unknown room definition for Move: ${room.roomDefinitionId}`);
  const footprint = getRotatedFootprint(definition, room.orientation);
  const offset = { x: target.x - room.x, y: target.y - room.y };
  // Six tiles fit with clearance for the whole ghost on the phone's map.
  const strokes = Math.ceil(Math.max(Math.abs(offset.x), Math.abs(offset.y)) / 6);
  const waypoint = (index: number) => ({ x: room.x + Math.round(offset.x * index / strokes),
    y: room.y + Math.round(offset.y * index / strokes) });
  const touch = await page.context().newCDPSession(page);
  try {
    for (let stroke = 0; stroke < strokes; stroke++) {
      const points = (await settlePhoneBuild(page, { kind: "move", roomId: room.id, footprint,
        from: waypoint(stroke), to: waypoint(stroke + 1) }))!;
      const [start, ...moves] = points;
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start!] });
      try {
        for (const point of moves) {
          await animationFrames(page, 1);
          await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point] });
        }
      } finally {
        await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      }
    }
  } finally {
    await touch.detach();
  }
  await expect.poll(() => page.getByTestId("facility-canvas").evaluate(host => {
    const scene = (host as PhoneBuildHost).__facilityGame?.scene.getScene("facility-scene");
    const ghost = scene?.bridge.mobileBuild?.ghost;
    return ghost && { x: ghost.x, y: ghost.y };
  }), { message: "The phone Move preview reaches the destination before confirmation" }).toEqual(target);
  const confirm = page.locator('[data-phone-build-confirm="placement"]');
  await expect(confirm).toBeEnabled();
  await expect(confirm).toContainText("Move");
  await expect(confirm).toContainText("$0");
  await confirm.click();
}
