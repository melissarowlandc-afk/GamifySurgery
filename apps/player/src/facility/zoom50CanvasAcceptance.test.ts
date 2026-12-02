import {
  applyGameEvidenceBuildUndo, applyGameEvidenceCommand, createGameEvidenceCheckpoint,
  gameReducer, serializeGameState, type GameCommand, type GameState,
} from "@gamify-surgery/game-domain";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { officeId, ownerScaleClinic, placedRoom, projectClinic, savedDoor } from "./desktopLagAcceptanceFixtures";
import { waitingDoor, waitingRoom } from "./doorGeometryAcceptanceFixtures";
import { DESKTOP_WHEEL_SETTLE_MS } from "./retainedCamera";
import type { FacilityViewModel } from "./types";
import { hasRoomRasterObserver, zoomCanvasClinic } from "./zoom50CanvasTestSupport";

vi.mock("phaser", () => ({ default: {
  Scene: class {}, BlendModes: { MULTIPLY: 2, SCREEN: 3 },
  Scenes: { Events: { RESUME: "resume", WAKE: "wake", SHUTDOWN: "shutdown" } },
  Textures: { Events: { ADD: "addtexture" }, FilterMode: { LINEAR: 1 } },
  Scale: { Events: { RESIZE: "resize" } },
  Renderer: { Events: { PRE_RENDER: "prerender" } },
} }));

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const pediatricId = "public.perf.pediatric";
const hallId = "public.perf.pediatric.hall";
const pediatricDoor = savedDoor(pediatricId, "west", 1);

// Release 54 plus the shared M1/M2 tree. The full Graphics totals match the
// diagnosis. Submissions count Canvas method calls and state assignments.
const desktop = [
  { percent: 100, zoom: 1, tile: 78, roomOps: 41_784, totalOps: 42_448, submissions: 49_089,
    labels: [{ x: 589, y: 285 }, { x: 862, y: 285 }], room: { x: 628, y: 390 }, door: { x: 550, y: 507 }, chair: { x: 487, y: 390 },
    chairBounds: [456, 353, 62, 74] },
  { percent: 50, zoom: .5, tile: 43, roomOps: 112_965, totalOps: 114_177, submissions: 122_226,
    labels: [{ x: 572, y: 356 }, { x: 722.5, y: 356 }], room: { x: 593.5, y: 414.5 }, door: { x: 550.5, y: 479 }, chair: { x: 516, y: 414 },
    chairBounds: [499, 394, 34, 41] },
] as const;
const phoneSubmissions = 184_512;
const cacheSeam = "requires FacilityScene.debugObserveRoomBandRaster for invalidation, repaint and backing lifetimes";

function clinic(paused: boolean) {
  const state = ownerScaleClinic();
  state.paused = paused;
  state.rooms.push(placedRoom(pediatricId, "room.pediatric_waiting", 55, 21),
    placedRoom(hallId, "room.hallway", 54, 22),
    placedRoom("public.perf.waiting-backing", "room.hallway", 38, 22));
  return state;
}

function report(name: string, data: unknown) {
  if (process.env.ZOOM50_BASELINE_REPORT === "1") {
    process.stdout.write("ZOOM50 " + name + " " + JSON.stringify(data) + "\n");
  }
}

type Probe = ReturnType<typeof zoomCanvasClinic>;
type Frame = ReturnType<Probe["frame"]>;
type RasterEvent = Probe["rasterEvents"][number];

function warm(f: Probe) {
  f.frame();
  f.frame();
}

function expectNoPaint(frames: readonly Frame[]) {
  expect(frames.map(({ offscreenPaints }) => offscreenPaints)).toEqual(frames.map(() => 0));
}

// Interior exam floor, hallway floor and the north wall overhang. The
// three solid-color witnesses survive Canvas drawImage, including source crops.
function roomSwatches(f: Probe) {
  return [[27.37, 15.45], [28.27, 16.37], [27.46, 13.65]].map(([x, y]) =>
    f.paintAt(f.screenAt(x!, y!)));
}
const roomColors = ["rgba(199,210,204,1)", "rgba(216,209,191,1)", "rgba(183,204,210,1)"];

