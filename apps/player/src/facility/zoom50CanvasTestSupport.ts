import { EventEmitter } from "node:events";
import { vi } from "vitest";
import { getPhaserTextureKey } from "../art/bitmapAssetAdapters";
import { LANDSCAPING_ATLAS_V1, type BitmapAssetDescriptor } from "../art/bitmapAssetManifest";
import { framePhoneFacility } from "../mobile/map/camera";
import { PHONE_ACTIVE_FPS } from "../mobile/performance/frameBudget";
import { installPhoneArtSource, phoneArtSource } from "../mobile/performance/phoneArt";
import { observePhoneClinic, phoneMemoryProfile } from "../mobile/performance/phoneMemoryPolicy";
import { REDUCED_CHARACTER_SOURCE_SIDE, reducedTextureSource } from "../mobile/performance/reducedTextureSource";
import { selectFacilityAssets } from "../mobile/performance/roomAssets";
import { desktopMapShade } from "./desktopMapShade";
import { Camera, TransformMatrix } from "./desktopLagAcceptanceFixtures";
import { FacilityScene, type FacilitySceneBridge } from "./FacilityScene";
import { nativePhaserMemoryClass as native } from "./nativePhaserMemoryTestSupport";
import type { FacilityCameraView, FacilityViewModel } from "./types";

const noop = () => {};
const Graphics = native("gameobjects/graphics/Graphics.js");
const CanvasTexture = native("textures/CanvasTexture.js");
const commands = native("gameobjects/graphics/Commands.js");
const lengths = new Map(Object.entries({
  ARC: 8, BEGIN_PATH: 1, CLOSE_PATH: 1, FILL_RECT: 5, LINE_TO: 3, MOVE_TO: 3,
  LINE_STYLE: 4, FILL_STYLE: 3, FILL_PATH: 1, STROKE_PATH: 1, FILL_TRIANGLE: 7,
  STROKE_TRIANGLE: 7, SAVE: 1, RESTORE: 1, TRANSLATE: 3, SCALE: 3, ROTATE: 2,
  GRADIENT_FILL_STYLE: 9, GRADIENT_LINE_STYLE: 7,
}).map(([name, length]) => [commands[name], length]));

function opcodeCount(buffer: number[]) {
  let count = 0;
  for (let index = 0; index < buffer.length; count++) {
    const length = lengths.get(buffer[index]);
    if (!length || index + length > buffer.length) throw Error("Unknown or truncated Graphics opcode");
    index += length;
  }
  return count;
}

type Point = { x: number; y: number };
type Rect = { left: number; top: number; right: number; bottom: number };
type Color = string | null;
type Paint = { bounds: Rect; sample: (x: number, y: number) => Color | undefined };
let offscreenPaints = 0;

/** Counts real Canvas submissions. The witness records opaque rectangle
 * coverage and propagates it through Canvas blits, including source crops.
 * Decoded art is metadata. Browser captures cover pixels, blending and glyphs. */
class RecordingCanvas {
  readonly style = {};
  addEventListener = noop;
  removeEventListener = noop;
  readonly counts = { submissions: 0, fills: 0, blits: 0, saves: 0 };
  readonly blitSources = new Set<object>();
  recordCoverage = true;
  private tape: Paint[] = [];
  private w = 0;
  private h = 0;
  private resetState = noop;
  readonly context = this.createContext();

