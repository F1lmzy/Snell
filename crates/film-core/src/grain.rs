//! Seeded, full-frame-anchored film grain.
//!
//! Grain is a value-noise field over a lattice whose cell size scales with the
//! full render's short edge (`grain_size` px on a 3000 px short edge). The
//! lattice is addressed in full-frame coordinates, so grain stays fixed
//! across parameter changes, panning and tiling. A per-image seed chosen at
//! import decorrelates images.
//!
//! When the grain cell is sub-pixel (downscaled previews) we average 2x2
//! jittered taps so previews don't shimmer.

use crate::params::StockParams;

/// Deterministic 2D lattice hash -> [0, 1).
fn hash2(ix: i64, iy: i64, seed: u32, channel: u32) -> f32 {
    // splitmix64-style mix over (x, y, seed, channel).
    let mut z = (ix as u64).wrapping_mul(0x9E3779B97F4A7C15)
        ^ (iy as u64).wrapping_mul(0xBF58476D1CE4E5B9)
        ^ (seed as u64).wrapping_mul(0x94D049BB133111EB)
        ^ (channel as u64).wrapping_mul(0xA24BAED4963EE407);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58476D1CE4E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB);
    z ^= z >> 31;
    // Top 24 bits -> [0, 1).
    ((z >> 40) as f32) / 16_777_216.0
}

/// Slope dE/dL of the sRGB transfer at linear luminance L: converts an
/// sRGB-encoded-domain amplitude (as the spec writes grain amplitude) to a
/// linear-light offset so grain looks perceptually uniform.
pub fn encode_slope(lum: f32) -> f32 {
    let l = lum.max(0.0);
    if l <= 0.003_130_8 {
        12.92
    } else {
        (1.055 / 2.4) * l.powf(1.0 / 2.4 - 1.0)
    }
}
/// Smooth value noise at lattice position (gx, gy).
fn value_noise(gx: f32, gy: f32, seed: u32, channel: u32) -> f32 {
    let x0 = gx.floor() as i64;
    let y0 = gy.floor() as i64;
    let fx = gx - x0 as f32;
    let fy = gy - y0 as f32;
    // Smoothstep interpolation.
    let sx = fx * fx * (3.0 - 2.0 * fx);
    let sy = fy * fy * (3.0 - 2.0 * fy);
    let a = hash2(x0, y0, seed, channel);
    let b = hash2(x0 + 1, y0, seed, channel);
    let c = hash2(x0, y0 + 1, seed, channel);
    let d = hash2(x0 + 1, y0 + 1, seed, channel);
    a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy
}

/// Grain cell size in pixels of the current render.
pub fn cell_px(stock: &StockParams, short_edge: f32) -> f32 {
    stock.grain_size * short_edge / 3000.0
}

/// Luminance shaping: piecewise-linear through (0, r0), (0.4, r1), (1, r2).
fn response_shape(lum: f32, r: [f32; 3]) -> f32 {
    let l = lum.clamp(0.0, 1.0);
    if l < 0.4 {
        r[0] + (r[1] - r[0]) * (l / 0.4)
    } else {
        r[1] + (r[2] - r[1]) * ((l - 0.4) / 0.6)
    }
}

/// Signed grain offset added to linear RGB, in the range roughly
/// [-amp, +amp] before luminance shaping.
pub fn grain_offset(
    stock: &StockParams,
    seed: u32,
    full_x: f32,
    full_y: f32,
    short_edge: f32,
    lum: f32,
    channel: usize,
    achromatic: f32,
) -> f32 {
    let cell = cell_px(stock, short_edge).max(0.25);
    let gx = full_x / cell;
    let gy = full_y / cell;
    // Footprint-aware: average sub-taps when the cell is sub-pixel.
    let n = if cell < 1.0 {
        let mut acc = 0.0;
        for oy in 0..2 {
            for ox in 0..2 {
                acc += value_noise(
                    gx + ox as f32 * 0.5,
                    gy + oy as f32 * 0.5,
                    seed,
                    channel as u32,
                );
            }
        }
        acc * 0.25
    } else {
        value_noise(gx, gy, seed, channel as u32)
    };
    let shaped = (n - 0.5) * 2.0;
    let _ = achromatic;
    shaped * stock.grain_amplitude * response_shape(lum, stock.grain_response)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stock() -> StockParams {
        StockParams {
            kind: crate::params::StockKind::Color,
            lut_id: None,
            tone: vec![[0.0, 0.0], [1.0, 1.0]],
            mono_weights: None,
            grain_size: 1.5,
            grain_amplitude: 0.04,
            grain_response: [1.0, 0.8, 0.4],
            grain_color: 0.0,
            halation_tint: [1.0, 0.24, 0.07],
            halation_gain: 0.18,
        }
    }

    #[test]
    fn deterministic_and_seeded() {
        let s = stock();
        let a = grain_offset(&s, 7, 100.0, 200.0, 3000.0, 0.2, 0, 0.0);
        let b = grain_offset(&s, 7, 100.0, 200.0, 3000.0, 0.2, 0, 0.0);
        let c = grain_offset(&s, 8, 100.0, 200.0, 3000.0, 0.2, 0, 0.0);
        assert_eq!(a, b);
        assert_ne!(a, c);
    }

    #[test]
    fn bounded_by_amplitude() {
        let s = stock();
        for i in 0..2000 {
            let v = grain_offset(&s, 3, i as f32 * 1.7, 50.0, 3000.0, 0.0, 1, 0.0);
            assert!(v.abs() <= 0.04 + 1e-6, "{v}");
        }
    }

    #[test]
    fn bright_areas_shaped_down() {
        let s = stock();
        let dark = grain_offset(&s, 3, 10.0, 10.0, 3000.0, 0.0, 0, 0.0).abs();
        let bright = grain_offset(&s, 3, 10.0, 10.0, 3000.0, 1.0, 0, 0.0).abs();
        // Same lattice tap; shaping scales it by response 1.0 vs 0.4.
        assert!((dark - bright * 2.5).abs() < 1e-6);
    }
}
