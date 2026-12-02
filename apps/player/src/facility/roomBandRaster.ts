import type Phaser from "phaser";
import { appendGraphicsFragment, measureGraphicsBounds, retainedGraphicsBounds, type GraphicsBounds } from "./graphicsViewportCulling";

type Camera = Phaser.Cameras.Scene2D.Camera;
type Renderer = Phaser.Renderer.Canvas.CanvasRenderer;
type GameObject = Phaser.GameObjects.GameObject;
type Band = Phaser.GameObjects.Graphics;
interface PaintSpan {
  graphics: Band;
  start: number;
  length: number;
  bounds?: GraphicsBounds | null;
}
// Phaser declares the native renderers in JavaScript only.
type NativeCanvasObject = GameObject & {
  renderCanvas(renderer: Renderer, source: GameObject, camera: Camera): void;
};

export type RoomRasterEvent =
  | { kind: "invalidate" }
  | { kind: "repaint"; region: string; tileSize: number }
  | { kind: "retain" | "release"; backing: HTMLCanvasElement };
export type RoomRasterListener = (event: RoomRasterEvent) => void;

/** Undefined is clean. Null means the whole backing is dirty. */
export type RoomPaintDamage = GraphicsBounds | null | undefined;

export function combineRoomPaintDamage(a: RoomPaintDamage, b: RoomPaintDamage): RoomPaintDamage {
  if (a === null || b === null) return null;
  if (!a || !b) return a ?? b;
  return { left: Math.min(a.left, b.left), top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) };
}

export function changedRoomPaintBounds(
  before: readonly number[], start: number, length: number,
  after: readonly number[], nextStart: number, nextLength: number,
): RoomPaintDamage {
  if (length === nextLength) {
    let offset = 0;
    while (offset < length && before[start + offset] === after[nextStart + offset]) offset++;
    if (offset === length) return;
  }
  return combineRoomPaintDamage(length ? measureGraphicsBounds(before, start, start + length) : undefined,
    nextLength ? measureGraphicsBounds(after, nextStart, nextStart + nextLength) : undefined);
}

export function roomBackdropBounds(object: GameObject): GraphicsBounds | null {
  if ("commandBuffer" in object) {
    const graphics = object as Band;
    const bounds = retainedGraphicsBounds(graphics);
    if (!bounds || graphics.rotation || graphics.scaleX !== 1 || graphics.scaleY !== 1) return null;
    return { left: bounds.left + graphics.x, top: bounds.top + graphics.y,
      right: bounds.right + graphics.x, bottom: bounds.bottom + graphics.y };
  }
  if (!("getBounds" in object) || typeof object.getBounds !== "function") return null;
  const { left, top, right, bottom } = object.getBounds() as Phaser.Geom.Rectangle;
  if (!Number.isFinite(left + top + right + bottom)) return null;
  // Phaser floors bitmap positions and rounds frame offsets independently.
  return { left: left - 3, top: top - 3, right: right + 3, bottom: bottom + 3 };
}

function intersects(a: GraphicsBounds, b: GraphicsBounds): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function intersection(a: GraphicsBounds, b: GraphicsBounds): GraphicsBounds {
  return { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) };
}

function contains(a: GraphicsBounds, b: GraphicsBounds): boolean {
  return a.left <= b.left && a.top <= b.top && a.right >= b.right && a.bottom >= b.bottom;
}

function deviceBounds(logical: GraphicsBounds, ratio: number): GraphicsBounds {
  return { left: Math.floor(logical.left * ratio) / ratio, top: Math.floor(logical.top * ratio) / ratio,
    right: Math.ceil(logical.right * ratio) / ratio, bottom: Math.ceil(logical.bottom * ratio) / ratio };
}

