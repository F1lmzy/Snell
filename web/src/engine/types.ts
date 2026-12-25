/**
 * Contract between TypeScript and the Rust/WASM engine (crates/film-wasm).
 *
 * All pixel buffers crossing this boundary are top-down RGBA8, straight
 * (non-premultiplied) alpha, sRGB-encoded. Coordinates are integer pixels in
 * the *render frame*: the full (possibly framed/cropped) image scaled to the
 * render size `fullW x fullH`. Tiles and detail crops are sub-rectangles of it.
 */

export type Rgb = [number, number, number];

/** Point on a tone curve, both axes in sRGB-encoded luminance. x in [0, 1.25], y in [0, 1]. */
export type CurvePoint = [number, number];

export interface StockParams {
  kind: 'color' | 'mono';
  /** LUT id registered with Engine.registerLut, or null for identity. Color only. */
  lutId: number | null;
  /** Monotone (non-decreasing) tone curve, >= 2 points, x strictly increasing. */
  tone: CurvePoint[];
  /** Linear-RGB mixing weights for mono stocks (sum ~1). null for color. */
  monoWeights: Rgb | null;
  /** Grain cell size in pixels on a 3000 px short edge, 0.7..3.0. */
  grainSize: number;
  /** Grain amplitude (sRGB-encoded units) at grain = 1. 0..0.08. */
  grainAmplitude: number;
  /** Grain multipliers at shadow / midtone / highlight. Each 0..2. */
  grainResponse: Rgb;
  /** 0 = achromatic grain, 1 = independent per-channel grain. Mono forces 0. */
  grainColor: number;
  /** Linear RGB halation tint. Each 0..1. */
  halationTint: Rgb;
  /** Max linear contribution at halation = 1. 0..0.3. */
  halationGain: number;
}

export interface ThinLensParams {
  /** Focal length in mm. */
  focalMm: number;
  /** Aperture f-number N. */
  fNumber: number;
  /** Sensor / gate width in mm. */
  gateWidthMm: number;
  /**
   * Virtual near-focus distance in metres, inferred for the optical
   * simulation (not a measured distance). Kept safely above focalMm / 1000.
   */
  nearM: number;
}

export interface LensParams {
  /** Normalized depth of the focus plane, 0 (far) .. 1 (near). */
  focus: number;
  /** Half-width of the in-focus band in normalized depth units, 0..0.5. */
  focusRange: number;
  /** Blur radius, as a fraction of the frame's short edge, per unit |depth - focus|. */
  radiusScale: number;
  /** Cap on the blur radius as a fraction of the frame's short edge. 0..0.05. */
  maxRadiusFrac: number;
  /** 0 = circular disk; otherwise blade count 5..15. */
  blades: number;
  /** Diaphragm rotation in radians. */
  bladeRotation: number;
  /** 0 = straight-edged polygon .. 1 = disk. */
  roundness: number;
  /**
   * Maps the render frame onto the depth/mask maps: [u0, v0, u1, v1] in
   * normalized depth-map coordinates (depth map covers the full oriented source).
   */
  depthRect: [number, number, number, number];
  /** 0..1: blend a focus-visualization overlay (green=in focus, blue=far, red=near). */
  overlay: number;
  /** Optional thin-lens contract; omitted or null in legacy snapshots. */
  thinLens?: ThinLensParams | null;
}

/** Fully resolved parameters for one render. Serialized as JSON for Engine.render. */
export interface EngineParams {
  /** -2..2 EV */
  exposureEv: number;
  /** -1..1 */
  warmth: number;
  /** 0..1 overall film-look strength */
  strength: number;
  /** Camera / lens spatial effects, 0..1 */
  vignette: number;
  softness: number;
  bloom: number;
  /** Stock effects, 0..1 (ignored when stock is null) */
  halation: number;
  grain: number;
  /** null = no film stock (exposure/warmth/camera effects only). */
  stock: StockParams | null;
  /** Per-image grain seed (u32). */
  seed: number;
  /** null = Lens mode off or no depth available. */
  lens: LensParams | null;
}

/** Surface of the wasm-bindgen `Engine` class (crates/film-wasm). */
export interface EngineApi {
  /** LUT with size^3 entries x 3 channels, values 0..65535 LE bytes, R fastest, then G, then B. Throws on invalid. */
  register_lut(id: number, size: number, data: Uint8Array): void;
  /** Depth map covering the full oriented source. 0 = far, 1 = near, NaN = invalid. */
  set_depth(width: number, height: number, data: Float32Array): void;
  clear_depth(): void;
  /** Lens correction mask, same coverage as depth. 0 = none, 1 = protect (keep sharp), 2 = force blur. */
  set_mask(width: number, height: number, data: Uint8Array): void;
  clear_mask(): void;
  /** Input margin (px) required around an output tile for these params at this render size. */
  margin(paramsJson: string, fullW: number, fullH: number): number;
  /**
   * Render output rect [outX,outY,outW,outH] from input rect [inX,inY,inW,inH]
   * (input must contain output, and should extend by `margin` px clamped to the frame).
   * Returns outW*outH*4 bytes RGBA8.
   */
  render(
    paramsJson: string,
    fullW: number,
    fullH: number,
    inX: number,
    inY: number,
    inW: number,
    inH: number,
    input: Uint8Array,
    outX: number,
    outY: number,
    outW: number,
    outH: number,
  ): Uint8Array;
  /** Robust local depth around (u,v) in depth-map normalized coords. NaN if no depth. */
  sample_depth(u: number, v: number, radius: number): number;
  free(): void;
}
