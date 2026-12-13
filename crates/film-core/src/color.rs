//! sRGB transfer functions and luminance.
//!
//! Exact decode uses a 256-entry table. Final quantization uses midpoint thresholds so an
//! 8-bit value survives decode -> encode unchanged. Intermediate encodes (LUT input, grain)
//! use interpolated tables that are fast and accurate to well under one code value.

use std::sync::OnceLock;

pub const LUMA: [f32; 3] = [0.2126, 0.7152, 0.0722];

#[inline]
pub fn srgb_to_linear_exact(e: f64) -> f64 {
    if e <= 0.04045 {
        e / 12.92
    } else {
        ((e + 0.055) / 1.055).powf(2.4)
    }
}

#[inline]
pub fn linear_to_srgb_exact(x: f64) -> f64 {
    if x <= 0.003_130_8 {
        x * 12.92
    } else {
        1.055 * x.powf(1.0 / 2.4) - 0.055
    }
}

const ENC_N: usize = 1024;
const DEC_N: usize = 1024;

struct Tables {
    decode8: [f32; 256],
    /// thresholds[k] = linear value of encoded (k + 0.5) / 255.
    thresholds: [f32; 255],
    /// encode(s^2) sampled uniformly in s = sqrt(x), s in [0, 1].
    enc_sqrt: Vec<f32>,
    /// decode(e) sampled uniformly in e in [0, 1].
    dec: Vec<f32>,
}

fn tables() -> &'static Tables {
    static T: OnceLock<Tables> = OnceLock::new();
    T.get_or_init(|| {
        let mut decode8 = [0f32; 256];
        for (i, v) in decode8.iter_mut().enumerate() {
            *v = srgb_to_linear_exact(i as f64 / 255.0) as f32;
        }
        let mut thresholds = [0f32; 255];
        for (k, t) in thresholds.iter_mut().enumerate() {
            *t = srgb_to_linear_exact((k as f64 + 0.5) / 255.0) as f32;
        }
        let enc_sqrt = (0..=ENC_N)
            .map(|i| {
                let s = i as f64 / ENC_N as f64;
                linear_to_srgb_exact(s * s) as f32
            })
            .collect();
        let dec = (0..=DEC_N)
            .map(|i| srgb_to_linear_exact(i as f64 / DEC_N as f64) as f32)
            .collect();
        Tables { decode8, thresholds, enc_sqrt, dec }
    })
}

/// Force table construction (call once at engine creation).
pub fn init() {
    let _ = tables();
}

#[inline]
pub fn decode_u8(v: u8) -> f32 {
    tables().decode8[v as usize]
}

/// Quantize linear [0,1] to an 8-bit sRGB code with correct rounding in the encoded domain.
#[inline]
pub fn encode_u8(x: f32) -> u8 {
    let t = &tables().thresholds;
    if !(x > t[0]) {
        return 0;
    }
    // Branch-light binary search over 255 thresholds: count of thresholds <= x.
    let mut lo = 0usize;
    let mut size = 255usize;
    while size > 1 {
        let half = size / 2;
        let mid = lo + half;
        if t[mid] <= x {
            lo = mid;
        }
        size -= half;
    }
    (lo + 1) as u8
}

/// Fast linear -> encoded for x in [0, 1] (clamped).
#[inline]
pub fn encode(x: f32) -> f32 {
    let x = x.clamp(0.0, 1.0);
    let s = x.sqrt() * ENC_N as f32;
    let i = (s as usize).min(ENC_N - 1);
    let f = s - i as f32;
    let t = &tables().enc_sqrt;
    t[i] + (t[i + 1] - t[i]) * f
}

/// Encoded -> linear allowing headroom above 1 (used by the tone curve domain).
#[inline]
pub fn encode_ext(x: f32) -> f32 {
    if x <= 1.0 {
        encode(x)
    } else {
        1.055 * x.powf(1.0 / 2.4) - 0.055
    }
}

/// Fast encoded -> linear for e in [0, 1] (clamped).
#[inline]
pub fn decode(e: f32) -> f32 {
    let e = e.clamp(0.0, 1.0) * DEC_N as f32;
    let i = (e as usize).min(DEC_N - 1);
    let f = e - i as f32;
    let t = &tables().dec;
    t[i] + (t[i + 1] - t[i]) * f
}

#[inline]
pub fn luminance(c: &[f32; 4]) -> f32 {
    c[0] * LUMA[0] + c[1] * LUMA[1] + c[2] * LUMA[2]
}

#[inline]
pub fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn u8_roundtrip_is_identity() {
        for v in 0..=255u8 {
            assert_eq!(encode_u8(decode_u8(v)), v, "code {v}");
        }
    }

    #[test]
    fn fast_encode_matches_exact() {
        let mut worst = 0f64;
        for i in 0..=10_000 {
            let x = i as f64 / 10_000.0;
            let err = (encode(x as f32) as f64 - linear_to_srgb_exact(x)).abs();
            worst = worst.max(err);
        }
        assert!(worst < 0.5 / 255.0 * 0.2, "worst {worst}");
    }

    #[test]
    fn fast_decode_matches_exact() {
        let mut worst = 0f64;
        for i in 0..=10_000 {
            let e = i as f64 / 10_000.0;
            let err = (decode(e as f32) as f64 - srgb_to_linear_exact(e)).abs();
            worst = worst.max(err);
        }
        assert!(worst < 2e-4, "worst {worst}");
    }

    #[test]
    fn transfer_known_values() {
        assert!((srgb_to_linear_exact(0.5) - 0.214_041).abs() < 1e-5);
        assert!((linear_to_srgb_exact(0.18) - 0.461_356).abs() < 1e-5);
        assert_eq!(encode_u8(1.0), 255);
        assert_eq!(encode_u8(2.0), 255);
        assert_eq!(encode_u8(-1.0), 0);
        assert_eq!(encode_u8(f32::NAN), 0);
    }
}