interface Surface {
  canvas: HTMLCanvasElement;
  context: CanvasRenderingContext2D;
  tileSize: number;
  viewportWidth: number;
  viewportHeight: number;
  ratio: number;
  margin: number;
  coverage: GraphicsBounds;
  /** Device-pixel address of the top-left world pixel in the coverage. */
  offsetX: number;
  offsetY: number;
}

const DESKTOP_PIXEL_LIMIT = 6_864_000 / 4;
const PHONE_PIXEL_LIMIT = 2_184_000 / 4;
const PAN_MARGIN = 64;
const MAX_PAN_ADVANCE = PAN_MARGIN * 2;

function wrap(value: number, size: number): number {
  return ((value % size) + size) % size;
}

/** Map a world rectangle inside coverage to at most four backing crops. */
function* backingParts(surface: Surface, region: GraphicsBounds) {
  const { canvas, coverage, ratio, offsetX, offsetY } = surface;
  const startX = wrap(offsetX + Math.round((region.left - coverage.left) * ratio), canvas.width);
  const startY = wrap(offsetY + Math.round((region.top - coverage.top) * ratio), canvas.height);
  const width = Math.round((region.right - region.left) * ratio);
  const height = Math.round((region.bottom - region.top) * ratio);
  for (let dy = 0, y = startY; dy < height; y = 0) {
    const h = Math.min(height - dy, canvas.height - y);
    for (let dx = 0, x = startX; dx < width; x = 0) {
      const w = Math.min(width - dx, canvas.width - x);
      yield { x, y, w, h, left: region.left + dx / ratio, top: region.top + dy / ratio };
      dx += w;
    }
    dy += h;
  }
}

function* exposedStrips(region: GraphicsBounds, covered: GraphicsBounds): Iterable<GraphicsBounds> {
  if (!intersects(region, covered)) {
    yield region;
    return;
  }
  const kept = intersection(region, covered);
  const { left, top, right, bottom } = region;
  if (left < kept.left) yield { left, top, right: kept.left, bottom };
  if (right > kept.right) yield { left: kept.right, top, right, bottom };
  if (top < kept.top) yield { left: kept.left, top, right: kept.right, bottom: kept.top };
  if (bottom > kept.bottom) yield { left: kept.left, top: kept.bottom, right: kept.right, bottom };
}

/** Uses the existing Canvas renderers and the scene's retained Graphics. The
 * matte is replayed under room paint on the same surface: blending several
 * fractional edges over transparent pixels would round differently from the
 * original opaque backdrop. Live light, furniture and actor passes still run
 * at their original depths. */
export class RoomBandRaster {
  readonly backdrop = new WeakSet<GameObject>();
  listener?: RoomRasterListener;
  private surface?: Surface;
  private damage: RoomPaintDamage;
  private unavailable = false;

  constructor(
    private readonly gameCanvas: HTMLCanvasElement,
    private readonly anchor: GameObject,
    private readonly displayList: readonly GameObject[],
    private readonly bands: () => Iterable<Band>,
    private readonly spans: () => Iterable<PaintSpan>,
    private readonly pixelLimit: number,
  ) {}

  static install(
    canvas: HTMLCanvasElement, anchor: Band, list: readonly GameObject[], camera: Camera, phone: boolean,
    bands: () => Iterable<Band>, spans: () => Iterable<PaintSpan>, tileSize: () => number, gesturing: () => boolean,
  ): RoomBandRaster {
    const raster = new RoomBandRaster(canvas, anchor, list, bands, spans, phone ? PHONE_PIXEL_LIMIT : DESKTOP_PIXEL_LIMIT);
    (anchor as GameObject as NativeCanvasObject).renderCanvas = (renderer, _source, renderedCamera) => {
      if (renderedCamera === camera) raster.draw(renderer, camera, tileSize(), gesturing);
    };
    return raster;
  }

  get hasBacking(): boolean { return this.surface !== undefined; }
  get canPatchBacking(): boolean { return this.hasBacking && this.damage !== null; }

