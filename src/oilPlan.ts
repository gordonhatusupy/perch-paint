/**
 * Converts a Perch drawing `Plan` stroke into an ordered sequence of
 * `painting9`-style directional oil-paint brush stamps (`PaintStamp[]`).
 *
 * - `fill`: multi-pass jittered brush grid inside the polygon; perimeter
 *   strokes align with the shape's contour tangent (like `painting9`'s
 *   structure tensor + 90 deg), blending smoothly into a continuous
 *   `orientationFlow` field inside, with subtle directional light-mood value
 *   modulation and impasto finishing accents.
 * - `outline` / `line`: overlapping curved brush strokes aligned to the path
 *   tangent with quadratic `bend` following local curvature.
 * - `hatch`: spaced expressive directional bristle strokes across the polygon.
 * - `scribble`: energetic overlapping curved oil dabs along scribble loops.
 * - `dot`: chunky, loaded multi-dab impasto oil touches.
 */

import {
  catmullRom,
  computePathKinematics,
  pathLength,
  pointInPolygon,
  polygonArea,
  resample,
  scanSegments,
  wobble,
  type Pt,
} from './geometry';
import {
  blendAxialAngle,
  hash22,
  orientationFlowAngle,
  strokeProfile,
  type PaintStamp,
} from './oilBrush';
import { parseHexRgb, varyPigmentLinear, type RGB } from './pigment';
import type { Medium, Stroke } from './plan';
import { hashString, mulberry32, type Rand } from './random';

/** Base brush width in 1000-wide plan units, tuned for oil-paint body & legibility. */
const BASE_WIDTH: Record<Medium, Record<Stroke['width'], number>> = {
  pastel: { thin: 9.5, medium: 17, thick: 28 },
  pencil: { thin: 5.5, medium: 10, thick: 16 },
  charcoal: { thin: 9, medium: 17, thick: 30 },
  ink: { thin: 4.5, medium: 8.5, thick: 14 },
};

interface BrushPreset {
  grainStrength: number;
  grainSoftness: number;
  streakLength: number;
  dryEdge: number;
  bristleDensity: number;
  hueVariation: number;
  opacityBase: number;
  reliefBase: number;
  satBoost: number;
}

/** Matched directly to Maxime Heckel's `painting9` "Oil painting" preset. */
const OIL_PRESET: BrushPreset = {
  grainStrength: 0.65,
  grainSoftness: 0.12,
  streakLength: 1.65,
  dryEdge: 0.3,
  bristleDensity: 18,
  hueVariation: 0.8,
  opacityBase: 0.8,
  reliefBase: 1.05,
  satBoost: 1.16,
};

/** Keep bristle tracks crisp (~1.8–2.2 px per ridge) regardless of brush pixel width. */
function bristlesForWidth(halfWid: number, densityFactor = 1): number {
  return Math.max(6, Math.min(20, halfWid * 1.05 * densityFactor));
}

function presetFor(medium: Medium, pressure: number): BrushPreset {
  const p = Math.max(0.08, Math.min(1, pressure));
  switch (medium) {
    case 'ink':
      return {
        ...OIL_PRESET,
        grainStrength: 0.22 + (1 - p) * 0.18,
        grainSoftness: 0.08,
        streakLength: 2.0,
        dryEdge: 0.75,
        bristleDensity: 20,
        hueVariation: 0.25,
        opacityBase: 0.88 + 0.1 * p,
        reliefBase: 0.45,
        satBoost: 1.08,
      };
    case 'pencil':
      return {
        ...OIL_PRESET,
        grainStrength: 0.82 - 0.25 * p,
        grainSoftness: 0.16,
        streakLength: 1.2,
        dryEdge: 0.28,
        bristleDensity: 40,
        hueVariation: 0.35,
        opacityBase: 0.68 + 0.24 * p,
        reliefBase: 0.55,
        satBoost: 1.06,
      };
    case 'charcoal':
      return {
        ...OIL_PRESET,
        grainStrength: 0.9 - 0.28 * p,
        grainSoftness: 0.16,
        streakLength: 1.1,
        dryEdge: 0.22,
        bristleDensity: 34,
        hueVariation: 0.42,
        opacityBase: 0.72 + 0.24 * p,
        reliefBase: 0.85,
        satBoost: 1.05,
      };
    case 'pastel':
    default:
      return {
        ...OIL_PRESET,
        // Higher pressure lays down creamier, less broken impasto paint while
        // keeping wet-on-wet pigment mixing alive at overlaps.
        grainStrength: 0.8 - 0.32 * p,
        opacityBase: 0.66 + 0.22 * p,
        reliefBase: 0.82 + 0.56 * p,
      };
  }
}

