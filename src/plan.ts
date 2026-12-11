/**
 * Drawing plan types and default artist palette.
 * Coordinates live in a 1000 x 1400 page coordinate space scaled cleanly
 * to any target canvas width.
 */

export const PLAN_PAGE = { width: 1000, height: 1400 } as const;

export const PALETTE = {
  ultramarine: '#2340c4',
  'red-orange': '#ec4a26',
  raspberry: '#cf1f4e',
  'warm-yellow': '#f6c219',
  olive: '#87862c',
  'leaf-green': '#2f9940',
  violet: '#5a3a9e',
  chestnut: '#7d3a1c',
  buff: '#e5b97c',
  charcoal: '#2a2624',
  'slate-blue': '#5b74a0',
} as const;

export type Colour = keyof typeof PALETTE;

export const KINDS = ['outline', 'fill', 'hatch', 'scribble', 'line', 'dot'] as const;
export type StrokeKind = (typeof KINDS)[number];

export const WIDTHS = ['thin', 'medium', 'thick'] as const;
export type StrokeWidth = (typeof WIDTHS)[number];

export const MEDIUMS = ['pastel', 'pencil', 'charcoal', 'ink'] as const;
export type Medium = (typeof MEDIUMS)[number];

export interface Stroke {
  kind: StrokeKind;
  /** Named colour from `PALETTE` or any CSS hex string (`#rrggbb`). */
  colour: Colour | (string & {});
  width: StrokeWidth;
  medium?: Medium;
  /** Brush pressure in [0, 1]. */
  pressure: number;
  /** Control points in 1000 x 1400 plan coordinates. */
  points: [number, number][];
  closed: boolean;
  /** Optional stroke direction in degrees for `fill` or `hatch`. */
  hatchAngle?: number | null;
}

export interface Plan {
  medium?: Medium;
  strokes: Stroke[];
}
