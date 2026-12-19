//! Scatter each source pixel across its diaphragm footprint. Horizontal
//! difference buffers make cost proportional to radius rather than area.
use crate::{blur::Img, params::LensParams};
use std::f32::consts::PI;

type Pixel = [f32; 4];
struct Kernel {
    spans: Vec<(isize, isize, isize)>,
    weight: f32,
}

fn kernel(r: f32, lens: &LensParams) -> Kernel {
    let blades = lens.blades.clamp(3, 15);
    let step = 2.0 * PI / blades as f32;
    let sides: Vec<_> = (0..blades)
        .map(|i| (lens.blade_rotation + step * i as f32).sin_cos())
        .collect();
    let inset = (step * 0.5).cos();
    let limit = r * (inset + lens.roundness * (1.0 - inset));
    let mut spans = Vec::new();
    let mut area = 0;
    let extent = r.floor() as isize;
    for dy in -extent..=extent {
        let y = dy as f32;
        let half = (r * r - y * y).sqrt();
        let (mut left, mut right) = (-half, half);
        if lens.blades != 0 && lens.roundness < 1.0 {
            for &(s, c) in &sides {
                let bound = limit - y * s;
                if c.abs() < 1e-6 {
                    if bound < 0.0 {
                        left = r + 1.0;
                    }
                } else if c > 0.0 {
                    right = right.min(bound / c);
                } else {
                    left = left.max(bound / c);
                }
            }
        }
        let (lo, hi) = (left.ceil() as isize, right.floor() as isize + 1);
        if hi > lo {
            spans.push((dy, lo, hi));
            area += hi - lo;
        }
    }
    Kernel {
        spans,
        weight: 1.0 / area as f32,
    }
}

fn scatter(buf: &mut [Pixel], img: &Img, p: usize, k: &Kernel, band: f32) {
    let x = (p % img.w) as isize;
    let y = (p / img.w) as isize;
    let src = &img.px[p * 4..][..4];
    let w = src[3] * k.weight * band;
    let value = [src[0] * w, src[1] * w, src[2] * w, w];
    for &(dy, lo, hi) in &k.spans {
        let row = (y + dy) as usize;
        if row >= img.h {
            continue;
        }
        let start = (x + lo).clamp(0, img.w as isize) as usize;
        let end = (x + hi).clamp(0, img.w as isize) as usize;
        let base = row * (img.w + 1);
        for c in 0..4 {
            buf[base + start][c] += value[c];
            buf[base + end][c] -= value[c];
        }
    }
}

fn accumulate(sum: &mut Pixel, delta: Pixel) {
    for c in 0..4 {
        sum[c] += delta[c];
    }
}

// Positive radii are behind focus. Only foreground blur can spill onto
// the focal plane; protected pixels and source alpha always survive.
pub fn render(img: &mut Img, radii: &[f32], protect: &[bool], lens: &LensParams) {
    render_capped(img, radii, protect, lens, 0.0);
}

/// Physical snapshots split each side of focus into an inner and outer blur
/// band. `max_radius` is the frame-global cap so the split is tile-invariant.
pub fn render_capped(img: &mut Img, radii: &[f32], protect: &[bool], lens: &LensParams, max_radius: f32) {
    if lens.thin_lens.is_none() {
        render_legacy(img, radii, protect, lens);
    } else {
        render_physical(img, radii, protect, lens, max_radius);
    }
}

fn render_legacy(img: &mut Img, radii: &[f32], protect: &[bool], lens: &LensParams) {
    let mut far = vec![[0.0; 4]; (img.w + 1) * img.h];
    let mut near = vec![[0.0; 4]; far.len()];
    let mut kernels = std::collections::HashMap::new();
    for (p, &r) in radii.iter().enumerate() {
        if !r.is_finite() || r.abs() < 1.0 || img.px[p * 4 + 3] == 0.0 {
            continue;
        }
        let key = (r.abs() * 4.0).round() as usize;
        let k = kernels
            .entry(key)
            .or_insert_with(|| kernel(key as f32 * 0.25, lens));
        scatter(if r < 0.0 { &mut near } else { &mut far }, img, p, k, 1.0);
    }
    for y in 0..img.h {
        let (mut bg, mut fg) = ([0.0; 4], [0.0; 4]);
        for x in 0..img.w {
            let p = y * img.w + x;
            accumulate(&mut bg, far[p + y]);
            accumulate(&mut fg, near[p + y]);
            let dst = &mut img.px[p * 4..][..4];
            if protect[p] || dst[3] == 0.0 {
                continue;
            }
            composite(dst, radii[p], bg, fg);
        }
    }
}