it.each(desktop)("steady 60-frame Canvas budgets at $percent%", baseline => {
  const state = clinic(false);
  const beforeSave = serializeGameState(state);
  const f = zoomCanvasClinic(projectClinic(state), { zoom: baseline.zoom });
  try {
    warm(f);
    expect([f.canvas.width, f.canvas.height, f.scene.worldLayout.tileSize, f.camera.zoom]).toEqual([1100, 780, baseline.tile, 1]);
    const center = f.screenAt(28.5, 16.5);
    expect(Math.abs(center.x - 550)).toBeLessThanOrEqual(.5);
    expect(Math.abs(center.y - 390)).toBeLessThanOrEqual(.5);
    const frames = Array.from({ length: 60 }, (_, i) => f.frame({ coverage: i === 59 }));
    const maximum = (key: keyof Frame) => Math.max(...frames.map(frame => frame[key]));
    const afterSave = serializeGameState(state);
    report("steady", { percent: baseline.percent, referenceOps: baseline.totalOps, frames: frames.length, first: frames[0], last: frames.at(-1),
      maxRoomOps: maximum("roomOps"), maxGraphicsOps: maximum("graphicsOps"), maxSubmissions: maximum("submissions"),
      saveBytes: [Buffer.byteLength(beforeSave), Buffer.byteLength(afterSave)] });
    expect(afterSave).toBe(beforeSave);
    expect(roomSwatches(f)).toEqual(roomColors);
    expectNoPaint(frames);
    expect.soft(maximum("roomOps"), "room-band Graphics opcodes reaching main Canvas").toBeLessThanOrEqual(Math.floor(baseline.roomOps * .1));
    expect.soft(maximum("submissions"), "all main Canvas calls and state writes").toBeLessThan(baseline.submissions);
  } finally { f.dispose(); }
});

const buildCommands = {
  door: { type: "PLACE_DOOR", roomId: pediatricId, doorId: pediatricDoor.id, side: "west", offset: 1,
    operationId: "public.zoom50.door" },
  upgrade: { type: "UPGRADE_ROOM", roomId: officeId, operationId: "public.zoom50.upgrade" },
  move: { type: "MOVE_ROOM", roomId: pediatricId, x: 56, y: 21, operationId: "public.zoom50.move" },
} satisfies Record<string, GameCommand>;

function buildEdit(state: GameState, command: typeof buildCommands.upgrade | typeof buildCommands.move) {
  const next = gameReducer(state, command);
  expect(next.operationReceipts[command.operationId]).toMatchObject({ status: "applied" });
  return next;
}

function publishBuild<Value>(f: Probe, state: GameState, read: () => Value) {
  const at = f.rasterEvents.length;
  f.bridge.viewModel = projectClinic(state, true);
  const frame = f.frame({ coverage: true });
  const value = read();
  const editEvents = f.rasterEvents.slice(at);
  const settledAt = f.rasterEvents.length;
  const idle = Array.from({ length: 4 }, (_, i) => f.frame({ coverage: i === 3 }));
  return { frame, value, editEvents, idle, idleValue: read(), idleEvents: f.rasterEvents.slice(settledAt) };
}

function doorAndMove(zoom: number) {
  const state = clinic(true);
  const f = zoomCanvasClinic(projectClinic(state, true), { zoom, anchor: { x: 56, y: 22.5 } });
  try {
    warm(f);
    f.frame({ coverage: true });
    const read = () => {
      const pixel = (x: number, y: number) => f.paintAt(f.screenAt(x, y));
      const openings = (id: string) => f.scene.getRoomDoorOpenings(f.bridge.viewModel.rooms.find(room => room.instanceId === id)!);
      const hasOpening = (id: string, side: string, offset: number) =>
        openings(id).some((door: { side: string; offset: number }) => door.side === side && door.offset === offset);
      return {
        opening: pixel(55.009, 22.5), closedSegment: pixel(55.009, 21.55), hall: pixel(54.55, 22.45),
        oldFloor: pixel(55.5, 22.45), newFloor: pixel(59.5, 22.45),
        paired: [hasOpening(pediatricId, "west", 1), hasOpening(hallId, "east", 0)],
      };
    };
    const before = read();
    const applied = applyGameEvidenceCommand(createGameEvidenceCheckpoint(state), buildCommands.door);
    expect(applied.state.operationReceipts[buildCommands.door.operationId]).toMatchObject({ status: "applied" });
    expect(applied.state.doors).toContainEqual(pediatricDoor);
    const door = publishBuild(f, applied.state, read);
    const reverted = applyGameEvidenceBuildUndo(applied.checkpoint, state, "public.zoom50.undo").state;
    expect(reverted.doors).toEqual(state.doors);
    const undo = publishBuild(f, reverted, read);
    const moved = buildEdit(reverted, buildCommands.move);
    expect(moved.rooms.find(room => room.id === pediatricId)).toMatchObject({ x: 56, y: 21 });
    const move = publishBuild(f, moved, read);
    return { before, door, undo, move };
  } finally { f.dispose(); }
}