  constructor(width = 300, height = 150, private readonly offscreen = true) { this.resize(width, height); }
  get width() { return this.w; }
  set width(width: number) { this.resize(width, this.h); }
  get height() { return this.h; }
  set height(height: number) { this.resize(this.w, height); }
  private resize(width: number, height: number) {
    this.w = width;
    this.h = height;
    this.tape = [];
    this.resetState();
  }
  getContext(kind = "2d") { return kind === "2d" ? this.context : null; }
  sample(x: number, y: number): Color {
    return this.snapshot()(x, y);
  }
  private snapshot() {
    const { width, height, tape } = this;
    const length = tape.length;
    return (x: number, y: number): Color => {
      if (x < 0 || x >= width || y < 0 || y >= height) return null;
      for (let i = length - 1; i >= 0; i--) {
        const { bounds, sample } = tape[i]!;
        if (x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom) continue;
        const color = sample(x, y);
        if (color !== undefined) return color;
      }
      return null;
    };
  }
  private createContext() {
    const counts = this.counts;
    const painted = () => { if (this.offscreen) offscreenPaints++; };
    const matrix = new TransformMatrix();
    const defaults = { fillStyle: "#000000", globalAlpha: 1, globalCompositeOperation: "source-over" };
    let clip: Rect | undefined;
    let clipPath: Rect | undefined;
    const states: { matrix: number[]; styles: typeof defaults; clip?: Rect }[] = [];
    const bounds = (x: number, y: number, width: number, height: number): Rect => {
      const points = [matrix.transformPoint(x, y), matrix.transformPoint(x + width, y),
        matrix.transformPoint(x, y + height), matrix.transformPoint(x + width, y + height)];
      return { left: Math.min(...points.map(p => p.x)), top: Math.min(...points.map(p => p.y)),
        right: Math.max(...points.map(p => p.x)), bottom: Math.max(...points.map(p => p.y)) };
    };
    const intersect = (a: Rect, b: Rect) => ({
      left: Math.max(a.left, b.left), top: Math.max(a.top, b.top),
      right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom),
    });
    const add = (area: Rect, sample: Paint["sample"]) => {
      this.tape.push({ bounds: clip ? intersect(area, clip) : area, sample });
    };
    const gradient = () => ({ addColorStop: noop });
    const ctx = {
      canvas: this, ...defaults, font: "10px sans-serif",
      save: () => {
        counts.saves++;
        if (this.recordCoverage) states.push({ matrix: [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f], styles: {
          fillStyle: ctx.fillStyle, globalAlpha: ctx.globalAlpha, globalCompositeOperation: ctx.globalCompositeOperation,
        }, clip });
      },
      restore: () => {
        const state = states.pop();
        if (state) { matrix.setTransform(...state.matrix); Object.assign(ctx, state.styles); clip = state.clip; }
      },
      setTransform: (...values: number[]) => { if (this.recordCoverage) matrix.setTransform(...values); },
      resetTransform: () => matrix.loadIdentity(),
      transform: (...values: number[]) => { if (this.recordCoverage) matrix.transform(...values); },
      translate: (x: number, y: number) => { if (this.recordCoverage) matrix.translate(x, y); },
      scale: (x: number, y: number) => { if (this.recordCoverage) matrix.scale(x, y); },
      rotate: (angle: number) => { if (this.recordCoverage) matrix.rotate(angle); },
      beginPath: () => { clipPath = undefined; },
      rect: (x: number, y: number, w: number, h: number) => {
        if (this.recordCoverage) clipPath = bounds(x, y, w, h);
      },
      clip: () => { if (clipPath) clip = clip ? intersect(clip, clipPath) : clipPath; },
      closePath: noop, moveTo: noop, lineTo: noop, arc: noop,
      strokeRect: painted, fill: painted, stroke: painted, fillText: painted, strokeText: painted,
      clearRect: (x: number, y: number, w: number, h: number) => {
        painted();
        if (!this.recordCoverage) return;
        const area = bounds(x, y, w, h);
        if (!clip && area.left <= 0 && area.top <= 0 && area.right >= this.width && area.bottom >= this.height) {
          this.tape = [];
        } else add(area, () => null);
      },
      fillRect: (x: number, y: number, w: number, h: number) => {
        counts.fills++;
        painted();
        const color = ctx.fillStyle;
        if (!this.recordCoverage || ctx.globalAlpha !== 1 || ctx.globalCompositeOperation !== "source-over" ||
          typeof color !== "string" || !(/^(#[\da-f]{6}|rgba\(\d+,\s*\d+,\s*\d+,\s*1\))$/i.test(color))) return;
        add(bounds(x, y, w, h), () => color);
      },
      drawImage: (source: unknown, ...args: number[]) => {
        counts.blits++;
        painted();
        if (!this.offscreen && this.recordCoverage && source && typeof source === "object") this.blitSources.add(source);
        if (!this.recordCoverage || !(source instanceof RecordingCanvas) || !source.tape.length ||
          ctx.globalAlpha !== 1 || ctx.globalCompositeOperation !== "source-over") return;
        const [sx, sy, sw, sh, dx, dy, dw, dh] = args.length === 8 ? args as [number, number, number, number, number, number, number, number] :
          [0, 0, source.width, source.height, args[0]!, args[1]!, args[2] ?? source.width, args[3] ?? source.height];
        const inverse = new TransformMatrix().copyFrom(matrix);
        const sample = source.snapshot();
        add(bounds(dx, dy, dw, dh), (x, y) => {
          const local = inverse.applyInverse(x, y);
          const u = (local.x - dx) / dw, v = (local.y - dy) / dh;
          if (u < 0 || u >= 1 || v < 0 || v >= 1) return undefined;
          return sample(sx + u * sw, sy + v * sh) ?? undefined;
        });
      },
      getImageData: (_x: number, _y: number, width: number, height: number) => {
        return { width, height, data: new Uint8ClampedArray(width * height * 4) };
      },
      putImageData: painted,
      createPattern: () => ({}),
      createLinearGradient: gradient, createRadialGradient: gradient,
      measureText: (value: string) => {
        const size = Number(/(\d+)px/.exec(ctx.font)?.[1] ?? 10);
        return { width: Math.round(value.length * size * .55), actualBoundingBoxAscent: size - 2, actualBoundingBoxDescent: 2 };
      },
    };
    this.resetState = () => { states.length = 0; matrix.loadIdentity(); clip = clipPath = undefined; Object.assign(ctx, defaults); };
    const methods = new Map(Object.entries(ctx).filter(([, member]) => typeof member === "function").map(([name, method]) =>
      [name, (...args: unknown[]) => { counts.submissions++; return Reflect.apply(method as Function, ctx, args); }]));
    Object.assign(ctx, Object.fromEntries(methods));
    return new Proxy(ctx, {
      set(target, key, value) {
        if (typeof value !== "function") counts.submissions++;
        return Reflect.set(target, key, value);
      },
    });
  }
}

// Optional diagnostics are supplied at the room raster's actual lifecycle
// boundaries. The ordinary scene has no observer and stores no counters.
type Backing = { width: number; height: number };
export type RoomRasterEvent =
  | { kind: "invalidate" }
  | { kind: "repaint"; region: string; tileSize: number }
  | { kind: "retain"; backing: Backing }
  | { kind: "release"; backing: Backing };
type ObservedRasterEvent = Exclude<RoomRasterEvent, { kind: "retain" }> | { kind: "retain"; backing: Backing; bytes: number };
export const hasRoomRasterObserver = typeof (FacilityScene.prototype as unknown as {
  debugObserveRoomBandRaster?: (observer: (event: RoomRasterEvent) => void) => void;
}).debugObserveRoomBandRaster === "function";

const desktopPane = { width: 1100, height: 780 };
const phonePane = { width: 390, height: 700 };

function centeredDesktopCamera(model: FacilityViewModel, zoom: number, anchor: Point): FacilityCameraView {
  const { camera, layout } = desktopMapShade({ zoom, panX: 0, panY: 0 }, model, desktopPane);
  return { ...camera,
    panX: camera.panX + desktopPane.width / 2 - layout.originX - anchor.x * layout.tileSize,
    panY: camera.panY + desktopPane.height / 2 - layout.originY - anchor.y * layout.tileSize };
}

export function zoomCanvasClinic(model: FacilityViewModel, options: { zoom?: number; anchor?: Point; phone?: boolean; } = {}) {
  const mobile = options.phone === true;
  const pane = mobile ? phonePane : desktopPane;
  const canvas = new RecordingCanvas(pane.width, pane.height, false);
  vi.stubGlobal("HTMLCanvasElement", RecordingCanvas);
  vi.stubGlobal("OffscreenCanvas", RecordingCanvas);
  // Skip Phaser's browser pixel capability probe. We exercise its renderer
  // prototype directly, with the Canvas blend modes supplied below.
  vi.stubGlobal("importScripts", noop);
  vi.stubGlobal("document", Object.assign(new EventEmitter(), {
    createElement(tag: string) {
      if (tag !== "canvas") throw Error(`Unexpected browser element ${tag}`);
      return new RecordingCanvas();
    },
    addEventListener: noop, removeEventListener: noop,
  }));
  vi.stubGlobal("window", { devicePixelRatio: mobile ? 3 : 1,
    location: { search: mobile ? "?layout=phone" : "" }, addEventListener: noop, removeEventListener: noop });
  if (mobile) observePhoneClinic(5, model.rooms.length, true);
  const profile = mobile ? phoneMemoryProfile(true) : undefined;

  const camera = new Camera(0, 0, pane.width, pane.height);
  camera.id = 1;
  const bridge: FacilitySceneBridge = {
    viewModel: model, mobileInput: mobile, mobileFacilityLevel: 5, onPlaceRoom: () => true,
    camera: mobile ? framePhoneFacility(model, pane) :
      centeredDesktopCamera(model, options.zoom ?? 1, options.anchor ?? { x: 28.5, y: 16.5 }),
  };
  bridge.onCameraChange = (value) => { bridge.camera = value; };
  const scene = new FacilityScene(bridge) as any;
  const scale = Object.assign(new EventEmitter(), pane, {
    updateBounds: noop, baseSize: pane, canvasBounds: pane, displayScale: { set: noop },
  });
  const Color = native("display/color/Color.js");
  const fps = mobile ? PHONE_ACTIVE_FPS : 60;
  const game: any = { canvas, scale, loop: { targetFps: fps }, scene: { customViewports: false },
    config: { renderType: 1, antialias: false, clearBeforeRender: true, transparent: false,
      backgroundColor: new Color(126, 132, 118) }, events: new EventEmitter() };
  const TextureManager = native("textures/TextureManager.js");
  const textures = game.textures = new TextureManager(game);
  textures.stamp = { destroy: noop }; // Game's boot-only drawing stamp is unused.
  const readbackMirrors = new WeakMap<object, InstanceType<typeof CanvasTexture>>();
  const addCanvas = textures.addCanvas;
  textures.addCanvas = (...args: any[]) => {
    const texture = addCanvas.apply(textures, args);
    if (texture instanceof CanvasTexture) readbackMirrors.set(texture.canvas, texture);
    return texture;
  };
  const CanvasRenderer = native("renderer/canvas/CanvasRenderer.js");
  const renderer = game.renderer = new CanvasRenderer(game);
  renderer.boot();
  textures.addImage("__MISSING", { width: 1, height: 1 });
  const ImageObject = native("gameobjects/image/Image.js");
  const Container = native("gameobjects/container/Container.js");
  const Text = native("gameobjects/text/Text.js");
  const TileSprite = native("gameobjects/tilesprite/TileSprite.js");
  const DisplayList = native("gameobjects/DisplayList.js");
  const CameraManager = native("cameras/2d/CameraManager.js").prototype;
  const events = new EventEmitter().setMaxListeners(0);
  const updating = new Set<any>();
  scene.sys = { isActive: () => true, game, renderer, textures, events, context: canvas.context,
    anims: Object.assign(new EventEmitter().setMaxListeners(0), { textureManager: textures }),
    updateList: { add: (object: any) => updating.add(object), remove: (object: any) => updating.delete(object) },
    queueDepthSort: () => displayList.queueDepthSort() };
  const displayList = scene.sys.displayList = new DisplayList(scene);
  const input = Object.assign(new EventEmitter(), { addPointer: noop });
  Object.assign(scene, { game, scale, cameras: { main: camera }, input, events, textures, time: { now: 0 } });

  let roomDraws = 0, worldDraws = 0, roomOps = 0, graphicsOps = 0;
  const roomGraphics = new WeakSet<object>();
  const drawRoom = scene.drawRoom.bind(scene);
  scene.drawRoom = (graphics: object, ...args: unknown[]) => {
    roomDraws++;
    roomGraphics.add(graphics);
    return drawRoom(graphics, ...args);
  };
  const drawWorld = scene.drawWorld.bind(scene);
  scene.drawWorld = () => { worldDraws++; return drawWorld(); };
  const blitted: any[] = [];
  const add = (object: any) => { displayList.add(object); return object; };
  scene.add = {
    existing: add,
    graphics() {
      const object = new Graphics(scene);
      const nativeRender = object.renderCanvas;
      object.renderCanvas = (...args: any[]) => {
        const before = canvas.counts.submissions;
        nativeRender.apply(object, args);
        if (canvas.counts.submissions === before) return;
        const count = opcodeCount(object.commandBuffer);
        graphicsOps += count;
        if (roomGraphics.has(object)) roomOps += count;
      };
      return add(object);
    },
    image(...args: any[]) {
      const object = new ImageObject(scene, ...args);
      const nativeRender = object.renderCanvas;
      object.renderCanvas = (...renderArgs: any[]) => {
        const before = canvas.counts.blits;
        nativeRender.apply(object, renderArgs);
        if (canvas.recordCoverage && canvas.counts.blits !== before) blitted.push(object);
      };
      return add(object);
    },
    container: (...args: any[]) => add(new Container(scene, ...args)),
    text: (...args: any[]) => add(new Text(scene, ...args)),
    tileSprite: (...args: any[]) => add(new TileSprite(scene, ...args)),
  };
  const loadAsset = (asset: BitmapAssetDescriptor, character = false) => {
    const key = getPhaserTextureKey(asset);
    if (textures.exists(key)) return;
    const phone = mobile ? phoneArtSource(asset, true) : undefined;
    const original = { width: phone?.width ?? asset.nativeWidth, height: phone?.height ?? asset.nativeHeight };
    const maxSide = character ? REDUCED_CHARACTER_SOURCE_SIDE : Math.ceil(Math.max(original.width, original.height) / 2);
    const source = profile?.mode === "reduced" && !phone
      ? reducedTextureSource(original as CanvasImageSource, maxSide) as typeof original : original;
    const texture = textures.addImage(key, source);
    if (phone) installPhoneArtSource(texture, phone);
    else if (source !== original && !character) installPhoneArtSource(texture, { path: "", width: source.width,
      height: source.height, sourceWidth: original.width, sourceHeight: original.height });
  };
  for (const asset of selectFacilityAssets({ mobile, facilityLevel: 5, builtRoomIds: model.rooms.map(room => room.definitionId) })) loadAsset(asset);
  // Supply the decoded cleaned atlas variant. The original PNG is metadata only.
  textures.addImage(`${getPhaserTextureKey(LANDSCAPING_ATLAS_V1)}:tree-gaps-cleaned`,
    { width: LANDSCAPING_ATLAS_V1.nativeWidth, height: LANDSCAPING_ATLAS_V1.nativeHeight });
  for (const name of ["ensureCharacterStills", "ensureCharacterStill"]) {
    const original = scene[name].bind(scene);
    scene[name] = (assets: BitmapAssetDescriptor | BitmapAssetDescriptor[]) => {
      for (const asset of Array.isArray(assets) ? assets : [assets]) loadAsset(asset, true);
      return original(assets);
    };
  }
  if (mobile) {
    // Decode transport only. Fire the real coalesced ready-art paint synchronously.
    scene.ensureMobileAtlases = noop;
  }
  const rasterEvents: ObservedRasterEvent[] = [];
  scene.debugObserveRoomBandRaster?.((event: RoomRasterEvent) => {
    rasterEvents.push(event.kind === "retain"
      ? { ...event, bytes: 4 * event.backing.width * event.backing.height } : event);
  });
  scene.create();
  if (mobile) { scene.mobileArtWorldPending = true; scene.flushMobileArtRefresh(); }

  function frame({ delta = 1000 / fps, coverage = false } = {}) {
    const before = { ...canvas.counts };
    const priorPaints = offscreenPaints;
    const startWorldDraws = worldDraws, startRoomDraws = roomDraws;
    roomOps = graphicsOps = 0;
    blitted.length = 0;
    canvas.blitSources.clear();
    canvas.recordCoverage = coverage;
    scene.time.now += delta;
    vi.advanceTimersByTime(delta);
    for (const object of updating) object.preUpdate(scene.time.now, delta);
    scene.update(scene.time.now, delta);
    camera.preRender();
    displayList.depthSort();
    renderer.preRender();
    renderer.render(scene, CameraManager.getVisibleChildren(displayList.list, camera), camera);
    renderer.postRender();
    return { roomOps, graphicsOps, submissions: canvas.counts.submissions - before.submissions,
      fills: canvas.counts.fills - before.fills, blits: canvas.counts.blits - before.blits, saves: canvas.counts.saves - before.saves,
      worldDraws: worldDraws - startWorldDraws, roomDraws: roomDraws - startRoomDraws,
      offscreenPaints: offscreenPaints - priorPaints };
  }
  function pointer(event: string, x: number, y: number, deltaY?: number) {
    scene.input.emit(event, { x, y, button: 0 }, [], 0, deltaY);
  }
  return {
    scene, bridge, camera, profile, canvas, rasterEvents, blitted, frame, pointer,
    paintAt: ({ x, y }: Point) => canvas.sample(x, y),
    screenAt: (x: number, y: number): Point => scene.worldToScreen({
      x: scene.worldLayout.originX + x * scene.worldLayout.tileSize,
      y: scene.worldLayout.originY + y * scene.worldLayout.tileSize,
    }),
    // Phaser permanently keeps the readback on CanvasTexture. The underlying
    // canvas identity is used so unrelated stage textures do not count.
    hasReadbackMirror: (backing: object) => Boolean(readbackMirrors.get(backing)?.imageData),
    dispose() { events.emit("shutdown"); displayList.shutdown(); textures.destroy(); },
  };
}