export interface BuiltOilStroke {
  stamps: PaintStamp[];
  /** Total stroke length in canvas px (drives natural animation timing). */
  len: number;
  /** Kinematic duration weight for realistic hand cadence. */
  kinematicCost: number;
  startPt: Pt | null;
  endPt: Pt | null;
}

/** Find nearest polygon edge distance and edge tangent angle at (px, py). */
function nearestBoundary(px: number, py: number, poly: Pt[]): { dist: number; angle: number } {
  let bestDistSq = Infinity;
  let bestAngle = 0;
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % n]!;
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const lenSq = ex * ex + ey * ey;
    if (lenSq < 1e-6) continue;
    let t = ((px - a[0]) * ex + (py - a[1]) * ey) / lenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const cx = a[0] + ex * t;
    const cy = a[1] + ey * t;
    const dx = px - cx;
    const dy = py - cy;
    const dSq = dx * dx + dy * dy;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestAngle = Math.atan2(ey, ex);
    }
  }
  return { dist: Math.sqrt(bestDistSq), angle: bestAngle };
}

/** Stamp a curved directional sequence of oil brushstrokes along a sampled path. */
function stampsAlongPath(
  pts: Pt[],
  brushWidth: number,
  baseRgb: RGB,
  preset: BrushPreset,
  rand: Rand,
  stamps: PaintStamp[],
  opts: {
    seedBase: number;
    spacingFactor?: number;
    lengthFactor?: number;
    roundness?: number;
    opacityScale?: number;
    reliefScale?: number;
    tStart?: number;
    tEnd?: number;
    closed?: boolean;
  },
): number {
  const n = pts.length;
  if (n < 2) return 0;

  const kin = computePathKinematics(pts, Math.max(0.25, brushWidth / 12));
  const totalLen = kin.len;
  if (totalLen < 0.5) return 0;

  const halfWidBase = Math.max(1.6, brushWidth * 0.5);
  const segLen = Math.max(brushWidth * (opts.lengthFactor ?? 2.2), 7);
  const spacing = Math.max(2.6, segLen * (opts.spacingFactor ?? 0.48));
  const steps = Math.max(1, Math.ceil(totalLen / spacing));
  const t0 = opts.tStart ?? 0;
  const t1 = opts.tEnd ?? 1;
  const roundBase = opts.roundness ?? 0.68;
  const opScale = opts.opacityScale ?? 1;
  const relScale = opts.reliefScale ?? 1;

  // Walk arc length evenly with slight organic jitter.
  let ptIdx = 0;
  const sampleAtArc = (targetArc: number): { pt: Pt; tangent: number; curv: number; speed: number } => {
    const s = Math.max(0, Math.min(totalLen, targetArc));
    while (ptIdx < n - 2 && kin.arc[ptIdx + 1]! < s) ptIdx++;
    while (ptIdx > 0 && kin.arc[ptIdx]! > s) ptIdx--;
    const a0 = kin.arc[ptIdx]!;
    const a1 = kin.arc[ptIdx + 1]!;
    const frac = a1 > a0 + 1e-5 ? (s - a0) / (a1 - a0) : 0;
    const p0 = pts[ptIdx]!;
    const p1 = pts[ptIdx + 1]!;
    const x = p0[0] + (p1[0] - p0[0]) * frac;
    const y = p0[1] + (p1[1] - p0[1]) * frac;

    // Look ahead/behind by ~half stamp length for smooth tangent & signed bend.
    const iPrev = Math.max(0, ptIdx - 2);
    const iNext = Math.min(n - 1, ptIdx + 3);
    const prev = pts[iPrev]!;
    const next = pts[iNext]!;
    const tx = next[0] - prev[0];
    const ty = next[1] - prev[1];
    const tangent = tx * tx + ty * ty > 1e-6 ? Math.atan2(ty, tx) : Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);

    // Signed cross product between incoming and outgoing chords gives curve bend direction.
    const dx1 = x - prev[0];
    const dy1 = y - prev[1];
    const dx2 = next[0] - x;
    const dy2 = next[1] - y;
    const l1 = Math.hypot(dx1, dy1) || 1;
    const l2 = Math.hypot(dx2, dy2) || 1;
    const cross = (dx1 * dy2 - dy1 * dx2) / (l1 * l2);

    return { pt: [x, y], tangent, curv: cross, speed: kin.curveSpeed[ptIdx]! };
  };

  for (let i = 0; i <= steps; i++) {
    const u = steps === 0 ? 0.5 : i / steps;
    const arc = Math.min(totalLen, Math.max(0, u * totalLen + (i > 0 && i < steps ? (rand() - 0.5) * spacing * 0.22 : 0)));
    const { pt, tangent, curv, speed } = sampleAtArc(arc);

    // Gentle touch-down & lift-off taper on open strokes.
    const endTaper = opts.closed
      ? 1
      : Math.min(1, 0.72 + 0.28 * Math.min(u / 0.12, 1)) * Math.min(1, 0.65 + 0.35 * Math.min((1 - u) / 0.16, 1));
    // Slow bends press slightly fuller.
    const bendSwell = 1 + (1 - speed) * 0.18;
    const prof = strokeProfile(opts.seedBase + i * 1.37, i * 0.83 + opts.seedBase * 0.31);

    const halfWid = Math.max(1.3, halfWidBase * endTaper * bendSwell * (0.86 + 0.26 * prof.size));
    const halfLen = Math.max(halfWid * 1.15, segLen * 0.56 * (0.85 + 0.3 * prof.length));

    // Quadratic bend follows local curve cleanly, capped for stability.
    const rawBend = Math.max(-0.34, Math.min(0.34, curv * 0.85));
    const bendMag = Math.min(0.34, Math.abs(rawBend) + 0.05);
    const signedBend = rawBend >= 0 ? bendMag : -bendMag;

    // Slight paint reload cycle along long curves + subtle per-stamp HSV shimmer.
    const reload = 0.86 + 0.14 * Math.cos(i * 0.9);
    const valueShift = (rand() - 0.5) * 0.055 + (1 - u) * 0.015;
    const [lr, lg, lb] = varyPigmentLinear(baseRgb, rand(), rand(), preset.hueVariation * 0.8, valueShift, preset.satBoost);
    const [vx, vy] = hash22(opts.seedBase + i * 3.17, i * 5.41 + 9.2);

    stamps.push({
      x: pt[0] + (rand() - 0.5) * halfWid * 0.18,
      y: pt[1] + (rand() - 0.5) * halfWid * 0.18,
      halfLen,
      halfWid,
      cosA: Math.cos(tangent),
      sinA: Math.sin(tangent),
      roundness: Math.max(0.28, Math.min(0.92, roundBase + (prof.roundness - 0.5) * 0.22)),
      bend: bendMag,
      signedBend,
      lr,
      lg,
      lb,
      opacity: Math.min(0.92, preset.opacityBase * opScale * reload),
      reliefScale: preset.reliefBase * relScale * (0.9 + 0.32 * rand()),
      grainStrength: preset.grainStrength * (0.92 + 0.22 * rand()),
      grainSoftness: preset.grainSoftness,
      streakLength: preset.streakLength,
      dryEdge: preset.dryEdge,
      bristleDensity: bristlesForWidth(halfWid),
      varX: vx,
      varY: vy,
      t: t0 + (t1 - t0) * u,
    });
  }
  return totalLen;
}

