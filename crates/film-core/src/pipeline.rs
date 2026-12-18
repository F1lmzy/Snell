//! The film render pipeline (spec §6, processing order).
//!
//! 1. Normalize + correct: decode sRGB, apply Exposure (2^EV) and Warmth.
//! 2. Lens effects: vignette, edge softness, neutral bloom.
//! 3. Halation: soft-threshold luminance mask, blurred, warm-tinted add.
//! 4. Depth bokeh (Lens mode): aperture scatter with separate near and far layers.
//! 5. Stock response: tone curve -> LUT (color) or mono weights + mono tone.
//! 6. Grain: seeded, anchored, luminance-shaped.
//! 7. Blend with the corrected base at Strength, clamp, encode, quantize.
//!
//! Everything runs on straight-alpha linear RGB. Spatial filters use
//! alpha-weighted (premultiplied) sampling so transparent edges never bleed.

use crate::blur::{blur_mask, blur_premul, Img};
use crate::color::{decode, decode_u8, encode_ext, encode_u8, luminance, smoothstep};
use crate::grain::{cell_px as grain_cell_px, encode_slope};
use crate::lens::{
    radial_weight, sample_depth_bilinear, signed_coc_radius, vignette_factor, DepthMap, MaskMap,
};
use crate::lut::{apply_lut, Lut};
use crate::params::{EngineParams, StockKind};
use crate::tone;
use std::collections::HashMap;

/// Scratch + registered assets shared across tiles of one image.
pub struct Context<'a> {
    pub luts: &'a HashMap<u32, Lut>,
    pub depth: Option<&'a DepthMap>,
    pub mask: Option<&'a MaskMap>,
}

pub struct Rect {
    pub x: usize,
    pub y: usize,
    pub w: usize,
    pub h: usize,
}

/// Exact blur support per side: six box passes of radius round(sigma).
fn blur_support(sigma: f32) -> f32 {
    6.0 * sigma.round().max(0.0)
}

/// Finite non-negative pixel cap for the lens bokeh radius.
fn max_radius_px(lens: &crate::params::LensParams, full_w: usize, full_h: usize) -> f32 {
    let frac = lens.max_radius_frac;
    let r = frac.max(0.0) * full_w.min(full_h) as f32;
    if frac.is_finite() && r.is_finite() {
        r
    } else {
        0.0
    }
}

/// Input margin (px) required around an output tile for these params at this
/// render size: sum of the exact supports on the dependent filter chain
/// (softness, bloom, halation) plus the capped bokeh radius and 2 px slack.
pub fn margin(params: &EngineParams, full_w: usize, full_h: usize) -> usize {
    let short = full_w.min(full_h) as f32;
    let mut m = 0.0f32;
    if params.softness > 0.0 {
        m += blur_support(0.0015 * short * params.softness);
    }
    if params.bloom > 0.0 {
        m += blur_support(0.003 * short * params.bloom + 0.75);
    }
    if params.halation > 0.0 {
        if let Some(s) = params.stock.as_ref() {
            if s.halation_gain > 0.0 {
                m += blur_support((0.005 * short).max(0.75));
            }
        }
    }
    if let Some(lens) = params.lens.as_ref() {
        let cap = max_radius_px(lens, full_w, full_h);
        if cap > 0.0 {
            m += cap.ceil();
        }
    }
    m.ceil() as usize + 2
}

