import { serializeGameState } from "@gamify-surgery/game-domain";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ownerScaleClinic, placedRoom, projectClinic } from "./desktopLagAcceptanceFixtures";
import { CAMERA_ZOOM_SETTLE_MS } from "./retainedCamera";
import { hasRoomRasterObserver, zoomCanvasClinic } from "./zoom50CanvasTestSupport";

vi.mock("phaser", () => ({ default: {
  Scene: class {}, BlendModes: { MULTIPLY: 2, SCREEN: 3 },
  Scenes: { Events: { RESUME: "resume", WAKE: "wake", SHUTDOWN: "shutdown" } },
  Textures: { Events: { ADD: "addtexture" }, FilterMode: { LINEAR: 1 } },
  Scale: { Events: { RESIZE: "resize" } },
  Renderer: { Events: { PRE_RENDER: "prerender" } },
} }));

// Release 54 plus M1/M2, measured by the frozen R2 suite on the same clinic.
const desktop = [
  { percent: 100, zoom: 1, tileSize: 78, baseSubmissions: 49_089 },
  { percent: 50, zoom: .5, tileSize: 43, baseSubmissions: 122_226 },
] as const;
const scenarios = [
  ...desktop.flatMap(row => [
    { ...row, name: `desktop ${row.percent}% paused`, paused: true, walker: false, phone: false },
    { ...row, name: `desktop ${row.percent}% playing with walker publications`, paused: false, walker: true, phone: false },
  ]),
  { name: "phone fit one-finger pan", zoom: .161, tileSize: 6, baseSubmissions: 184_512,
    phone: true, paused: false, walker: false },
];

type Probe = ReturnType<typeof zoomCanvasClinic>;
type Frame = ReturnType<Probe["frame"]>;
type Model = Probe["bridge"]["viewModel"];
type Point = { x: number; y: number };
type View = { zoom: number; tileSize: number; phone?: boolean };
const steps = 20;
const anchor = { x: 28.5, y: 16.5 };
const desktopPointer = { x: 550, y: 390 };

function report(kind: string, data: unknown) {
  if (process.env.ZOOM50_PAN_REPORT === "1") process.stdout.write(`ZOOM50_PAN ${kind} ${JSON.stringify(data)}\n`);
}

