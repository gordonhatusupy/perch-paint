# perch-paint

A zero-dependency TypeScript procedural oil-paint renderer for 2D `<canvas>`, extracted from the artwork engine of [**Perch**](https://perch.gordonhatusupy.com) and inspired by [Maxime Heckel's `painting9`](https://r3f.maximeheckel.com/painting9) painterly shader work and [Saschka Unseld's](https://x.com/saschkaunseld/status/2128873573779648736) painterly light-mood studies.

![Live brushstroke-by-brushstroke oil painting on a Perch notebook page](./assets/paint-demo.webp)

<details open>
<summary><strong>Close-up bristle ridges, Kubelka-Munk pigment mixing & impasto lighting</strong></summary>

![Close-up of directional oil brushstrokes, bristle ridges, and impasto lighting](./assets/brush-closeup.png)

</details>

It turns geometric stroke plans (`fill`, `outline`, `line`, `hatch`, `scribble`, `dot`) into tactile, directional oil paintings on a transparent RGBA canvas — ready to composite directly over paper or feed into a WebGL / Three.js texture — with both instant time-sliced rendering and real-time stroke-by-stroke animation.

## How it works

1. **Directional, curved brushstrokes (`src/oilPlan.ts`)**
   - Closed `fill` shapes are built in three layered passes (cohesive underpainting, contour-following directional body strokes, and sparse impasto highlights) using correlated brush families (`broad`, `dab`, `streak`). Near shape edges, strokes align to the boundary tangent; inside, they blend into a continuous orientation flow field.
   - `line`, `outline`, `hatch`, and `scribble` paths stamp overlapping curved brushstrokes whose quadratic bend follows local curve geometry.
   - `dot` marks paint multi-dab impasto touches.

2. **Procedural bristle brush (`src/oilBrush.ts`)**
   - Each brush stamp evaluates parallel bristle ridges running along the stroke direction, softer paint-body clumping, and canvas-anchored paper tooth.
   - Paint load starts full where the brush lands and feathers dry toward the tail and edges, with bristle spacing scaled to pixel width so ridges remain legible at any canvas size.

3. **Physical pigment mixing (`src/pigment.ts`)**
   - Overlapping strokes mix in a 7-band spectral Kubelka-Munk model (linear RGB -> 7 wavelength bands -> K/S mixing -> reflectance -> linear RGB) so yellow over blue yields natural green and red-orange over yellow glows warm orange instead of darkening into muddy blends.
   - Adjacent strokes get subtle per-stroke HSV hue variation, saturation lift, and gentle directional light-mood value shifts.

4. **Impasto surface lighting (`src/oilBrush.ts`)**
   - Bristle ridges accumulate into a per-pixel `paintHeight` field alongside remaining paper `transmittance`.
   - A 3×3 Sobel normal pass over `paintHeight` plus damped paper tooth applies linear-space Blinn-Phong lighting (diffuse modeling + restrained satin highlights on raised paint ridges).

5. **Time-sliced background work & live draw-in (`src/drawing.ts`, `src/queue.ts`)**
   - Preparation and rasterization share a small per-frame time budget so UI and 3D interactions stay smooth.
   - `play()` animates a drawing brushstroke by brushstroke, shading only each newly painted dirty rectangle per frame.

## Usage

```ts
import { OilPaintDrawing, type Plan } from 'perch-paint';

const plan: Plan = {
  strokes: [
    {
      kind: 'fill',
      colour: 'ultramarine',
      width: 'thick',
      pressure: 0.85,
      closed: true,
      points: [
        [240, 320],
        [620, 290],
        [680, 640],
        [260, 670],
      ],
    },
    {
      kind: 'hatch',
      colour: 'warm-yellow',
      width: 'medium',
      pressure: 0.75,
      closed: true,
      hatchAngle: -28,
      points: [
        [420, 440],
        [780, 460],
        [760, 820],
        [400, 780],
      ],
    },
    {
      kind: 'line',
      colour: 'red-orange',
      width: 'thin',
      pressure: 0.8,
      closed: false,
      points: [
        [180, 920],
        [480, 860],
        [810, 980],
      ],
    },
  ],
};

const drawing = new OilPaintDrawing(plan, {
  seed: 'example-1',
  width: 700,
  onChange: () => {
    const frame = drawing.frame();
    if (frame) ctx.drawImage(frame, 0, 0);
  },
});

// Render synchronously, in the background, or animated stroke-by-stroke:
drawing.finish(); // or drawing.build() / drawing.play()
```

### Optional paper scan

By default `perch-paint` generates a deterministic procedural paper tooth height map. You can optionally blend in a real paper scan:

```ts
import { configurePaperSurface } from 'perch-paint';

configurePaperSurface(paperImageElement);
```

## Project layout

```text
src/
├── index.ts          # Public package exports
├── drawing.ts        # OilPaintDrawing (instant, background, and stroke-by-stroke animation)
├── oilPlan.ts        # Converts Plan strokes (fill/line/outline/hatch/scribble/dot) into PaintStamps
├── oilBrush.ts       # Procedural bristle brush, curved stamp rasterizer, Sobel + Blinn-Phong impasto lighting
├── pigment.ts        # 7-band spectral Kubelka-Munk pigment mixing & HSV hue variation
├── surface.ts        # Procedural (or scan-backed) paper tooth height map
├── geometry.ts       # Catmull-Rom splines, resampling, hand wobble, polygon scanlines, wrist kinematics
├── plan.ts           # Plan, Stroke, Medium, and Palette types
├── random.ts         # Deterministic FNV-1a hash, Mulberry32 PRNG, smooth 1D noise
├── queue.ts          # Shared frame-budget background job queue
└── oilPaint.test.ts  # Unit tests
```

## Development

```bash
npm install
npm test
npm run build
```

## License

MIT
