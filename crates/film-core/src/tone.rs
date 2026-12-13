//! Monotone tone curve in the sRGB-encoded luminance domain.
//!
//! Curve points have x in [0, 1.25] (headroom above 1) and y in [0, 1].
//! Evaluation is piecewise-linear; monotonicity is validated by the preset
//! checker script and re-checked at registration time.

/// True when xs are strictly increasing, ys non-decreasing, and all points
/// lie in the documented domain.
pub fn is_valid(curve: &[[f32; 2]]) -> bool {
    if curve.len() < 2 {
        return false;
    }
    let mut prev_x = f32::NEG_INFINITY;
    let mut prev_y = 0.0f32;
    for &[x, y] in curve {
        if !(0.0..=1.25).contains(&x) || !(0.0..=1.0).contains(&y) {
            return false;
        }
        if !(x > prev_x) || y < prev_y - 1e-6 {
            return false;
        }
        prev_x = x;
        prev_y = y;
    }
    true
}

/// Evaluate the curve at `x` (clamped to the curve domain).
pub fn eval(curve: &[[f32; 2]], x: f32) -> f32 {
    let x = x.clamp(curve[0][0], curve[curve.len() - 1][0]);
    let mut lo = 0usize;
    let mut hi = curve.len() - 1;
    while hi - lo > 1 {
        let mid = (lo + hi) / 2;
        if curve[mid][0] <= x {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let [x0, y0] = curve[lo];
    let [x1, y1] = curve[hi];
    let t = if x1 > x0 { (x - x0) / (x1 - x0) } else { 0.0 };
    y0 + (y1 - y0) * t
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_bad_curves() {
        assert!(!is_valid(&[]));
        assert!(!is_valid(&[[0.0, 0.0]]));
        assert!(!is_valid(&[[0.0, 0.0], [0.0, 1.0]])); // x not strictly increasing
        assert!(!is_valid(&[[0.0, 0.5], [1.0, 0.4]])); // decreasing
        assert!(!is_valid(&[[0.0, 0.0], [1.5, 1.0]])); // x out of domain
        assert!(is_valid(&[[0.0, 0.0], [0.5, 0.4], [1.25, 1.0]]));
    }

    #[test]
    fn interp_is_exact_at_knots() {
        let c = [[0.0, 0.0], [0.5, 0.4], [1.0, 1.0]];
        assert_eq!(eval(&c, 0.0), 0.0);
        assert_eq!(eval(&c, 0.5), 0.4);
        assert_eq!(eval(&c, 1.0), 1.0);
        assert!((eval(&c, 0.25) - 0.2).abs() < 1e-6);
        assert_eq!(eval(&c, -1.0), 0.0);
        assert_eq!(eval(&c, 2.0), 1.0);
    }
}