function withClinic<T>(view: View, run: (f: Probe, model: Model, steady: Frame) => T) {
  const state = ownerScaleClinic();
  state.paused = false;
  state.rooms.push(placedRoom("public.perf.pediatric", "room.pediatric_waiting", 55, 21),
    placedRoom("public.perf.pediatric.hall", "room.hallway", 54, 22),
    placedRoom("public.perf.waiting-backing", "room.hallway", 38, 22));
  const save = serializeGameState(state);
  const model = projectClinic(state);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const f = zoomCanvasClinic(model, { zoom: view.zoom, phone: view.phone, anchor });
    try {
      f.frame();
      f.frame();
      const steady = f.frame();
      expect([f.canvas.width, f.canvas.height, f.scene.worldLayout.tileSize, f.camera.zoom])
        .toEqual(view.phone ? [390, 700, view.tileSize, 1] : [1100, 780, view.tileSize, 1]);
      if (view.phone) {
        expect(f.profile).toMatchObject({ mode: "reduced", maxDpr: 1 });
        expect(f.bridge.camera?.zoom).toBe(view.zoom);
      } else {
        const center = f.screenAt(anchor.x, anchor.y);
        expect(Math.abs(center.x - desktopPointer.x)).toBeLessThanOrEqual(.5);
        expect(Math.abs(center.y - desktopPointer.y)).toBeLessThanOrEqual(.5);
      }
      const outcome = run(f, model, steady);
      const after = serializeGameState(state);
      expect(after).toBe(save);
      report("save", { zoom: view.zoom, bytes: [Buffer.byteLength(save), Buffer.byteLength(after)] });
      return outcome;
    } finally { f.dispose(); }
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

function pointer(f: Probe, kind: "pointerdown" | "pointermove" | "pointerup", point: Point) {
  f.scene.input.emit(kind, { ...point, id: 1, button: 0 }, []);
}

// The probe starts the Canvas counters before advancing its fake clock.
// Deliver the event there to count synchronous input work with the render.
function inputFrame(f: Probe, input: () => void, coverage = false) {
  setTimeout(input, 0);
  return f.frame({ coverage });
}

function release(f: Probe, end: Point) {
  const start = f.rasterEvents.length;
  const up = inputFrame(f, () => pointer(f, "pointerup", end));
  const settled = f.frame({ delta: CAMERA_ZOOM_SETTLE_MS + 1 });
  const repaints = () => f.rasterEvents.slice(start).filter(event => event.kind === "repaint").length;
  const settling = repaints();
  let previous = settling;
  const idle = Array.from({ length: 4 }, () => {
    f.frame();
    const next = repaints();
    const count = next - previous;
    previous = next;
    return count;
  });
  return { settling, idle, settlingOffscreen: up.offscreenPaints + settled.offscreenPaints };
}

function followingWalker(f: Probe, model: Model) {
  const patient = model.patients![0]!;
  const path = [27, 28, 29, 30, 31, 32, 33, 32, 31, 30, 29, 28, 27].map(x => ({ x, y: 16 }));
  const instanceId = "public.pan.walker";
  let publications = 0;
  const ground = new Set<number>();
  return {
    publish() {
      const index = publications++;
      f.bridge.viewModel = { ...model, patients: [...model.patients!, {
        ...patient, instanceId, location: path[index]!, moving: true, path, pathIndex: index,
        supportRole: undefined, supportId: undefined, supportRoomInstanceId: undefined,
      }] };
    },
    observe() {
      const actor = f.scene.debugCharacterGaitSnapshot()[`character:patient:${instanceId}`];
      if (actor?.visible && actor.pose === "walk-neutral") ground.add(actor.groundX);
    },
    result: () => ({ publications, walkingPositions: ground.size }),
  };
}

function work(frames: readonly Frame[], base: number) {
  const totals = frames.map(frame => frame.submissions + frame.offscreenPaints);
  const peak = Math.max(...totals);
  const worst = totals.indexOf(peak);
  return {
    frames: frames.length, min: Math.min(...totals), peak, peakStep: worst + 1,
    peakMain: frames[worst]!.submissions, peakOffscreen: frames[worst]!.offscreenPaints,
    maxOffscreen: Math.max(...frames.map(frame => frame.offscreenPaints)),
    aboveHalf: totals.filter(total => total > Math.floor(base / 2)).length,
    aboveBase: totals.filter(total => total > base).length,
  };
}

function pan(scenario: typeof scenarios[number]) {
  return withClinic(scenario, (f, model, steady) => {
    if (scenario.paused) {
      f.bridge.viewModel = { ...model, paused: true };
      f.frame();
    }
    const walker = scenario.walker ? followingWalker(f, model) : undefined;
    const drags = [-1, 1].map(direction => {
      const start = scenario.phone ? { x: direction < 0 ? 345 : 45, y: 350 } : desktopPointer;
      const before = f.screenAt(anchor.x, anchor.y);
      const atStep = (step: number) => ({ x: start.x + direction * 15 * step, y: start.y + direction * 8 * step });
      const frames = Array.from({ length: steps }, (_, index) => {
        const frame = inputFrame(f, () => {
          if (index === 0) pointer(f, "pointerdown", start);
          if (index % 4 === 0) walker?.publish();
          pointer(f, "pointermove", atStep(index + 1));
        });
        walker?.observe();
        return frame;
      });
      const after = f.screenAt(anchor.x, anchor.y);
      const shift = { x: Math.round(after.x - before.x), y: Math.round(after.y - before.y) };
      const repaint = release(f, atStep(steps));
      return { direction, shift, ...work(frames, scenario.baseSubmissions), repaint };
    });
    const motion = walker?.result();
    report("drag", { case: scenario.name, observer: hasRoomRasterObserver,
      base: scenario.baseSubmissions, half: Math.floor(scenario.baseSubmissions / 2),
      steadyMain: steady.submissions, steadyOffscreen: steady.offscreenPaints, drags, walker: motion });
    return { drags, motion };
  });
}

describe.each(scenarios)("$name", scenario => {
  let result: ReturnType<typeof pan>;
  beforeAll(() => { result = pan(scenario); });

  it("keeps every drag frame within the combined Canvas work budget", () => {
    for (const drag of result.drags) {
      expect(drag.frames).toBe(steps);
      // Phone pan can reach the camera clamp before the finger hits the endpoint.
      if (scenario.phone) expect(drag.shift.x * drag.direction).toBeGreaterThan(150);
      else expect(drag.shift.x).toBe(drag.direction * 15 * steps);
      expect(drag.shift.y).toBe(drag.direction * 8 * steps);
      const label = `direction ${drag.direction}, step ${drag.peakStep} (${drag.peakMain} main + ${drag.peakOffscreen} offscreen)`;
      expect.soft(drag.peak, label).toBeLessThanOrEqual(Math.floor(scenario.baseSubmissions / 2));
      expect.soft(drag.peak, `never above base steady work, ${label}`).toBeLessThanOrEqual(scenario.baseSubmissions);
    }
    if (scenario.walker) {
      expect(result.motion?.publications).toBe(10);
      expect(result.motion!.walkingPositions).toBeGreaterThan(1);
    }
  });

  it.skipIf(!hasRoomRasterObserver)("settles with at most one repaint and no idle repeats (requires room raster observer)", () => {
    for (const drag of result.drags) {
      expect(drag.repaint.settling).toBeLessThanOrEqual(1);
      expect(drag.repaint.idle).toEqual([0, 0, 0, 0]);
    }
  });
});

const swatches = [
  { name: "floor", x: 27.37, y: 15.45, color: "rgba(199,210,204,1)" },
  { name: "hall", x: 28.27, y: 16.37, color: "rgba(216,209,191,1)" },
  { name: "wall", x: 27.46, y: 13.65, color: "rgba(183,204,210,1)" },
] as const;

it.each(desktop)("paints each frozen swatch on the first frame it enters the pane at $percent%", view => {
  withClinic(view, f => {
    // Pan away from the known R2 swatches, then bring them back through one
    // straight edge. The probe records rectangular clip coverage.
    const awayStart = { x: 880, y: 390 };
    const awayEnd = { x: 220, y: 390 };
    inputFrame(f, () => {
      pointer(f, "pointerdown", awayStart);
      pointer(f, "pointermove", awayEnd);
    });
    release(f, awayEnd);
    expect(swatches.every(({ x, y }) => f.screenAt(x, y).x < 0)).toBe(true);

    const seen: { name: string; step: number; screen: Point; color: string | null }[] = [];
    for (let step = 1; step <= steps; step++) {
      const entering = swatches.filter(({ x, y }) => {
        const screen = f.screenAt(x, y);
        return screen.x < 0 && screen.x + 15 >= 0;
      });
      inputFrame(f, () => {
        if (step === 1) pointer(f, "pointerdown", desktopPointer);
        pointer(f, "pointermove", { x: desktopPointer.x + step * 15, y: desktopPointer.y });
      }, entering.length > 0);
      for (const swatch of entering) {
        const screen = f.screenAt(swatch.x, swatch.y);
        expect(screen.x).toBeGreaterThanOrEqual(0);
        expect(screen.x).toBeLessThan(15);
        expect(screen.y).toBeGreaterThanOrEqual(0);
        expect(screen.y).toBeLessThan(f.canvas.height);
        const color = f.paintAt(screen);
        seen.push({ name: swatch.name, step, screen, color });
        expect.soft(color, swatch.name).toBe(swatch.color);
      }
    }
    pointer(f, "pointerup", { x: desktopPointer.x + steps * 15, y: desktopPointer.y });
    report("strip", { percent: view.percent, seen });
    expect(seen.map(row => row.name).sort()).toEqual(["floor", "hall", "wall"]);
  });
});
