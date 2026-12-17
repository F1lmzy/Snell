//! Thin-lens defocus from normalized inverse depth.
//!
//! The virtual depth field stores `0` at infinity and `1` at a chosen virtual
//! near distance; it is not a measured metric depth. For normalized depth `d`
//! the inverse distance in mm⁻¹ is `q = d / (1000 * near_m)`, with the same
//! mapping for the focus value. Signed sensor radius is
//!
//! ```text
//! r_mm = f² * (qf - q) / (2 * N * (1 - f * qf))
//! ```
//!
//! where `f` is focal length in mm and `N` is the f-number. Negative radius is
//! foreground, positive is background, and zero is the focus plane.

/// Optical parameters for the virtual-distance thin-lens model.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ThinLens {
    /// Focal length in millimetres.
    pub focal_mm: f32,
    /// Aperture f-number.
    pub f_number: f32,
    /// Virtual near-plane distance in metres for normalized depth `1`.
    pub near_m: f32,
    /// Sensor gate width in millimetres used for the long-edge pixel scale.
    pub gate_mm: f32,
    /// Fraction of the frame short edge used to cap the pixel radius.
    pub max_radius_frac: f32,
}

impl ThinLens {
    fn valid(&self) -> bool {
        self.focal_mm.is_finite()
            && self.focal_mm > 0.0
            && self.f_number.is_finite()
            && self.f_number > 0.0
            && self.near_m.is_finite()
            && self.near_m > 0.0
            && self.gate_mm.is_finite()
            && self.gate_mm > 0.0
            && self.max_radius_frac.is_finite()
            && self.max_radius_frac >= 0.0
    }

    /// Signed circle-of-confusion radius on the sensor in millimetres.
    ///
    /// `depth` and `focus` are normalized virtual inverse depths in `0..=1`.
    /// Invalid inputs, out-of-range values and the focus-at-focal-length
    /// singularity return `0.0`. Negative is foreground, positive background.
    pub fn signed_coc_mm(&self, depth: f32, focus: f32) -> f32 {
        if !self.valid() {
            return 0.0;
        }
        if !depth.is_finite() || !(0.0..=1.0).contains(&depth) {
            return 0.0;
        }
        if !focus.is_finite() || !(0.0..=1.0).contains(&focus) {
            return 0.0;
        }
        let f = self.focal_mm as f64;
        let n = self.f_number as f64;
        let near_mm = 1000.0 * self.near_m as f64;
        let q = depth as f64 / near_mm;
        let qf = focus as f64 / near_mm;
        let denom_geom = 1.0 - f * qf;
        if denom_geom <= 0.0 {
            return 0.0;
        }
        let r_mm = f * f * (qf - q) / (2.0 * n * denom_geom);
        if r_mm.is_finite() {
            r_mm as f32
        } else {
            0.0
        }
    }

