//! Pure film look kernels: color, tone, LUT, lens/bokeh, bloom, halation,
//! grain, tiling. Rendering entry point: [`pipeline::render_tile`].
//!
//! All pixel buffers are top-down RGBA8, straight alpha, sRGB-encoded at the
//! boundary; linear straight-alpha `f32` inside.

mod aperture;
pub mod blur;
pub mod color;
pub mod grain;
pub mod lens;
pub mod lut;
pub mod optics;
pub mod params;
pub mod pipeline;
pub mod tone;

use lens::{DepthMap, MaskMap};
use lut::Lut;
use params::EngineParams;
use pipeline::{Context, Rect};
use std::collections::HashMap;
use std::sync::RwLock;

/// Version string for the TS capability probe.
pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// Engine state: registered LUTs plus the optional depth/correction maps for
/// the current image. All maps cover the full oriented source.
#[derive(Default)]
pub struct Engine {
    luts: HashMap<u32, Lut>,
    depth: Option<DepthMap>,
    mask: Option<MaskMap>,
    // Guards against runaway allocations from corrupt snapshots.
    input_cap: usize,
}

impl Engine {
    pub fn new() -> Self {
        crate::color::init();
        Engine {
            input_cap: 64 * 1024 * 1024,
            ..Default::default()
        }
    }

    pub fn register_lut(&mut self, id: u32, size: usize, data: &[u16]) -> Result<(), String> {
        if data.len() != size * size * size * 3 {
            return Err(format!("bad LUT length for size {size}"));
        }
        let lut = Lut::from_u16(size, data).map_err(|e| e.to_string())?;
        if !crate::tone::is_valid(&[[0.0, 0.0], [1.0, 1.0]]) {
            unreachable!();
        }
        self.luts.insert(id, lut);
        Ok(())
    }

    pub fn set_depth(&mut self, w: usize, h: usize, data: Vec<f32>) -> Result<(), String> {
        self.depth = Some(DepthMap::new(w, h, data).map_err(|e| e.to_string())?);
        Ok(())
    }

    pub fn clear_depth(&mut self) {
        self.depth = None;
    }

    pub fn set_mask(&mut self, w: usize, h: usize, data: Vec<u8>) -> Result<(), String> {
        self.mask = Some(MaskMap::new(w, h, data).map_err(|e| e.to_string())?);
        Ok(())
    }

    pub fn clear_mask(&mut self) {
        self.mask = None;
    }

    fn context(&self) -> Context<'_> {
        Context {
            luts: &self.luts,
            depth: self.depth.as_ref(),
            mask: self.mask.as_ref(),
        }
    }

    /// Parse + sanitize a JSON snapshot (mirrors TS `EngineParams`).
    pub fn parse_params(&self, json: &str) -> Result<EngineParams, String> {
        if json.len() > 1_000_000 {
            return Err("params too large".into());
        }
        let p: EngineParams =
            serde_json::from_str(json).map_err(|e| format!("bad params: {e}"))?;
        if let Some(s) = p.stock.as_ref() {
            if !tone::is_valid(&s.tone) {
                return Err("bad tone curve".into());
            }
            if let Some(id) = s.lut_id {
                if !self.luts.contains_key(&id) {
                    return Err(format!("unknown LUT {id}"));
                }
            }
        }
        Ok(p.sanitized())
    }

    pub fn margin(&self, params_json: &str, full_w: usize, full_h: usize) -> Result<usize, String> {
        check_dims(full_w, full_h)?;
        let p = self.parse_params(params_json)?;
        Ok(pipeline::margin(&p, full_w, full_h))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render(
        &self,
        params_json: &str,
        full_w: usize,
        full_h: usize,
        in_x: usize,
        in_y: usize,
        in_w: usize,
        in_h: usize,
        input: &[u8],
        out_x: usize,
        out_y: usize,
        out_w: usize,
        out_h: usize,
    ) -> Result<Vec<u8>, String> {
        check_dims(full_w, full_h)?;
        check_dims(in_w, in_h)?;
        check_dims(out_w, out_h)?;
        if in_x.checked_add(in_w).is_none() || in_y.checked_add(in_h).is_none() {
            return Err("bad input rect".into());
        }
        if in_x + in_w > full_w || in_y + in_h > full_h {
            return Err("input rect outside frame".into());
        }
        if out_x < in_x || out_y < in_y || out_x + out_w > in_x + in_w || out_y + out_h > in_y + in_h
        {
            return Err("output rect outside input".into());
        }
        if input.len() != in_w * in_h * 4 {
            return Err("bad input length".into());
        }
        if input.len() > self.input_cap {
            return Err("input too large".into());
        }
        let p = self.parse_params(params_json)?;
        let ctx = self.context();
        Ok(pipeline::render_tile(
            &ctx,
            &p,
            full_w,
            full_h,
            &Rect {
                x: in_x,
                y: in_y,
                w: in_w,
                h: in_h,
            },
            input,
            &Rect {
                x: out_x,
                y: out_y,
                w: out_w,
                h: out_h,
            },
        ))
    }

    /// Robust local depth at normalized coords (NaN when unavailable).
    pub fn sample_depth(&self, u: f32, v: f32, radius: f32) -> f32 {
        match self.depth.as_ref() {
            Some(d) => d.sample_robust(u, v, radius * d.w as f32),
            None => f32::NAN,
        }
    }
}

// RwLock import is used by the WASM adapter's global-instance path if needed.
#[allow(dead_code)]
fn _assert_send_sync() {
    fn f<T: Send + Sync>() {}
    f::<RwLock<Engine>>();
}

fn check_dims(w: usize, h: usize) -> Result<(), String> {
    if w == 0 || h == 0 || w > 16384 || h > 16384 {
        return Err("bad dimensions".into());
    }
    Ok(())
}

#[cfg(test)]
mod golden_tests;