function tierUpgrade(zoom: number) {
  const state = clinic(true);
  const f = zoomCanvasClinic(projectClinic(state, true), { zoom, anchor: { x: 42.5, y: 24.5 } });
  try {
    warm(f);
    f.frame({ coverage: true });
    const officeArt = () => f.blitted
      .filter(image => image.getData("approved-front-room-id") === officeId)
      .map(image => [image.getData("approved-draw-id"), image.texture.key, image.frame.name]);
    const before = officeArt();
    const upgraded = buildEdit(state, buildCommands.upgrade);
    expect(upgraded.rooms.find(room => room.id === officeId)?.upgradeLevel).toBe(2);
    const upgrade = publishBuild(f, upgraded, officeArt);
    return { before, upgrade };
  } finally { f.dispose(); }
}

it.each(desktop)("real Build edits repaint the visible opening, move and tier art at $percent%", ({ percent, zoom }) => {
  const { before, door, undo, move } = doorAndMove(zoom);
  const { before: priorArt, upgrade } = tierUpgrade(zoom);
  report("edits", { percent, witness: [before, door.value, undo.value, move.value],
    artBlits: [priorArt.length, upgrade.value.length],
    changed: [door, undo, move, upgrade].map(({ frame, idle }) =>
      ({ frame, idlePaint: idle.map(row => [row.worldDraws, row.roomDraws, row.offscreenPaints]) })) });
  expect(before).toMatchObject({ paired: [false, false], opening: "rgba(120,145,115,1)",
    hall: "rgba(216,209,191,1)", oldFloor: "rgba(239,228,207,1)", newFloor: "rgba(155,161,135,1)" });
  expect(door.value).toEqual({ ...before, paired: [true, true], opening: before.oldFloor });
  expect(undo.value).toEqual(before);
  expect(move.value.oldFloor).not.toBe(before.oldFloor);
  expect(move.value.newFloor).toBe(before.oldFloor);
  expect(priorArt.length).toBeGreaterThan(0);
  expect(upgrade.value.length).toBeGreaterThan(0);
  expect(upgrade.value).not.toEqual(priorArt);
  for (const edit of [door, undo, move, upgrade]) {
    expect(edit.idleValue).toEqual(edit.value);
    expectNoPaint(edit.idle);
  }
});

const repaints = (events: readonly RasterEvent[]) => events.filter(event => event.kind === "repaint");

it.skipIf(!hasRoomRasterObserver).each(desktop)("Build publication invalidates once at $percent% (" + cacheSeam + ")", ({ zoom }) => {
  const { door, undo, move } = doorAndMove(zoom);
  const { upgrade } = tierUpgrade(zoom);
  for (const [name, edit] of Object.entries({ door, undo, move })) {
    expect(edit.editEvents.filter(event => event.kind === "invalidate"), name).toHaveLength(1);
    const regions = repaints(edit.editEvents).map(event => event.region);
    expect(regions.length, name).toBeGreaterThan(0);
    expect(new Set(regions).size, name).toBe(regions.length);
    if (name === "move") expect(regions, name).toHaveLength(1);
    expect(repaints(edit.idleEvents), name).toHaveLength(0);
  }
  for (const [phase, events] of Object.entries({ edit: upgrade.editEvents, idle: upgrade.idleEvents })) {
    expect(events.filter(event => event.kind === "invalidate" || event.kind === "repaint"), `art-only upgrade ${phase}`).toHaveLength(0);
  }
});

type Patient = NonNullable<FacilityViewModel["patients"]>[number];

