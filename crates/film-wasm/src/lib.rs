//! wasm-bindgen adapter: `Engine` class + `version()`.
//!
//! Boundary: top-down RGBA8 straight-alpha buffers, checked dims/strides,
//! JSON snapshots. Typed-array views are re-acquired per call (WASM memory
//! can grow between calls).

use film_core::Engine as Core;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct Engine {
    inner: Core,
}

#[wasm_bindgen]
impl Engine {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Engine {
        Engine { inner: Core::new() }
    }

    /// LUT data as raw LE bytes of uint16 (size^3 * 3 entries), R fastest.
    pub fn register_lut(
        &mut self,
        id: u32,
        size: usize,
        data: &[u8],
    ) -> Result<(), JsValue> {
        if data.len() % 2 != 0 {
            return Err(JsValue::from_str("odd LUT byte length"));
        }
        if data.len() != size * size * size * 3 * 2 {
            return Err(JsValue::from_str("bad LUT byte length"));
        }
        let mut u16data = Vec::with_capacity(data.len() / 2);
        for c in data.chunks_exact(2) {
            u16data.push(u16::from_le_bytes([c[0], c[1]]));
        }
        self.inner
            .register_lut(id, size, &u16data)
            .map_err(|e| JsValue::from_str(&e))
    }

    pub fn set_depth(
        &mut self,
        width: usize,
        height: usize,
        data: &[f32],
    ) -> Result<(), JsValue> {
        // &[f32] maps from Float32Array.
        self.inner
            .set_depth(width, height, data.to_vec())
            .map_err(|e| JsValue::from_str(&e))
    }

    pub fn clear_depth(&mut self) {
        self.inner.clear_depth();
    }

    pub fn set_mask(
        &mut self,
        width: usize,
        height: usize,
        data: &[u8],
    ) -> Result<(), JsValue> {
        self.inner
            .set_mask(width, height, data.to_vec())
            .map_err(|e| JsValue::from_str(&e))
    }

    pub fn clear_mask(&mut self) {
        self.inner.clear_mask();
    }

    pub fn margin(
        &self,
        params_json: &str,
        full_w: usize,
        full_h: usize,
    ) -> Result<usize, JsValue> {
        self.inner
            .margin(params_json, full_w, full_h)
            .map_err(|e| JsValue::from_str(&e))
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
    ) -> Result<Vec<u8>, JsValue> {
        self.inner
            .render(
                params_json, full_w, full_h, in_x, in_y, in_w, in_h, input, out_x,
                out_y, out_w, out_h,
            )
            .map_err(|e| JsValue::from_str(&e))
    }

    pub fn sample_depth(&self, u: f32, v: f32, radius: f32) -> f32 {
        self.inner.sample_depth(u, v, radius)
    }

    pub fn free_engine(self) {}
}

#[wasm_bindgen]
pub fn version() -> String {
    film_core::version().to_string()
}
