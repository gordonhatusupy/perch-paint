/**
 * Procedural oil-paint renderer for one drawing plan:
 *
 * - Turns each geometric plan stroke (1000 x 1400 page units) into oriented,
 *   curved rounded-rectangle oil brush stamps (`oilPlan.ts`).
 * - Evaluates bristle ridges, paint clumping, canvas-locked paper tooth, and
 *   loaded-to-dry paint fade, mixing overlaps with 7-band Kubelka-Munk pigment
 *   math while accumulating physical impasto height (`oilBrush.ts`).
 * - Shades the top paint surface with Sobel normals + Blinn-Phong lighting
 *   into a transparent RGBA canvas.
 *
 * Supports instant synchronous rendering (`finish()`), time-sliced background
 * rendering (`build()`), and live brushstroke-by-brushstroke animation (`play()`).
 */

import { computeLiftSeconds } from './geometry';
import {
  clearPaintBuffers,
  createPaintBuffers,
  DEFAULT_IMPASTO_LIGHT,
  EMPTY_RECT,
  rasterizePaintStamp,
  shadeImpastoRegion,
  unionRect,
  type ImpastoLightOptions,
  type PaintBuffers,
  type PixelRect,
} from './oilBrush';
import { buildOilStroke, type BuiltOilStroke } from './oilPlan';
import { PALETTE, PLAN_PAGE, type Colour, type Medium, type Plan } from './plan';
import { dropJob, motionAllowed, queueJob } from './queue';
import { ctx2d, makeCanvas, prepareSurface, type Surface } from './surface';

interface TimedOilStroke extends BuiltOilStroke {
  start: number;
  dur: number;
}

export interface OilPaintDrawingOptions {
  /** Deterministic seed for brush randomness. */
  seed: string;
  /** Output canvas width in pixels; height preserves the 1000:1400 aspect ratio. */
  width: number;
  /** Called whenever `frame()` updates (on completion or during live animation). */
  onChange: () => void;
  /** Optional target draw-in duration in seconds (excluding inter-stroke lifts). */
  drawSeconds?: number;
  /** Optional colour overrides (hex) for named palette keys. */
  recolour?: Partial<Record<Colour, string>>;
  /** Optional impasto surface lighting settings. */
  light?: Partial<ImpastoLightOptions>;
}

function resolveColour(colour: string, recolour: Partial<Record<Colour, string>>): string {
  if (colour in recolour) {
    const override = recolour[colour as Colour];
    if (override) return override;
  }
  if (colour in PALETTE) return PALETTE[colour as Colour];
  if (colour.startsWith('#')) return colour;
  return '#333333';
}

export class OilPaintDrawing {
  readonly width: number;
  readonly height: number;

  private readonly plan: Plan;
  private readonly seed: string;
  private readonly k: number;
  private surface: Surface | null = null;
  private readonly onChange: () => void;
  private readonly drawSecondsWanted: number | undefined;
  private readonly recolour: Partial<Record<Colour, string>>;
  private readonly light: ImpastoLightOptions;
  private readonly strokes: TimedOilStroke[] = [];
  private prepared = false;
  private totalSeconds = 0;
  private playWhenPrepared = false;

  private base: HTMLCanvasElement | null = null;
  private buffers: PaintBuffers | null = null;
  private dirtyRect: PixelRect = EMPTY_RECT;
  private committed = 0;

  private raf = 0;
  private current = 0;
  private animStampIndex = 0;
  private startTime = 0;
  private isDone = false;
  private animating = false;
  private disposed = false;

  constructor(plan: Plan, options: OilPaintDrawingOptions) {
    this.plan = plan;
    this.seed = options.seed;
    this.onChange = options.onChange;
    this.drawSecondsWanted = options.drawSeconds;
    this.recolour = options.recolour ?? {};
    this.light = { ...DEFAULT_IMPASTO_LIGHT, ...options.light };
    this.width = Math.round(options.width);
    this.height = Math.round((options.width * PLAN_PAGE.height) / PLAN_PAGE.width);
    this.k = this.width / PLAN_PAGE.width;
  }

