import { describe, expect, it } from 'vitest';
import {
  createPaintBuffers,
  rasterizePaintStamp,
  strokeProfile,
} from './oilBrush';
import { buildOilStroke } from './oilPlan';
import { linearToSrgb, mixPigmentsLinear, parseHexRgb, srgbToLinear } from './pigment';
import { PALETTE, type Stroke } from './plan';

describe('Kubelka-Munk pigment mixing', () => {
  it('mixes ultramarine and warm-yellow into green rather than muddy gray', () => {
    const blue = parseHexRgb(PALETTE.ultramarine).map(srgbToLinear);
    const yellow = parseHexRgb(PALETTE['warm-yellow']).map(srgbToLinear);
    const out = new Float32Array(3);
    mixPigmentsLinear(blue[0]!, blue[1]!, blue[2]!, yellow[0]!, yellow[1]!, yellow[2]!, 0.5, out);
    const [r, g, b] = [linearToSrgb(out[0]!), linearToSrgb(out[1]!), linearToSrgb(out[2]!)];
    // Green channel dominates both red and blue in a physical blue+yellow paint mix.
    expect(g).toBeGreaterThan(r + 0.15);
    expect(g).toBeGreaterThan(b + 0.08);
  });

  it('mixes red-orange and warm-yellow into warm orange and preserves endpoints', () => {
    const red = parseHexRgb(PALETTE['red-orange']).map(srgbToLinear);
    const yellow = parseHexRgb(PALETTE['warm-yellow']).map(srgbToLinear);
    const out = new Float32Array(3);

    mixPigmentsLinear(red[0]!, red[1]!, red[2]!, yellow[0]!, yellow[1]!, yellow[2]!, 0, out);
    expect(out[0]).toBeCloseTo(red[0]!, 5);

    mixPigmentsLinear(red[0]!, red[1]!, red[2]!, yellow[0]!, yellow[1]!, yellow[2]!, 1, out);
    expect(out[0]).toBeCloseTo(yellow[0]!, 5);

    mixPigmentsLinear(red[0]!, red[1]!, red[2]!, yellow[0]!, yellow[1]!, yellow[2]!, 0.5, out);
    const [r, g, b] = [linearToSrgb(out[0]!), linearToSrgb(out[1]!), linearToSrgb(out[2]!)];
    expect(r).toBeGreaterThan(0.8);
    expect(g).toBeGreaterThan(0.35);
    expect(b).toBeLessThan(0.25);
  });
});

describe('painting9 oil brush and stroke planner', () => {
  it('produces deterministic correlated stroke profiles within valid ranges', () => {
    const a = strokeProfile(12.3, 45.6);
    const b = strokeProfile(12.3, 45.6);
    expect(a).toEqual(b);
    expect(a.roundness).toBeGreaterThanOrEqual(0);
    expect(a.roundness).toBeLessThanOrEqual(1);
    expect(a.size).toBeGreaterThan(0.5);
  });

  it('builds deterministic directional stamps and accumulates impasto height + pigment', () => {
    const fill: Stroke = {
      kind: 'fill',
      colour: 'ultramarine',
      width: 'thick',
      pressure: 0.8,
      points: [
        [200, 200],
        [450, 210],
        [440, 440],
        [210, 430],
      ],
      closed: true,
    };

    const a = buildOilStroke(fill, PALETTE.ultramarine, 0.2, 200, 280, 'test-seed');
    const b = buildOilStroke(fill, PALETTE.ultramarine, 0.2, 200, 280, 'test-seed');
    expect(a.stamps.length).toBeGreaterThan(10);
    expect(a.stamps).toEqual(b.stamps);

    const buf = createPaintBuffers(200, 280);
    for (const stamp of a.stamps) {
      rasterizePaintStamp(buf, stamp, null);
    }

    let painted = 0;
    let maxHeight = 0;
    for (let i = 0; i < buf.transmittance.length; i++) {
      if (buf.transmittance[i]! < 0.95) {
        painted++;
        if (buf.paintHeight[i]! > maxHeight) maxHeight = buf.paintHeight[i]!;
      }
    }
    expect(painted).toBeGreaterThan(500);
    expect(maxHeight).toBeGreaterThan(0.2);
  });

  it('builds stamps for all plan stroke kinds', () => {
    const kinds: Stroke[] = [
      { kind: 'line', colour: 'slate-blue', width: 'thin', pressure: 0.6, points: [[100, 100], [400, 200]], closed: false },
      { kind: 'outline', colour: 'charcoal', width: 'medium', pressure: 0.7, points: [[100, 100], [300, 100], [300, 300], [100, 300]], closed: true },
      { kind: 'hatch', colour: 'ultramarine', width: 'medium', pressure: 0.7, points: [[150, 150], [400, 150], [400, 400], [150, 400]], closed: true, hatchAngle: 45 },
      { kind: 'scribble', colour: 'raspberry', width: 'medium', pressure: 0.8, points: [[200, 200], [400, 220], [380, 380]], closed: true },
      { kind: 'dot', colour: 'warm-yellow', width: 'thick', pressure: 0.9, points: [[300, 300], [500, 500]], closed: false },
    ];
    for (const s of kinds) {
      const built = buildOilStroke(s, PALETTE[s.colour], 0.3, 300, 420, `kind:${s.kind}`);
      expect(built.stamps.length).toBeGreaterThan(0);
    }
  });
});
