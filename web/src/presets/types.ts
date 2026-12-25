/** Preset catalog schema. Source of truth: presets/*.json (validated by scripts/validate-presets.mjs). */
import type { CurvePoint, Rgb } from '../engine/types';

export interface Reference {
  label: string;
  url: string;
}

export interface Provenance {
  author: string;
  license: string;
  /** How the profile was produced (e.g. "authored parametric look, v1 engineering default"). */
  method: string;
  /** Look-direction references. Public preset names never use trademarks; references live here. */
  references: Reference[];
  notes?: string;
}

export interface ProfileRef {
  id: string;
  revision: number;
}

export interface GateMm {
  /** Active gate width in millimetres (> 0). */
  width: number;
  /** Active gate height in millimetres (> 0). */
  height: number;
}

export interface CameraProfile {
  id: string;
  revision: number;
  name: string;
  description: string;
  /** Active sensor gate; required when paired with a lens in a recipe. */
  gateMm?: GateMm;
  /** 0..100 */
  defaults: { vignette: number; softness: number; bloom: number };
  provenance: Provenance;
}

export interface StockProfile {
  id: string;
  revision: number;
  name: string;
  kind: 'color' | 'mono';
  description: string;
  /** 0..100 */
  defaults: { grain: number; halation: number };
  tone: CurvePoint[];
  /** Color stocks: 33^3 RGB uint16 LE LUT, R fastest. Path relative to presets/. */
  lut: { file: string; size: number; sha256: string } | null;
  monoWeights: Rgb | null;
  grain: { size: number; amplitude: number; response: Rgb; color: number };
  halation: { tint: Rgb; gain: number };
  provenance: Provenance;
}

export interface Recipe {
  id: string;
  revision: number;
  name: string;
  description: string;
  camera: ProfileRef;
  stock: ProfileRef;
  /** Optional revision-pinned lens pair; its sensor width must match the camera gate. */
  lens?: ProfileRef;
  provenance: Provenance;
}

export interface LensProfile {
  id: string;
  revision: number;
  name: string;
  description: string;
  sensorWidthMm: number;
  /** [min, max]; equal for primes. */
  focalRangeMm: [number, number];
  /** [widest f-number, narrowest f-number] */
  apertureRange: [number, number];
  defaultAperture: number;
  /** 0 = disk */
  blades: number;
  /** Roundness when fully stopped down (1 = always circular). */
  stoppedDownRoundness: number;
  minFocusM: number;
  /** Optical model for defocus math; absent means legacy profile. */
  optics?: 'thinLens';
  /** 0..100. Replace the camera's vignette/softness while Lens mode is on. */
  defaults: { vignette: number; softness: number };
  /** 0..100. Override `defaults` when the aperture is stopped down. */
  stoppedDownDefaults?: { vignette: number; softness: number };
  provenance: Provenance;
}

export interface Catalog {
  cameras: CameraProfile[];
  stocks: StockProfile[];
  recipes: Recipe[];
  lenses: LensProfile[];
}

export type OverrideKey = 'grain' | 'halation' | 'bloom' | 'vignette' | 'softness';

export interface LensSettings {
  enabled: boolean;
  profileId: string;
  focalMm: number;
  /** f-number */
  aperture: number;
  /** Normalized focus depth 0 (far)..1 (near); null until depth is available / tapped. */
  focus: number | null;
  /** Optional virtual near-plane distance in metres; bounded below by the lens minimum focus. */
  nearM?: number;
  framing: 'keep' | 'match';
  overlay: boolean;
}

/** Editor state that undo/redo operates on. Plain JSON, never persisted. */
export interface EditorSettings {
  recipeId: string | null;
  cameraId: string | null;
  stockId: string | null;
  /** -2..2 */
  exposureEv: number;
  /** -100..100 */
  warmth: number;
  /** 0..100 */
  strength: number;
  /** Absent key = follow camera/stock (or lens) default. Values 0..100. */
  overrides: Partial<Record<OverrideKey, number>>;
  lens: LensSettings;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}
