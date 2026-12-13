//! The film render pipeline (spec §6, processing order).
//!
//! 1. Normalize + correct: decode sRGB, apply Exposure (2^EV) and Warmth.
//! 2. Lens effects: vignette, edge softness, neutral bloom.
//! 3. Halation: soft-threshold luminance mask, blurred, warm-tinted add.
//! 4. Depth bokeh (Lens mode): banded gather blur with protected focus layer.
//! 5. Stock response: tone curve -> LUT (color) or mono weights + mono tone.
//! 6. Grain: seeded, anchored, luminance-shaped.
//! 7. Blend with the corrected base at Strength, clamp, encode, quantize.
//!
//! Everything runs on straight-alpha linear RGB. Spatial filters use
//! alpha-weighted (premultiplied) sampling so transparent edges never bleed.

use crate::blur::{blur_mask, blur_premul, Img};
use crate::color::{decode, decode_u8, encode_ext, encode_u8, luminance, smoothstep};
use crate::grain::{cell_px as grain_cell_px, encode_slope};
use crate::lens::{coc_radius, radial_weight, sample_depth_bilinear, vignette_factor, DepthMap, MaskMap, BOKEH_BANDS};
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

/// Input margin (px) required around an output tile for these params at this
/// render size: sum of the 3-sigma supports on the longest dependent chain
/// plus the bokeh cap, plus 2 px of slack.
pub fn margin(params: &EngineParams, full_w: usize, full_h: usize) -> usize {
    let short = full_w.min(full_h) as f32;
    let mut m = 0.0f32;
    if params.softness > 0.0 {
        m += 3.0 * 0.0015 * short * params.softness;
    }
    if params.bloom > 0.0 {
        m += 3.0 * 0.003 * short * params.bloom;
    }
    if params.halation > 0.0 {
        if let Some(s) = params.stock.as_ref() {
            if s.halation_gain > 0.0 {
                m += 3.0 * 0.005 * short;
            }
        }
    }
    if let Some(lens) = params.lens.as_ref() {
        m += lens.max_radius_frac * short + 3.0 * (lens.max_radius_frac * short * 0.5);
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
            mask[i] = smoothstep(0.70, 1.15, luminance(&c));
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
                    mask[i] = smoothstep(0.65, 1.15, luminance(&c));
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

    // 4. Depth bokeh (Lens mode).
    if let Some(lens) = params.lens.as_ref() {
        apply_bokeh(&mut img, ctx, lens, inp, full_w_f, full_h_f, short);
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
                        let d = sample_depth_bilinear(
                            ctx.depth,
                            lens.depth_rect,
                            fx,
                            fy,
                            full_w_f,
                            full_h_f,
                        );
                        c = overlay_color(c, lens, d);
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

/// Focus overlay: green = in focus, blue = far, red = near.
fn overlay_color(c: [f32; 3], lens: &crate::params::LensParams, d: f32) -> [f32; 3] {
    if !d.is_finite() {
        return c;
    }
    let sep = (d - lens.focus).abs();
    let target = if sep <= lens.focus_range {
        [0.1, 0.9, 0.2]
    } else if d > lens.focus {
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

/// Banded bokeh gather blur. Operates in place on the tile.
fn apply_bokeh(
    img: &mut Img,
    ctx: &Context,
    lens: &crate::params::LensParams,
    inp: &Rect,
    full_w: f32,
    full_h: f32,
    short: f32,
) {
    let depth = match ctx.depth {
        Some(d) => d,
        None => return,
    };
    let max_r = lens.max_radius_frac * short;
    if max_r <= 0.5 || lens.radius_scale <= 0.0 {
        return;
    }
    // Representative radii for bands 1..NB-1 (band 0 = sharp).
    let mut band_sigma = vec![0.0f32; BOKEH_BANDS];
    for k in 1..BOKEH_BANDS {
        band_sigma[k] = max_r * (k as f32) / ((BOKEH_BANDS - 1) as f32) * 0.5;
    }
    // Blurred copies (premultiplied pipeline inside blur_premul).
    let mut bands: Vec<Img> = Vec::with_capacity(BOKEH_BANDS);
    bands.push(img.clone());
    for k in 1..BOKEH_BANDS {
        bands.push(blur_premul(&bands[0], band_sigma[k]));
    }
    let n = inp.w * inp.h;
    let mut radii = vec![0.0f32; n];
    let mut protect = vec![false; n];
    for ly in 0..inp.h {
        for lx in 0..inp.w {
            let fx = (inp.x + lx) as f32 + 0.5;
            let fy = (inp.y + ly) as f32 + 0.5;
            let u = lens.depth_rect[0] + (fx / full_w) * (lens.depth_rect[2] - lens.depth_rect[0]);
            let v = lens.depth_rect[1] + (fy / full_h) * (lens.depth_rect[3] - lens.depth_rect[1]);
            let i = ly * inp.w + lx;
            if let Some(m) = ctx.mask {
                match m.nearest(u, v) {
                    1 => {
                        protect[i] = true;
                        continue;
                    }
                    2 => {
                        radii[i] = max_r;
                        continue;
                    }
                    _ => {}
                }
            }
            let dd = sample_depth_bilinear(Some(depth), lens.depth_rect, fx, fy, full_w, full_h);
            let (r, _) = coc_radius(lens, dd, short);
            radii[i] = r;
        }
    }
    // Composite: trilinear between sharp and band blurs.
    // amount = f/(BANDS-1); value = lerp(sharp, bandInterp, amount).
    for ly in 0..inp.h {
        for lx in 0..inp.w {
            let i = (ly * inp.w + lx) * 4;
            let p = ly * inp.w + lx;
            if protect[p] || radii[p] <= 0.0 {
                continue;
            }
            if img.px[i + 3] <= 0.0 {
                continue;
            }
            let f = (radii[p] / max_r * ((BOKEH_BANDS - 1) as f32))
                .clamp(0.0, (BOKEH_BANDS - 1) as f32);
            let k = (f as usize).min(BOKEH_BANDS - 2);
            let t = f - k as f32;
            let amount = f / ((BOKEH_BANDS - 1) as f32);
            for c in 0..3 {
                let sharp = bands[0].px[i + c];
                let bk =
                    bands[k].px[i + c] + (bands[k + 1].px[i + c] - bands[k].px[i + c]) * t;
                img.px[i + c] = sharp + (bk - sharp) * amount;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
