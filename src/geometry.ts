/** Path geometry for the crayon renderer: splines, resampling, polygons and hand wobble. */

import { noise1D, type Rand } from './random';

export type Pt = [number, number];

export function catmullRom(pts: Pt[], closed: boolean, step: number): Pt[] {
  if (pts.length < 2) return pts.map((p) => [p[0], p[1]]);
  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  const P = closed ? [last, ...pts, first, pts[1]!] : [first, ...pts, last];
  const out: Pt[] = [];
  const segs = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < segs; i++) {
    const p0 = P[i]!;
    const p1 = P[i + 1]!;
    const p2 = P[i + 2]!;
    const p3 = P[i + 3]!;
    const len = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const n = Math.max(1, Math.ceil(len / step));
    for (let k = 0; k < n; k++) {
      const t = k / n;
      const t2 = t * t;
      const t3 = t2 * t;
      out.push([
        0.5 * (2 * p1[0] + (-p0[0] + p2[0]) * t + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3),
        0.5 * (2 * p1[1] + (-p0[1] + p2[1]) * t + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3),
      ]);
    }
  }
  const end = closed ? out[0]! : last;
  out.push([end[0], end[1]]);
  return out;
}

export function resample(pts: Pt[], step: number): Pt[] {
  if (pts.length < 2) return pts.map((p) => [p[0], p[1]]);
  const out: Pt[] = [[pts[0]![0], pts[0]![1]]];
  let carry = 0;
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1]!;
    const [bx, by] = pts[i]!;
    const len = Math.hypot(bx - ax, by - ay);
    let d = step - carry;
    while (d <= len) {
      const t = d / len;
      out.push([ax + (bx - ax) * t, ay + (by - ay) * t]);
      d += step;
    }
    carry = len - (d - step);
  }
  const last = pts[pts.length - 1]!;
  const tail = out[out.length - 1]!;
  if (Math.hypot(last[0] - tail[0], last[1] - tail[1]) > step * 0.3) out.push([last[0], last[1]]);
  return out;
}

export function pathLength(pts: Pt[]): number {
  let L = 0;
  for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
  return L;
}

/** Unit normals [nx0, ny0, nx1, ny1, ...] rotated +90 deg from path tangent, safe at hairpins. */
export function computeNormals(pts: Pt[]): Float32Array {
  const L = pts.length;
  const out = new Float32Array(L * 2);
  if (L === 0) return out;
  if (L === 1) {
    out[1] = 1;
    return out;
  }
  const segNx = new Float32Array(L - 1);
  const segNy = new Float32Array(L - 1);
  let lastNx = 0;
  let lastNy = 1;
  for (let i = 0; i < L - 1; i++) {
    const dx = pts[i + 1]![0] - pts[i]![0];
    const dy = pts[i + 1]![1] - pts[i]![1];
    const d = Math.hypot(dx, dy);
    if (d > 1e-5) {
      lastNx = -dy / d;
      lastNy = dx / d;
    }
    segNx[i] = lastNx;
    segNy[i] = lastNy;
  }
  out[0] = segNx[0]!;
  out[1] = segNy[0]!;
  for (let i = 1; i < L - 1; i++) {
    const ax = segNx[i - 1]! + segNx[i]!;
    const ay = segNy[i - 1]! + segNy[i]!;
    const d = Math.hypot(ax, ay);
    if (d > 0.25) {
      out[i * 2] = ax / d;
      out[i * 2 + 1] = ay / d;
    } else {
      out[i * 2] = segNx[i]!;
      out[i * 2 + 1] = segNy[i]!;
    }
  }
  out[(L - 1) * 2] = segNx[L - 2]!;
  out[(L - 1) * 2 + 1] = segNy[L - 2]!;
  return out;
}

export interface PathKinematics {
  /** Cumulative arc length at each sample (canvas px). */
  arc: Float32Array;
  /** Total arc length (canvas px). */
  len: number;
  /** Smoothed local curvature at each sample (rad / px). */
  curvature: Float32Array;
  /** Curvature-only relative tangential speed in (0, 1] (two-thirds power law). */
  curveSpeed: Float32Array;
  /** Full relative tangential speed in (0, 1] including touch-down dwell and lift-off settle. */
  speed: Float32Array;
  /** Normalized monotonic arrival time in [0, 1] at each sample. */
  times: Float32Array;
  /** Unnormalized kinematic time cost (arc length weighted by 1 / speed). */
  cost: number;
}