/// Render output rect `out` (frame coords) from the input tile `inp`
/// (frame coords, must contain `out` plus margin, clamped to the frame).
/// `input` is RGBA8 sRGB straight-alpha, `inp.w * inp.h` pixels.
/// Returns `out.w * out.h * 4` bytes RGBA8.
pub fn render_tile(
    ctx: &Context,
    params: &EngineParams,
    full_w: usize,
    full_h: usize,
    inp: &Rect,
    input: &[u8],
    out: &Rect,
) -> Vec<u8> {
    assert!(input.len() == inp.w * inp.h * 4);
    assert!(out.x + out.w <= inp.x + inp.w && out.y + out.h <= inp.y + inp.h);
    let full_w_f = full_w as f32;
    let full_h_f = full_h as f32;
    let short = full_w.min(full_h) as f32;

    // Decode to linear.
    let mut img = Img::from_rgba8(input, inp.w, inp.h, decode_u8);

    // 1. Exposure + warmth.
    let ev_gain = 2f32.powf(params.exposure_ev);
    let r_gain = 2f32.powf(0.25 * params.warmth) * ev_gain;
    let b_gain = 2f32.powf(-0.25 * params.warmth) * ev_gain;
    for i in 0..inp.w * inp.h {
        img.px[i * 4] *= r_gain;
        img.px[i * 4 + 1] *= ev_gain;
        img.px[i * 4 + 2] *= b_gain;
    }
    let corrected = img.clone();

    // 2a. Vignette.
    if params.vignette > 0.0 {
        for ly in 0..inp.h {
            for lx in 0..inp.w {
                let fx = (inp.x + lx) as f32 + 0.5;
                let fy = (inp.y + ly) as f32 + 0.5;
                let f = vignette_factor(fx, fy, full_w_f, full_h_f, params.vignette);
                let i = (ly * inp.w + lx) * 4;
                img.px[i] *= f;
                img.px[i + 1] *= f;
                img.px[i + 2] *= f;
            }
        }
    }

    // 2b. Edge softness: blend toward blurred copy by radial weight.
    if params.softness > 0.0 {
        let sigma = 0.0015 * short * params.softness;
        let blurred = blur_premul(&img, sigma);
        for ly in 0..inp.h {
            for lx in 0..inp.w {
                let fx = (inp.x + lx) as f32 + 0.5;
                let fy = (inp.y + ly) as f32 + 0.5;
                let w = radial_weight(fx, fy, full_w_f, full_h_f) * params.softness;
                if w <= 0.0 {
                    continue;
                }
                let i = (ly * inp.w + lx) * 4;
                for c in 0..3 {
                    img.px[i + c] += (blurred.px[i + c] - img.px[i + c]) * w;
                }
            }
        }
    }

    // 2c. Bloom: smooth bright mask, blurred, neutral add (gain <= 0.12).
    if params.bloom > 0.0 {
        let n = inp.w * inp.h;
        let mut mask = vec![0.0f32; n];
        for i in 0..n {
            let c = [img.px[i * 4], img.px[i * 4 + 1], img.px[i * 4 + 2], 1.0];
            let a = img.px[i * 4 + 3].clamp(0.0, 1.0);
            mask[i] = smoothstep(0.70, 1.15, luminance(&c)) * a;
        }
        let bm = blur_mask(&mask, inp.w, inp.h, 0.003 * short * params.bloom + 0.75);
        let g = 0.12 * params.bloom;
        for i in 0..n {
            let add = g * bm[i];
            img.px[i * 4] += add;
            img.px[i * 4 + 1] += add;
            img.px[i * 4 + 2] += add;
        }
    }

    // Physical bokeh runs once before stock halation; legacy stays after it.
    let lens = params.lens.as_ref();
    let physical_bokeh = lens.map_or(false, |l| l.thin_lens.is_some());
    if physical_bokeh {
        if let Some(lens) = lens {
            apply_bokeh(&mut img, ctx, lens, inp, full_w, full_h);
        }
    }

    // 3. Halation from the exposed/vignetted/softened image (before bloom is
    //    also acceptable; spec orders it after softening, before stock).
    if params.halation > 0.0 {
        if let Some(stock) = params.stock.as_ref() {
            if stock.halation_gain > 0.0 {
                let n = inp.w * inp.h;
                let mut mask = vec![0.0f32; n];
                for i in 0..n {
                    let c = [
                        img.px[i * 4],
                        img.px[i * 4 + 1],
                        img.px[i * 4 + 2],
                        1.0,
                    ];
                    let a = img.px[i * 4 + 3].clamp(0.0, 1.0);
                    mask[i] = smoothstep(0.65, 1.15, luminance(&c)) * a;
                }
                let bm = blur_mask(&mask, inp.w, inp.h, (0.005 * short).max(0.75));
                let g = stock.halation_gain * params.halation;
                let t = stock.halation_tint;
                for i in 0..n {
                    let add = g * bm[i];
                    img.px[i * 4] += t[0] * add;
                    img.px[i * 4 + 1] += t[1] * add;
                    img.px[i * 4 + 2] += t[2] * add;
                }
            }
        }
    }

    // 4. Legacy depth bokeh (Lens mode).
    if !physical_bokeh {
        if let Some(lens) = lens {
            apply_bokeh(&mut img, ctx, lens, inp, full_w, full_h);
        }
    }

    // Resolve the stock LUT once per tile.
    let lut: Option<&Lut> = params
        .stock
        .as_ref()
        .and_then(|s| s.lut_id)
        .and_then(|id| ctx.luts.get(&id));

    // Per-pixel stock response + grain + strength blend + encode, over the
    // OUTPUT rect only (tile core).
    let mut out_px = vec![0u8; out.w * out.h * 4];
    let ox0 = out.x - inp.x;
    let oy0 = out.y - inp.y;
    for oy in 0..out.h {
        for ox in 0..out.w {
            let lx = ox0 + ox;
            let ly = oy0 + oy;
            let i = (ly * inp.w + lx) * 4;
            let a = img.px[i + 3].clamp(0.0, 1.0);
            let rgb = if a <= 0.0 {
                [0.0, 0.0, 0.0]
            } else {
                let mut c = [img.px[i], img.px[i + 1], img.px[i + 2]];
                // 5. Stock response.
                if let Some(stock) = params.stock.as_ref() {
                    c = apply_stock(stock, lut, c);
                }
                // 6. Grain (anchored to full-frame coords).
                let g_amt = params
                    .stock
                    .as_ref()
                    .map(|s| params.grain * s.grain_amplitude)
                    .unwrap_or(0.0);
                if g_amt > 0.0 {
                    if let Some(stock) = params.stock.as_ref() {
                        let fx = (inp.x + lx) as f32 + 0.5;
                        let fy = (inp.y + ly) as f32 + 0.5;
                        let lum = luminance(&[c[0], c[1], c[2], 1.0]).clamp(0.0, 1.0);
                        let ach = value_noise_0(stock, params.seed, fx, fy, short);
                        for ch in 0..3 {
                            let n = if stock.grain_color <= 0.0 {
                                ach
                            } else {
                                let v = value_noise_ch(
                                    stock, params.seed, fx, fy, short, ch,
                                );
                                ach + (v - ach) * stock.grain_color
                            };
                            // Amplitude is specified in sRGB-encoded units: convert
                            // to a linear offset through the transfer slope so the
                            // grain looks uniform across tones.
                            let slope = encode_slope(lum).max(0.5);
                            c[ch] += n * params.grain * stock.grain_amplitude * response_shape_pub(stock, lum)
                                / slope;
                        }
                    }
                }
                // 7. Strength blend with the corrected base.
                if params.strength < 1.0 {
                    let b = [corrected.px[i], corrected.px[i + 1], corrected.px[i + 2]];
                    let t = params.strength;
                    c = [
                        b[0] + (c[0] - b[0]) * t,
                        b[1] + (c[1] - b[1]) * t,
                        b[2] + (c[2] - b[2]) * t,
                    ];
                }
                // Lens overlay visualization (post-look, pre-encode).
                if let Some(lens) = params.lens.as_ref() {
                    if lens.overlay > 0.0 {
                        let fx = (inp.x + lx) as f32 + 0.5;
                        let fy = (inp.y + ly) as f32 + 0.5;
                        c = overlay_color(c, lens, ctx, fx, fy, full_w, full_h);
                    }
                }
                [c[0].max(0.0), c[1].max(0.0), c[2].max(0.0)]
            };
            let o = (oy * out.w + ox) * 4;
            if a <= 0.0 {
                out_px[o] = 0;
                out_px[o + 1] = 0;
                out_px[o + 2] = 0;
                out_px[o + 3] = 0;
            } else {
                out_px[o] = encode_u8(rgb[0]);
                out_px[o + 1] = encode_u8(rgb[1]);
                out_px[o + 2] = encode_u8(rgb[2]);
                out_px[o + 3] = (a * 255.0).round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    out_px
}

fn apply_stock(stock: &crate::params::StockParams, lut: Option<&Lut>, c: [f32; 3]) -> [f32; 3] {
    match stock.kind {
        StockKind::Color => {
            let lum = c[0] * crate::color::LUMA[0]
                + c[1] * crate::color::LUMA[1]
                + c[2] * crate::color::LUMA[2];
            let scaled = if lum > 1e-6 {
                let e = encode_ext(lum.max(0.0));
                let y = tone::eval(&stock.tone, e);
                let target = decode(y);
                let k = (target / lum).clamp(0.0, 8.0);
                [c[0] * k, c[1] * k, c[2] * k]
            } else {
                [0.0, 0.0, 0.0]
            };
            apply_lut(lut, scaled.map(|v| v.max(0.0)))
        }
        StockKind::Mono => {
            let w = stock.mono_weights.unwrap_or([0.299, 0.587, 0.114]);
            let y = (c[0] * w[0] + c[1] * w[1] + c[2] * w[2]).max(0.0);
            let v = decode(tone::eval(&stock.tone, encode_ext(y)));
            [v, v, v]
        }
    }
}

// --- grain helpers (thin wrappers so pipeline tests read clearly) ---

fn response_shape_pub(stock: &crate::params::StockParams, lum: f32) -> f32 {
    let r = stock.grain_response;
    let l = lum.clamp(0.0, 1.0);
    if l < 0.4 {
        r[0] + (r[1] - r[0]) * (l / 0.4)
    } else {
        r[1] + (r[2] - r[1]) * ((l - 0.4) / 0.6)
    }
}

fn value_noise_0(
    stock: &crate::params::StockParams,
    seed: u32,
    fx: f32,
    fy: f32,
    short: f32,
) -> f32 {
    // Signed unit noise; amplitude applied by caller via response_shape_pub.
    signed_noise(stock, seed, fx, fy, short, 7)
}

fn value_noise_ch(
    stock: &crate::params::StockParams,
    seed: u32,
    fx: f32,
    fy: f32,
    short: f32,
    ch: usize,
) -> f32 {
    signed_noise(stock, seed, fx, fy, short, ch as u32)
}

fn signed_noise(
    stock: &crate::params::StockParams,
    seed: u32,
    fx: f32,
    fy: f32,
    short: f32,
    channel: u32,
) -> f32 {
    // Reuse grain_offset with lum = 0.4-shape-neutral then strip shaping:
    // easier to reproduce the signed core directly here via cell math.
    let cell = grain_cell_px(stock, short).max(0.25);
    let n = if cell < 1.0 {
        let mut acc = 0.0f32;
        for oy in 0..2 {
            for ox in 0..2 {
                acc += unit_noise(fx / cell + ox as f32 * 0.5, fy / cell + oy as f32 * 0.5, seed, channel);
            }
        }
        acc * 0.25
    } else {
        unit_noise(fx / cell, fy / cell, seed, channel)
    };
    (n - 0.5) * 2.0
}

fn unit_noise(gx: f32, gy: f32, seed: u32, channel: u32) -> f32 {
    // Same lattice as grain::value_noise (duplicated to keep this module
    // self-contained for the signed core).
    let x0 = gx.floor() as i64;
    let y0 = gy.floor() as i64;
    let fx = gx - x0 as f32;
    let fy = gy - y0 as f32;
    let sx = fx * fx * (3.0 - 2.0 * fx);
    let sy = fy * fy * (3.0 - 2.0 * fy);
    let a = hash2(x0, y0, seed, channel);
    let b = hash2(x0 + 1, y0, seed, channel);
    let c = hash2(x0, y0 + 1, seed, channel);
    let d = hash2(x0 + 1, y0 + 1, seed, channel);
    a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy
}

fn hash2(ix: i64, iy: i64, seed: u32, channel: u32) -> f32 {
    let mut z = (ix as u64).wrapping_mul(0x9E3779B97F4A7C15)
        ^ (iy as u64).wrapping_mul(0xBF58476D1CE4E5B9)
        ^ (seed as u64).wrapping_mul(0x94D049BB133111EB)
        ^ (channel as u64).wrapping_mul(0xA24BAED4963EE407);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58476D1CE4E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB);
    z ^= z >> 31;
    ((z >> 40) as f32) / 16_777_216.0
}

/// Resolve one frame pixel into `(signed_radius, protected, valid_depth)`.
fn lens_pixel_sample(
    ctx: &Context,
    lens: &crate::params::LensParams,
    fx: f32,
    fy: f32,
    full_w: usize,
    full_h: usize,
) -> (f32, bool, bool) {
    let depth = match ctx.depth {
        Some(d) => d,
        None => return (0.0, false, false),
    };
    let fw = full_w as f32;
    let fh = full_h as f32;
    let max_r = max_radius_px(lens, full_w, full_h);
    let rect = lens.depth_rect;
    let u = rect[0] + (fx / fw) * (rect[2] - rect[0]);
    let v = rect[1] + (fy / fh) * (rect[3] - rect[1]);
    if let Some(m) = ctx.mask {
        match m.nearest(u, v) {
            1 => return (0.0, true, true),
            2 => return (max_r, false, true),
            _ => {}
        }
    }
    let d = sample_depth_bilinear(Some(depth), rect, fx, fy, fw, fh);
    let valid = d.is_finite() && (lens.thin_lens.is_none() || (0.0..=1.0).contains(&d));
    if !valid {
        return (0.0, false, false);
    }
    (signed_coc_radius(lens, d, full_w, full_h), false, true)
}

/// Focus overlay: green = in focus, blue = far, red = near.
fn overlay_color(
    c: [f32; 3],
    lens: &crate::params::LensParams,
    ctx: &Context,
    fx: f32,
    fy: f32,
    full_w: usize,
    full_h: usize,
) -> [f32; 3] {
    let (r, protect, valid) = lens_pixel_sample(ctx, lens, fx, fy, full_w, full_h);
    if !valid {
        return c;
    }
    let target = if protect || r.abs() < 1.0 {
        [0.1, 0.9, 0.2]
    } else if r < 0.0 {
        [0.9, 0.2, 0.15]
    } else {
        [0.15, 0.35, 0.95]
    };
    let t = lens.overlay.clamp(0.0, 1.0);
    [
        c[0] + (target[0] - c[0]) * t,
        c[1] + (target[1] - c[1]) * t,
        c[2] + (target[2] - c[2]) * t,
    ]
}

/// Depth-dependent aperture scatter. Operates in place on the tile.
fn apply_bokeh(
    img: &mut Img,
    ctx: &Context,
    lens: &crate::params::LensParams,
    inp: &Rect,
    full_w: usize,
    full_h: usize,
) {
    let max_r = max_radius_px(lens, full_w, full_h);
    if ctx.depth.is_none() || max_r <= 0.5 {
        return;
    }
    let n = inp.w * inp.h;
    let mut radii = vec![0.0f32; n];
    let mut protect = vec![false; n];
    for ly in 0..inp.h {
        for lx in 0..inp.w {
            let fx = (inp.x + lx) as f32 + 0.5;
            let fy = (inp.y + ly) as f32 + 0.5;
            let i = ly * inp.w + lx;
            let (r, p, _) = lens_pixel_sample(ctx, lens, fx, fy, full_w, full_h);
            radii[i] = r;
            protect[i] = p;
        }
    }
    if lens.thin_lens.is_some() {
        crate::aperture::render_capped(img, &radii, &protect, lens, max_r);
    } else {
        crate::aperture::render(img, &radii, &protect, lens);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::params::{LensParams, ThinLensParams};

    fn neutral_params() -> EngineParams {
        EngineParams {
            exposure_ev: 0.0,
            warmth: 0.0,
            strength: 1.0,
            vignette: 0.0,
            softness: 0.0,
            bloom: 0.0,
            halation: 0.0,
            grain: 0.0,
            stock: None,
            seed: 1,
            lens: None,
        }
    }

    fn color_stock() -> crate::params::StockParams {
        crate::params::StockParams {
            kind: StockKind::Color,
            lut_id: None,
            tone: vec![[0.0, 0.0], [1.0, 1.0]],
            mono_weights: None,
            grain_size: 1.5,
            grain_amplitude: 0.0,
            grain_response: [1.0, 1.0, 1.0],
            grain_color: 0.0,
            halation_tint: [1.0, 0.24, 0.07],
            halation_gain: 0.22,
        }
    }

    fn lens_params(radius_scale: f32, max_radius_frac: f32, thin_lens: Option<ThinLensParams>) -> LensParams {
        LensParams {
            focus: 0.5, focus_range: 0.0, radius_scale, max_radius_frac,
            blades: 0, blade_rotation: 0.0, roundness: 1.0,
            depth_rect: [0.0, 0.0, 1.0, 1.0], overlay: 0.0, thin_lens,
        }
    }

    fn point_input(w: usize, h: usize) -> Vec<u8> {
        let mut v = vec![0u8; w * h * 4];
        for px in v.chunks_exact_mut(4) { px[3] = 255; }
        let i = ((h / 2) * w + w / 2) * 4;
        v[i..i + 4].copy_from_slice(&[255, 255, 255, 255]);
        v
    }

    fn gradient(w: usize, h: usize) -> Vec<u8> {
        let mut v = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                v[i] = ((x * 255 / w.max(1)) as u8).max(1);
                v[i + 1] = ((y * 255 / h.max(1)) as u8).max(1);
                v[i + 2] = 128;
                v[i + 3] = 255;
            }
        }
        v
    }

    #[test]
    fn zero_strength_preserves_normalized_source() {
        // Neutral controls at 0% strength: visible normalized source pixels.
        let p = EngineParams {
            strength: 0.0,
            exposure_ev: 0.5,
            ..neutral_params()
        }
        .sanitized();
        let (w, h) = (48, 32);
        let input = gradient(w, h);
        let ctx = Context {
            luts: &HashMap::new(),
            depth: None,
            mask: None,
        };
        let inp = Rect { x: 0, y: 0, w, h };
        let out = render_tile(&ctx, &p, w, h, &inp, &input, &Rect { x: 0, y: 0, w, h });
        for i in 0..w * h {
            // exposure +0.5EV brightens; check output differs from input but is sane.
            assert!(out[i * 4 + 3] == 255);
            assert!(out[i * 4] >= input[i * 4] || input[i * 4] > 250);
        }
        // Bit-exact check of one pixel against the exposure math.
        let lin = decode_u8(input[0]) * 2f32.powf(0.5);
        assert_eq!(out[0], encode_u8(lin));
    }

    #[test]
    fn transparent_edges_stay_clean() {
        let p = neutral_params().sanitized();
        let (w, h) = (24, 24);
        let mut input = vec![0u8; w * h * 4];
        // Opaque center block.
        for y in 8..16 {
            for x in 8..16 {
                let i = (y * w + x) * 4;
                input[i] = 200;
                input[i + 1] = 100;
                input[i + 2] = 50;
                input[i + 3] = 255;
            }
        }
        let ctx = Context {
            luts: &HashMap::new(),
            depth: None,
            mask: None,
        };
        let p2 = EngineParams {
            softness: 1.0,
            bloom: 1.0,
            ..neutral_params()
        }
        .sanitized();
        let inp = Rect { x: 0, y: 0, w, h };
        let out = render_tile(&ctx, &p2, w, h, &inp, &input, &Rect { x: 0, y: 0, w, h });
        // Far corner stays fully transparent with zero RGB.
        let c = (2 * w + 2) * 4;
        assert_eq!(out[c + 3], 0);
        assert_eq!(out[c], 0);
        assert_eq!(out[c + 1], 0);
        assert_eq!(out[c + 2], 0);
        let _ = p;
    }

    #[test]
    fn tile_parity() {
        let p = EngineParams {
            vignette: 0.7,
            softness: 0.6,
            bloom: 0.5,
            grain: 0.8,
            stock: Some(crate::params::StockParams {
                kind: StockKind::Color,
                lut_id: None,
                tone: vec![[0.0, 0.0], [0.35, 0.3], [0.8, 0.82], [1.25, 1.0]],
                mono_weights: None,
                grain_size: 1.5,
                grain_amplitude: 0.04,
                grain_response: [1.0, 0.8, 0.4],
                grain_color: 0.5,
                halation_tint: [1.0, 0.24, 0.07],
                halation_gain: 0.18,
            }),
            halation: 0.9,
            exposure_ev: 0.3,
            warmth: 0.2,
            ..neutral_params()
        }
        .sanitized();
        let (w, h) = (96, 64);
        let input = gradient(w, h);
        let ctx = Context {
            luts: &HashMap::new(),
            depth: None,
            mask: None,
        };
        let full = Rect { x: 0, y: 0, w, h };
        let whole = render_tile(&ctx, &p, w, h, &full, &input, &full);
        // Two overlapping tiles with the required margin.
        let m = margin(&p, w, h);
        for sizes in [[48, 64], [96, 32], [37, 41]] {
            let (tw, th) = (sizes[0], sizes[1]);
            let mut tiled = vec![0u8; w * h * 4];
            let mut y = 0;
            while y < h {
                let mut x = 0;
                let oh = th.min(h - y);
                while x < w {
                    let ow = tw.min(w - x);
                    let ix = x.saturating_sub(m);
                    let iy = y.saturating_sub(m);
                    let iw = (x + ow + m).min(w) - ix;
                    let ih = (y + oh + m).min(h) - iy;
                    let mut tile_in = vec![0u8; iw * ih * 4];
                    for ty in 0..ih {
                        let s = ((iy + ty) * w + ix) * 4;
                        let d = (ty * iw) * 4;
                        tile_in[d..d + iw * 4].copy_from_slice(&input[s..s + iw * 4]);
                    }
                    let o = render_tile(
                        &ctx,
                        &p,
                        w,
                        h,
                        &Rect { x: ix, y: iy, w: iw, h: ih },
                        &tile_in,
                        &Rect { x, y, w: ow, h: oh },
                    );
                    for ty in 0..oh {
                        let s = ty * ow * 4;
                        let d = ((y + ty) * w + x) * 4;
                        tiled[d..d + ow * 4].copy_from_slice(&o[s..s + ow * 4]);
                    }
                    x += ow;
                }
                y += oh;
            }
            let mut worst = 0u8;
            for i in 0..w * h * 4 {
                worst = worst.max(whole[i].abs_diff(tiled[i]));
            }
            assert!(worst <= 1, "tile {tw}x{th}: worst {worst}");
        }
    }

    #[test]
    fn grain_is_repeatable() {
        let p = EngineParams {
            grain: 1.0,
            stock: Some(crate::params::StockParams {
                kind: StockKind::Mono,
                lut_id: None,
                tone: vec![[0.0, 0.0], [1.0, 1.0]],
                mono_weights: Some([0.299, 0.587, 0.114]),
                grain_size: 1.5,
                grain_amplitude: 0.04,
                grain_response: [1.0, 1.0, 1.0],
                grain_color: 0.0,
                halation_tint: [1.0, 1.0, 1.0],
                halation_gain: 0.0,
            }),
            ..neutral_params()
        }
        .sanitized();
        let (w, h) = (40, 30);
        let input = gradient(w, h);
        let ctx = Context {
            luts: &HashMap::new(),
            depth: None,
            mask: None,
        };
        let full = Rect { x: 0, y: 0, w, h };
        let a = render_tile(&ctx, &p, w, h, &full, &input, &full);
        let b = render_tile(&ctx, &p, w, h, &full, &input, &full);
        assert_eq!(a, b);
        // Mono grain is achromatic.
        for i in 0..w * h {
            assert_eq!(a[i * 4], a[i * 4 + 1]);
            assert_eq!(a[i * 4 + 1], a[i * 4 + 2]);
        }
    }

    #[test]
    fn grain_matches_encoded_amplitude() {
        // Flat 0.46-encoded gray (~0.18 linear): grain at 1.0 with amplitude
        // 0.04 and flat response must deviate by ~0.04 encoded units, not by
        // 0.04 linear (which would read ~10x stronger).
        let p = EngineParams {
            grain: 1.0,
            stock: Some(crate::params::StockParams {
                kind: StockKind::Color,
                lut_id: None,
                tone: vec![[0.0, 0.0], [1.0, 1.0]],
                mono_weights: None,
                grain_size: 1.5,
                grain_amplitude: 0.04,
                grain_response: [1.0, 1.0, 1.0],
                grain_color: 0.0,
                halation_tint: [1.0, 0.24, 0.07],
                halation_gain: 0.0,
            }),
            ..neutral_params()
        }
        .sanitized();
        let (w, h) = (64, 64);
        let mut input = vec![0u8; w * h * 4];
        for i in 0..w * h {
            input[i * 4] = 118;
            input[i * 4 + 1] = 118;
            input[i * 4 + 2] = 118;
            input[i * 4 + 3] = 255;
        }
        let ctx = Context {
            luts: &HashMap::new(),
            depth: None,
            mask: None,
        };
        let full = Rect { x: 0, y: 0, w, h };
        let out = render_tile(&ctx, &p, w, h, &full, &input, &full);
        let mut worst = 0i32;
        for i in 0..w * h {
            worst = worst.max((out[i * 4] as i32 - 118).abs());
        }
        assert!(worst <= 14, "worst {worst}");
        assert!(worst >= 2, "grain invisible? worst {worst}");
    }

    #[test]
    fn halation_decays_with_distance() {
        // Bright pixel on black: halo must fade with distance.
        let p = EngineParams {
            halation: 1.0,
            stock: Some(crate::params::StockParams {
                kind: StockKind::Color,
                lut_id: None,
                tone: vec![[0.0, 0.0], [1.0, 1.0]],
                mono_weights: None,
                grain_size: 1.5,
                grain_amplitude: 0.0,
                grain_response: [1.0, 1.0, 1.0],
                grain_color: 0.0,
                halation_tint: [1.0, 0.24, 0.07],
                halation_gain: 0.18,
            }),
            ..neutral_params()
        }
        .sanitized();
        let (w, h) = (64, 64);
        let mut input = vec![0u8; w * h * 4];
        for y in 30..34 {
            for x in 30..34 {
                let i = (y * w + x) * 4;
                input[i] = 255;
                input[i + 1] = 255;
                input[i + 2] = 255;
                input[i + 3] = 255;
            }
        }
        let ctx = Context {
            luts: &HashMap::new(),
            depth: None,
            mask: None,
        };
        let full = Rect { x: 0, y: 0, w, h };
        let out = render_tile(&ctx, &p, w, h, &full, &input, &full);
        let near = out[((28 * w) + 28) * 4] as i32;
        let far = out[((8 * w) + 8) * 4] as i32;
        assert!(near >= far, "near {near} far {far}");
    }
    #[test]
    fn physical_tiling_and_native_detail_match_full_frame() {
        let mut lens = lens_params(0.0, 0.015, Some(ThinLensParams { focal_mm: 50.0, f_number: 2.0, gate_width_mm: 36.0, near_m: 1.5 }));
        lens.focus = 0.55; lens.focus_range = 0.1; lens.blades = 6;
        lens.blade_rotation = 0.2; lens.roundness = 0.9; lens.depth_rect = [0.08, 0.06, 0.82, 0.92];
        let p = EngineParams { exposure_ev: 0.15, vignette: 0.4, softness: 1.0, bloom: 0.5, halation: 0.9, stock: Some(color_stock()), lens: Some(lens), ..neutral_params() }.sanitized();
        let (w, h) = (1024, 768);
        let mut input = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                let edge = x < 32 || y < 32 || x >= w - 20 || y >= h - 20;
                if edge { input[i..i + 3].copy_from_slice(&[255, 60, 30]); continue; }
                input[i + 3] = 255;
                let rgb = if (470..550).contains(&x) && (160..600).contains(&y) { [255, 252, 240] }
                    else { [(20 + x * 170 / w) as u8, (30 + y * 140 / h) as u8, 80] };
                input[i..i + 3].copy_from_slice(&rgb);
            }
        }
        let (mw, mh) = (128, 96);
        let (mut depth_data, mut mask_data) = (vec![0.0f32; mw * mh], vec![0u8; mw * mh]);
        for y in 0..mh {
            for x in 0..mw {
                let k = y * mw + x;
                depth_data[k] = if x >= mw / 2 { 0.95 } else { 0.15 + 0.25 * y as f32 / mh as f32 };
                if (64..72).contains(&x) && (60..68).contains(&y) { depth_data[k] = f32::NAN; }
                if (20..28).contains(&x) { mask_data[k] = 1; }
                else if (90..98).contains(&x) { mask_data[k] = 2; }
            }
        }
        let depth = DepthMap::new(mw, mh, depth_data).unwrap();
        let mask = MaskMap::new(mw, mh, mask_data).unwrap();
        let ctx = Context { luts: &HashMap::new(), depth: Some(&depth), mask: Some(&mask) };
        let m = margin(&p, w, h);
        let region = |ox: usize, oy: usize, ow: usize, oh: usize, mg: usize| {
            let (ix, iy) = (ox.saturating_sub(mg), oy.saturating_sub(mg));
            let (iw, ih) = ((ox + ow + mg).min(w) - ix, (oy + oh + mg).min(h) - iy);
            let mut tin = vec![0u8; iw * ih * 4];
            for ty in 0..ih {
                let s = ((iy + ty) * w + ix) * 4;
                tin[ty * iw * 4..][..iw * 4].copy_from_slice(&input[s..s + iw * 4]);
            }
            render_tile(&ctx, &p, w, h, &Rect { x: ix, y: iy, w: iw, h: ih }, &tin, &Rect { x: ox, y: oy, w: ow, h: oh })
        };
        let whole = region(0, 0, w, h, 0);
        let mut tiled = vec![0u8; w * h * 4];
        for y in (0..h).step_by(512) {
            for x in (0..w).step_by(512) {
                let (ow, oh) = (512.min(w - x), 512.min(h - y));
                let o = region(x, y, ow, oh, m);
                for ty in 0..oh {
                    tiled[((y + ty) * w + x) * 4..][..ow * 4].copy_from_slice(&o[ty * ow * 4..][..ow * 4]);
                }
            }
        }
        let worst = whole.iter().zip(&tiled).map(|(a, b)| a.abs_diff(*b)).max().unwrap();
        assert!(worst <= 1, "tiled vs full worst {worst}");
        let (cx, cy, cw, ch) = (140, 100, 360, 260);
        let detail = region(cx, cy, cw, ch, m);
        let mut worst_detail = 0u8;
        for y in 0..ch {
            let (a, b) = (&whole[((cy + y) * w + cx) * 4..][..cw * 4], &detail[y * cw * 4..][..cw * 4]);
            for (p, q) in a.iter().zip(b) { worst_detail = worst_detail.max(p.abs_diff(*q)); }
        }
        assert!(worst_detail <= 1, "detail vs full worst {worst_detail}");
    }

    #[test]
    fn physical_overlay_respects_masks_focus_band_and_invalid_depth() {
        let mut lens = lens_params(0.0, 0.04, Some(ThinLensParams { focal_mm: 200.0, f_number: 2.8, gate_width_mm: 36.0, near_m: 1.5 }));
        lens.focus_range = 0.5; lens.overlay = 1.0;
        let depth = DepthMap::new(3, 1, vec![1.0, 0.5, 0.0]).unwrap();
        let luts = HashMap::new();
        let base = [0.2, 0.2, 0.2];
        let ctx = Context { luts: &luts, depth: Some(&depth), mask: None };
        let at = |ctx: &Context, x: f32| overlay_color(base, &lens, ctx, x, 50.0, 150, 100);
        let (near, mid, far) = (at(&ctx, 25.0), at(&ctx, 75.0), at(&ctx, 125.0));
        assert!(near[0] > near[1] && near[0] > near[2], "near {near:?}");
        assert!(mid[1] > mid[0] && mid[1] > mid[2], "focus {mid:?}");
        assert!(far[2] > far[0] && far[2] > far[1], "far {far:?}");
        let mask = MaskMap::new(3, 1, vec![1, 2, 0]).unwrap();
        let masked = Context { luts: &luts, depth: Some(&depth), mask: Some(&mask) };
        let prot = at(&masked, 25.0);
        let forced = at(&masked, 75.0);
        assert!(prot[1] > prot[0] && prot[1] > prot[2], "protect {prot:?}");
        assert!(forced[2] > forced[0], "force overlay {forced:?}");
        let flat = DepthMap::new(1, 1, vec![1.0]).unwrap();
        let c1 = Context { luts: &luts, depth: Some(&flat), mask: None };
        let mut legacy = lens.clone();
        legacy.thin_lens = None; legacy.radius_scale = 0.06;
        let lp = overlay_color(base, &legacy, &c1, 50.0, 50.0, 100, 100);
        let pp = overlay_color(base, &lens, &c1, 50.0, 50.0, 100, 100);
        assert!(lp[1] > lp[0], "legacy focus band must stay green {lp:?}");
        assert!(pp[0] > pp[1], "physical must bypass focus_range {pp:?}");
        let nan = DepthMap::new(1, 1, vec![f32::NAN]).unwrap();
        let cn = Context { luts: &luts, depth: Some(&nan), mask: None };
        assert_eq!(overlay_color(base, &lens, &cn, 50.0, 50.0, 100, 100), base);
        // Legacy radius_scale <= 0 must still honor a force mask in overlay and scatter.
        let fmask = MaskMap::new(1, 1, vec![2]).unwrap();
        let cf = Context { luts: &luts, depth: Some(&flat), mask: Some(&fmask) };
        let mut legacy_force = lens_params(0.0, 0.05, None);
        legacy_force.overlay = 1.0;
        let fo = overlay_color(base, &legacy_force, &cf, 50.0, 50.0, 100, 100);
        assert!(fo[2] > fo[0], "legacy forced overlay {fo:?}");
        let (w, h) = (64, 64);
        let input = point_input(w, h);
        let full = Rect { x: 0, y: 0, w, h };
        let scatter_lens = LensParams { overlay: 0.0, ..legacy_force.clone() };
        let p = EngineParams { stock: Some(color_stock()), lens: Some(scatter_lens), ..neutral_params() }.sanitized();
        let out = render_tile(&cf, &p, w, h, &full, &input, &full);
        let nb = ((h / 2) * w + w / 2 + 2) * 4;
        assert!(out[nb] > 1, "legacy force mask must scatter, got {}", out[nb]);
        let c0 = Context { luts: &luts, depth: Some(&flat), mask: None };
        let plain = render_tile(&c0, &p, w, h, &full, &input, &full);
        assert_eq!(plain[nb], 0, "without force mask radius_scale=0 must stay sharp");
    }

    #[test]
    fn physical_bokeh_executes_before_halation_and_legacy_stays_after() {
        let (w, h) = (64, 64);
        let input = point_input(w, h);
        let depth = DepthMap::new(1, 1, vec![0.0]).unwrap();
        let ctx = Context { luts: &HashMap::new(), depth: Some(&depth), mask: None };
        let full = Rect { x: 0, y: 0, w, h };
        let mut plens = lens_params(0.0, 0.05, Some(ThinLensParams { focal_mm: 200.0, f_number: 1.4, gate_width_mm: 36.0, near_m: 2.0 }));
        plens.focus_range = 0.5;
        let phys = |halation: f32| EngineParams { halation, stock: Some(color_stock()), lens: Some(plens.clone()), ..neutral_params() }.sanitized();
        let p_off = render_tile(&ctx, &phys(0.0), w, h, &full, &input, &full);
        let p_on = render_tile(&ctx, &phys(1.0), w, h, &full, &input, &full);
        assert_eq!(p_on, p_off, "physical bokeh must precede halation");
        let plain = EngineParams { stock: Some(color_stock()), ..neutral_params() }.sanitized();
        let no_lens = render_tile(&ctx, &plain, w, h, &full, &input, &full);
        let nb = ((h / 2) * w + w / 2 + 2) * 4;
        assert!(p_off[nb] > no_lens[nb] + 1, "physical bokeh did not execute: {} vs {}", p_off[nb], no_lens[nb]);
        let legacy = lens_params(0.1, 0.05, None);
        let leg = |halation: f32| EngineParams { halation, stock: Some(color_stock()), lens: Some(legacy.clone()), ..neutral_params() }.sanitized();
        let l_off = render_tile(&ctx, &leg(0.0), w, h, &full, &input, &full);
        let l_on = render_tile(&ctx, &leg(1.0), w, h, &full, &input, &full);
        let worst = l_off.iter().zip(&l_on).map(|(a, b)| a.abs_diff(*b)).max().unwrap();
        assert!(worst > 2, "legacy halation must precede bokeh (diff {worst})");
    }

    #[test]
    fn transparent_pixels_do_not_leak_through_filters() {
        let (w, h) = (48, 48);
        let make = |clear: u8| {
            let mut v = vec![0u8; w * h * 4];
            for (i, px) in v.chunks_exact_mut(4).enumerate() {
                let (x, y) = (i % w, i / w);
                if (16..32).contains(&x) && (16..32).contains(&y) { px.copy_from_slice(&[240, 240, 240, 255]); }
                else { px[..3].copy_from_slice(&[clear, clear / 2, clear / 3]); }
            }
            v
        };
        let lens = lens_params(0.0, 0.04, Some(ThinLensParams { focal_mm: 200.0, f_number: 2.8, gate_width_mm: 36.0, near_m: 1.5 }));
        let p = EngineParams { bloom: 1.0, halation: 1.0, stock: Some(color_stock()), lens: Some(lens), ..neutral_params() }.sanitized();
        let depth = DepthMap::new(1, 1, vec![0.9]).unwrap();
        let ctx = Context { luts: &HashMap::new(), depth: Some(&depth), mask: None };
        let full = Rect { x: 0, y: 0, w, h };
        let a = render_tile(&ctx, &p, w, h, &full, &make(0), &full);
        let b = render_tile(&ctx, &p, w, h, &full, &make(255), &full);
        assert_eq!(a, b);
    }

    #[test]
    fn physical_three_plane_scene_keeps_bg_off_subject_and_allows_fg_spill() {
        let (w, h) = (120, 80);
        let lens = lens_params(0.0, 0.05, Some(ThinLensParams { focal_mm: 50.0, f_number: 1.0, gate_width_mm: 36.0, near_m: 0.5 }));
        let full = Rect { x: 0, y: 0, w, h };
        // Background in far-outer then far-inner, sharp dark subject, near foreground.
        for bg_depth in [0.0f32, 0.28] {
            let (mut input, mut depth_data) = (vec![0u8; w * h * 4], vec![0.0f32; w * h]);
            for (i, px) in input.chunks_exact_mut(4).enumerate() {
                let (rgb, d) = if i / w < 24 { ([255u8, 255, 255], bg_depth) } else if i / w < 56 { ([20u8, 20, 60], 0.5) } else { ([255u8, 0, 0], 1.0) };
                px[..3].copy_from_slice(&rgb);
                px[3] = 255; depth_data[i] = d;
            }
            let depth = DepthMap::new(w, h, depth_data).unwrap(); let luts = HashMap::new();
            let ctx = Context { luts: &luts, depth: Some(&depth), mask: None };
            let p = EngineParams { stock: Some(color_stock()), lens: Some(lens.clone()), ..neutral_params() }.sanitized();
            let out = render_tile(&ctx, &p, w, h, &full, &input, &full);
            let at = |x: usize, y: usize, ch: usize| out[((y * w + x) * 4) + ch] as i32;
            for ch in 0..3 {
                let want = input[((25 * w + 60) * 4) + ch] as i32;
                assert!((at(60, 25, ch) - want).abs() <= 2, "bg depth {bg_depth} leaked into sharp subject ch{ch}: {} vs {want}", at(60, 25, ch));
            }
            let base = input[(54 * w + 60) * 4] as i32;
            assert!(at(60, 54, 0) > base + 30, "foreground blur did not cover subject edge: {} vs {base}", at(60, 54, 0));
        }
    }

    #[test]
    fn physical_band_transition_has_no_hard_seam() {
        let (w, h) = (120, 80);
        let mut base = lens_params(0.0, 0.05, Some(ThinLensParams { focal_mm: 50.0, f_number: 1.0, gate_width_mm: 36.0, near_m: 0.5 }));
        base.focus_range = 0.0;
        let (mut input, mut depth_data) = (vec![0u8; w * h * 4], vec![0.0f32; w * h]);
        for (i, px) in input.chunks_exact_mut(4).enumerate() {
            let v = if i % w < 60 { 200 } else { 0 };
            px[..3].copy_from_slice(&[v, v, v]);
            px[3] = 255;
            depth_data[i] = if i % w < 60 { 0.10 } else { 0.35 };
        }
        let depth = DepthMap::new(w, h, depth_data).unwrap();
        let luts = HashMap::new();
        let ctx = Context { luts: &luts, depth: Some(&depth), mask: None };
        let full = Rect { x: 0, y: 0, w, h };
        let (mut prev, mut worst): (Option<Vec<u8>>, u8) = (None, 0);
        for step in 0..=83 {
            let mut lens = base.clone();
            lens.focus = 0.40 + 0.003 * step as f32;
            let p = EngineParams { stock: Some(color_stock()), lens: Some(lens), ..neutral_params() }.sanitized();
            let out = render_tile(&ctx, &p, w, h, &full, &input, &full);
            if let Some(prev) = prev { worst = worst.max(prev.iter().zip(&out).map(|(a, b)| a.abs_diff(*b)).max().unwrap()); }
            prev = Some(out);
        }
        assert!(worst <= 25, "hard seam while focus crosses blur band: step diff {worst}");
    }

    #[test]
    fn physical_focus_crossing_r0_between_inner_bands_is_continuous() {
        let (w, h) = (120, 80);
        let mut base = lens_params(0.0, 0.05, Some(ThinLensParams { focal_mm: 50.0, f_number: 1.0, gate_width_mm: 36.0, near_m: 0.5 }));
        base.focus_range = 0.0;
        let (mut input, mut depth_data) = (vec![0u8; w * h * 4], vec![0.0f32; w * h]);
        for (i, px) in input.chunks_exact_mut(4).enumerate() {
            let (rgb, d) = if i / w < 24 { ([255u8, 255, 255], 0.28) } else if i / w < 56 { ([20u8, 20, 60], 0.5) } else { ([255u8, 0, 0], 0.68) };
            px[..3].copy_from_slice(&rgb);
            px[3] = 255; depth_data[i] = d;
        }
        let depth = DepthMap::new(w, h, depth_data).unwrap(); let luts = HashMap::new();
        let ctx = Context { luts: &luts, depth: Some(&depth), mask: None };
        let full = Rect { x: 0, y: 0, w, h };
        let (mut prev, mut worst): (Option<Vec<u8>>, u8) = (None, 0);
        for step in 0..=16 {
            let mut lens = base.clone();
            lens.focus = 0.496 + 0.0005 * step as f32;
            let p = EngineParams { stock: Some(color_stock()), lens: Some(lens), ..neutral_params() }.sanitized();
            let out = render_tile(&ctx, &p, w, h, &full, &input, &full);
            if let Some(prev) = prev { worst = worst.max(prev.iter().zip(&out).map(|(a, b)| a.abs_diff(*b)).max().unwrap()); }
            prev = Some(out);
        }
        assert!(worst <= 2, "seam while focus crosses r=0 next to inner bands: step diff {worst}");
    }

    #[test]
    fn margin_ignores_invalid_lens_radius_cap() {
        let base = EngineParams { softness: 1.0, ..neutral_params() }.sanitized();
        let m = |frac: f32| {
            let mut p = base.clone();
            p.lens = Some(lens_params(0.06, frac, None));
            margin(&p, 1600, 1200)
        };
        let clean = m(0.0);
        assert!(clean > 0);
        assert_eq!(m(-1.0), clean);
        assert_eq!(m(f32::NAN), clean);
        assert_eq!(m(f32::INFINITY), clean);
        assert!(m(0.05) > clean);
    }
}