function blittedRoomParts(f: Probe) {
  const chair = f.blitted.filter(image => image.getData("approved-chair-room-instance-id") === waitingRoom &&
    (image.getData("approved-draw-id") ?? image.getData("approved-chair-draw-id")) === "draws.leftChair");
  const bitmap = (id: string) => f.scene.characterBitmapContainers.get("character:patient:" + id)?.getByName("actor");
  const walker = bitmap("walker");
  const walkerBounds = walker?.getBounds();
  const chairBounds = chair[0]?.getBounds();
  return {
    layers: chair.map(image => image.getData("approved-chair-layer")),
    positions: chair.map(image => [image.getBounds().x, image.getBounds().y, image.displayWidth, image.displayHeight]),
    chair: chair.map(image => f.blitted.indexOf(image)), walker: f.blitted.indexOf(walker), sitter: f.blitted.indexOf(bitmap("sitter")),
    overlap: Boolean(walkerBounds && chairBounds && walkerBounds.left < chairBounds.right && walkerBounds.right > chairBounds.left &&
      walkerBounds.top < chairBounds.bottom && walkerBounds.bottom > chairBounds.top),
  };
}

it.each(desktop)("picks, labels and submitted chair and actor layers at $percent%", baseline => {
  const state = clinic(false);
  const model = projectClinic(state);
  const sample = model.patients![0]!;
  const path = [{ x: 37, y: 24 }, { x: 37, y: 25 }, { x: 37, y: 26 }];
  const walker: Patient = { ...sample, instanceId: "walker", location: path[0]!, moving: true, path, pathIndex: 0,
    supportRole: undefined, supportId: undefined };
  const sitter: Patient = { ...sample, instanceId: "sitter", location: { x: 37, y: 25 }, moving: false, path: undefined,
    supportRole: "waiting-seat", supportId: "leftChair:seat-1", supportRoomInstanceId: waitingRoom };
  const tick = gameReducer(state, { type: "ADVANCE_TICK", operationId: "public.zoom50.actor-tick", advancedAtRealMs: 9_000 });
  expect(tick.operationReceipts["public.zoom50.actor-tick"]).toMatchObject({ status: "applied" });
  expect(tick.facilityTick).toBe(state.facilityTick + 1);
  const projectedTick = projectClinic(tick);
  expect(projectedTick.rooms).toEqual(model.rooms);
  expect(projectedTick.doors).toEqual(model.doors);
  const f = zoomCanvasClinic({ ...model, patients: [] }, { zoom: baseline.zoom, anchor: { x: 38.5, y: 24.5 } });
  try {
    warm(f);
    const at = f.rasterEvents.length;
    f.bridge.viewModel = { ...model, patients: [walker] };
    const walkerFrame = f.frame({ coverage: true });
    const empty = blittedRoomParts(f);
    const chairPick = f.scene.ordinaryChairAtPointer(baseline.chair);
    const chairResult = chairPick && [chairPick.roomInstanceId, chairPick.seatId, chairPick.location, chairPick.occupied];
    f.bridge.viewModel = { ...projectedTick, patients: [{ ...walker, location: path[1]!, pathIndex: 1 }, sitter] };
    const sitterFrame = f.frame({ coverage: true, delta: model.realMillisecondsPerFacilityMinuteAt1x /
      model.characterTravelTilesPerFacilityMinute });
    const occupied = blittedRoomParts(f);
    const motion = f.scene.debugCharacterGaitSnapshot();
    const idle = f.frame();
    expect(repaints(f.rasterEvents.slice(at))).toHaveLength(0);
    const build = projectClinic(state, true);
    f.bridge.viewModel = build;
    f.frame({ coverage: true });
    const labels = [waitingRoom, officeId].map(id =>
      f.camera.renderList.find((object: { name: string }) => object.name === "build-room:" + id));
    const labelPositions = labels.map(label => label && f.scene.worldToScreen(label));
    let room: string | undefined, door: string | undefined;
    f.bridge.onSelectRoom = id => { room = id; };
    f.bridge.onRemoveDoor = id => { door = id; };
    f.pointer("pointerdown", baseline.room.x, baseline.room.y);
    f.pointer("pointerup", baseline.room.x, baseline.room.y);
    f.bridge.viewModel = { ...build, buildDoorTool: "remove" };
    f.frame();
    f.pointer("pointerdown", baseline.door.x, baseline.door.y);
    f.pointer("pointerup", baseline.door.x, baseline.door.y);
    report("parity", { percent: baseline.percent, walkerFrame, sitterFrame, idle, chairResult, empty, occupied, room, door,
      labelPositions });
    expect(room).toBe(waitingRoom);
    expect(door).toBe(waitingDoor);
    expect(chairPick).toEqual({ roomInstanceId: waitingRoom, occupied: false, location: { x: 37, y: 24 }, kind: "waiting" });
    expect(labels[0]?.text).toBe("Waiting Room");
    expect(labelPositions).toEqual(baseline.labels);
    expectNoPaint([walkerFrame, sitterFrame, idle]);
    expect(motion["character:patient:sitter"]).toMatchObject({ pose: "seated", visible: true, supportId: "leftChair:seat-1" });
    expect(empty.layers).toEqual(["full"]);
    expect(empty.overlap).toBe(true);
    expect(empty.positions).toEqual([baseline.chairBounds]);
    expect(empty.walker).toBeGreaterThanOrEqual(0);
    expect(empty.walker).toBeLessThan(empty.chair[0]!);
    expect(occupied.layers).toEqual(["rear", "south-arm"]);
    expect(occupied.overlap).toBe(true);
    expect(occupied.positions).toEqual([baseline.chairBounds, baseline.chairBounds]);
    expect(occupied.sitter).toBeGreaterThan(occupied.chair[0]!);
    expect(occupied.sitter).toBeLessThan(occupied.chair[1]!);
    expect(occupied.walker).toBeGreaterThan(occupied.chair[1]!);
  } finally { f.dispose(); }
});

