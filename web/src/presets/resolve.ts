/**
 * Pure functions over EditorSettings: recipe/stock semantics (spec §3 F2, §4) and
 * resolution into the worker's ResolvedSettings (engine params + LUT + frame).
 */
import type { EngineParams, LensParams, StockParams } from '../engine/types';
import type { ResolvedSettings } from '../protocol';
import { catalog, findCamera, findLens, findRecipe, findStock, lutUrl } from './catalog';
import type { EditorSettings, LensProfile, OverrideKey, Rect } from './types';

export interface ResolveContext {
  /** Oriented source dimensions. */
  sourceWidth: number;
  sourceHeight: number;
  /** EXIF 35 mm-equivalent focal length of the source, if known. */
  focal35mm: number | null;
  /** True once a depth map for the current image has been sent to the render worker. */
  depthAvailable: boolean;
}

/** Typical phone main-camera equivalent focal length, used when EXIF is missing. */
export const DEFAULT_SOURCE_FOCAL_35MM = 26;
/** Default virtual depth map near-plane distance in metres. */
export const DEFAULT_VIRTUAL_NEAR_M = 1.2;
export const OVERRIDE_KEYS: OverrideKey[] = ['grain', 'halation', 'bloom', 'vignette', 'softness'];

export function defaultLensSettings(): EditorSettings['lens'] {
  const lens = catalog.lenses[0];
  return {
    enabled: false,
    profileId: lens.id,
    focalMm: lens.focalRangeMm[0],
    aperture: lens.defaultAperture,
    focus: null,
    framing: 'keep',
    overlay: false,
  };
}

/** Fresh session: unfiltered photo, no recipe (F2), 0 EV, warmth 0, strength 100%. */
export function defaultSettings(): EditorSettings {
  return {
    recipeId: null,
    cameraId: null,
    stockId: null,
    exposureEv: 0,
    warmth: 0,
    strength: 100,
    overrides: {},
    lens: defaultLensSettings(),
  };
}

/** Select a recipe: apply its camera + stock defaults and paired lens kit, clear overrides. One undoable action. */
export function applyRecipe(s: EditorSettings, recipeId: string): EditorSettings {
  const recipe = findRecipe(recipeId);
  if (!recipe) return s;
  const lens = recipe.lens ? findLens(recipe.lens.id) : null;
  const lensSettings = lens
    ? {
        ...s.lens,
        profileId: lens.id,
        focalMm: lens.focalRangeMm[0],
        aperture: lens.defaultAperture,
      }
    : s.lens;
  return { ...s, recipeId, cameraId: recipe.camera.id, stockId: recipe.stock.id, overrides: {}, lens: lensSettings };
}

/** Swap only the film stock; camera and explicit overrides are kept (F2). */
export function swapStock(s: EditorSettings, stockId: string): EditorSettings {
  if (!findStock(stockId)) return s;
  return { ...s, stockId };
}

/** Reset: restore canonical recipe pairing, clear overrides and quick controls. Paired kits restore lens defaults; Lens toggle/focus/framing/overlay are kept. */
export function resetToRecipe(s: EditorSettings): EditorSettings {
  const base = { ...s, exposureEv: 0, warmth: 0, strength: 100, overrides: {} };
  return s.recipeId ? applyRecipe(base, s.recipeId) : { ...base, cameraId: null, stockId: null };
}

export function isCustomized(s: EditorSettings): boolean {
  const recipe = findRecipe(s.recipeId);
  if (!recipe) return false;
  return (
    recipe.stock.id !== s.stockId ||
    recipe.camera.id !== s.cameraId ||
    Object.keys(s.overrides).length > 0 ||
    s.exposureEv !== 0 ||
    s.warmth !== 0 ||
    s.strength !== 100
  );
}

function apertureStopRatio(lens: LensProfile, aperture: number): number {
  const [nMin, nMax] = lens.apertureRange;
  const n = clamp(aperture, nMin, nMax);
  return nMax > nMin ? Math.log(n / nMin) / Math.log(nMax / nMin) : 0;
}