  get done(): boolean {
    return this.isDone;
  }

  get isAnimating(): boolean {
    return this.animating;
  }

  get activeStrokeIndex(): number {
    return this.animating ? Math.min(this.current, Math.max(0, this.strokes.length - 1)) : -1;
  }

  get strokeCount(): number {
    return this.plan.strokes.length;
  }

  get seconds(): number {
    return this.totalSeconds;
  }

  private prepare(budgetMs: number): boolean {
    if (this.prepared) return true;
    const t0 = performance.now();
    this.surface ??= prepareSurface(this.width, this.height, budgetMs);
    if (!this.surface) return false;

    const k = this.k;
    const defaultMedium: Medium = this.plan.medium ?? 'pastel';
    while (this.strokes.length < this.plan.strokes.length) {
      if (performance.now() - t0 > budgetMs) return false;
      const i = this.strokes.length;
      const s = this.plan.strokes[i]!;
      const colour = resolveColour(s.colour, this.recolour);
      const built = buildOilStroke(s, colour, k, this.width, this.height, `${this.seed}:${i}`, defaultMedium);
      this.strokes.push({ ...built, start: 0, dur: 0 });
    }

    const strokes = this.strokes;
    const raw = strokes.map((st) => Math.pow(st.kinematicCost + 20 * k, 0.8));
    const sumRaw = raw.reduce((a, b) => a + b, 0) || 1;
    const totalInk = strokes.reduce((a, st) => a + st.len, 0) / Math.max(0.01, k);
    const drawSeconds = this.drawSecondsWanted ?? Math.min(9.5, Math.max(4.5, 4 + totalInk / 9000));
    const quick = this.drawSecondsWanted !== undefined;
    let t = 0;
    for (let i = 0; i < strokes.length; i++) {
      const st = strokes[i]!;
      st.start = t;
      st.dur = (raw[i]! / sumRaw) * drawSeconds;
      t += st.dur;
      if (i + 1 < strokes.length) {
        const a = st.endPt;
        const b = strokes[i + 1]!.startPt;
        const distPageUnits = a && b ? Math.hypot(b[0] - a[0], b[1] - a[1]) / Math.max(0.01, k) : 0;
        t += computeLiftSeconds(distPageUnits, quick);
      }
    }
    this.totalSeconds = t;
    this.base = makeCanvas(this.width, this.height);
    this.resetCanvas();
    this.prepared = true;
    return true;
  }

  private readonly prepareJob = (budgetMs: number): boolean => {
    if (this.disposed) return true;
    if (!this.prepare(budgetMs)) return false;
    if (this.playWhenPrepared) this.startPlaying();
    return true;
  };

  private resetCanvas(): void {
    this.buffers ??= createPaintBuffers(this.width, this.height);
    clearPaintBuffers(this.buffers);
    if (this.base) ctx2d(this.base).clearRect(0, 0, this.width, this.height);
    this.dirtyRect = EMPTY_RECT;
    this.committed = 0;
  }

  private commitStrokeToBuffers(i: number): void {
    const st = this.strokes[i]!;
    const buf = this.buffers!;
    const paper = this.surface!.paperHeight;
    for (const stamp of st.stamps) {
      const r = rasterizePaintStamp(buf, stamp, paper);
      if (r.w > 0 && r.h > 0) this.dirtyRect = unionRect(this.dirtyRect, r);
    }
    this.committed = i + 1;
  }

  private flushImpasto(rect: PixelRect): void {
    if (!this.base || !this.buffers || !this.surface || rect.w <= 0 || rect.h <= 0) return;
    shadeImpastoRegion(this.buffers, this.surface.paperHeight, ctx2d(this.base), rect, this.light);
  }