function wheel(f: Probe, deltaY: number) {
  f.pointer("wheel", 550, 390, deltaY);
  return f.frame();
}

function settle(f: Probe, coverage = false) {
  return f.frame({ delta: DESKTOP_WHEEL_SETTLE_MS + 1, coverage });
}

it.each(desktop)("small pan reuses visible room paint and a returning wheel burst does no offscreen work at $percent%", ({ percent, zoom, tile }) => {
  const f = zoomCanvasClinic(projectClinic(clinic(false)), { zoom });
  try {
    warm(f);
    const at = f.rasterEvents.length;
    const before = f.screenAt(28.5, 16.5);
    f.pointer("pointerdown", 550, 390);
    f.pointer("pointermove", 558, 398);
    const drag = f.frame();
    f.pointer("pointerup", 558, 398);
    const pan = settle(f, true);
    expect(f.screenAt(28.5, 16.5)).toEqual({ x: before.x + 8, y: before.y + 8 });
    expect(roomSwatches(f)).toEqual(roomColors);
    const burst = [wheel(f, 120), wheel(f, -120), settle(f, true)];
    expect(f.scene.worldLayout.tileSize).toBe(tile);
    expect(roomSwatches(f)).toEqual(roomColors);
    expectNoPaint([drag, pan, ...burst]);
    expect(repaints(f.rasterEvents.slice(at))).toHaveLength(0);
    const changing = Array.from({ length: 5 }, () => wheel(f, zoom === 1 ? 120 : -120));
    const changed = settle(f);
    const idle = f.frame();
    report("camera", { percent, drag, pan, burstPaint: burst.map(row => row.offscreenPaints),
      settle: changed, idlePaint: idle.offscreenPaints, tile: f.scene.worldLayout.tileSize });
    expect(f.scene.worldLayout.tileSize).toBe(zoom === 1 ? 43 : 78);
    expectNoPaint([...changing, idle]);
  } finally { f.dispose(); }
});

function assertMemory(f: Probe, label: string, cap: number) {
  const live = new Map<object, number>();
  let peakCount = 0, peakBytes = 0;
  for (const event of f.rasterEvents) {
    if (event.kind === "retain") {
      expect(live.has(event.backing), "retains the same backing twice").toBe(false);
      expect(event.bytes).toBeGreaterThan(0);
      live.set(event.backing, event.bytes);
      expect.soft(f.hasReadbackMirror(event.backing), "retained Phaser CanvasTexture readback mirror").toBe(false);
    } else if (event.kind === "release") {
      expect(live.delete(event.backing), "release must match a live backing").toBe(true);
    }
    peakCount = Math.max(peakCount, live.size);
    peakBytes = Math.max(peakBytes, [...live.values()].reduce((bytes, backing) => bytes + backing, 0));
  }
  report("memory", { label, peakCount, peakBytes, retained: live.size, cap });
  expect(peakCount, "peak overlap including scale replacement").toBeLessThanOrEqual(1);
  expect(peakBytes).toBeLessThanOrEqual(cap);
  return live;
}

