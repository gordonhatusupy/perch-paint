/**
 * Painterly pigment math: HSV hue/saturation variation (from Maxime Heckel's
 * `painting9` shader) and 7-band spectral Kubelka-Munk subtractive pigment
 * mixing so overlapping oil strokes blend like physical paint (blue + yellow
 * -> viridian green, red-orange + yellow -> luminous orange) without muddy
 * RGB interpolation or dark multiply.
 */

export type RGB = [number, number, number];

// 7-band smooth reflectance basis for linear R, G, B primaries (440..680 nm).
// At every band R_B[k] + G_B[k] + B_B[k] === 1.0, so neutral grays stay exact.
const R_B = new Float32Array([0.02, 0.02, 0.04, 0.25, 0.85, 0.96, 0.98]);
const G_B = new Float32Array([0.02, 0.16, 0.68, 0.72, 0.13, 0.02, 0.01]);
const B_B = new Float32Array([0.96, 0.82, 0.28, 0.03, 0.02, 0.02, 0.01]);

// Least-squares pseudo-inverse (3x7) mapping 7-band reflectance back to linear RGB.
const P_R = new Float32Array([0.011145, -0.008831, -0.075309, 0.000044, 0.315831, 0.373987, 0.383134]);
const P_G = new Float32Array([-0.204616, -0.017065, 0.681491, 0.755433, 0.023204, -0.113494, -0.124952]);
const P_B = new Float32Array([0.617411, 0.494041, 0.022977, -0.147005, -0.012041, 0.014318, 0.010298]);

/** Physical minimum surface reflectance of real oil paint (~2.5%). */
const MIN_REFL = 0.025;
const MAX_REFL = 0.985;

// Precomputed 1024-entry gamma lookup table for fast linear -> sRGB 0..255 output.
const GAMMA_LUT_SIZE = 1024;
const LINEAR_TO_SRGB_U8 = new Uint8Array(GAMMA_LUT_SIZE + 1);
for (let i = 0; i <= GAMMA_LUT_SIZE; i++) {
  const lin = i / GAMMA_LUT_SIZE;
  LINEAR_TO_SRGB_U8[i] = Math.round(Math.pow(lin, 1 / 2.2) * 255);
}

export function linearToSrgbByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return 255;
  return LINEAR_TO_SRGB_U8[(v * GAMMA_LUT_SIZE + 0.5) | 0]!;
}

export function srgbToLinear(c: number): number {
  return c <= 0 ? 0 : c >= 1 ? 1 : Math.pow(c, 2.2);
}

export function linearToSrgb(c: number): number {
  return c <= 0 ? 0 : c >= 1 ? 1 : Math.pow(c, 1 / 2.2);
}

export function parseHexRgb(hex: string): RGB {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (clean.length === 3) {
    const r = parseInt(clean[0]! + clean[0]!, 16) / 255;
    const g = parseInt(clean[1]! + clean[1]!, 16) / 255;
    const b = parseInt(clean[2]! + clean[2]!, 16) / 255;
    return [r, g, b];
  }
  const n = parseInt(clean, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 1e-7) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  const s = max > 1e-7 ? d / max : 0;
  return [h, s, max];
}

export function hsvToRgb(h: number, s: number, v: number): RGB {
  const hh = ((h % 1) + 1) % 1;
  const i = Math.floor(hh * 6);
  const f = hh * 6 - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  switch (i % 6) {
    case 0:
      return [v, t, p];
    case 1:
      return [q, v, p];
    case 2:
      return [p, v, t];
    case 3:
      return [p, q, v];
    case 4:
      return [t, p, v];
    default:
      return [v, p, q];
  }
}

/**
 * Per-stroke painterly pigment variation matching `painting9`'s computeStrokes:
 * 75% narrow hue shift [-0.02, +0.01], 25% wider shift [-0.04, +0.04], subtle
 * saturation richness boost, and gentle directional light-mood value shift.
 * Returns linear RGB ready for pigment accumulation.
 */
export function varyPigmentLinear(
  baseSrgb: RGB,
  randA: number,
  randB: number,
  hueVariation: number,
  valueShift: number,
  satBoost = 1.14,
): RGB {
  let [h, s, v] = rgbToHsv(baseSrgb[0], baseSrgb[1], baseSrgb[2]);
  // Near-neutral dark charcoal stays anchored so it doesn't drift into random hues.
  const chromaScale = Math.min(1, s * 4);
  const rawHueShift = randA < 0.75 ? -0.02 + randB * 0.03 : -0.04 + randB * 0.08;
  h += hueVariation * rawHueShift * chromaScale;
  s = Math.min(1, Math.max(0, s * satBoost));
  v = Math.min(0.985, Math.max(0.05, v + valueShift));
  const [sr, sg, sb] = hsvToRgb(h, s, v);
  return [srgbToLinear(sr), srgbToLinear(sg), srgbToLinear(sb)];
}

/**
 * 7-band Kubelka-Munk subtractive pigment mixing in linear RGB space.
 * Writes the mixed linear RGB into `out` at indices 0, 1, 2 (zero allocations).
 */
export function mixPigmentsLinear(
  ar: number,
  ag: number,
  ab: number,
  br: number,
  bg: number,
  bb: number,
  t: number,
  out: Float32Array,
): void {
  if (t <= 0.0005) {
    out[0] = ar;
    out[1] = ag;
    out[2] = ab;
    return;
  }
  if (t >= 0.9995) {
    out[0] = br;
    out[1] = bg;
    out[2] = bb;
    return;
  }
  const omt = 1 - t;
  // Fast path when pigments are nearly identical (same-colour overlapping strokes).
  const dr = ar - br;
  const dg = ag - bg;
  const db = ab - bb;
  if (dr * dr + dg * dg + db * db < 0.0025) {
    out[0] = ar * omt + br * t;
    out[1] = ag * omt + bg * t;
    out[2] = ab * omt + bb * t;
    return;
  }

  let or = 0;
  let og = 0;
  let ob = 0;
  for (let k = 0; k < 7; k++) {
    const rb = R_B[k]!;
    const gb = G_B[k]!;
    const bbK = B_B[k]!;
    let r1 = ar * rb + ag * gb + ab * bbK;
    let r2 = br * rb + bg * gb + bb * bbK;
    if (r1 < MIN_REFL) r1 = MIN_REFL;
    else if (r1 > MAX_REFL) r1 = MAX_REFL;
    if (r2 < MIN_REFL) r2 = MIN_REFL;
    else if (r2 > MAX_REFL) r2 = MAX_REFL;

    const d1 = 1 - r1;
    const d2 = 1 - r2;
    const ks = ((d1 * d1) / (2 * r1)) * omt + ((d2 * d2) / (2 * r2)) * t;
    const r = 1 + ks - Math.sqrt(ks * ks + 2 * ks);
    or += P_R[k]! * r;
    og += P_G[k]! * r;
    ob += P_B[k]! * r;
  }
  out[0] = or < 0 ? 0 : or > 1 ? 1 : or;
  out[1] = og < 0 ? 0 : og > 1 ? 1 : og;
  out[2] = ob < 0 ? 0 : ob > 1 ? 1 : ob;
}
