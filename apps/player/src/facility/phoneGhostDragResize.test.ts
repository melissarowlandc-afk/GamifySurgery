import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { type GridPoint } from "@gamify-surgery/game-domain";
import { executiveRoomId, levelFiveClinic } from "../../../../packages/game-domain/tests/fixtures/b019-in-use-remodel";
import { previewMobilePlacement } from "../mobile/build/buildSession";
import type { MobileBuildMapState } from "../mobile/build/types";
import { createPrototypePlayerView } from "../session/viewModels";
import { headlessFacilityScene } from "./retainedCameraTestSupport";

vi.mock("phaser", () => ({ default: { Scene: class {}, BlendModes: { MULTIPLY: 2, SCREEN: 3 },
  Scenes: { Events: { SHUTDOWN: "shutdown" } },
  Display: { Color: { HexStringToColor: (s: string) => ({ color: parseInt(s.replace("#", ""), 16) }) } } } }));

function openOfficeMove() {
  const state = levelFiveClinic();
  const office = state.rooms.find(room => room.id === executiveRoomId)!;
  const origin = { x: office.x, y: office.y };
  const model = createPrototypePlayerView(state, null, false, office.roomDefinitionId, true, office.id).facility;
  const placement = model.placement!;
  const { scene, bridge } = headlessFacilityScene(model, true);
  Object.assign(scene.scale, { width: 360, height: 469 });
  // The headless renderer has no bitmap loader.
  scene.ensureLevelFiveAtlases = () => {};
  scene.ensureCharacterStill = () => false;
  const input = Object.assign(new EventEmitter(), { addPointer: vi.fn() });
  scene.input = input;
  scene.game.canvas = new EventTarget();
  scene.events = new EventEmitter();
  const build: MobileBuildMapState = { initialGhost: origin, ghost: null, doors: [], hallway: null, selectedDoorId: null,
    onIntent(intent) {
      if (intent.kind !== "ghost") return;
      const { x, y } = intent.point;
      build.ghost = { x, y, ...previewMobilePlacement(state, office.roomDefinitionId, office.id, x, y) };
    },
  };
  Object.assign(bridge, { mobileBuild: build });
  scene.bindInput();
  const frame = () => {
    scene.time.now += 16;
    scene.update(scene.time.now, 16);
  };
  const projectCenter = ({ x, y }: GridPoint) => {
    const { originX, originY, tileSize } = scene.layout;
    return { x: originX + (x + placement.width / 2) * tileSize, y: originY + (y + placement.height / 2) * tileSize };
  };
  const touch = (event: "pointerdown" | "pointermove" | "pointerup", point: GridPoint) =>
    input.emit(event, { ...point, id: 1, button: 0, wasTouch: true });
  frame();
  return { scene, origin, build, frame, projectCenter, touch };
}

it("B-027 keeps the phone map and grabbed room aligned when Build status resizes the map during a drag", () => {
  const { scene, origin, build, frame, projectCenter, touch } = openOfficeMove();
  const camera = { ...scene.cameraView };
  const collision = { x: origin.x, y: origin.y + 1 };
  const finger = projectCenter(collision);
  expect(build.ghost).toMatchObject({ ...origin, valid: true });
  touch("pointerdown", projectCenter(origin));
  touch("pointermove", finger);
  frame();
  expect(build.ghost).toMatchObject({ ...collision, valid: false, reason: "The room overlaps an existing room." });
  expect(scene.cameraView).toEqual(camera);

  // Supply the map-height change that wrapping Build status produced on phone.
  scene.scale.height = 452;
  frame();
  const ghostCenter = projectCenter(build.ghost!);
  expect.soft(scene.cameraView).toEqual(camera);
  expect.soft(Math.hypot(ghostCenter.x - finger.x, ghostCenter.y - finger.y)).toBeLessThanOrEqual(scene.layout.tileSize);
  touch("pointerup", finger);
  expect(build.ghost).toMatchObject(collision);
});

it("B-027 still frames a new Move ghost and keeps it centered across an idle phone viewport change", () => {
  const { scene, origin, build, frame, projectCenter } = openOfficeMove();
  expect(build.ghost).toMatchObject({ ...origin, valid: true });
  const expectCentered = () => {
    const center = projectCenter(origin);
    expect(Math.hypot(center.x - scene.scale.width / 2, center.y - scene.scale.height / 2)).toBeLessThanOrEqual(1);
  };
  expectCentered();
  Object.assign(scene.scale, { width: 469, height: 360 });
  frame();
  expectCentered();
  expect(build.ghost).toMatchObject({ ...origin, valid: true });
});
