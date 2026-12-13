//! Golden tests: known LUT samples, tone behavior on fixed buffers.

use crate::lut::Lut;
use crate::params::{EngineParams, StockKind, StockParams};
use crate::pipeline::{margin, render_tile, Context, Rect};
use std::collections::HashMap;

fn identity_lut(size: usize) -> Lut {
    let mut raw = Vec::with_capacity(size * size * size * 3);
    for b in 0..size {
        for g in 0..size {
            for r in 0..size {
                raw.push((r * 65535 / (size - 1)) as u16);
                raw.push((g * 65535 / (size - 1)) as u16);
                raw.push((b * 65535 / (size - 1)) as u16);
            }
        }
    }
    Lut::from_u16(size, &raw).unwrap()
}

fn params_with_lut(id: u32) -> EngineParams {
    EngineParams {
        exposure_ev: 0.0,
        warmth: 0.0,
        strength: 1.0,
        vignette: 0.0,
        softness: 0.0,
        bloom: 0.0,
        halation: 0.0,
        grain: 0.0,
        stock: Some(StockParams {
            kind: StockKind::Color,
            lut_id: Some(id),
            tone: vec![[0.0, 0.0], [0.5, 0.5], [1.0, 1.0]],
            mono_weights: None,
            grain_size: 1.5,
            grain_amplitude: 0.0,
            grain_response: [1.0, 1.0, 1.0],
            grain_color: 0.0,
            halation_tint: [1.0, 0.24, 0.07],
            halation_gain: 0.0,
        }),
        seed: 42,
        lens: None,
    }
    .sanitized()
}

#[test]
fn identity_lut_is_transparent() {
    let mut luts = HashMap::new();
    luts.insert(3, identity_lut(9));
    let ctx = Context {
        luts: &luts,
        depth: None,
        mask: None,
    };
    let p = params_with_lut(3);
    let (w, h) = (32, 24);
    let mut input = vec![0u8; w * h * 4];
    for i in 0..w * h {
        input[i * 4] = (i * 7 % 251) as u8;
        input[i * 4 + 1] = (i * 13 % 251) as u8;
        input[i * 4 + 2] = (i * 29 % 251) as u8;
        input[i * 4 + 3] = 255;
    }
    let full = Rect { x: 0, y: 0, w, h };
    let out = render_tile(&ctx, &p, w, h, &full, &input, &full);
    // Identity tone + identity LUT: output must equal input (u8 roundtrip).
    assert_eq!(out, input);
}

#[test]
fn known_tone_sample() {
    // Tone that halves encoded luminance: check a mid-gray pixel.
    let mut luts = HashMap::new();
    let mut p = params_with_lut(0);
    luts.remove(&0);
    p.stock.as_mut().unwrap().lut_id = None;
    p.stock.as_mut().unwrap().tone = vec![[0.0, 0.0], [1.0, 0.5], [1.25, 0.55]];
    let ctx = Context {
        luts: &luts,
        depth: None,
        mask: None,
    };
    let (w, h) = (8, 8);
    let mut input = vec![0u8; w * h * 4];
    for i in 0..w * h {
        input[i * 4] = 128;
        input[i * 4 + 1] = 128;
        input[i * 4 + 2] = 128;
        input[i * 4 + 3] = 255;
    }
    let full = Rect { x: 0, y: 0, w, h };
    let out = render_tile(&ctx, &p, w, h, &full, &input, &full);
    // 128 gray -> encoded 0.5 -> tone 0.25 -> darker, achromatic.
    assert_eq!(out[0], out[1]);
    assert_eq!(out[1], out[2]);
    assert!(out[0] < 100, "got {}", out[0]);
}

#[test]
fn mono_channels_weighted() {
    let mut p = params_with_lut(0);
    let s = p.stock.as_mut().unwrap();
    s.kind = StockKind::Mono;
    s.lut_id = None;
    s.tone = vec![[0.0, 0.0], [1.0, 1.0]];
    s.mono_weights = Some([1.0, 0.0, 0.0]);
    let ctx = Context {
        luts: &HashMap::new(),
        depth: None,
        mask: None,
    };
    let (w, h) = (4, 4);
    // Pure green pixel: red-weighted mono must go black.
    let mut input = vec![0u8; w * h * 4];
    for i in 0..w * h {
        input[i * 4 + 1] = 255;
        input[i * 4 + 3] = 255;
    }
    let full = Rect { x: 0, y: 0, w, h };
    let out = render_tile(&ctx, &p, w, h, &full, &input, &full);
    assert_eq!(out[0], 0);
    assert_eq!(out[1], 0);
    assert_eq!(out[2], 0);
}

#[test]
fn margin_covers_filter_support() {
    let p = EngineParams {
        exposure_ev: 0.0,
        warmth: 0.0,
        strength: 1.0,
        vignette: 1.0,
        softness: 1.0,
        bloom: 1.0,
        halation: 1.0,
        grain: 1.0,
        stock: Some(StockParams {
            kind: StockKind::Color,
            lut_id: None,
            tone: vec![[0.0, 0.0], [1.0, 1.0]],
            mono_weights: None,
            grain_size: 1.5,
            grain_amplitude: 0.04,
            grain_response: [1.0, 1.0, 1.0],
            grain_color: 0.0,
            halation_tint: [1.0, 0.24, 0.07],
            halation_gain: 0.18,
        }),
        seed: 1,
        lens: None,
    };
    let m = margin(&p, 1600, 1200);
    // 3*(0.0015*1200 + 0.003*1200 + 0.005*1200) + 2 = ~34
    assert!(m >= 30 && m < 200, "margin {m}");
}