function smoothstep01(x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return x * x * (3 - 2 * x);
}

/**
 * Human wrist kinematics along a path using the two-thirds power law:
 * tangential speed scales as (1 + c * kappa * R_ref)^(-1/3), slowing smoothly
 * into bends/corners, gliding across straightaways, with subtle touch-down
 * dwell and lift-off settle at stroke ends.
 */
export function computePathKinematics(pts: Pt[], scale = 1): PathKinematics {
  const L = pts.length;
  const arc = new Float32Array(L);
  const curvature = new Float32Array(L);
  const curveSpeed = new Float32Array(L);
  const speed = new Float32Array(L);
  const times = new Float32Array(L);
  if (L === 0) return { arc, len: 0, curvature, curveSpeed, speed, times, cost: 0 };
  if (L === 1) {
    curveSpeed[0] = 1;
    speed[0] = 1;
    return { arc, len: 0, curvature, curveSpeed, speed, times, cost: 0 };
  }

  for (let i = 1; i < L; i++) {
    arc[i] = arc[i - 1]! + Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
  }
  const len = arc[L - 1]!;
  if (len < 1e-6) {
    for (let i = 0; i < L; i++) {
      curveSpeed[i] = 1;
      speed[i] = 1;
      times[i] = i / (L - 1);
    }
    return { arc, len: 0, curvature, curveSpeed, speed, times, cost: 0 };
  }

  // Estimate local curvature over a small scale-aware window so hand wobble
  // does not dominate real geometric bends.
  const safeScale = Math.max(scale, 0.05);
  const avgStep = len / (L - 1);
  const maxH = Math.max(1, Math.min(3, Math.floor((L - 1) / 2)));
  const h = Math.max(1, Math.min(maxH, Math.round((4 * safeScale) / Math.max(avgStep, 0.5))));
  const rawK = new Float32Array(L);
  if (L >= 3) {
    for (let i = 1; i < L - 1; i++) {
      const a = pts[Math.max(0, i - h)]!;
      const p = pts[i]!;
      const b = pts[Math.min(L - 1, i + h)]!;
      const v1x = p[0] - a[0];
      const v1y = p[1] - a[1];
      const v2x = b[0] - p[0];
      const v2y = b[1] - p[1];
      const d1 = Math.hypot(v1x, v1y);
      const d2 = Math.hypot(v2x, v2y);
      if (d1 > 1e-4 && d2 > 1e-4) {
        const cosA = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (d1 * d2)));
        rawK[i] = Math.acos(cosA) / (0.5 * (d1 + d2));
      }
    }
    rawK[0] = rawK[1]!;
    rawK[L - 1] = rawK[L - 2]!;
  }

  // Smooth curvature lightly so wrist deceleration anticipates bends smoothly.
  const smoothPasses = L >= 7 ? 2 : L >= 4 ? 1 : 0;
  curvature.set(rawK);
  if (smoothPasses > 0) {
    const scratch = new Float32Array(L);
    for (let pass = 0; pass < smoothPasses; pass++) {
      scratch[0] = 0.75 * curvature[0]! + 0.25 * curvature[1]!;
      for (let i = 1; i < L - 1; i++) {
        scratch[i] = 0.25 * curvature[i - 1]! + 0.5 * curvature[i]! + 0.25 * curvature[i + 1]!;
      }
      scratch[L - 1] = 0.25 * curvature[L - 2]! + 0.75 * curvature[L - 1]!;
      curvature.set(scratch);
    }
  }

  const refRadius = 24 * safeScale;
  const curveGain = 4.5;
  const attackDist = Math.min(len * 0.16, 36 * safeScale);
  const releaseDist = Math.min(len * 0.16, 32 * safeScale);

  for (let i = 0; i < L; i++) {
    const vc = Math.max(0.24, Math.min(1, 1 / Math.cbrt(1 + curveGain * curvature[i]! * refRadius)));
    curveSpeed[i] = vc;
    const s = arc[i]!;
    const startEase = attackDist > 1e-4 ? smoothstep01(s / attackDist) : 1;
    const endEase = releaseDist > 1e-4 ? smoothstep01((len - s) / releaseDist) : 1;
    const endFactor = (0.34 + 0.66 * startEase) * (0.44 + 0.56 * endEase);
    speed[i] = Math.max(0.18, vc * endFactor);
  }

  const cum = new Float32Array(L);
  for (let i = 1; i < L; i++) {
    const ds = arc[i]! - arc[i - 1]!;
    const vAvg = 0.5 * (speed[i - 1]! + speed[i]!);
    cum[i] = cum[i - 1]! + ds / vAvg;
  }
  const cost = cum[L - 1]!;
  times[0] = 0;
  for (let i = 1; i < L - 1; i++) {
    times[i] = cost > 0 ? cum[i]! / cost : i / (L - 1);
  }
  times[L - 1] = 1;

  return { arc, len, curvature, curveSpeed, speed, times, cost };
}