/**
 * Fill a closed polygon with 3 layered passes of `painting9`-style directional
 * oil brushstrokes (underpainting, contour-hugging + flow-field body, and
 * impasto finishing accents).
 */
function stampsForFill(
  raw: Pt[],
  brushWidth: number,
  baseRgb: RGB,
  preset: BrushPreset,
  rand: Rand,
  stroke: Stroke,
  canvasWidth: number,
  canvasHeight: number,
  k: number,
  seedNum: number,
): BuiltOilStroke {
  const step = Math.max(1.8, brushWidth * 0.3);
  const poly = catmullRom(raw, true, step);
  if (poly.length < 3) return { stamps: [], len: 0, kinematicCost: 0, startPt: raw[0] ?? null, endPt: raw[0] ?? null };

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let cx = 0;
  let cy = 0;
  for (const [x, y] of poly) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    cx += x;
    cy += y;
  }
  cx /= poly.length;
  cy /= poly.length;
  const area = Math.max(1, polygonArea(poly));
  const eqR = Math.sqrt(area / Math.PI);
  const aspect = canvasWidth / Math.max(1, canvasHeight);
  const flowSeed = (seedNum % 997) * 0.13;

  // Scale stroke size to fit the shape cleanly: sweeping directional oil strokes
  // in big shapes, crisp juicy dabs in small berries/eyes.
  const shapeCap = Math.max(4.8 * k, eqR * 0.62);
  const effW = Math.min(Math.max(brushWidth * 0.94, eqR * 0.26), Math.min(28 * k, shapeCap));
  const baseHalfWid = Math.max(2.6, effW * 0.5);
  const baseHalfLen = Math.max(baseHalfWid * 1.95, effW * 1.38);

  const forcedAngle = typeof stroke.hatchAngle === 'number' ? (stroke.hatchAngle * Math.PI) / 180 : null;
  const stamps: PaintStamp[] = [];

  // Directional light-mood shading (Saschka Unseld / Maxime's lit lemon):
  // subtly warmer/brighter facing Perch's top-left window, deeper on bottom-right.
  const lightMoodShift = (px: number, py: number): number => {
    const dx = (px - cx) / Math.max(eqR, 12);
    const dy = (py - cy) / Math.max(eqR, 12);
    const alongLight = -(dx * 0.707 + dy * 0.707); // +1 top-left, -1 bottom-right
    return Math.max(-0.085, Math.min(0.055, alongLight * 0.065));
  };

  const addGridPass = (
    passIndex: number,
    cellSpacing: number,
    sizeMult: number,
    lenMult: number,
    opacityMult: number,
    reliefMult: number,
    grainMult: number,
    contourAffinity: number,
    densityKeep: number,
    valueBias: number,
    tStart: number,
    tEnd: number,
  ) => {
    const passStamps: PaintStamp[] = [];
    const cols = Math.max(1, Math.ceil((maxX - minX) / cellSpacing));
    const rows = Math.max(1, Math.ceil((maxY - minY) / cellSpacing));
    const jitterOffX = (passIndex * 0.37) % 1;
    const jitterOffY = (passIndex * 0.61) % 1;

    for (let r = 0; r <= rows; r++) {
      for (let c = 0; c <= cols; c++) {
        if (densityKeep < 1 && rand() > densityKeep) continue;
        const [jx, jy] = hash22(c + seedNum * 0.017 + passIndex * 31.3, r + passIndex * 19.7);
        const px = minX + (c + ((jx + jitterOffX) % 1) - 0.15) * cellSpacing;
        const py = minY + (r + ((jy + jitterOffY) % 1) - 0.15) * cellSpacing;
        if (!pointInPolygon(px, py, poly)) continue;

        const { dist, angle: edgeAngle } = nearestBoundary(px, py, poly);
        // `painting9` orientation: contour-hugging near boundaries, smooth screen flow inside.
        const nx = px / Math.max(1, canvasWidth);
        const ny = py / Math.max(1, canvasHeight);
        let angle = orientationFlowAngle(nx, ny, aspect, 3.2, flowSeed);
        if (forcedAngle !== null) {
          angle = blendAxialAngle(angle, forcedAngle, 0.72);
        }
        const edgeBand = Math.max(effW * 1.75, 14 * k);
        const edgeWeight = Math.max(0, 1 - dist / edgeBand) * contourAffinity;
        angle = blendAxialAngle(angle, edgeAngle, edgeWeight);
        // Tighter angular coherence so neighbouring brushstrokes sweep together like `painting9`.
        angle += (rand() - 0.5) * 0.13;

        // `painting9` correlated strokeProfile (`broad`, `dab`, `streak`).
        const prof = strokeProfile(c + passIndex * 73.1 + (seedNum % 100), r + passIndex * 41.7);
        const variation = 0.52;
        const sSize = 1 + (prof.size - 1) * variation;
        const sLen = 1 + (prof.length - 1) * variation;
        const sThin = 1 + (prof.thinness - 1) * variation;
        // Flatter brush tips (0.45..0.78) give `painting9`'s unmistakable choppy oil edges.
        const roundness = Math.max(0.22, Math.min(0.84, 0.56 + variation * (prof.roundness - 0.42)));

        // Near edges, scale slightly smaller so the silhouette stays expressive & legible (adaptive detail).
        const detailScale = 0.76 + 0.24 * Math.min(1, dist / Math.max(8, effW * 1.1));
        const halfLen = Math.max(3.5, baseHalfLen * sizeMult * lenMult * sSize * sLen * detailScale);
        const halfWid = Math.max(2.0, (baseHalfWid * sizeMult * sSize * detailScale) / Math.max(0.78, sThin * 0.94));

        const bend = 0.12 + rand() * 0.18;
        const signedBend = rand() > 0.5 ? bend : -bend;
        const vShift = lightMoodShift(px, py) + valueBias + (rand() - 0.5) * 0.068;
        const [lr, lg, lb] = varyPigmentLinear(baseRgb, rand(), rand(), preset.hueVariation, vShift, preset.satBoost);
        const [vx, vy] = hash22(c * 2.3 + passIndex * 17.1, r * 3.7 + seedNum * 0.11);

        passStamps.push({
          x: px,
          y: py,
          halfLen,
          halfWid,
          cosA: Math.cos(angle),
          sinA: Math.sin(angle),
          roundness,
          bend,
          signedBend,
          lr,
          lg,
          lb,
          opacity: Math.min(0.93, preset.opacityBase * opacityMult),
          reliefScale: preset.reliefBase * reliefMult * (0.85 + 0.45 * rand()),
          grainStrength: preset.grainStrength * grainMult,
          grainSoftness: preset.grainSoftness,
          streakLength: preset.streakLength,
          dryEdge: preset.dryEdge,
          bristleDensity: bristlesForWidth(halfWid),
          varX: vx,
          varY: vy,
          t: 0,
        });
      }
    }

    // Also ensure very small polygons always get at least 2–3 lush interior dabs.
    if (passStamps.length === 0 && passIndex <= 1) {
      const a0 = forcedAngle ?? orientationFlowAngle(cx / Math.max(1, canvasWidth), cy / Math.max(1, canvasHeight), aspect, 3.2, flowSeed);
      for (let m = 0; m < 2; m++) {
        const ang = a0 + (m === 0 ? -0.2 : 0.25) + (rand() - 0.5) * 0.3;
        const [lr, lg, lb] = varyPigmentLinear(baseRgb, rand(), rand(), preset.hueVariation, valueBias + (rand() - 0.5) * 0.04, preset.satBoost);
        const [vx, vy] = hash22(cx * 0.13 + m * 11, cy * 0.17 + passIndex * 7);
        const fallbackHalfWid = Math.max(2.4, eqR * 0.8);
        passStamps.push({
          x: cx + (rand() - 0.5) * eqR * 0.3,
          y: cy + (rand() - 0.5) * eqR * 0.3,
          halfLen: Math.max(3, eqR * 1.15),
          halfWid: fallbackHalfWid,
          cosA: Math.cos(ang),
          sinA: Math.sin(ang),
          roundness: 0.72,
          bend: 0.12,
          signedBend: m === 0 ? 0.12 : -0.12,
          lr,
          lg,
          lb,
          opacity: Math.min(0.92, preset.opacityBase * opacityMult),
          reliefScale: preset.reliefBase * reliefMult,
          grainStrength: preset.grainStrength * grainMult,
          grainSoftness: preset.grainSoftness,
          streakLength: preset.streakLength,
          dryEdge: preset.dryEdge,
          bristleDensity: bristlesForWidth(fallbackHalfWid),
          varX: vx,
          varY: vy,
          t: 0,
        });
      }
    }

    // Assign monotonic animation times across this pass.
    const count = passStamps.length;
    for (let i = 0; i < count; i++) {
      passStamps[i]!.t = count <= 1 ? (tStart + tEnd) * 0.5 : tStart + ((tEnd - tStart) * i) / (count - 1);
      stamps.push(passStamps[i]!);
    }
  };

  // Pass 1: Broad cohesive underpainting (blocks in the shape with directional sweeps).
  addGridPass(0, Math.max(4.5, effW * 0.74), 1.18, 1.12, 0.92, 0.78, 0.84, 0.68, 1.0, -0.02, 0.0, 0.44);
  // Pass 2: Expressive contour-following directional oil strokes (the signature `painting9` look).
  addGridPass(1, Math.max(4.4, effW * 0.72), 0.98, 1.12, 0.9, 1.14, 1.0, 0.9, 0.92, 0.008, 0.44, 0.86);
  // Pass 3: Sparse directional impasto highlights catching top-surface bristle light.
  addGridPass(2, Math.max(6.0, effW * 0.98), 0.82, 1.06, 0.82, 1.38, 0.9, 0.78, 0.36, 0.032, 0.86, 1.0);

  // Also lay a gentle contour ring of strokes around medium/large fills for crisp painterly silhouettes.
  if (eqR > 12 * k) {
    const perimLen = pathLength(poly);
    const ringCount = Math.max(6, Math.min(44, Math.round(perimLen / Math.max(6, effW * 0.9))));
    for (let i = 0; i < ringCount; i++) {
      const idx = Math.floor((i / ringCount) * poly.length);
      const p0 = poly[idx]!;
      const pNext = poly[(idx + 2) % poly.length]!;
      // Pull slightly inward so stroke centers stay inside the shape while tips feather out.
      const toCx = cx - p0[0];
      const toCy = cy - p0[1];
      const dC = Math.hypot(toCx, toCy) || 1;
      const inset = Math.min(eqR * 0.25, baseHalfWid * 0.45);
      const px = p0[0] + (toCx / dC) * inset;
      const py = p0[1] + (toCy / dC) * inset;
      const angle = Math.atan2(pNext[1] - p0[1], pNext[0] - p0[0]) + (rand() - 0.5) * 0.16;
      const vShift = lightMoodShift(px, py) + (rand() - 0.5) * 0.04;
      const [lr, lg, lb] = varyPigmentLinear(baseRgb, rand(), rand(), preset.hueVariation * 0.85, vShift, preset.satBoost);
      const [vx, vy] = hash22(i * 4.3 + seedNum * 0.23, i * 1.9 + 13.7);
      const ringHalfLen = baseHalfLen * (0.78 + 0.32 * rand());
      const ringHalfWid = baseHalfWid * (0.64 + 0.22 * rand());
      stamps.push({
        x: px,
        y: py,
        halfLen: ringHalfLen,
        halfWid: ringHalfWid,
        cosA: Math.cos(angle),
        sinA: Math.sin(angle),
        roundness: 0.52 + rand() * 0.25,
        bend: 0.16,
        signedBend: rand() > 0.5 ? 0.16 : -0.16,
        lr,
        lg,
        lb,
        opacity: Math.min(0.92, preset.opacityBase * 0.86),
        reliefScale: preset.reliefBase * (1.0 + 0.35 * rand()),
        grainStrength: preset.grainStrength * 0.92,
        grainSoftness: preset.grainSoftness,
        streakLength: preset.streakLength * 1.1,
        dryEdge: preset.dryEdge,
        bristleDensity: bristlesForWidth(ringHalfWid),
        varX: vx,
        varY: vy,
        t: 0.35 + (i / ringCount) * 0.55,
      });
    }
    stamps.sort((a, b) => a.t - b.t);
  }

  const equivLen = Math.max(40 * k, Math.sqrt(area) * 4.5);
  return {
    stamps,
    len: equivLen,
    kinematicCost: equivLen * 1.15,
    startPt: stamps[0] ? [stamps[0].x, stamps[0].y] : [cx, cy],
    endPt: stamps.length > 0 ? [stamps[stamps.length - 1]!.x, stamps[stamps.length - 1]!.y] : [cx, cy],
  };
}