fn blur_weight(r: f32) -> f32 {
    crate::color::smoothstep(0.5, 1.5, r.abs())
}

fn sharp_alpha(source: &Img, radii: &[f32], protect: &[bool], p: usize) -> f32 {
    if protect[p] || !radii[p].is_finite() {
        return 0.0;
    }
    source.px[p * 4 + 3] * (1.0 - blur_weight(radii[p]))
}

fn render_physical(img: &mut Img, radii: &[f32], protect: &[bool], lens: &LensParams, max_radius: f32) {
    let n = img.w * img.h;
    let source = img.clone();
    let scale = if max_radius.is_finite() && max_radius > 0.0 { max_radius } else { 8.0 };
    let split = (0.5 * scale).max(2.0);
    let ramp = (0.1 * scale).clamp(0.5, (split - 1.0).max(0.5));
    let mut kernels = std::collections::HashMap::new();
    let mut diff = vec![[0.0; 4]; (img.w + 1) * img.h];
    let mut layer = vec![[0.0; 4]; n];
    let mut cover = vec![0.0f32; n];
    let mut far_cov = vec![0.0f32; n];
    // Far side, back to front: outer then inner (background sharp folds into inner).
    if scatter_band(&source, radii, protect, true, true, split, ramp, lens, &mut kernels, &mut diff) {
        merge_far_outer(&diff, &source, &mut layer, &mut cover);
    }
    if scatter_band(&source, radii, protect, true, false, split, ramp, lens, &mut kernels, &mut diff) {
        merge_far_inner(&diff, &source, radii, protect, split, ramp, &mut layer, &mut cover);
    }
    for p in 0..n {
        if protect[p] || !radii[p].is_finite() || source.px[p * 4 + 3] == 0.0 || layer[p][3] <= 1e-6 {
            continue;
        }
        far_cov[p] = cover[p].clamp(0.0, 1.0);
        for c in 0..3 { img.px[p * 4 + c] = layer[p][c] / layer[p][3]; }
    }
    layer.fill([0.0; 4]);
    cover.fill(0.0);
    // Focus/foreground sharp layer sits at the back of the near stack.
    for p in 0..n {
        if protect[p] || !radii[p].is_finite() || radii[p] > 0.5 { continue; }
        let cs = sharp_alpha(&source, radii, protect, p);
        if cs <= 0.0 { continue; }
        let src = &source.px[p * 4..][..4];
        layer[p] = [src[0] * cs, src[1] * cs, src[2] * cs, cs];
        cover[p] = cs;
    }
    // Near side, back to front: inner then outer.
    for outer in [false, true] {
        if scatter_band(&source, radii, protect, false, outer, split, ramp, lens, &mut kernels, &mut diff) {
            merge_near_band(&diff, &source, radii, protect, outer, split, ramp, &mut layer, &mut cover);
        }
    }
    for p in 0..n {
        if protect[p] || !radii[p].is_finite() || source.px[p * 4 + 3] == 0.0 { continue; }
        let near_ok = layer[p][3] > 1e-6;
        let an = if near_ok { cover[p].clamp(0.0, 1.0) } else { 0.0 };
        let af = far_cov[p];
        let denom = an + af * (1.0 - an);
        if denom <= 1e-6 { continue; }
        let inv = if near_ok { 1.0 / layer[p][3] } else { 0.0 };
        for c in 0..3 {
            let near_c = layer[p][c] * inv;
            img.px[p * 4 + c] = (near_c * an + img.px[p * 4 + c] * af * (1.0 - an)) / denom;
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn scatter_band(
    source: &Img, radii: &[f32], protect: &[bool], far: bool, outer: bool, split: f32, ramp: f32,
    lens: &LensParams, kernels: &mut std::collections::HashMap<usize, Kernel>, diff: &mut [Pixel],
) -> bool {
    diff.fill([0.0; 4]);
    let mut active = false;
    for (p, &r) in radii.iter().enumerate() {
        if protect[p] || !r.is_finite() || source.px[p * 4 + 3] == 0.0 {
            continue;
        }
        let blur = blur_weight(r);
        if blur <= 0.0 || (r > 0.0) != far {
            continue;
        }
        let t = crate::color::smoothstep(split - ramp, split + ramp, r.abs());
        let weight = blur * if outer { t } else { 1.0 - t };
        if weight <= 0.0 {
            continue;
        }
        active = true;
        let key = (r.abs().max(1.0) * 4.0).round() as usize;
        let k = kernels.entry(key).or_insert_with(|| kernel(key as f32 * 0.25, lens));
        scatter(diff, source, p, k, weight);
    }
    active
}

fn merge_far_outer(diff: &[Pixel], source: &Img, layer: &mut [Pixel], cover: &mut [f32]) {
    let (w, h) = (source.w, source.h);
    for y in 0..h {
        let mut sum = [0.0; 4];
        for x in 0..w {
            let p = y * w + x;
            accumulate(&mut sum, diff[p + y]);
            layer[p] = sum;
            cover[p] = sum[3];
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn merge_far_inner(
    diff: &[Pixel], source: &Img, radii: &[f32], protect: &[bool], split: f32, ramp: f32,
    layer: &mut [Pixel], cover: &mut [f32],
) {
    let (w, h) = (source.w, source.h);
    for y in 0..h {
        let mut sum = [0.0; 4];
        for x in 0..w {
            let p = y * w + x;
            accumulate(&mut sum, diff[p + y]);
            let cs = sharp_alpha(source, radii, protect, p);
            let src = &source.px[p * 4..][..4];
            let mut fold = 0.0;
            let mut fi_keep = sum[3];
            if radii[p] > 0.5 && cs > 0.0 {
                let b = blur_weight(radii[p]);
                let t = crate::color::smoothstep(split - ramp, split + ramp, radii[p].abs());
                let own = (b * (1.0 - t) * src[3]).min(sum[3]).max(0.0);
                let residual = (sum[3] - own).max(0.0);
                fi_keep = own + residual * (1.0 - cs.clamp(0.0, 1.0));
                fold = cs;
            }
            let fi_scale = if sum[3] > 1e-6 { fi_keep / sum[3] } else { 0.0 };
            let a_in = fi_keep + fold;
            let inner = [
                sum[0] * fi_scale + src[0] * fold,
                sum[1] * fi_scale + src[1] * fold,
                sum[2] * fi_scale + src[2] * fold,
                a_in,
            ];
            let keep = 1.0 - a_in.clamp(0.0, 1.0);
            let prev = layer[p];
            let prev_scale = if prev[3] > 1.0 { keep / prev[3] } else { keep };
            layer[p] = [
                inner[0] + prev[0] * prev_scale,
                inner[1] + prev[1] * prev_scale,
                inner[2] + prev[2] * prev_scale,
                a_in + prev[3] * prev_scale,
            ];
            cover[p] += sum[3] + fold;
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn merge_near_band(
    diff: &[Pixel], source: &Img, radii: &[f32], protect: &[bool], outer: bool, split: f32, ramp: f32,
    layer: &mut [Pixel], cover: &mut [f32],
) {
    let (w, h) = (source.w, source.h);
    for y in 0..h {
        let mut sum = [0.0; 4];
        for x in 0..w {
            let p = y * w + x;
            accumulate(&mut sum, diff[p + y]);
            let r = radii[p];
            let cs = sharp_alpha(source, radii, protect, p);
            let own = if cs > 0.0 && r.is_finite() && r < 0.0 {
                let b = blur_weight(r);
                let t = crate::color::smoothstep(split - ramp, split + ramp, r.abs());
                b * if outer { t } else { 1.0 - t } * source.px[p * 4 + 3]
            } else { 0.0 };
            let front = sum[3];
            let shared = own.min(front.max(0.0));
            let keep = 1.0 - (front - shared).clamp(0.0, 1.0);
            let prev = layer[p];
            let prev_scale = if prev[3] > 1.0 { keep / prev[3] } else { keep };
            layer[p] = [
                sum[0] + prev[0] * prev_scale,
                sum[1] + prev[1] * prev_scale,
                sum[2] + prev[2] * prev_scale,
                sum[3] + prev[3] * prev_scale,
            ];
            cover[p] += sum[3];
        }
    }
}

fn composite(dst: &mut [f32], r: f32, bg: Pixel, fg: Pixel) {
    let coverage = if r <= -1.0 && bg[3] < 1e-5 {
        1.0
    } else {
        fg[3].min(1.0)
    };
    for c in 0..3 {
        if r.abs() >= 1.0 && bg[3] > 1e-5 {
            dst[c] = bg[c] / bg[3];
        }
        if fg[3] > 1e-5 {
            dst[c] += (fg[c] / fg[3] - dst[c]) * coverage;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::params::ThinLensParams;

    fn lens() -> LensParams {
        LensParams {
            focus: 0.5,
            focus_range: 0.0,
            radius_scale: 0.1,
            max_radius_frac: 0.04,
            blades: 6,
            blade_rotation: 0.0,
            roundness: 1.0,
            depth_rect: [0.0, 0.0, 1.0, 1.0],
            overlay: 0.0,
            thin_lens: None,
        }
    }
    #[test]
    fn point_light_is_a_uniform_disk_without_a_sharp_core() {
        let mut img = Img::new(15, 15);
        for px in img.px.chunks_exact_mut(4) {
            px[3] = 1.0;
        }
        img.px[112 * 4] = 1.0;
        render(&mut img, &[3.0; 225], &[false; 225], &lens());
        assert!((img.px[112 * 4] - 1.0 / 29.0).abs() < 1e-6);
        assert_eq!(img.px[112 * 4], img.px[115 * 4]);
        assert!(img.px[116 * 4].abs() < 1e-6);
    }
    #[test]
    fn focused_subject_does_not_bleed_into_background() {
        let mut img = Img::new(9, 1);
        for px in img.px.chunks_exact_mut(4) {
            px[3] = 1.0;
        }
        img.px[16] = 1.0;
        let mut r = [3.0; 9];
        r[4] = 0.0;
        render(&mut img, &r, &[false; 9], &lens());
        assert_eq!(img.px[16], 1.0);
        assert_eq!(img.px[20], 0.0);
    }

    fn physical_lens() -> LensParams {
        LensParams {
            thin_lens: Some(ThinLensParams { focal_mm: 50.0, f_number: 2.0, gate_width_mm: 36.0, near_m: 1.5 }),
            ..lens()
        }
    }

    #[test]
    fn physical_uniform_color_survives_band_split() {
        let (w, h) = (17, 11);
        let (mut img, mut radii) = (Img::new(w, h), vec![0.0; w * h]);
        for y in 0..h {
            for x in 0..w {
                let p = y * w + x;
                img.px[p * 4..][..4].copy_from_slice(&[0.7, 0.4, 0.2, 1.0]);
                radii[p] = -7.0 + 14.0 * x as f32 / (w - 1) as f32;
            }
        }
        render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 8.0);
        for px in img.px.chunks_exact(4) {
            for (got, want) in px[..3].iter().zip([0.7, 0.4, 0.2]) {
                assert!((got - want).abs() < 1e-5, "uniform color drifted: {px:?}");
            }
            assert_eq!(px[3], 1.0);
        }
    }

    #[test]
    fn physical_point_light_keeps_energy_across_both_bands() {
        let mut img = Img::new(15, 15);
        for px in img.px.chunks_exact_mut(4) { px[3] = 1.0; }
        img.px[112 * 4] = 1.0;
        // max_radius 6 puts r=3 exactly mid-ramp (half inner, half outer).
        render_capped(&mut img, &[3.0; 225], &[false; 225], &physical_lens(), 6.0);
        let center = img.px[112 * 4];
        assert!((center - 1.0 / 29.0).abs() < 1e-6, "center {center}");
        assert!((center - img.px[115 * 4]).abs() < 1e-6);
        assert!(img.px[116 * 4].abs() < 1e-6);
    }

    #[test]
    fn physical_inner_far_band_occludes_outer_far_band() {
        let (w, h) = (24, 24);
        let (mut img, mut radii) = (Img::new(w, h), vec![4.0; w * h]);
        for y in 0..h {
            for x in 0..w {
                let p = y * w + x;
                let v = if x < 8 { 1.0 } else { 0.0 };
                img.px[p * 4..][..4].copy_from_slice(&[v, v, v, 1.0]);
                if x < 8 { radii[p] = 20.0; }
            }
        }
        render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 24.0);
        let p = (12 * w + 16) * 4;
        assert!(img.px[p] < 1e-4, "outer white bled through inner black: {}", img.px[p]);
    }

    #[test]
    fn physical_outer_near_band_composites_in_front_of_inner() {
        let (w, h) = (32, 24);
        let (mut dark_outer, mut dark_inner) = (Img::new(w, h), Img::new(w, h));
        let (mut r_out, mut r_in) = (vec![-4.0; w * h], vec![-4.0; w * h]);
        for y in 0..h {
            for x in 0..w {
                let (p, v) = (y * w + x, if x < 12 { 0.0 } else { 1.0 });
                for img in [&mut dark_outer, &mut dark_inner] {
                    img.px[p * 4..][..4].copy_from_slice(&[v, v, v, 1.0]);
                }
                if x < 12 { r_out[p] = -15.0; } else { r_in[p] = -15.0; }
            }
        }
        let p = (12 * w + 10) * 4;
        render_capped(&mut dark_outer, &r_out, &vec![false; w * h], &physical_lens(), 24.0);
        render_capped(&mut dark_inner, &r_in, &vec![false; w * h], &physical_lens(), 24.0);
        assert!(dark_outer.px[p] < 0.35, "dark outer near failed to occlude inner: {}", dark_outer.px[p]);
        assert!(dark_inner.px[p] > dark_outer.px[p] + 0.15,
            "outer-near order indistinguishable: {} vs {}", dark_inner.px[p], dark_outer.px[p]);
    }

    #[test]
    fn physical_polygon_aperture_keeps_highlight_shape() {
        let (w, h) = (15, 15);
        let mut lens = physical_lens();
        lens.roundness = 0.0;
        let mut img = Img::new(w, h);
        for px in img.px.chunks_exact_mut(4) { px[3] = 1.0; }
        img.px[((7 * w) + 7) * 4] = 1.0;
        render_capped(&mut img, &vec![3.0; w * h], &vec![false; w * h], &lens, 6.0);
        let (corner, inner) = (((9 * w) + 9) * 4, ((8 * w) + 8) * 4);
        assert!(img.px[corner].abs() < 1e-6, "hexagon corner {}", img.px[corner]);
        assert!(img.px[inner] > 1e-4, "polygon highlight missing: {}", img.px[inner]);
    }

    #[test]
    fn physical_preserves_protected_and_transparent_pixels() {
        let (w, h) = (21, 9);
        let n = w * h;
        let mut img = Img::new(w, h);
        for px in img.px.chunks_exact_mut(4) { px[3] = 1.0; }
        let mut radii = vec![5.0; n];
        let mut protect = vec![false; n];
        let src = (4 * w + 10) * 4;
        img.px[src..][..4].copy_from_slice(&[1.0, 0.0, 0.0, 1.0]);
        let guarded = (4 * w + 12) * 4;
        img.px[guarded..][..4].copy_from_slice(&[0.2, 0.3, 0.4, 1.0]);
        radii[guarded / 4] = 8.0;
        protect[guarded / 4] = true;
        let clear = (4 * w + 1) * 4;
        img.px[clear..][..4].copy_from_slice(&[0.9, 0.8, 0.7, 0.0]);
        radii[clear / 4] = 8.0;
        render_capped(&mut img, &radii, &protect, &physical_lens(), 16.0);
        assert_eq!(&img.px[guarded..][..4], &[0.2, 0.3, 0.4, 1.0]);
        assert_eq!(&img.px[clear..][..4], &[0.9, 0.8, 0.7, 0.0]);
        let neighbor = (4 * w + 17) * 4;
        assert!(img.px[neighbor + 1] < 1e-5 && img.px[neighbor + 2] < 1e-5,
            "protected pixel scattered into neighbor: {:?}", &img.px[neighbor..][..4]);
    }

    #[test]
    fn physical_transition_does_not_leak_background_through_solid_subject() {
        let (w, h) = (24, 24);
        for sign in [1.0f32, -1.0] {
            let (mut img, mut radii) = (Img::new(w, h), vec![16.0; w * h]);
            for (p, px) in img.px.chunks_exact_mut(4).enumerate() {
                let dark = (8..16).contains(&(p % w)) && (8..16).contains(&(p / w));
                let v = if dark { 0.0 } else { 1.0 };
                px.copy_from_slice(&[v, v, v, 1.0]);
                if dark { radii[p] = sign; }
            }
            render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 16.0);
            let p = (12 * w + 12) * 4;
            assert!(img.px[p] < 1e-4, "background leaked through subject sign {sign}: {}", img.px[p]);
        }
    }

    #[test]
    fn physical_far_split_preserves_coverage_behind_near_spill() {
        let (w, h) = (80, 80);
        let shot = |far_r: f32| {
            let (mut img, mut radii) = (Img::new(w, h), vec![far_r; w * h]);
            for (p, px) in img.px.chunks_exact_mut(4).enumerate() {
                let near = (38..42).contains(&(p % w));
                let v = if near { 0.0 } else { 1.0 };
                px.copy_from_slice(&[v, v, v, 1.0]);
                if near { radii[p] = -2.0; }
            }
            render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 24.0);
            img.px[(40 * w + 38) * 4]
        };
        let (split, edge) = (shot(12.0), shot(13.2));
        assert!((split - edge).abs() < 0.01, "split coverage dip: {split} vs {edge}");
    }

    #[test]
    fn physical_tiny_alpha_survives_large_radius_scatter() {
        for sign in [1.0f32, -1.0] {
            let (w, h) = (9, 9); let mut img = Img::new(w, h);
            let p = (4 * w + 4) * 4;
            img.px[p..][..4].copy_from_slice(&[1.0, 1.0, 1.0, 1.0 / 255.0]);
            let mut radii = vec![0.0; w * h];
            radii[p / 4] = 40.0 * sign;
            render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 48.0);
            assert_eq!(&img.px[p..][..4], &[1.0, 1.0, 1.0, 1.0 / 255.0], "sign {sign}");
        }
    }
    #[test]
    fn physical_foreground_spill_coverage_is_stable_across_subject_focus() {
        let (w, h) = (80, 80);
        let lens = physical_lens();
        let spill = |r_subject: f32| {
            let (mut img, mut radii) = (Img::new(w, h), vec![r_subject; w * h]);
            for y in 0..h {
                for x in 0..w {
                    let p = y * w + x;
                    if x <= 36 {
                        img.px[p * 4..][..4].copy_from_slice(&[1.0, 0.0, 0.0, 1.0]);
                        radii[p] = -40.0;
                    } else {
                        img.px[p * 4..][..4].copy_from_slice(&[0.0, 0.0, 1.0, 1.0]);
                    }
                }
            }
            render_capped(&mut img, &radii, &vec![false; w * h], &lens, 64.0);
            img.px[(40 * w + 40) * 4]
        };
        let base = spill(0.0);
        assert!(base > 0.1 && base < 0.9, "unexpected foreground coverage {base}");
        for r in [-2.0f32, -1.0, 1.0, 2.0] {
            let got = spill(r);
            assert!((got - base).abs() < 0.005,
                "foreground spill coverage shifted at r_subject {r}: {got} vs {base}");
        }
    }

    #[test]
    fn physical_far_outer_stays_visible_behind_partial_far_inner() {
        let (w, h) = (40, 40);
        let lens = physical_lens();
        for (radius, alpha) in [(-1.0f32, 1.0f32), (0.0, 0.5)] {
            let (mut img, mut radii) = (Img::new(w, h), vec![4.0; w * h]);
            for y in 0..h {
                for x in 0..w {
                    let p = y * w + x;
                    if x < 16 {
                        img.px[p * 4..][..4].copy_from_slice(&[1.0, 1.0, 1.0, 1.0]);
                        radii[p] = 20.0;
                    } else {
                        img.px[p * 4..][..4].copy_from_slice(&[0.0, 0.0, 1.0, 0.5]);
                    }
                }
            }
            let p = 20 * w + 22;
            img.px[p * 4..][..4].copy_from_slice(&[0.0, 0.0, 0.0, alpha]);
            radii[p] = radius;
            render_capped(&mut img, &radii, &vec![false; w * h], &lens, 24.0);
            let red = img.px[p * 4];
            assert!(red > 0.02,
                "far_outer white erased through radius {radius} alpha {alpha}: {red}");
        }
    }

}