    /// Signed circle-of-confusion radius in output pixels, capped against the
    /// frame short edge. The pixel scale is the frame long edge divided by the
    /// sensor gate width in millimetres.
    pub fn signed_coc_px(
        &self,
        depth: f32,
        focus: f32,
        full_w: usize,
        full_h: usize,
    ) -> f32 {
        if full_w == 0 || full_h == 0 || !self.valid() {
            return 0.0;
        }
        let r_mm = self.signed_coc_mm(depth, focus);
        if r_mm == 0.0 {
            return 0.0;
        }
        let long_edge = full_w.max(full_h) as f64;
        let short_edge = full_w.min(full_h) as f64;
        let px_per_mm = long_edge / self.gate_mm as f64;
        let cap = self.max_radius_frac as f64 * short_edge;
        let r_px = (r_mm as f64 * px_per_mm).clamp(-cap, cap);
        if r_px == 0.0 {
            0.0
        } else {
            r_px as f32
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lens(f_number: f32, max_radius_frac: f32) -> ThinLens {
        ThinLens {
            focal_mm: 50.0,
            f_number,
            near_m: 1.0,
            gate_mm: 36.0,
            max_radius_frac,
        }
    }

    #[test]
    fn golden_fifty_mm_f2() {
        // Focus at virtual depth 0.5 (2 m), object at normalized depth 1.0
        // (1 m). Expected -32.05 px on 3600x2400, 36 mm gate.
        let r = lens(2.0, 0.1).signed_coc_px(1.0, 0.5, 3600, 2400);
        assert!((r - (-32.051_28)).abs() < 1e-3, "{r}");
        assert!((r - (-32.05)).abs() < 0.01, "{r}");
    }

    #[test]
    fn zero_at_focus_and_infinity_sign() {
        let l = lens(2.0, 0.1);
        assert_eq!(l.signed_coc_mm(0.5, 0.5), 0.0);
        assert_eq!(l.signed_coc_px(0.5, 0.5, 3600, 2400), 0.0);
        assert_eq!(l.signed_coc_mm(0.0, 0.0), 0.0);
        assert_eq!(l.signed_coc_px(0.0, 0.0, 3600, 2400), 0.0);
        // Zero depth is infinity, behind the focus plane.
        let inf = l.signed_coc_px(0.0, 0.5, 3600, 2400);
        assert!(inf > 0.0 && inf.is_finite(), "{inf}");
        assert!((inf - 32.051_28).abs() < 1e-3, "{inf}");
    }

    #[test]
    fn invalid_samples_and_configs_return_zero() {
        let l = lens(2.0, 0.1);
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -0.01, 1.01] {
            assert_eq!(l.signed_coc_mm(bad, 0.5), 0.0, "depth {bad}");
            assert_eq!(l.signed_coc_px(bad, 0.5, 3600, 2400), 0.0, "depth {bad}");
        }
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -0.01, 1.01] {
            assert_eq!(l.signed_coc_mm(1.0, bad), 0.0, "focus {bad}");
            assert_eq!(l.signed_coc_px(1.0, bad, 3600, 2400), 0.0, "focus {bad}");
        }
        assert_eq!(l.signed_coc_px(1.0, 0.5, 0, 2400), 0.0);
        assert_eq!(l.signed_coc_px(1.0, 0.5, 3600, 0), 0.0);

        let bad_configs = [
            ThinLens { focal_mm: 0.0, ..l },
            ThinLens { f_number: 0.0, ..l },
            ThinLens { near_m: -1.0, ..l },
            ThinLens { gate_mm: 0.0, ..l },
            ThinLens { max_radius_frac: f32::NAN, ..l },
            ThinLens { max_radius_frac: -0.1, ..l },
        ];
        for bad in bad_configs {
            assert_eq!(bad.signed_coc_mm(1.0, 0.5), 0.0);
            assert_eq!(bad.signed_coc_px(1.0, 0.5, 3600, 2400), 0.0);
        }

        // Focus at or inside the focal length hits the singularity guard.
        let singular = ThinLens {
            focal_mm: 50.0,
            f_number: 2.0,
            near_m: 0.05,
            gate_mm: 36.0,
            max_radius_frac: 0.1,
        };
        // f * qf = 50 * (1 / (1000 * 0.05)) = 1, so 1 - f * qf == 0.
        assert_eq!(singular.signed_coc_px(1.0, 1.0, 3600, 2400), 0.0);
        let inside = ThinLens { near_m: 0.01, ..singular };
        assert_eq!(inside.signed_coc_px(1.0, 1.0, 3600, 2400), 0.0);
    }

    #[test]
    fn caps_at_short_edge_fraction_keeping_sign() {
        let l = lens(2.0, 0.01); // cap = 0.01 * 2400 = 24 px
        let foreground = l.signed_coc_px(1.0, 0.5, 3600, 2400);
        assert_eq!(foreground, -24.0);
        let background = l.signed_coc_px(0.0, 0.5, 3600, 2400);
        assert_eq!(background, 24.0);
        let zero_cap = lens(2.0, 0.0);
        assert_eq!(zero_cap.signed_coc_px(1.0, 0.5, 3600, 2400), 0.0);
    }

    #[test]
    fn orientation_scale_and_aperture_scaling() {
        let l = lens(2.0, 0.1);
        let base = l.signed_coc_px(1.0, 0.5, 3600, 2400);
        let swapped = l.signed_coc_px(1.0, 0.5, 2400, 3600);
        assert_eq!(base, swapped, "orientation must not change radius");

        let doubled = l.signed_coc_px(1.0, 0.5, 7200, 4800);
        assert!((doubled - 2.0 * base).abs() < 1e-4, "{base} {doubled}");

        let half_aperture = l.signed_coc_px(1.0, 0.5, 3600, 2400);
        let stopped_down = lens(4.0, 0.1).signed_coc_px(1.0, 0.5, 3600, 2400);
        assert!(
            (stopped_down - 0.5 * half_aperture).abs() < 1e-4,
            "{half_aperture} {stopped_down}"
        );
    }
}