/** Build all oil-paint stamps for one plan stroke. */
export function buildOilStroke(
  stroke: Stroke,
  colourHex: string,
  k: number,
  canvasWidth: number,
  canvasHeight: number,
  seed: string,
  defaultMedium: Medium = 'pastel',
): BuiltOilStroke {
  const medium: Medium = stroke.medium ?? defaultMedium;
  const seedNum = hashString(seed);
  const rand = mulberry32(seedNum);
  const baseRgb = parseHexRgb(colourHex);
  const preset = presetFor(medium, stroke.pressure);
  const squash = 0.84 + 0.32 * stroke.pressure;
  const brushWidth = BASE_WIDTH[medium][stroke.width] * k * squash * (0.92 + 0.16 * rand());
  const raw: Pt[] = stroke.points.map(([x, y]) => [x * k, y * k]);
  const step = Math.max(1.2, brushWidth * 0.18);
  const handAmp = Math.max(brushWidth * 0.14, 2.2 * k);

  switch (stroke.kind) {
    case 'fill': {
      if (raw.length < 3) return { stamps: [], len: 0, kinematicCost: 0, startPt: raw[0] ?? null, endPt: raw[0] ?? null };
      return stampsForFill(raw, brushWidth, baseRgb, preset, rand, stroke, canvasWidth, canvasHeight, k, seedNum);
    }

    case 'outline':
    case 'line': {
      if (raw.length === 0) return { stamps: [], len: 0, kinematicCost: 0, startPt: null, endPt: null };
      const ptsIn = raw.length === 1 ? [raw[0]!, [raw[0]![0] + 1, raw[0]![1] + 1] as Pt] : raw;
      const closed = stroke.closed && stroke.kind === 'outline' && ptsIn.length > 2;
      const smooth = wobble(resample(catmullRom(ptsIn, closed, step), step), rand, handAmp, 42 * k + brushWidth * 2);
      const stamps: PaintStamp[] = [];
      const isDarkOutline = stroke.colour === 'charcoal' && stroke.kind === 'outline';
      const linePreset = isDarkOutline ? { ...preset, grainStrength: Math.min(1.0, preset.grainStrength * 1.18) } : preset;
      const len = stampsAlongPath(smooth, isDarkOutline ? brushWidth * 0.82 : brushWidth, baseRgb, linePreset, rand, stamps, {
        seedBase: (seedNum % 1000) * 0.37,
        spacingFactor: 0.48,
        lengthFactor: 2.25,
        roundness: 0.58,
        opacityScale: isDarkOutline ? 0.78 : 0.92,
        closed,
      });
      // Occasional subtle impasto highlight re-stroke on longer outlines.
      if (stroke.kind === 'outline' && smooth.length > 28 && rand() < 0.4) {
        const a = Math.floor(rand() * smooth.length * 0.45);
        const b = Math.min(smooth.length, a + Math.floor(smooth.length * (0.25 + rand() * 0.3)));
        stampsAlongPath(smooth.slice(a, b), brushWidth * 0.78, baseRgb, preset, rand, stamps, {
          seedBase: (seedNum % 1000) * 0.71 + 41,
          spacingFactor: 0.42,
          lengthFactor: 1.6,
          opacityScale: 0.74,
          reliefScale: 1.2,
          tStart: 0.72,
          tEnd: 1.0,
        });
        stamps.sort((p, q) => p.t - q.t);
      }
      return {
        stamps,
        len,
        kinematicCost: len * 1.15,
        startPt: smooth[0] ?? null,
        endPt: smooth[smooth.length - 1] ?? null,
      };
    }

    case 'hatch': {
      if (raw.length < 3) return { stamps: [], len: 0, kinematicCost: 0, startPt: raw[0] ?? null, endPt: raw[0] ?? null };
      const poly = catmullRom(raw, true, step * 2);
      const angle =
        typeof stroke.hatchAngle === 'number'
          ? (stroke.hatchAngle * Math.PI) / 180
          : (((25 + rand() * 40) * Math.PI) / 180) * (rand() < 0.5 ? 1 : -1);
      const gap = Math.max(brushWidth * 1.45, 5 * k);
      const { lines, back } = scanSegments(poly, angle, gap, rand, 0.42);
      const segs: Pt[][] = [];
      for (const ln of lines) {
        for (const sg of ln.segs) {
          const a = sg[0] - brushWidth * (-0.2 + rand() * 0.5);
          const b = sg[1] + brushWidth * (-0.2 + rand() * 0.5);
          if (b - a < brushWidth * 0.65) continue;
          const bow = (rand() - 0.5) * gap * 0.55;
          const mid = back((a + b) / 2, ln.y + bow);
          const pts = wobble(resample(catmullRom([back(a, ln.y), mid, back(b, ln.y)], false, step), step), rand, handAmp * 0.5, 32 * k);
          segs.push(pts);
        }
      }
      const stamps: PaintStamp[] = [];
      let totalLen = 0;
      const hatchPreset: BrushPreset = {
        ...preset,
        grainStrength: Math.min(1.0, preset.grainStrength * 1.15),
        streakLength: preset.streakLength * 1.25,
      };
      for (let si = 0; si < segs.length; si++) {
        const t0 = si / Math.max(1, segs.length);
        const t1 = (si + 1) / Math.max(1, segs.length);
        totalLen += stampsAlongPath(segs[si]!, brushWidth * 0.9, baseRgb, hatchPreset, rand, stamps, {
          seedBase: (seedNum % 500) + si * 11.3,
          spacingFactor: 0.52,
          lengthFactor: 2.35,
          roundness: 0.52,
          opacityScale: 0.84,
          tStart: t0,
          tEnd: t1,
        });
      }
      return {
        stamps,
        len: totalLen,
        kinematicCost: totalLen * 1.2,
        startPt: segs[0]?.[0] ?? raw[0] ?? null,
        endPt: segs.length > 0 ? segs[segs.length - 1]![segs[segs.length - 1]!.length - 1]! : raw[0] ?? null,
      };
    }

    case 'scribble': {
      let pts: Pt[];
      if (stroke.closed && raw.length >= 3) {
        const poly = raw;
        const area = polygonArea(poly);
        let cx = 0;
        let cy = 0;
        for (const [x, y] of poly) {
          cx += x / poly.length;
          cy += y / poly.length;
        }
        const total = Math.min(5200 * k, (area / Math.max(4, brushWidth * 1.35)) * 0.85);
        pts = [[cx + (rand() - 0.5) * 10 * k, cy + (rand() - 0.5) * 10 * k]];
        let heading = rand() * Math.PI * 2;
        let turn = 0.22 + rand() * 0.12;
        let travelled = 0;
        const stepLen = Math.max(2.2, step * 1.6);
        while (travelled < total && pts.length < 3600) {
          const [x, y] = pts[pts.length - 1]!;
          if (rand() < 0.03) turn = -turn;
          heading += turn + (rand() - 0.5) * 0.28;
          let nx = x + Math.cos(heading) * stepLen;
          let ny = y + Math.sin(heading) * stepLen;
          if (!pointInPolygon(nx, ny, poly)) {
            heading = Math.atan2(cy - y, cx - x) + (rand() - 0.5) * 1.2;
            nx = x + Math.cos(heading) * stepLen;
            ny = y + Math.sin(heading) * stepLen;
          }
          pts.push([nx, ny]);
          travelled += stepLen;
        }
      } else {
        const ptsIn = raw.length === 1 ? [raw[0]!, [raw[0]![0] + 20 * k, raw[0]![1]] as Pt] : raw;
        const base = resample(catmullRom(ptsIn, false, step), step);
        const r = brushWidth * (1.05 + rand() * 0.7);
        const L = pathLength(base);
        const loops = Math.max(2, L / Math.max(6, r * 1.4));
        const looped: Pt[] = base.map((p, i) => {
          const t = (i / Math.max(1, base.length - 1)) * loops * Math.PI * 2;
          const rr = r * (0.75 + 0.25 * Math.sin(i * 0.07));
          return [p[0] + Math.cos(t) * rr, p[1] + Math.sin(t) * rr];
        });
        pts = wobble(resample(looped, step), rand, handAmp * 0.5, 22 * k);
      }
      const stamps: PaintStamp[] = [];
      const len = stampsAlongPath(pts, brushWidth * 0.85, baseRgb, preset, rand, stamps, {
        seedBase: (seedNum % 700) * 0.53,
        spacingFactor: 0.42,
        lengthFactor: 1.5,
        roundness: 0.74,
        reliefScale: 1.15,
      });
      return {
        stamps,
        len,
        kinematicCost: len * 1.25,
        startPt: pts[0] ?? null,
        endPt: pts[pts.length - 1] ?? null,
      };
    }

    case 'dot': {
      const stamps: PaintStamp[] = [];
      for (let di = 0; di < raw.length; di++) {
        const [x, y] = raw[di]!;
        const r = Math.max(2.6, brushWidth * (0.62 + 0.38 * stroke.pressure) * (0.88 + rand() * 0.26));
        const dabs = r > 7 ? 3 : 2;
        const baseAng = rand() * Math.PI * 2;
        for (let m = 0; m < dabs; m++) {
          const ang = baseAng + (m - 0.5) * 0.65 + (rand() - 0.5) * 0.35;
          const offR = m === 0 ? 0 : r * (0.14 + 0.16 * rand());
          const offA = rand() * Math.PI * 2;
          const vShift = m === dabs - 1 ? 0.03 : -0.015;
          const [lr, lg, lb] = varyPigmentLinear(baseRgb, rand(), rand(), preset.hueVariation * 0.85, vShift + (rand() - 0.5) * 0.035, preset.satBoost);
          const [vx, vy] = hash22(di * 13.7 + m * 5.3 + (seedNum % 200), di * 7.1 + m * 17.9);
          const dabHalfLen = r * (1.16 + 0.24 * rand()) * (m === dabs - 1 ? 0.82 : 1);
          const dabHalfWid = r * (0.8 + 0.2 * rand()) * (m === dabs - 1 ? 0.82 : 1);
          stamps.push({
            x: x + Math.cos(offA) * offR,
            y: y + Math.sin(offA) * offR,
            halfLen: dabHalfLen,
            halfWid: dabHalfWid,
            cosA: Math.cos(ang),
            sinA: Math.sin(ang),
            roundness: 0.72 + rand() * 0.16,
            bend: 0.12 + rand() * 0.12,
            signedBend: rand() > 0.5 ? 0.12 : -0.12,
            lr,
            lg,
            lb,
            opacity: Math.min(0.94, preset.opacityBase * (m === 0 ? 0.92 : 0.84)),
            reliefScale: preset.reliefBase * (1.2 + 0.35 * (m / dabs)),
            grainStrength: preset.grainStrength * 0.85,
            grainSoftness: preset.grainSoftness,
            streakLength: preset.streakLength * 0.9,
            dryEdge: Math.max(0.4, preset.dryEdge),
            bristleDensity: bristlesForWidth(dabHalfWid, 1.1),
            varX: vx,
            varY: vy,
            t: (di + (m + 0.5) / dabs) / Math.max(1, raw.length),
          });
        }
      }
      const len = Math.max(16 * k, raw.length * brushWidth * 2.2);
      return {
        stamps,
        len,
        kinematicCost: len,
        startPt: raw[0] ?? null,
        endPt: raw[raw.length - 1] ?? null,
      };
    }
  }
}