  private readonly buildJob = (budgetMs: number): boolean => {
    if (this.disposed || this.animating || this.playWhenPrepared) return true;
    const t0 = performance.now();
    if (!this.prepare(budgetMs)) return false;
    this.buffers ??= createPaintBuffers(this.width, this.height);
    while (this.committed < this.strokes.length) {
      this.commitStrokeToBuffers(this.committed);
      if (performance.now() - t0 > budgetMs) return false;
    }
    this.flushImpasto(this.dirtyRect);
    this.finishDrawing();
    return true;
  };

  private finishDrawing(): void {
    this.isDone = true;
    this.animating = false;
    this.current = this.strokes.length;
    this.animStampIndex = 0;
    this.dirtyRect = EMPTY_RECT;
    this.buffers = null;
    this.onChange();
  }

  /** Render in time-sliced background steps; `urgent` prioritizes ahead of other jobs. */
  build(urgent = false): void {
    if (this.isDone || this.animating || this.disposed) return;
    queueJob(this.buildJob, urgent);
  }

  /** Render the complete painting immediately. */
  finish(): void {
    cancelAnimationFrame(this.raf);
    this.playWhenPrepared = false;
    this.prepare(Infinity);
    this.animating = false;
    this.isDone = false;
    this.resetCanvas();
    while (this.committed < this.strokes.length) this.commitStrokeToBuffers(this.committed);
    this.flushImpasto(this.dirtyRect);
    this.finishDrawing();
  }

  /** Animate painting brushstroke by brushstroke (or render finished under reduced motion). */
  play(): void {
    if (this.disposed) return;
    if (!motionAllowed()) {
      if (!this.isDone) this.finish();
      return;
    }
    dropJob(this.buildJob);
    cancelAnimationFrame(this.raf);
    if (!this.prepared) {
      this.playWhenPrepared = true;
      queueJob(this.prepareJob, true);
      return;
    }
    this.startPlaying();
  }

  private startPlaying(): void {
    this.playWhenPrepared = false;
    this.resetCanvas();
    this.current = 0;
    this.animStampIndex = 0;
    this.isDone = false;
    this.startTime = 0;
    this.animating = true;
    this.raf = requestAnimationFrame(this.frameLoop);
  }

  private readonly frameLoop = (ts: number) => {
    if (!this.startTime) this.startTime = ts;
    this.advance((ts - this.startTime) / 1000);
    if (this.animating) this.raf = requestAnimationFrame(this.frameLoop);
  };

  private advance(now: number): void {
    const buf = this.buffers;
    const paper = this.surface?.paperHeight ?? null;
    if (!buf) return;

    let frameDirty: PixelRect = EMPTY_RECT;
    while (this.current < this.strokes.length) {
      const st = this.strokes[this.current]!;
      if (now < st.start) break;
      const local = st.dur > 0 ? Math.min(1, Math.max(0, (now - st.start) / st.dur)) : 1;
      const stamps = st.stamps;
      while (this.animStampIndex < stamps.length && (local >= 1 || stamps[this.animStampIndex]!.t <= local)) {
        const r = rasterizePaintStamp(buf, stamps[this.animStampIndex]!, paper);
        if (r.w > 0 && r.h > 0) frameDirty = unionRect(frameDirty, r);
        this.animStampIndex++;
      }
      if (local >= 1) {
        this.committed = this.current + 1;
        this.current++;
        this.animStampIndex = 0;
      } else {
        break;
      }
    }

    if (frameDirty.w > 0 && frameDirty.h > 0) {
      this.flushImpasto(frameDirty);
    }

    if (this.current >= this.strokes.length && !this.isDone) {
      this.finishDrawing();
    } else if (frameDirty.w > 0 && frameDirty.h > 0) {
      this.onChange();
    }
  }

  /** The lit transparent-background RGBA canvas, or null until ready. */
  frame(): HTMLCanvasElement | null {
    if (!this.isDone && !this.animating) return null;
    return this.base;
  }

  dispose(): void {
    this.disposed = true;
    this.animating = false;
    cancelAnimationFrame(this.raf);
    dropJob(this.buildJob);
    dropJob(this.prepareJob);
    this.buffers = null;
  }
}
