/**
 * Paper surface for one drawing size: a normalized [0, 1] tooth height map.
 * Works standalone out of the box using deterministic procedural paper grain,
 * and optionally blends in high-pass texture from a real paper scan via
 * `configurePaperSurface(scan)`.
 */

import { mulberry32 } from './random';

const CACHE_SIZE = 6;

export interface Surface {
  /** Normalized paper tooth height in [0, 1], canvas-locked (w * h). */
  paperHeight: Float32Array;
}

let paperScan: CanvasImageSource | null = null;
const cache = new Map<string, Surface>();

export function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export function ctx2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('2D canvas unavailable');
  return ctx;
}

/** Optionally provide a scanned paper texture to mix into the procedural paper tooth. */
export function configurePaperSurface(scan: CanvasImageSource | null): void {
  paperScan = scan;
  cache.clear();
  building.clear();
}

export function paperSurfaceReady(): boolean {
  return true;
}

function boxBlur(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let acc = 0;
    for (let x = -r; x <= r; x++) acc += src[y * w + Math.min(w - 1, Math.max(0, x))]!;
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = acc / (2 * r + 1);
      const add = src[y * w + Math.min(w - 1, x + r + 1)]!;
      const sub = src[y * w + Math.max(0, x - r)]!;
      acc += add - sub;
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x]!;
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc / (2 * r + 1);
      const add = tmp[Math.min(h - 1, y + r + 1) * w + x]!;
      const sub = tmp[Math.max(0, y - r) * w + x]!;
      acc += add - sub;
    }
  }
  return out;
}

function normalise(a: Float32Array): Float32Array {
  let mean = 0;
  for (const v of a) mean += v;
  mean /= a.length;
  let sd = 0;
  for (const v of a) sd += (v - mean) ** 2;
  sd = Math.sqrt(sd / a.length) || 1;
  for (let i = 0; i < a.length; i++) a[i] = (a[i]! - mean) / sd;
  return a;
}

function* buildSurface(w: number, h: number): Generator<void, Surface> {
  const n = w * h;
  let hp: Float32Array | null = null;

  if (paperScan && typeof document !== 'undefined') {
    const paper = makeCanvas(w, h);
    const pctx = ctx2d(paper);
    pctx.drawImage(paperScan, 0, 0, w, h);
    const lum = new Float32Array(n);
    const data = pctx.getImageData(0, 0, w, h).data;
    for (let i = 0; i < n; i++) lum[i] = 0.3 * data[i * 4]! + 0.59 * data[i * 4 + 1]! + 0.11 * data[i * 4 + 2]!;
    const blur = boxBlur(lum, w, h, 5);
    hp = new Float32Array(n);
    for (let i = 0; i < n; i++) hp[i] = lum[i]! - blur[i]!;
    normalise(hp);
    yield;
  }

  // Procedural tooth: fine speckle + laid paper fibre bumps.
  const rand = mulberry32(1234567);
  const white = new Float32Array(n);
  for (let i = 0; i < n; i++) white[i] = rand();
  const fine = normalise(boxBlur(white, w, h, 1));
  yield;
  const white2 = new Float32Array(n);
  for (let i = 0; i < n; i++) white2[i] = rand();
  const mid = normalise(boxBlur(boxBlur(white2, w, h, 2), w, h, 2));
  yield;

  const paperHeight = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const z = hp
      ? 0.55 * fine[i]! + 0.45 * mid[i]! + 0.4 * hp[i]!
      : 0.62 * fine[i]! + 0.58 * mid[i]!;
    const u = 0.5 + z * 0.21;
    paperHeight[i] = u < 0 ? 0 : u > 1 ? 1 : u;
  }
  return { paperHeight };
}

const building = new Map<string, Generator<void, Surface>>();

/**
 * Work on the paper surface for a w x h canvas until ready or `budgetMs` runs out.
 */
export function prepareSurface(w: number, h: number, budgetMs: number): Surface | null {
  const key = `${w}x${h}`;
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }
  let job = building.get(key);
  if (!job) {
    job = buildSurface(w, h);
    building.set(key, job);
  }
  const t0 = performance.now();
  for (;;) {
    const step = job.next();
    if (step.done) {
      building.delete(key);
      cache.set(key, step.value);
      while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value as string);
      return step.value;
    }
    if (performance.now() - t0 > budgetMs) return null;
  }
}

/** Build or fetch the paper surface for a w x h canvas synchronously. */
export function getSurface(w: number, h: number): Surface {
  return prepareSurface(w, h, Infinity)!;
}
