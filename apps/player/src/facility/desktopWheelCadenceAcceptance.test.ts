import { createHash } from "node:crypto";
import { beforeAll, expect, it, vi } from "vitest";
import { TUTORIAL_ENCOUNTER_ID } from "@gamify-surgery/game-domain";
import { waitingRoom } from "./doorGeometryAcceptanceFixtures";
import { Camera, canvasClinic, ownerScaleClinic, pixelRoom, projectClinic, roomCenter } from "./desktopLagAcceptanceFixtures";
import { desktopMapShade } from "./desktopMapShade";

vi.mock("phaser", () => ({ default: {
  Scene: class {}, BlendModes: { MULTIPLY: 2, SCREEN: 3 },
  Scenes: { Events: { RESUME: "resume", WAKE: "wake", SHUTDOWN: "shutdown" } },
  Textures: { FilterMode: { LINEAR: 1 }, Events: { ADD: "addtexture" } },
  Renderer: { Events: { PRE_RENDER: "prerender" } },
} }));

type Clinic = ReturnType<typeof canvasClinic>;
const patientKey = `character:patient:${TUTORIAL_ENCOUNTER_ID}`;
const cases = [120, 190, 230].flatMap(gap => ([
  { gap, pattern: "one-way", returns: false },
  { gap, pattern: "out-and-back", returns: true },
]));

function artwork(clinic: Clinic) {
  const waiting = pixelRoom(clinic.scene, clinic.bridge.viewModel.rooms.find(room => room.instanceId === waitingRoom)!);
  const waitingGraphics = clinic.scene.roomPaintSpans.get(waitingRoom).graphics;
  const farGraphics = clinic.scene.roomPaintSpans.get("public.perf.exam.0.0").graphics;
  function replay(camera: Clinic["camera"]) {
    const rows = clinic.render(false, camera).filter(row => row.submittedOps > 0);
    const sha = createHash("sha256").update(JSON.stringify(rows.map(({ object, submittedOps }) =>
      [object.depth, submittedOps, object.commandBuffer]))).digest("hex");
    return { sha, waitingOps: rows.find(row => row.object === waitingGraphics)?.submittedOps ?? 0,
      farOps: rows.find(row => row.object === farGraphics)?.submittedOps ?? 0, buffers: rows.length };
  }
  const full = new Camera(0, 0, 16000, 16000).setOrigin(0, 0).setScroll(-8000, -8000);
  full.id = 1;
  full.preRender();
  return { clipped: replay(clinic.camera), full: replay(full),
    crossesEdge: waiting.x + waiting.width > clinic.scale.width || waiting.y + waiting.height > clinic.scale.height };
}

function contacts(clinic: Clinic) {
  // The display fixture supplies a method stub for unset image properties.
  // Compare the seat snapshot's data without comparing that stub's identity.
  const { angle, ...seated } = clinic.scene.debugCharacterGaitSnapshot()[patientKey];
  const seat = { ...seated, ...(typeof angle === "number" ? { angle } : {}) };
  const mask = clinic.scene.debugApprovedSideChairLayerSnapshot().find((row: { roomInstanceId: string }) => row.roomInstanceId === waitingRoom);
  const select = vi.fn();
  clinic.bridge.onSelectRoom = select;
  const { x, y } = roomCenter(clinic, waitingRoom);
  const roomPoint = { x, y };
  clinic.click(roomPoint);
  const patientPoint = clinic.camera.matrixCombined.transformPoint(seat.groundX, Math.max(5, seat.groundY - seat.displayHeight * .2));
  return { seat, mask, roomPoint, roomPick: select.mock.calls.map(([id]) => id),
    patientPick: clinic.scene.characterAtPointer(patientPoint),
    labels: clinic.labels().map(({ x, y, text, style }: { x: number; y: number; text: string; style: Record<string, unknown> }) => {
      const point = clinic.camera.matrixCombined.transformPoint(x, y);
      return { x: point.x, y: point.y, text, ...style };
    }) };
}

