export { OilPaintDrawing, type OilPaintDrawingOptions } from './drawing';
export {
  DEFAULT_IMPASTO_LIGHT,
  EMPTY_RECT,
  blendAxialAngle,
  brushNoise,
  clearPaintBuffers,
  copyPaintBuffers,
  createPaintBuffers,
  hash22,
  orientationFlowAngle,
  random2D,
  rasterizePaintStamp,
  shadeImpastoRegion,
  stampBounds,
  strokeProfile,
  unionRect,
  type ImpastoLightOptions,
  type PaintBuffers,
  type PaintStamp,
  type PixelRect,
  type StrokeProfile,
} from './oilBrush';
export { buildOilStroke, type BuiltOilStroke } from './oilPlan';
export {
  hsvToRgb,
  linearToSrgb,
  linearToSrgbByte,
  mixPigmentsLinear,
  parseHexRgb,
  rgbToHsv,
  srgbToLinear,
  varyPigmentLinear,
  type RGB,
} from './pigment';
export {
  KINDS,
  MEDIUMS,
  PALETTE,
  PLAN_PAGE,
  WIDTHS,
  type Colour,
  type Medium,
  type Plan,
  type Stroke,
  type StrokeKind,
  type StrokeWidth,
} from './plan';
export {
  CATCH_UP_BUDGET_MS,
  dropJob,
  jobsIdle,
  motionAllowed,
  onJobsIdle,
  queueJob,
  queueStats,
  setQueuePaused,
} from './queue';
export { hashString, mulberry32, noise1D, type Rand } from './random';
export {
  configurePaperSurface,
  getSurface,
  paperSurfaceReady,
  prepareSurface,
  type Surface,
} from './surface';
export type { PathKinematics, Pt, ScanLines } from './geometry';