function lensSpatialDefault(lens: LensProfile, aperture: number, key: 'vignette' | 'softness'): number {
  const wide = lens.defaults[key];
  if (!lens.stoppedDownDefaults) return wide;
  const t = apertureStopRatio(lens, aperture);
  return wide + (lens.stoppedDownDefaults[key] - wide) * t;
}

/** Default (non-overridden) 0..100 value of an advanced control. */
export function defaultValue(s: EditorSettings, key: OverrideKey): number {
  const lensOn = s.lens.enabled;
  const lens = findLens(s.lens.profileId);
  if (lensOn && lens && (key === 'vignette' || key === 'softness')) {
    return lensSpatialDefault(lens, s.lens.aperture, key);
  }
  if (key === 'grain' || key === 'halation') return findStock(s.stockId)?.defaults[key] ?? 0;
  return findCamera(s.cameraId)?.defaults[key] ?? 0;
}

/** Value shown on an advanced control (override or default), 0..100. */
export function effectiveValue(s: EditorSettings, key: OverrideKey): number {
  return s.overrides[key] ?? defaultValue(s, key);
}

export function setOverride(s: EditorSettings, key: OverrideKey, value: number | null): EditorSettings {
  const overrides = { ...s.overrides };
  if (value === null) delete overrides[key];
  else overrides[key] = clamp(Math.round(value), 0, 100);
  return { ...s, overrides };
}

export function equivalentFocal(lens: LensProfile, focalMm: number): number {
  return focalMm * (36 / lens.sensorWidthMm);
}

/**
 * Lens "match framing": centered crop to the target lens's field of view at the original
 * viewpoint (addendum §2). Never widens beyond the captured image; never upscales.
 */
export function computeFrame(s: EditorSettings, ctx: ResolveContext): Rect | null {
  if (!s.lens.enabled || s.lens.framing !== 'match') return null;
  const lens = findLens(s.lens.profileId);
  if (!lens) return null;
  const target = equivalentFocal(lens, clamp(s.lens.focalMm, lens.focalRangeMm[0], lens.focalRangeMm[1]));
  const source = ctx.focal35mm ?? DEFAULT_SOURCE_FOCAL_35MM;
  const k = source / target;
  if (k >= 1) return null;
  const width = Math.max(1, Math.round(ctx.sourceWidth * k));
  const height = Math.max(1, Math.round(ctx.sourceHeight * k));
  return {
    x: Math.round((ctx.sourceWidth - width) / 2),
    y: Math.round((ctx.sourceHeight - height) / 2),
    width,
    height,
  };
}

function resolveNearM(s: EditorSettings, lens: LensProfile, focalMm: number): number {
  const requested = s.lens.nearM;
  const base = requested !== undefined && Number.isFinite(requested) ? requested : DEFAULT_VIRTUAL_NEAR_M;
  return Math.max(base, lens.minFocusM, (focalMm * 1.05) / 1000);
}

function resolveLens(s: EditorSettings, ctx: ResolveContext, frame: Rect | null): LensParams | null {
  if (!s.lens.enabled || !ctx.depthAvailable) return null;
  const lens = findLens(s.lens.profileId);
  if (!lens) return null;
  const n = clamp(s.lens.aperture, lens.apertureRange[0], lens.apertureRange[1]);
  const focal = clamp(s.lens.focalMm, lens.focalRangeMm[0], lens.focalRangeMm[1]);
  const eq = equivalentFocal(lens, focal) / 50;
  // Keep framing (subject size held): blur ~ f/N. Match framing (same viewpoint, crop): blur ~ f^2/N.
  const framingFactor = s.lens.framing === 'match' ? eq * eq : eq;
  const t = apertureStopRatio(lens, n);
  const f = frame ?? { x: 0, y: 0, width: ctx.sourceWidth, height: ctx.sourceHeight };
  const base: LensParams = {
    focus: clamp(s.lens.focus ?? 0.6, 0, 1),
    focusRange: clamp((0.012 * n) / 1.4, 0.008, 0.2),
    radiusScale: 0.06 * framingFactor * (1.8 / n),
    maxRadiusFrac: 0.04,
    blades: lens.blades,
    bladeRotation: 0.25,
    roundness: clamp(1 - t * (1 - lens.stoppedDownRoundness), 0, 1),
    depthRect: [
      f.x / ctx.sourceWidth,
      f.y / ctx.sourceHeight,
      (f.x + f.width) / ctx.sourceWidth,
      (f.y + f.height) / ctx.sourceHeight,
    ],
    overlay: s.lens.overlay ? 0.45 : 0,
  };
  if (lens.optics !== 'thinLens') return base;
  return {
    ...base,
    thinLens: {
      focalMm: focal,
      fNumber: n,
      gateWidthMm: lens.sensorWidthMm,
      nearM: resolveNearM(s, lens, focal),
    },
  };
}