  invalidate(damage: RoomPaintDamage): void {
    if (!this.surface || damage === undefined || damage && !intersects(this.surface.coverage, damage)) return;
    this.damage = combineRoomPaintDamage(this.damage, damage);
    this.listener?.({ kind: "invalidate" });
  }

  release(): void {
    const surface = this.surface;
    if (!surface) return;
    this.surface = undefined;
    this.damage = undefined;
    surface.canvas.removeEventListener("contextrestored", this.onRestore);
    // Drop the backing pixels before acquiring a replacement, including on zoom.
    surface.canvas.width = 0;
    surface.canvas.height = 0;
    this.listener?.({ kind: "release", backing: surface.canvas });
  }

  private readonly onRestore = () => this.invalidate(null);

  private retain(width: number, height: number, ratio: number, tileSize: number, viewport: GraphicsBounds): Surface | undefined {
    if (this.unavailable) return;
    const area = this.pixelLimit / (ratio * ratio);
    const margin = Math.min(PAN_MARGIN, Math.floor((Math.sqrt((width - height) ** 2 + 4 * area) - width - height) / 4));
    const canvas = document.createElement("canvas");
    canvas.width = (width + margin * 2) * ratio;
    canvas.height = (height + margin * 2) * ratio;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) {
      canvas.width = 0;
      canvas.height = 0;
      this.unavailable = true;
      return;
    }
    canvas.addEventListener("contextrestored", this.onRestore);
    // Same final transform as the main phone context, after Phaser's logical
    // pixel rounding. Device pixels are never filtered or resampled at blit.
    if (ratio !== 1) {
      const nativeSetTransform = context.setTransform.bind(context);
      context.setTransform = ((a: number, b: number, c: number, d: number, e: number, f: number) =>
        nativeSetTransform(a * ratio, b * ratio, c * ratio, d * ratio, e * ratio, f * ratio)) as typeof context.setTransform;
    }
    const surface = this.surface = { canvas, context, tileSize, ratio, margin,
      viewportWidth: width, viewportHeight: height, coverage: this.padded(viewport, margin), offsetX: 0, offsetY: 0 };
    this.damage = null;
    this.listener?.({ kind: "retain", backing: canvas });
    return surface;
  }

  private padded(view: GraphicsBounds, margin: number): GraphicsBounds {
    return { left: view.left - margin, top: view.top - margin, right: view.right + margin, bottom: view.bottom + margin };
  }

  private draw(renderer: Renderer, camera: Camera, tileSize: number, gesturing: () => boolean): void {
    const { a, b, c, d, e, f } = camera.matrixCombined;
    const { width, height } = camera;
    const ratio = this.gameCanvas.width / width;
    const usable = Number.isInteger(ratio) && ratio >= 1 && height * ratio === this.gameCanvas.height &&
      width > 0 && height > 0 && width * height * ratio * ratio <= this.pixelLimit;
    let surface = this.surface;
    if (surface && (!usable || surface.tileSize !== tileSize || surface.ratio !== ratio ||
      surface.viewportWidth !== width || surface.viewportHeight !== height)) {
      if (this.damage === undefined) this.invalidate(null);
      this.release();
      surface = undefined;
    }
    // Vector paint preserves the in-flight wheel transform, alternate camera
    // modes, and panes whose physical backing cannot fit the memory budget.
    if (!usable || a !== 1 || b !== 0 || c !== 0 || d !== 1 || !Number.isInteger(e) || !Number.isInteger(f) ||
      camera.x !== 0 || camera.y !== 0 || camera.alpha !== 1 || camera.transparent || camera.mask ||
      ("renderToTexture" in camera && camera.renderToTexture) ||
      surface?.context.isContextLost?.()) {
      this.paintBands(renderer, camera);
      return;
    }
    const view = { left: -e, top: -f, right: width - e, bottom: height - f };
    if (this.hasLiveBackdrop(camera, view)) {
      this.paintBands(renderer, camera);
      return;
    }
    if (!surface) surface = this.retain(width, height, ratio, tileSize, view);
    if (!surface) {
      this.paintBands(renderer, camera);
      return;
    }
    if (!contains(surface.coverage, view)) {
      const centered = this.padded(view, surface.margin);
      if (!gesturing() || this.damage === null) {
        surface.coverage = centered;
        this.damage = null;
      } else {
        this.advanceCoverage(renderer, camera, surface, centered, view);
      }
    }
    this.repairDamage(renderer, camera, surface);
    this.blit(renderer, camera, surface, view);
  }

  private advanceCoverage(renderer: Renderer, camera: Camera, surface: Surface,
    centered: GraphicsBounds, view: GraphicsBounds): void {
    const before = surface.coverage;
    const dx = Math.max(-MAX_PAN_ADVANCE, Math.min(MAX_PAN_ADVANCE, centered.left - before.left));
    const dy = Math.max(-MAX_PAN_ADVANCE, Math.min(MAX_PAN_ADVANCE, centered.top - before.top));
    const next = { left: before.left + dx, top: before.top + dy, right: before.right + dx, bottom: before.bottom + dy };
    if (!contains(next, view) || !intersects(before, next)) return;
    // Paint a batch before the next edge comes into view. Cap an overscan
    // batch that follows a quick reversal. The overlap stays at the same
    // backing addresses, with no self-copy or second surface.
    this.repairDamage(renderer, camera, surface);
    surface.coverage = next;
    surface.offsetX = wrap(surface.offsetX + dx * surface.ratio, surface.canvas.width);
    surface.offsetY = wrap(surface.offsetY + dy * surface.ratio, surface.canvas.height);
    for (const strip of exposedStrips(next, before)) this.repaint(renderer, camera, surface, strip, true);
  }

  private hasLiveBackdrop(camera: Camera, view: GraphicsBounds): boolean {
    // Unusual negative retained depths can place a sortable object behind the
    // band. Preserve those live pixels when they reach this camera's pane.
    for (const object of camera.renderList) {
      if (this.backdrop.has(object) || object.parentContainer) continue;
      if ("scrollFactorX" in object && "scrollFactorY" in object && (object.scrollFactorX !== 1 || object.scrollFactorY !== 1)) return true;
      const bounds = roomBackdropBounds(object);
      if (!bounds || intersects(bounds, view)) return true;
    }
    return false;
  }

  private repairDamage(renderer: Renderer, camera: Camera, surface: Surface): void {
    if (this.damage === undefined) return;
    if (this.damage === null) surface.offsetX = surface.offsetY = 0;
    const region = this.damage ? intersection(surface.coverage, deviceBounds(this.damage, surface.ratio)) : surface.coverage;
    this.repaint(renderer, camera, surface, region);
    this.damage = undefined;
  }

  private repaint(renderer: Renderer, camera: Camera, surface: Surface, region: GraphicsBounds, fragment = false): void {
    const mainContext = renderer.currentContext;
    renderer.currentContext = surface.context;
    try {
      for (const part of backingParts(surface, region)) this.repaintPart(renderer, camera, surface, part, mainContext, fragment);
    } finally {
      renderer.currentContext = mainContext;
    }
    this.listener?.({ kind: "repaint", region: `${region.left},${region.top},${region.right - region.left},${region.bottom - region.top}`,
      tileSize: surface.tileSize });
  }

  private repaintPart(renderer: Renderer, camera: Camera, surface: Surface,
    part: { x: number; y: number; w: number; h: number; left: number; top: number },
    mainContext: CanvasRenderingContext2D, fragment: boolean): void {
    const { context, ratio } = surface;
    const x = part.x / ratio, y = part.y / ratio, width = part.w / ratio, height = part.h / ratio;
    const { left, top } = part;
    const matrix = { a: 1, b: 0, c: 0, d: 1, e: x - left, f: y - top };
    // A target-local camera feeds the same native Graphics and bitmap renderers
    // without changing the play camera or contributing to its input render list.
    const targetCamera = { x, y, width, height, matrixCombined: matrix, matrixExternal: camera.matrixExternal,
      scrollX: left - x, scrollY: top - y, alpha: 1,
      roundPixels: camera.roundPixels, renderRoundPixels: camera.renderRoundPixels, addToRenderList() {} } as unknown as Camera;
    const region = { left, top, right: left + width, bottom: top + height };
    context.save();
    try {
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.beginPath();
      context.rect(x, y, width, height);
      context.clip();
      context.imageSmoothingQuality = mainContext.imageSmoothingQuality;
      context.globalAlpha = 1;
      context.globalCompositeOperation = "source-over";
      context.fillStyle = camera.backgroundColor.rgba;
      context.fillRect(x, y, width, height);
      for (const object of this.displayList) {
        if (object === this.anchor) break;
        if (!this.backdrop.has(object) || !object.willRender(camera)) continue;
        const bounds = roomBackdropBounds(object);
        if (!bounds || intersects(bounds, region)) (object as NativeCanvasObject).renderCanvas(renderer, object, targetCamera);
      }
      if (fragment) this.paintFragments(renderer, targetCamera, region);
      else this.paintBands(renderer, targetCamera);
    } finally {
      context.restore();
    }
  }

  private blit(renderer: Renderer, camera: Camera, surface: Surface, view: GraphicsBounds): void {
    const { coverage, canvas, ratio } = surface;
    if (!intersects(coverage, view)) {
      this.paintFragments(renderer, camera, view);
      return;
    }
    const context = renderer.currentContext;
    context.save();
    try {
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.globalAlpha = 1;
      context.globalCompositeOperation = "source-over";
      context.imageSmoothingEnabled = false;
      for (const { x, y, w, h, left, top } of backingParts(surface, intersection(coverage, view))) {
        context.drawImage(canvas, x, y, w, h, left - view.left, top - view.top, w / ratio, h / ratio);
      }
    } finally {
      context.restore();
    }
    if (contains(coverage, view)) return;
    // Discontinuous jumps can uncover too much to rebuild during input. Draw
    // only the intersecting fragments on the main Canvas until settlement.
    for (const strip of exposedStrips(view, coverage)) {
      context.save();
      try {
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.beginPath();
        context.rect(strip.left - view.left, strip.top - view.top, strip.right - strip.left, strip.bottom - strip.top);
        context.clip();
        this.paintFragments(renderer, camera, strip);
      } finally {
        context.restore();
      }
    }
  }

  private paintBands(renderer: Renderer, camera: Camera): void {
    for (const band of this.bands()) {
      if (!band.visible) continue;
      (band as GameObject as NativeCanvasObject).renderCanvas(renderer, band, camera);
    }
  }

  private paintFragments(renderer: Renderer, camera: Camera, region: GraphicsBounds): void {
    const fragment: number[] = [];
    let band: Band | undefined;
    for (const span of this.spans()) {
      if (!span.graphics.visible || !span.length || span.bounds && !intersects(span.bounds, region)) continue;
      if (band && band !== span.graphics) this.renderFragment(renderer, camera, band, fragment);
      band = span.graphics;
      appendGraphicsFragment(band.commandBuffer, span.start, span.start + span.length, region, fragment);
    }
    if (band) this.renderFragment(renderer, camera, band, fragment);
  }

  private renderFragment(renderer: Renderer, camera: Camera, band: Band, fragment: number[]): void {
    if (!fragment.length) return;
    const original = band.commandBuffer;
    band.commandBuffer = fragment;
    try {
      (band as GameObject as NativeCanvasObject).renderCanvas(renderer, band, camera);
    } finally {
      band.commandBuffer = original;
      fragment.length = 0;
    }
  }
}