function sample(model: ReturnType<typeof projectClinic>, { gap, returns }: typeof cases[number]) {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  const clinic = canvasClinic(model, { authored: true });
  let fresh: Clinic | undefined;
  try {
    const { scene, scale } = clinic;
    clinic.frame(0);
    const advance = (ms: number) => {
      for (let elapsed = 0; elapsed < ms;) {
        const step = Math.min(16, ms - elapsed);
        vi.advanceTimersByTime(step);
        clinic.frame(step);
        elapsed += step;
      }
    };
    const directions = [...Array<number>(6).fill(1), ...Array<number>(returns ? 6 : 0).fill(-1)];
    const painted = scene.worldLayout.tileSize as number;
    let expected = desktopMapShade(model.camera!, model, scale);
    const anchors: { actual: ReturnType<typeof desktopMapShade>; expected: ReturnType<typeof desktopMapShade> }[] = [];
    clinic.reset();
    const during = directions.map((direction, i) => {
      const event = { timeStamp: performance.now(), deltaY: -100 * direction, type: "wheel" };
      scene.input.emit("wheel", { x: 550, y: 390, event }, [], 0, event.deltaY, 0, event);
      expected = desktopMapShade({ ...expected.camera, zoom: Math.round((expected.camera.zoom + direction / 10) * 10) / 10 }, model, scale);
      anchors.push({ actual: { camera: scene.getCameraPreference(), layout: scene.layout }, expected });
      // The final input has the same 120 ms and then 190 ms check used by the
      // frozen camera test. The longer intervals are between delivered inputs.
      advance(i === directions.length - 1 ? 120 : gap);
      const draws = clinic.work().worldDraws;
      clinic.reset();
      return draws;
    });
    advance(190);
    const settled = clinic.work().worldDraws;
    clinic.reset();
    advance(32);
    const afterQuiet = clinic.work().worldDraws;
    fresh = canvasClinic({ ...model, camera: expected.camera }, { authored: true });
    fresh.frame(0);
    const art = artwork(clinic);
    const freshArt = artwork(fresh);
    return { during, settled, afterQuiet, painted, expectedTile: expected.layout.tileSize,
      actualTile: scene.worldLayout.tileSize as number, anchors, art, freshArt, contacts: contacts(clinic), freshContacts: contacts(fresh) };
  } finally {
    clinic.scene.events.emit("shutdown");
    fresh?.scene.events.emit("shutdown");
    vi.useRealTimers();
  }
}

const results = new Map<typeof cases[number], ReturnType<typeof sample>>();
beforeAll(() => {
  const base = projectClinic(ownerScaleClinic(), true);
  const model = { ...base, camera: { zoom: 1.8, panX: -310, panY: 1050 } };
  for (const scenario of cases) results.set(scenario, sample(model, scenario));
});

it.each(cases)("coalesces $gap ms desktop wheel delivery ($pattern)", (scenario) => {
  const { during, settled, afterQuiet, painted, expectedTile } = results.get(scenario)!;
  expect(expectedTile === painted).toBe(scenario.returns);
  expect({ during, settled, afterQuiet }).toEqual({ during: during.map(() => 0), settled: scenario.returns ? 0 : 1, afterQuiet: 0 });
});

it.each(cases)("keeps the $gap ms settled desktop scene equal to a fresh draw ($pattern)", (scenario) => {
  const { anchors, actualTile, expectedTile, art, freshArt, contacts: hit, freshContacts } = results.get(scenario)!;
  expect(anchors.map(step => step.actual), "camera and snapped layout at each delivered input").toEqual(anchors.map(step => step.expected));
  expect(actualTile).toBe(expectedTile);
  expect(art).toEqual(freshArt);
  expect(art.crossesEdge).toBe(true);
  expect(art.clipped.waitingOps).toBeGreaterThan(0);
  expect(art.full.farOps).toBeGreaterThan(0);
  expect(art.clipped.farOps).toBe(0);
  expect(art.clipped.buffers).toBeLessThan(art.full.buffers);
  expect(hit.labels).toEqual(freshContacts.labels);
  expect(hit.roomPoint).toEqual(freshContacts.roomPoint);
  expect(hit.roomPick).toEqual(freshContacts.roomPick);
  expect(hit.patientPick).toBe(freshContacts.patientPick);
  expect(hit.seat).toEqual(freshContacts.seat);
  expect(hit.mask).toEqual(freshContacts.mask);
  expect(hit.labels.length).toBeGreaterThan(0);
  expect(hit.roomPick).toEqual([waitingRoom]);
  expect(hit.patientPick).toBe(patientKey);
  expect(hit.seat).toMatchObject({ pose: "seated", visible: true, supportRoomInstanceId: waitingRoom });
  expect(hit.mask).toMatchObject({ baseLayer: "rear", foregroundVisible: true });
});