/** Largest sample index whose normalized arrival time is <= u (monotonic O(log n)). */
export function sampleIndexAtTime(times: Float32Array, u: number): number {
  const n = times.length;
  if (n <= 1 || u <= 0) return 0;
  if (u >= 1) return n - 1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[mid]! <= u) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Inter-stroke air-travel lift duration in seconds, scaling sublinearly with
 * travel distance in page units (shorter pause nearby, longer across the page).
 */
export function computeLiftSeconds(distancePageUnits: number, quick = false): number {
  const d = Math.max(0, distancePageUnits);
  const norm = Math.sqrt(Math.min(1.6, d / 900));
  if (quick) return 0.005 + 0.017 * norm;
  return 0.018 + 0.068 * norm;
}

export function polygonArea(pts: Pt[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i]!;
    const [x2, y2] = pts[(i + 1) % pts.length]!;
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
}

export function pointInPolygon(x: number, y: number, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Hand wobble: displace a path sideways by smooth noise, scaled by `amp`. */
export function wobble(pts: Pt[], rand: Rand, amp: number, period: number): Pt[] {
  if (pts.length < 3 || amp <= 0) return pts;
  const nx = noise1D(rand, period);
  const ny = noise1D(rand, period);
  let s = 0;
  return pts.map((p, i) => {
    if (i > 0) s += Math.hypot(p[0] - pts[i - 1]![0], p[1] - pts[i - 1]![1]);
    return [p[0] + nx(s) * amp, p[1] + ny(s) * amp];
  });
}

export interface ScanLines {
  lines: { y: number; segs: [number, number][] }[];
  back: (x: number, y: number) => Pt;
}

/** Scanline segments of a polygon rotated by -angle, spaced `gap` apart. */
export function scanSegments(poly: Pt[], angle: number, gap: number, rand: Rand, jitter: number): ScanLines {
  const c = Math.cos(-angle);
  const s = Math.sin(-angle);
  const rp: Pt[] = poly.map(([x, y]) => [x * c - y * s, x * s + y * c]);
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [, y] of rp) {
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const lines: ScanLines['lines'] = [];
  for (let y = minY + gap * (0.3 + 0.4 * rand()); y < maxY; y += gap * (1 + (rand() - 0.5) * jitter)) {
    const xs: number[] = [];
    for (let i = 0; i < rp.length; i++) {
      const [x1, y1] = rp[i]!;
      const [x2, y2] = rp[(i + 1) % rp.length]!;
      if (y1 > y !== y2 > y) xs.push(x1 + ((y - y1) / (y2 - y1)) * (x2 - x1));
    }
    xs.sort((a, b) => a - b);
    const segs: [number, number][] = [];
    for (let i = 0; i + 1 < xs.length; i += 2) segs.push([xs[i]!, xs[i + 1]!]);
    lines.push({ y, segs });
  }
  const back = (x: number, y: number): Pt => [x * c + y * s, -x * s + y * c];
  return { lines, back };
}
