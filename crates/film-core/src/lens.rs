//! Camera spatial effects and depth-driven lens blur.
//!
//! * Vignette: radial falloff, radius measured in units of half the shorter
//!   edge, smooth ramp 0.55 -> 1.25, max 0.8 EV attenuation.
//! * Softness: radial blend toward an alpha-weighted blurred copy.
//! * Bloom: neutral glow from a smooth bright-region mask.
//! * Bokeh: aperture scatter keyed to the depth map, composited with a
//!   protected sharp focus layer. v1 uses a Gaussian band approximation of
//!   the diaphragm shape (blades/roundness modulate the effective area);
//!   shaped highlight kernels are a later milestone.

use crate::optics::ThinLens;
use crate::params::LensParams;

/// Radial weight 0 at center -> 1 at frame corners of the falloff ramp.
pub fn radial_weight(fx: f32, fy: f32, full_w: f32, full_h: f32) -> f32 {
    let short = full_w.min(full_h);
    let cx = full_w / 2.0;
    let cy = full_h / 2.0;
    let r = ((fx - cx).hypot(fy - cy)) / (0.5 * short);
    crate::color::smoothstep(0.55, 1.25, r)
}

/// Vignette multiplier for linear RGB (<= 1). `amount` is 0..1.
pub fn vignette_factor(fx: f32, fy: f32, full_w: f32, full_h: f32, amount: f32) -> f32 {
    let w = radial_weight(fx, fy, full_w, full_h) * amount;
    2f32.powf(-0.8 * w)
}

/// Geometric (capped) blur radius in pixels for normalized depth `d`.
/// Returns `(radius_px, is_near)`. Zero inside the focus band or for invalid depth.
pub fn coc_radius(lens: &LensParams, d: f32, short_edge: f32) -> (f32, bool) {
    if !d.is_finite() {
        return (0.0, false);
    }
    let sep = (d - lens.focus).abs();
    if sep <= lens.focus_range {
        return (0.0, d > lens.focus);
    }
    let r = lens.radius_scale * short_edge * (sep - lens.focus_range);
    (r.min(lens.max_radius_frac * short_edge).max(0.0), d > lens.focus)
}

/// Signed circle-of-confusion radius in output pixels. Negative is foreground,
/// positive is background. Physical snapshots use the thin-lens contract;
/// legacy snapshots keep the focus-band radius scaled by the short edge.
pub fn signed_coc_radius(lens: &LensParams, d: f32, full_w: usize, full_h: usize) -> f32 {
    if let Some(t) = lens.thin_lens {
        let thin = ThinLens {
            focal_mm: t.focal_mm,
            f_number: t.f_number,
            near_m: t.near_m,
            gate_mm: t.gate_width_mm,
            max_radius_frac: lens.max_radius_frac,
        };
        return thin.signed_coc_px(d, lens.focus, full_w, full_h);
    }
    let (r, near) = coc_radius(lens, d, full_w.min(full_h) as f32);
    if r == 0.0 {
        0.0
    } else if near {
        -r
    } else {
        r
    }
}

/// Bilinear depth sample at normalized depth-map coords. NaN when no valid tap.
pub fn sample_depth_bilinear(
    depth: Option<&DepthMap>,
    rect: [f32; 4],
    fx: f32,
    fy: f32,
    full_w: f32,
    full_h: f32,
) -> f32 {
    let Some(m) = depth else { return f32::NAN };
    let u = rect[0] + (fx / full_w) * (rect[2] - rect[0]);
    let v = rect[1] + (fy / full_h) * (rect[3] - rect[1]);
    m.sample(u, v)
}

/// Full-frame depth map. 0 = far, 1 = near, NaN = invalid/sky-unknown.
#[derive(Debug, Clone)]
pub struct DepthMap {
    pub w: usize,
    pub h: usize,
    pub data: Vec<f32>,
}