it.skipIf(!hasRoomRasterObserver).each(desktop)("settled scale replaces one bounded backing at $percent% (" + cacheSeam + ")", ({ zoom, percent }) => {
  const f = zoomCanvasClinic(projectClinic(clinic(false)), { zoom });
  try {
    warm(f);
    const cap = 2 * 4 * f.canvas.width * f.canvas.height;
    expect(cap).toBe(6_864_000);
    f.frame({ coverage: true });
    const before = assertMemory(f, "desktop " + percent + " initial", cap);
    expect(before.size).toBe(1);
    const old = [...before.keys()][0]!;
    expect(f.canvas.blitSources.has(old), "settled raster is submitted").toBe(true);
    const oldAt = f.rasterEvents.length;
    f.pointer("pointerdown", 550, 390);
    f.pointer("pointermove", 558, 398);
    const drag = f.frame({ coverage: true });
    expect(f.canvas.blitSources.has(old), "pan still submits the settled raster").toBe(true);
    f.pointer("pointerup", 558, 398);
    expectNoPaint([drag, settle(f)]);
    expect(repaints(f.rasterEvents.slice(oldAt))).toHaveLength(0);
    const at = f.rasterEvents.length;
    for (let i = 0; i < 5; i++) wheel(f, zoom === 1 ? 120 : -120);
    expect(repaints(f.rasterEvents.slice(at))).toHaveLength(0);
    const settledAt = f.rasterEvents.length;
    settle(f, true);
    const submittedAfterZoom = new Set(f.canvas.blitSources);
    const events = f.rasterEvents.slice(settledAt);
    const idleAt = f.rasterEvents.length;
    expectNoPaint([f.frame(), f.frame()]);
    expect(f.scene.worldLayout.tileSize).toBe(zoom === 1 ? 43 : 78);
    expect(repaints(events)).toEqual([expect.objectContaining({ tileSize: f.scene.worldLayout.tileSize })]);
    expect(events.some(event => event.kind === "release" && event.backing === old)).toBe(true);
    expect(events.some(event => event.kind === "retain")).toBe(true);
    expect(repaints(f.rasterEvents.slice(idleAt))).toHaveLength(0);
    const after = assertMemory(f, "desktop " + percent + " changed", cap);
    expect(after.size).toBe(1);
    expect(submittedAfterZoom.has([...after.keys()][0]!)).toBe(true);
  } finally { f.dispose(); }
});

it("phone fit zoom respects the base main-context submission budget", () => {
  const f = zoomCanvasClinic(projectClinic(clinic(false)), { phone: true });
  try {
    warm(f);
    const frame = f.frame({ coverage: true });
    report("phone", { frame, zoom: f.bridge.camera?.zoom, tile: f.scene.worldLayout.tileSize, mode: f.profile?.mode,
      backing: [f.canvas.width, f.canvas.height] });
    expect(f.profile).toMatchObject({ mode: "reduced", maxDpr: 1 });
    expect([f.canvas.width, f.canvas.height, f.bridge.camera?.zoom, f.scene.worldLayout.tileSize]).toEqual([390, 700, .161, 6]);
    expect(roomSwatches(f)).toEqual(roomColors);
    expectNoPaint([frame]);
    expect(frame.submissions).toBeLessThanOrEqual(phoneSubmissions);
  } finally { f.dispose(); }
});

it.skipIf(!hasRoomRasterObserver)("phone fit zoom keeps a single bounded backing (" + cacheSeam + ")", () => {
  const f = zoomCanvasClinic(projectClinic(clinic(false)), { phone: true });
  try {
    warm(f);
    const cap = 2 * 4 * f.canvas.width * f.canvas.height;
    expect(cap).toBe(2_184_000);
    assertMemory(f, "phone", cap);
  } finally { f.dispose(); }
});
