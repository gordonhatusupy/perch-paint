/**
 * Direct TypeScript port of Maxime Heckel's `painting9` procedural oil-paint
 * brush engine (`brushNoise`, `proceduralBrush`, `strokeProfile`, curved
 * rounded-rectangle stamp geometry, height-field accumulation, and
 * `lightPainting` Sobel + Blinn-Phong impasto surface lighting).
 */

import { linearToSrgbByte, mixPigmentsLinear } from './pigment';

function fract(x: number): number {
  return x - Math.floor(x);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function random2D(x: number, y: number): number {
  return fract(Math.sin(x * 12.9898 + y * 78.233) * 43758.5453123);
}

export function hash22(x: number, y: number): [number, number] {
  const a = fract(Math.sin(x * 127.1 + y * 311.7) * 18.5453);
  const b = fract(Math.sin(x * 269.5 + y * 183.3) * 18.5453);
  return [a, b];
}

/** Smooth 2D value noise matching `painting9`'s `brushNoise`. */
export function brushNoise(px: number, py: number): number {
  const cx = Math.floor(px);
  const cy = Math.floor(py);
  const fx = px - cx;
  const fy = py - cy;
  const bx = fx * fx * (3 - 2 * fx);
  const by = fy * fy * (3 - 2 * fy);
  const n00 = random2D(cx, cy);
  const n10 = random2D(cx + 1, cy);
  const n01 = random2D(cx, cy + 1);
  const n11 = random2D(cx + 1, cy + 1);
  const nx0 = n00 + (n10 - n00) * bx;
  const nx1 = n01 + (n11 - n01) * bx;
  return nx0 + (nx1 - nx0) * by;
}

/**
 * Correlated brush families (`broad`, `dab`, `streak`) from `painting9`:
 * avoids generating awkward needle-like shapes independently.
 */
export interface StrokeProfile {
  size: number;
  length: number;
  thinness: number;
  roundness: number;
}

export function strokeProfile(seedX: number, seedY: number): StrokeProfile {
  const choice = random2D(seedX + 17.3, seedY + 53.7);
  // broad = (1.15, 1.0, 0.85, 0.12), dab = (0.8, 0.6, 1.0, 0.95), streak = (0.9, 1.65, 1.6, 0.4)
  const tDab = smoothstep(0.38, 0.48, choice);
  const tStreak = smoothstep(0.68, 0.78, choice);

  let sx = 1.15 + (0.8 - 1.15) * tDab;
  let sy = 1.0 + (0.6 - 1.0) * tDab;
  let sz = 0.85 + (1.0 - 0.85) * tDab;
  let sw = 0.12 + (0.95 - 0.12) * tDab;

  sx = sx + (0.9 - sx) * tStreak;
  sy = sy + (1.65 - sy) * tStreak;
  sz = sz + (1.6 - sz) * tStreak;
  sw = sw + (0.4 - sw) * tStreak;

  const [dx, dy] = hash22(seedX + 91.7, seedY + 26.4);
  const dz = random2D(seedX + 7.1, seedY + 83.2);
  return {
    size: sx * (0.9 + 0.2 * dx),
    length: sy * (0.9 + 0.2 * dy),
    thinness: sz * (0.9 + 0.2 * dz),
    roundness: Math.max(0, Math.min(1, sw + (dx - 0.5) * 0.16)),
  };
}

/** Continuous screen-anchored painterly flow angle in radians. */
export function orientationFlowAngle(nx: number, ny: number, aspect: number, flowScale: number, seedOffset = 0): number {
  const n = brushNoise(nx * aspect * flowScale + 13.7 + seedOffset, ny * flowScale + 5.1 + seedOffset * 0.73);
  return (n - 0.5) * Math.PI;
}

/** Blend two axial orientations (theta == theta + PI) along the shortest turn. */
export function blendAxialAngle(fromAngle: number, toAngle: number, weight: number): number {
  const diff = toAngle - fromAngle;
  const axialDelta = 0.5 * Math.atan2(Math.sin(2 * diff), Math.cos(2 * diff));
  return fromAngle + axialDelta * weight;
}

/** One oriented, curved oil-paint brushstroke stamp ready to rasterize. */
export interface PaintStamp {
  /** Center position in canvas pixels. */
  x: number;
  y: number;
  /** Half-length along the stroke direction (px). */
  halfLen: number;
  /** Half-width perpendicular to the stroke direction (px). */
  halfWid: number;
  /** Orientation unit vector (cos(angle), sin(angle)). */
  cosA: number;
  sinA: number;
  /** 0 = crisp brush flat, 1 = rounded oval/ellipse. */
  roundness: number;
  /** Curvature magnitude in [0, 0.55]. */
  bend: number;
  /** Signed bend (+bend or -bend). */
  signedBend: number;
  /** Linear RGB pigment of this stroke. */
  lr: number;
  lg: number;
  lb: number;
  /** Paint deposit opacity in [0, 1]. */
  opacity: number;
  /** Impasto ridge height multiplier. */
  reliefScale: number;
  /** `proceduralBrush` parameters. */
  grainStrength: number;
  grainSoftness: number;
  streakLength: number;
  dryEdge: number;
  bristleDensity: number;
  /** Per-stamp variation pair for bristle & cloud offsets. */
  varX: number;
  varY: number;
  /** Normalized start/end time within the parent plan stroke (for live draw-in). */
  t: number;
}

export interface PixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const EMPTY_RECT: PixelRect = { x: 0, y: 0, w: 0, h: 0 };

export function unionRect(a: PixelRect, b: PixelRect): PixelRect {
  if (a.w <= 0 || a.h <= 0) return b;
  if (b.w <= 0 || b.h <= 0) return a;
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.w, b.x + b.w);
  const y1 = Math.max(a.y + a.h, b.y + b.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Persistent per-pixel oil paint surface state for one drawing canvas. */
export interface PaintBuffers {
  width: number;
  height: number;
  /** Accumulated linear pigment RGB (defined wherever transmittance < 1). */
  linR: Float32Array;
  linG: Float32Array;
  linB: Float32Array;
  /** Top-surface impasto height in [0, ~1.5]. */
  paintHeight: Float32Array;
  /** Remaining bare-paper visibility (1 = untouched paper, 0 = opaque paint). */
  transmittance: Float32Array;
}

export function createPaintBuffers(width: number, height: number): PaintBuffers {
  const n = width * height;
  const transmittance = new Float32Array(n);
  transmittance.fill(1);
  return {
    width,
    height,
    linR: new Float32Array(n),
    linG: new Float32Array(n),
    linB: new Float32Array(n),
    paintHeight: new Float32Array(n),
    transmittance,
  };
}

export function clearPaintBuffers(buf: PaintBuffers): void {
  buf.linR.fill(0);
  buf.linG.fill(0);
  buf.linB.fill(0);
  buf.paintHeight.fill(0);
  buf.transmittance.fill(1);
}

export function copyPaintBuffers(src: PaintBuffers, dst: PaintBuffers): void {
  dst.linR.set(src.linR);
  dst.linG.set(src.linG);
  dst.linB.set(src.linB);
  dst.paintHeight.set(src.paintHeight);
  dst.transmittance.set(src.transmittance);
}

const mixScratch = new Float32Array(3);

/** Compute conservative axis-aligned pixel bounding box of one oil stamp. */
export function stampBounds(s: PaintStamp, width: number, height: number): PixelRect {
  const rx = Math.abs(s.cosA) * s.halfLen + Math.abs(s.sinA) * s.halfWid + 1;
  const ry = Math.abs(s.sinA) * s.halfLen + Math.abs(s.cosA) * s.halfWid + 1;
  const x0 = Math.max(0, Math.floor(s.x - rx));
  const y0 = Math.max(0, Math.floor(s.y - ry));
  const x1 = Math.min(width, Math.ceil(s.x + rx));
  const y1 = Math.min(height, Math.ceil(s.y + ry));
  if (x1 <= x0 || y1 <= y0) return EMPTY_RECT;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Rasterize one `painting9` procedural oil brush stamp into `buf`.
 * Returns the pixel rect modified (for incremental impasto lighting).
 */
export function rasterizePaintStamp(buf: PaintBuffers, s: PaintStamp, paperHeight: Float32Array | null): PixelRect {
  const { width, height, linR, linG, linB, paintHeight, transmittance } = buf;
  const bounds = stampBounds(s, width, height);
  if (bounds.w <= 0 || bounds.h <= 0) return EMPTY_RECT;

  const invHalfLen = 1 / Math.max(0.5, s.halfLen);
  const invHalfWid = 1 / Math.max(0.5, s.halfWid);
  const invOneMinusBend = 1 / Math.max(0.25, 1 - s.bend);
  const radius = s.roundness;
  const oneMinusRadius = 1 - radius;
  const radiusSq = radius * radius;
  const ridgeFreqX = 2.5 / Math.max(0.1, s.streakLength);
  const ridgeFreqY = s.bristleDensity;
  const var97X = s.varX * 97;
  const var97Y = s.varY * 97;
  const var43X = s.varX * 43;
  const var43Y = s.varY * 43;
  const landingEnd = 0.06 + s.varX * 0.08;
  const grainSoft = Math.max(0.01, s.grainSoftness);
  const grainStr = s.grainStrength;
  const dryEdge = s.dryEdge;
  const opacity = s.opacity;
  const reliefScale = s.reliefScale;
  const { x: cx, y: cy, cosA, sinA, signedBend, lr, lg, lb } = s;

  const x0 = bounds.x;
  const y0 = bounds.y;
  const x1 = x0 + bounds.w;
  const y1 = y0 + bounds.h;

  for (let py = y0; py < y1; py++) {
    const dy = py + 0.5 - cy;
    const rowOff = py * width;
    for (let px = x0; px < x1; px++) {
      const dx = px + 0.5 - cx;
      // Rotate into stroke-local coordinates: localX along stroke, localY across.
      const localX = (cosA * dx + sinA * dy) * invHalfLen;
      if (localX <= -1 || localX >= 1) continue;
      let localY = (-sinA * dx + cosA * dy) * invHalfWid;
      if (localY <= -1 || localY >= 1) continue;

      // Quadratic centerline warp (exact `painting9` formula).
      localY = (localY - signedBend * (1 - localX * localX)) * invOneMinusBend;

      // Rounded-rectangle cross-section in normalized brush space.
      const absX = localX < 0 ? -localX : localX;
      const absY = localY < 0 ? -localY : localY;
      const capX = absX > oneMinusRadius ? absX - oneMinusRadius : 0;
      const radRem = radiusSq - capX * capX;
      const crossSection = oneMinusRadius + (radRem > 0 ? Math.sqrt(radRem) : 0);
      if (crossSection <= 0.0001 || absY >= crossSection) continue;

      // Bend the brush UV space into the rounded cross-section.
      const bu = localX * 0.5 + 0.5;
      const bv = (localY / crossSection) * 0.5 + 0.5;
      const shapeMask = 1 - smoothstep(crossSection - 0.025, crossSection, absY);

      // `proceduralBrush`: directional bristle ridges + paint cloud + canvas-locked paper tooth.
      const ridges = brushNoise(bu * ridgeFreqX + var97X, bv * ridgeFreqY + var97Y);
      const cloud = brushNoise(bu * 3.0 + var43X, bv * 5.0 + var43Y);
      const idx = rowOff + px;
      const tooth = paperHeight ? paperHeight[idx]! : brushNoise(px * 0.65, py * 0.65);

      const grain = ridges * 0.55 + tooth * 0.25 + cloud * 0.2;
      const threshold = grainStr * (1 - grain) - 0.25;

      // Loaded start -> feathered dry tail; fuller center -> drier edges.
      const load = 0.85 + (0.25 - 0.85) * smoothstep(0.15, 1.0, bu);
      const edgeDist = bv * 2 - 1;
      const edge = 1 + (dryEdge - 1) * smoothstep(0.55, 1.0, edgeDist < 0 ? -edgeDist : edgeDist);
      const landing = smoothstep(0, landingEnd, bu);
      const coverage = shapeMask * landing * smoothstep(threshold - grainSoft, threshold + grainSoft, load * edge);

      if (coverage <= 0.01) continue;
      const amount = coverage * opacity;
      if (amount <= 0.004) continue;

      const prevT = transmittance[idx]!;
      const nextT = prevT * (1 - amount);
      const nextAlpha = 1 - nextT;
      if (prevT >= 0.999) {
        linR[idx] = lr;
        linG[idx] = lg;
        linB[idx] = lb;
      } else {
        const mixWeight = amount / nextAlpha;
        mixPigmentsLinear(linR[idx]!, linG[idx]!, linB[idx]!, lr, lg, lb, mixWeight, mixScratch);
        linR[idx] = mixScratch[0]!;
        linG[idx] = mixScratch[1]!;
        linB[idx] = mixScratch[2]!;
      }
      transmittance[idx] = nextT;

      // Same bristle ridges drive impasto relief height.
      const brushH = load * (0.25 + 0.75 * ridges) * (0.8 + 0.2 * tooth) * reliefScale;
      paintHeight[idx] = paintHeight[idx]! + (brushH - paintHeight[idx]!) * amount;
    }
  }
  return bounds;
}

export interface ImpastoLightOptions {
  /** Paint relief height scale (`brushRelief` in painting9; ~0.18–0.32 for rich oil ridges). */
  relief: number;
  /** Subtle underlying paper tooth contribution on painted pixels. */
  paperTexture: number;
  /** Light position in normalized canvas space; top-left matches Perch's window light. */
  lightX: number;
  lightY: number;
  lightZ: number;
}

export const DEFAULT_IMPASTO_LIGHT: ImpastoLightOptions = {
  relief: 0.44,
  paperTexture: 0.12,
  lightX: -1.15,
  lightY: -1.15,
  lightZ: 0.78,
};

/**
 * `lightPainting` pass from `painting9`: computes 3x3 Sobel surface normals
 * from `paintHeight * relief + paperHeight * paperAmount` (damped where paint
 * is thick), applies linear-space Blinn-Phong lighting (diffuse + restrained
 * satin specular highlight), and writes premultiplied-ready RGBA pixels into
 * `targetCtx` over `dirtyRect` (expanded by 1px for Sobel neighbors).
 */
export function shadeImpastoRegion(
  buf: PaintBuffers,
  paperHeight: Float32Array | null,
  targetCtx: CanvasRenderingContext2D,
  dirtyRect: PixelRect,
  opts: ImpastoLightOptions = DEFAULT_IMPASTO_LIGHT,
): void {
  const { width, height, linR, linG, linB, paintHeight, transmittance } = buf;
  if (dirtyRect.w <= 0 || dirtyRect.h <= 0) return;

  // Expand by 1px so Sobel normals at the stamp edge update cleanly.
  const x0 = Math.max(0, dirtyRect.x - 1);
  const y0 = Math.max(0, dirtyRect.y - 1);
  const x1 = Math.min(width, dirtyRect.x + dirtyRect.w + 1);
  const y1 = Math.min(height, dirtyRect.y + dirtyRect.h + 1);
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw <= 0 || rh <= 0) return;

  const img = targetCtx.createImageData(rw, rh);
  const out = img.data;
  const { relief, paperTexture, lightX, lightY, lightZ } = opts;
  const aspect = width / Math.max(1, height);
  const lightPosX = ((lightX + 1) * 0.5) * aspect;
  const lightPosY = (lightY + 1) * 0.5;
  const maxX = width - 1;
  const maxY = height - 1;

  for (let y = y0; y < y1; y++) {
    const ym1 = y > 0 ? y - 1 : 0;
    const yp1 = y < maxY ? y + 1 : maxY;
    const rowM1 = ym1 * width;
    const row0 = y * width;
    const rowP1 = yp1 * width;
    const nyPos = (y + 0.5) / height;

    for (let x = x0; x < x1; x++) {
      const idx = row0 + x;
      const t = transmittance[idx]!;
      const outIdx = ((y - y0) * rw + (x - x0)) * 4;
      if (t >= 0.996) {
        out[outIdx] = 0;
        out[outIdx + 1] = 0;
        out[outIdx + 2] = 0;
        out[outIdx + 3] = 0;
        continue;
      }

      const alpha = 1 - t;
      const phCenter = paintHeight[idx]!;
      const damp = 1 + (0.25 - 1) * Math.min(1, phCenter);
      const paperAmt = paperTexture * damp;

      const xm1 = x > 0 ? x - 1 : 0;
      const xp1 = x < maxX ? x + 1 : maxX;

      // 3x3 Sobel gradient on combined paint + paper relief height.
      const h00 = paintHeight[rowM1 + xm1]! * relief + (paperHeight ? paperHeight[rowM1 + xm1]! * paperAmt : 0);
      const h10 = paintHeight[rowM1 + x]! * relief + (paperHeight ? paperHeight[rowM1 + x]! * paperAmt : 0);
      const h20 = paintHeight[rowM1 + xp1]! * relief + (paperHeight ? paperHeight[rowM1 + xp1]! * paperAmt : 0);
      const h01 = paintHeight[row0 + xm1]! * relief + (paperHeight ? paperHeight[row0 + xm1]! * paperAmt : 0);
      const h21 = paintHeight[row0 + xp1]! * relief + (paperHeight ? paperHeight[row0 + xp1]! * paperAmt : 0);
      const h02 = paintHeight[rowP1 + xm1]! * relief + (paperHeight ? paperHeight[rowP1 + xm1]! * paperAmt : 0);
      const h12 = paintHeight[rowP1 + x]! * relief + (paperHeight ? paperHeight[rowP1 + x]! * paperAmt : 0);
      const h22 = paintHeight[rowP1 + xp1]! * relief + (paperHeight ? paperHeight[rowP1 + xp1]! * paperAmt : 0);

      const dx = -h00 + h20 - 2 * h01 + 2 * h21 - h02 + h22;
      const dy = -h00 - 2 * h10 - h20 + h02 + 2 * h12 + h22;

      const invN = 1 / Math.sqrt(dx * dx + dy * dy + 1);
      const nx = -dx * invN;
      const ny = -dy * invN;
      const nz = invN;

      // Light direction from pixel toward Perch's top-left window.
      const ldx = lightPosX - ((x + 0.5) / width) * aspect;
      const ldy = lightPosY - nyPos;
      const ldz = lightZ;
      const invL = 1 / Math.sqrt(ldx * ldx + ldy * ldy + ldz * ldz);
      const lx = ldx * invL;
      const ly = ldy * invL;
      const lz = ldz * invL;

      const ndotl = Math.max(0, nx * lx + ny * ly + nz * lz);
      // Normalized so flat surfaces stay true to Perch's daylight palette (~1.0),
      // while ridges facing the window brighten and opposite troughs carve rich impasto shadow.
      const diffuse = 0.48 + ndotl * 0.82;

      // Half-vector with view = (0, 0, 1).
      const hx = lx;
      const hy = ly;
      const hz = lz + 1;
      const invH = 1 / Math.sqrt(hx * hx + hy * hy + hz * hz);
      const ndoth = Math.max(0, (nx * hx + ny * hy + nz * hz) * invH);
      // Satin oil-paint catchlight, muted on thin dry edges so bare paper stays matte.
      const bodyMask = smoothstep(0.2, 0.68, alpha);
      const specular = Math.pow(ndoth, 22) * 0.13 * bodyMask;

      const r = linR[idx]! * diffuse + specular;
      const g = linG[idx]! * diffuse + specular;
      const b = linB[idx]! * diffuse + specular;

      out[outIdx] = linearToSrgbByte(r);
      out[outIdx + 1] = linearToSrgbByte(g);
      out[outIdx + 2] = linearToSrgbByte(b);
      out[outIdx + 3] = Math.round(alpha * 255);
    }
  }
  targetCtx.putImageData(img, x0, y0);
}