/** Self-contained snapshot for PREVIEW / EXPORT / THUMBNAILS. */
export function resolveSettings(s: EditorSettings, ctx: ResolveContext): ResolvedSettings {
  const stock = findStock(s.stockId);
  const frame = computeFrame(s, ctx);
  let stockParams: StockParams | null = null;
  let lut: ResolvedSettings['lut'] = null;
  if (stock) {
    stockParams = {
      kind: stock.kind,
      lutId: null,
      tone: stock.tone,
      monoWeights: stock.monoWeights,
      grainSize: stock.grain.size,
      grainAmplitude: stock.grain.amplitude,
      grainResponse: stock.grain.response,
      grainColor: stock.kind === 'mono' ? 0 : stock.grain.color,
      halationTint: stock.halation.tint,
      halationGain: stock.halation.gain,
    };
    if (stock.lut) {
      lut = {
        key: `${stock.id}@${stock.revision}`,
        url: lutUrl(stock)!,
        size: stock.lut.size,
        sha256: stock.lut.sha256,
      };
    }
  }
  const v = (k: OverrideKey) => effectiveValue(s, k) / 100;
  const engine: EngineParams = {
    exposureEv: clamp(s.exposureEv, -2, 2),
    warmth: clamp(s.warmth, -100, 100) / 100,
    strength: clamp(s.strength, 0, 100) / 100,
    vignette: v('vignette'),
    softness: v('softness'),
    bloom: v('bloom'),
    halation: stock ? v('halation') : 0,
    grain: stock ? v('grain') : 0,
    stock: stockParams,
    seed: 0,
    lens: resolveLens(s, ctx, frame),
  };
  return { engine, lut, frame };
}

/** "Lens only" comparison: same lens and corrections, no film stock or film effects. */
export function resolveLensOnly(s: EditorSettings, ctx: ResolveContext): ResolvedSettings {
  const r = resolveSettings(s, ctx);
  return { ...r, lut: null, engine: { ...r.engine, stock: null, grain: 0, halation: 0, bloom: 0, strength: 1 } };
}

export interface ExportSizeOption {
  id: 'original' | 'largest' | 'web';
  label: string;
  width: number;
  height: number;
}

const EXPORT_MAX_PIXELS = 12_000_000;
const EXPORT_MAX_SIDE = 4096;
const WEB_LONG_EDGE = 2048;

function fit(w: number, h: number, maxSide: number, maxPixels: number) {
  const k = Math.min(1, maxSide / Math.max(w, h), Math.sqrt(maxPixels / (w * h)));
  return { width: Math.max(1, Math.floor(w * k)), height: Math.max(1, Math.floor(h * k)) };
}

/** Export size choices for a frame (spec §6). Never upscales. */
export function exportSizeOptions(frameW: number, frameH: number): ExportSizeOption[] {
  const out: ExportSizeOption[] = [];
  if (frameW * frameH <= EXPORT_MAX_PIXELS && Math.max(frameW, frameH) <= EXPORT_MAX_SIDE) {
    out.push({ id: 'original', label: 'Original size', width: frameW, height: frameH });
  } else {
    out.push({ id: 'largest', label: 'Largest available', ...fit(frameW, frameH, EXPORT_MAX_SIDE, EXPORT_MAX_PIXELS) });
  }
  if (Math.max(frameW, frameH) > WEB_LONG_EDGE) {
    out.push({ id: 'web', label: 'Web', ...fit(frameW, frameH, WEB_LONG_EDGE, Infinity) });
  }
  return out;
}

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Number.isFinite(x) ? x : lo));
}
