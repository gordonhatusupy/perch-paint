/** Seeded randomness of the crayon renderer, so a plan always renders the same. */

export type Rand = () => number;

/** FNV-1a hash of a string, for seeds. */
export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function mulberry32(seed: number): Rand {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Smooth 1D noise from a seeded lattice (for hand wobble along a path). */
export function noise1D(rand: Rand, period: number): (t: number) => number {
  const n = 64;
  const vals = Array.from({ length: n }, () => rand() * 2 - 1);
  return (t) => {
    const x = t / period;
    const i = Math.floor(x);
    const f = x - i;
    const a = vals[((i % n) + n) % n]!;
    const b = vals[(((i + 1) % n) + n) % n]!;
    const u = f * f * (3 - 2 * f);
    return a + (b - a) * u;
  };
}
