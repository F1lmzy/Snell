//! Resolved render parameters (mirrors `EngineParams` in `web/src/engine/types.ts`).
//!
//! All pixel buffers crossing the engine boundary are top-down RGBA8, straight
//! (non-premultiplied) alpha, sRGB-encoded. Coordinates are integer pixels in
//! the render frame: the full (possibly framed/cropped) image scaled to the
//! render size `fullW x fullH`.

use serde::Deserialize;

pub type Rgb = [f32; 3];

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StockParams {
    pub kind: StockKind,
    /// LUT id registered with `Engine::register_lut`, or None for identity.
    pub lut_id: Option<u32>,
    /// Monotone tone curve in sRGB-encoded luminance. x in [0, 1.25], y in [0, 1].
    pub tone: Vec<[f32; 2]>,
    /// Linear-RGB mixing weights for mono stocks. None for color.
    pub mono_weights: Option<Rgb>,
    /// Grain cell size in px on a 3000 px short edge, 0.7..3.0.
    pub grain_size: f32,
    /// Grain amplitude at grain = 1. 0..0.08.
    pub grain_amplitude: f32,
    /// Grain multipliers at shadow / midtone / highlight. Each 0..2.
    pub grain_response: Rgb,
    /// 0 = achromatic, 1 = independent per-channel. Mono forces 0.
    pub grain_color: f32,
    /// Linear RGB halation tint. Each 0..1.
    pub halation_tint: Rgb,
    /// Max linear contribution at halation = 1. 0..0.3.
    pub halation_gain: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StockKind {
    Color,
    Mono,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LensParams {
    /// Normalized focus depth, 0 (far) .. 1 (near).
    pub focus: f32,
    /// Half-width of the in-focus band, 0..0.5.
    pub focus_range: f32,
    /// Blur radius as fraction of short edge per unit |depth - focus|.
    pub radius_scale: f32,
    /// Cap on blur radius as fraction of short edge. 0..0.05.
    pub max_radius_frac: f32,
    /// 0 = disk; otherwise blade count 5..15.
    pub blades: u32,
    /// Diaphragm rotation in radians.
    pub blade_rotation: f32,
    /// 0 = straight polygon .. 1 = disk.
    pub roundness: f32,
    /// Maps the render frame onto the depth/mask maps (normalized depth-map coords).
    pub depth_rect: [f32; 4],
    /// 0..1 focus-visualization overlay blend.
    pub overlay: f32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineParams {
    /// -2..2 EV.
    pub exposure_ev: f32,
    /// -1..1.
    pub warmth: f32,
    /// 0..1 overall film-look strength.
    pub strength: f32,
    /// Camera spatial effects, 0..1.
    pub vignette: f32,
    pub softness: f32,
    pub bloom: f32,
    /// Stock effects, 0..1 (ignored when stock is None).
    pub halation: f32,
    pub grain: f32,
    /// None = no film stock (exposure/warmth/camera effects only).
    pub stock: Option<StockParams>,
    /// Per-image grain seed.
    pub seed: u32,
    /// None = Lens mode off or no depth available.
    pub lens: Option<LensParams>,
}

impl EngineParams {
    /// Clamp every field to its documented range so a corrupt snapshot can
    /// never drive the kernels out of bounds. NaN becomes the neutral value.
    pub fn sanitized(mut self) -> Self {
        fn c(x: f32, lo: f32, hi: f32, neutral: f32) -> f32 {
            if !x.is_finite() {
                return neutral;
            }
            x.clamp(lo, hi)
        }
        fn c01(x: f32) -> f32 {
            c(x, 0.0, 1.0, 0.0)
        }
        self.exposure_ev = c(self.exposure_ev, -2.0, 2.0, 0.0);
        self.warmth = c(self.warmth, -1.0, 1.0, 0.0);
        self.strength = c(self.strength, 0.0, 1.0, 1.0);
        self.vignette = c01(self.vignette);
        self.softness = c01(self.softness);
        self.bloom = c01(self.bloom);
        self.halation = c01(self.halation);
        self.grain = c01(self.grain);
        if let Some(s) = self.stock.as_mut() {
            s.grain_size = c(s.grain_size, 0.5, 4.0, 1.5);
            s.grain_amplitude = c(s.grain_amplitude, 0.0, 0.08, 0.0);
            for v in s.grain_response.iter_mut() {
                *v = c(*v, 0.0, 2.0, 1.0);
            }
            s.grain_color = c01(s.grain_color);
            for v in s.halation_tint.iter_mut() {
                *v = c(*v, 0.0, 1.0, 0.0);
            }
            s.halation_gain = c(s.halation_gain, 0.0, 0.3, 0.0);
            if s.kind == StockKind::Mono {
                s.grain_color = 0.0;
                s.lut_id = None;
            }
        }
        if let Some(l) = self.lens.as_mut() {
            l.focus = c(l.focus, 0.0, 1.0, 0.6);
            l.focus_range = c(l.focus_range, 0.0, 0.5, 0.02);
            l.radius_scale = c(l.radius_scale, 0.0, 0.5, 0.0);
            l.max_radius_frac = c(l.max_radius_frac, 0.0, 0.05, 0.0);
            l.roundness = c01(l.roundness);
            l.overlay = c(l.overlay, 0.0, 1.0, 0.0);
            for v in l.depth_rect.iter_mut() {
                *v = if v.is_finite() { *v } else { 0.0 };
            }
        }
        self
    }
}