impl DepthMap {
    pub fn new(w: usize, h: usize, data: Vec<f32>) -> Result<Self, &'static str> {
        if w == 0 || h == 0 || data.len() != w * h {
            return Err("bad depth dimensions");
        }
        if w > 8192 || h > 8192 {
            return Err("depth map too large");
        }
        Ok(DepthMap { w, h, data })
    }

    /// Nearest sample; NaN outside or when invalid.
    pub fn nearest(&self, u: f32, v: f32) -> f32 {
        if !(0.0..=1.0).contains(&u) || !(0.0..=1.0).contains(&v) {
            return f32::NAN;
        }
        let x = ((u * self.w as f32) as usize).min(self.w - 1);
        let y = ((v * self.h as f32) as usize).min(self.h - 1);
        self.data[y * self.w + x]
    }

    /// Bilinear sample; NaN when no finite tap contributes.
    pub fn sample(&self, u: f32, v: f32) -> f32 {
        if !(0.0..=1.0).contains(&u) || !(0.0..=1.0).contains(&v) {
            return f32::NAN;
        }
        let x = (u * self.w as f32 - 0.5).clamp(0.0, self.w as f32 - 1.0);
        let y = (v * self.h as f32 - 0.5).clamp(0.0, self.h as f32 - 1.0);
        let x0 = x as usize;
        let y0 = y as usize;
        let x1 = (x0 + 1).min(self.w - 1);
        let y1 = (y0 + 1).min(self.h - 1);
        let tx = x - x0 as f32;
        let ty = y - y0 as f32;
        let mut acc = 0.0f64;
        let mut wsum = 0.0f64;
        let taps = [
            (self.data[y0 * self.w + x0], (1.0 - tx) * (1.0 - ty)),
            (self.data[y0 * self.w + x1], tx * (1.0 - ty)),
            (self.data[y1 * self.w + x0], (1.0 - tx) * ty),
            (self.data[y1 * self.w + x1], tx * ty),
        ];
        for (v, w) in taps {
            if v.is_finite() {
                acc += v as f64 * w as f64;
                wsum += w as f64;
            }
        }
        if wsum > 1e-6 {
            (acc / wsum) as f32
        } else {
            f32::NAN
        }
    }

    /// Robust local depth around (u, v): median of the largest cluster of
    /// valid samples inside `radius_px`, avoiding a median that straddles a
    /// foreground/background edge. NaN when empty.
    pub fn sample_robust(&self, u: f32, v: f32, radius_px: f32) -> f32 {
        let cx = u * self.w as f32;
        let cy = v * self.h as f32;
        let r = radius_px.max(1.0).min(64.0);
        let mut vals: Vec<f32> = Vec::new();
        let steps = (r as usize).clamp(1, 16);
        for j in 0..=2 * steps {
            for i in 0..=2 * steps {
                let x = (cx - r + 2.0 * r * i as f32 / (2 * steps) as f32).round() as isize;
                let y = (cy - r + 2.0 * r * j as f32 / (2 * steps) as f32).round() as isize;
                if x < 0 || y < 0 || x >= self.w as isize || y >= self.h as isize {
                    continue;
                }
                let v = self.data[y as usize * self.w + x as usize];
                if v.is_finite() {
                    vals.push(v);
                }
            }
        }
        if vals.is_empty() {
            return f32::NAN;
        }
        vals.sort_by(|a, b| a.total_cmp(b));
        // Largest cluster within a 0.06 window.
        let mut best = (0usize, 0usize);
        let mut j = 0usize;
        for i in 0..vals.len() {
            while vals[i] - vals[j] > 0.06 {
                j += 1;
            }
            if i - j > best.1 - best.0 {
                best = (j, i);
            }
        }
        let cluster = &vals[best.0..=best.1];
        cluster[cluster.len() / 2]
    }
}

/// Lens correction mask: 0 = none, 1 = protect (keep sharp), 2 = force blur.
#[derive(Debug, Clone)]
pub struct MaskMap {
    pub w: usize,
    pub h: usize,
    pub data: Vec<u8>,
}

impl MaskMap {
    pub fn new(w: usize, h: usize, data: Vec<u8>) -> Result<Self, &'static str> {
        if w == 0 || h == 0 || data.len() != w * h {
            return Err("bad mask dimensions");
        }
        if w > 8192 || h > 8192 {
            return Err("mask too large");
        }
        Ok(MaskMap { w, h, data })
    }

    pub fn nearest(&self, u: f32, v: f32) -> u8 {
        if !(0.0..=1.0).contains(&u) || !(0.0..=1.0).contains(&v) {
            return 0;
        }
        let x = ((u * self.w as f32) as usize).min(self.w - 1);
        let y = ((v * self.h as f32) as usize).min(self.h - 1);
        self.data[y * self.w + x].min(2)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vignette_geometry() {
        // Center untouched, corners attenuated at full strength.
        assert!((vignette_factor(50.0, 50.0, 100.0, 100.0, 1.0) - 1.0).abs() < 1e-6);
        let corner = vignette_factor(0.0, 0.0, 100.0, 100.0, 1.0);
        assert!((corner - 2f32.powf(-0.8)).abs() < 1e-4, "{corner}");
        assert_eq!(vignette_factor(0.0, 0.0, 100.0, 100.0, 0.0), 1.0);
    }

    #[test]
    fn coc_zero_at_focus() {
        let lens = LensParams {
            focus: 0.6,
            focus_range: 0.02,
            radius_scale: 0.06,
            max_radius_frac: 0.04,
            blades: 0,
            blade_rotation: 0.0,
            roundness: 1.0,
            depth_rect: [0.0, 0.0, 1.0, 1.0],
            overlay: 0.0,
            thin_lens: None,
        };
        assert_eq!(coc_radius(&lens, 0.6, 1000.0).0, 0.0);
        assert_eq!(coc_radius(&lens, f32::NAN, 1000.0).0, 0.0);
        let (r, near) = coc_radius(&lens, 1.0, 1000.0);
        assert!(r > 0.0 && r <= 40.0 && near);
        let (rf, far) = coc_radius(&lens, 0.0, 1000.0);
        assert!(rf > 0.0 && !far);
    }

    #[test]
    fn robust_sample_avoids_edges() {
        // Left half near (0.9), right half far (0.1). Center tap must pick a
        // cluster median, not the 0.5 straddle.
        let w = 32;
        let h = 32;
        let mut data = vec![0.0f32; w * h];
        for y in 0..h {
            for x in 0..w {
                data[y * w + x] = if x < w / 2 { 0.9 } else { 0.1 };
            }
        }
        let m = DepthMap::new(w, h, data).unwrap();
        let v = m.sample_robust(0.5, 0.5, 6.0);
        assert!(v == 0.9 || v == 0.1, "{v}");
    }
}
