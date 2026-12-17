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

    fn signed_coc_mm_f64(&self, depth: f32, focus: f32) -> Option<f64> {
        if !self.valid() {
            return None;
        }
        if !depth.is_finite() || !(0.0..=1.0).contains(&depth) {
            return None;
        }
        if !focus.is_finite() || !(0.0..=1.0).contains(&focus) {
            return None;
        }
        let f = self.focal_mm as f64;
        let n = self.f_number as f64;
        let near_mm = 1000.0 * self.near_m as f64;
        let q = depth as f64 / near_mm;
        let qf = focus as f64 / near_mm;
        let denom_geom = 1.0 - f * qf;
        if denom_geom <= 0.0 {
            return None;
        }
        let r_mm = f * f * (qf - q) / (2.0 * n * denom_geom);
        if r_mm.is_finite() {
            Some(r_mm)
        } else {
            None
        }
    }

    /// Signed circle-of-confusion radius on the sensor in millimetres.
    ///
    /// `depth` and `focus` are normalized virtual inverse depths in `0..=1`.
    /// Invalid inputs, out-of-range values and the focus-at-focal-length
    /// singularity return `0.0`. Negative is foreground, positive background.
    pub fn signed_coc_mm(&self, depth: f32, focus: f32) -> f32 {
        let r = match self.signed_coc_mm_f64(depth, focus) {
            Some(r_mm) => r_mm as f32,
            None => return 0.0,
        };
        if !r.is_finite() || r == 0.0 {
            0.0
        } else {
            r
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
        if full_w == 0 || full_h == 0 {
            return 0.0;
        }
        let r_mm = match self.signed_coc_mm_f64(depth, focus) {
            Some(r_mm) => r_mm,
            None => return 0.0,
        };
        let long_edge = full_w.max(full_h) as f64;
        let short_edge = full_w.min(full_h) as f64;
        let px_per_mm = long_edge / self.gate_mm as f64;
        let cap = self.max_radius_frac as f64 * short_edge;
        let r = (r_mm * px_per_mm).clamp(-cap, cap) as f32;
        if !r.is_finite() || r == 0.0 {
            0.0
        } else {
            r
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
        // `near_m = 0.125` is binary exact and `focal_mm = 125` gives
        // f * qf == 1 exactly for focus 1.0; use depth != focus so the
        // numerator is non-zero and the denominator guard is exercised.
        let singular = ThinLens {
            focal_mm: 125.0,
            f_number: 2.0,
            near_m: 0.125,
            gate_mm: 36.0,
            max_radius_frac: 0.1,
        };
        assert_eq!(singular.signed_coc_mm(0.0, 1.0), 0.0);
        assert_eq!(singular.signed_coc_px(0.0, 1.0, 3600, 2400), 0.0);
        let inside = ThinLens {
            near_m: 0.01,
            focal_mm: 50.0,
            ..singular
        };
        assert_eq!(inside.signed_coc_mm(0.0, 1.0), 0.0);
        assert_eq!(inside.signed_coc_px(0.0, 1.0, 3600, 2400), 0.0);
    }

    #[test]
    fn f32_overflowing_inputs_stay_finite() {
        // Huge focal length or tiny f-number overflow f32 in signed_coc_mm.
        let huge_focal = ThinLens {
            focal_mm: 1e22,
            f_number: 2.0,
            near_m: 1.0,
            gate_mm: 36.0,
            max_radius_frac: 0.1,
        };
        assert_eq!(huge_focal.signed_coc_mm(1.0, 0.0), 0.0);
        let tiny_aperture = ThinLens {
            f_number: 1e-39,
            ..lens(2.0, 0.1)
        };
        assert_eq!(tiny_aperture.signed_coc_mm(1.0, 0.5), 0.0);
        // Pixel conversion clamps the f64 radius to the cap before casting.
        let clamped = tiny_aperture.signed_coc_px(1.0, 0.5, 3600, 2400);
        assert!(clamped.is_finite(), "{clamped}");
        assert_eq!(clamped, -240.0);

        // A pixel radius beyond f32::MAX after the cap also stays finite.
        let huge_cap = ThinLens {
            gate_mm: 1e-38,
            max_radius_frac: 1e36,
            ..lens(2.0, 0.1)
        };
        let r = huge_cap.signed_coc_px(1.0, 0.5, 3600, 2400);
        assert!(r.is_finite() && r == 0.0, "{r}");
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
