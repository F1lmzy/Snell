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

/// Physical snapshots split each side of focus into two bands; `max_radius` is frame-global.
pub fn render_capped(img: &mut Img, radii: &[f32], protect: &[bool], lens: &LensParams, max_radius: f32) {
    if lens.thin_lens.is_none() { render_legacy(img, radii, protect, lens); } else { render_physical(img, radii, protect, lens, max_radius); }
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
    let (w, h) = (img.w, img.h);
    let n = w * h;
    let source = img.clone();
    let scale = if max_radius.is_finite() && max_radius > 0.0 { max_radius } else { 8.0 };
    let split = (0.5 * scale).max(2.0);
    let ramp = (0.1 * scale).clamp(0.5, (split - 1.0).max(0.5));
    let mut kernels = std::collections::HashMap::new();
    let mut diff = vec![[0.0; 4]; (w + 1) * h];
    let (mut layer, mut cover, mut far_cov) = (vec![[0.0; 4]; n], vec![0.0f32; n], vec![0.0f32; n]);
    let mut near_in = vec![0.0f32; n];
    if scatter_band(&source, radii, protect, true, true, split, ramp, lens, &mut kernels, &mut diff) {
        merge_far_outer(&diff, &source, &mut layer, &mut cover);
    }
    if scatter_band(&source, radii, protect, true, false, split, ramp, lens, &mut kernels, &mut diff) {
        merge_far_inner(&diff, &source, radii, protect, &mut layer, &mut cover);
    }
    for p in 0..n {
        if protect[p] || !radii[p].is_finite() || source.px[p * 4 + 3] == 0.0 || layer[p][3] <= 1e-6 { continue; }
        far_cov[p] = cover[p].clamp(0.0, 1.0);
        for c in 0..3 { img.px[p * 4 + c] = layer[p][c] / layer[p][3]; }
    }
    layer.fill([0.0; 4]); cover.fill(0.0);
    for outer in [false, true] {
        if scatter_band(&source, radii, protect, false, outer, split, ramp, lens, &mut kernels, &mut diff) {
            merge_near_band(&diff, &source, &mut layer, &mut cover);
        }
        if !outer { near_in.copy_from_slice(&cover); }
    }
    for p in 0..n {
        let r = radii[p];
        if protect[p] || !r.is_finite() || source.px[p * 4 + 3] == 0.0 { continue; }
        let la = layer[p][3];
        let nb = if la > 1e-6 { cover[p] } else { 0.0 };
        let cs = if r <= 0.5 { sharp_alpha(&source, radii, protect, p) } else { 0.0 };
        let own = if r < 0.0 && cs > 0.0 { (blur_weight(r) * source.px[p * 4 + 3]).min(near_in[p]) } else { 0.0 };
        let occl = (nb - own).clamp(0.0, 1.0);
        let w_sh = cs * (1.0 - occl);
        let w_nb = if la > 1e-6 { nb.min((1.0 - w_sh).max(0.0)) } else { 0.0 };
        let an = (w_nb + w_sh).clamp(0.0, 1.0);
        let w_far = far_cov[p] * (1.0 - an);
        let denom = w_nb + w_sh + w_far;
        if denom <= 1e-6 { continue; }
        let inv = if la > 1e-6 { 1.0 / la } else { 0.0 };
        let src = &source.px[p * 4..][..4];
        for c in 0..3 {
            img.px[p * 4 + c] = (layer[p][c] * inv * w_nb + src[c] * w_sh + img.px[p * 4 + c] * w_far) / denom;
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn scatter_band(source: &Img, radii: &[f32], protect: &[bool], far: bool, outer: bool, split: f32, ramp: f32,
    lens: &LensParams, kernels: &mut std::collections::HashMap<usize, Kernel>, diff: &mut [Pixel]) -> bool {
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
    for y in 0..source.h {
        let mut sum = [0.0; 4];
        for x in 0..source.w {
            let p = y * source.w + x;
            accumulate(&mut sum, diff[p + y]);
            let ok = if sum[3] > 1e-6 { 1.0 } else { 0.0 };
            layer[p] = [sum[0] * ok, sum[1] * ok, sum[2] * ok, sum[3] * ok];
            cover[p] = sum[3] * ok;
        }
    }
}

fn merge_far_inner(diff: &[Pixel], source: &Img, radii: &[f32], protect: &[bool], layer: &mut [Pixel], cover: &mut [f32]) {
    let (w, h) = (source.w, source.h);
    for y in 0..h {
        let mut sum = [0.0; 4];
        for x in 0..w {
            let p = y * w + x;
            accumulate(&mut sum, diff[p + y]);
            let fi_a = if sum[3] > 1e-6 { sum[3] } else { 0.0 };
            let s = if fi_a > 0.0 { sum } else { [0.0; 4] };
            let prev = layer[p];
            let blur_cov = (cover[p] + fi_a).min(1.0);
            let cs = sharp_alpha(source, radii, protect, p);
            let fold = if radii[p] > 0.5 && cs > 0.0 { cs } else { 0.0 };
            if fold <= 0.0 {
                let keep = 1.0 - fi_a.clamp(0.0, 1.0);
                let prev_scale = if prev[3] > 1.0 { keep / prev[3] } else { keep };
                for c in 0..4 { layer[p][c] = s[c] + prev[c] * prev_scale; }
                cover[p] = blur_cov;
            } else {
                let own = (blur_weight(radii[p]) * source.px[p * 4 + 3]).min(fi_a).max(0.0);
                let res_a = (fi_a - own).max(0.0);
                let res_w = res_a * (1.0 - fold);
                let self_cov = fold + own + res_a * (1.0 - fold);
                let keep = 1.0 - self_cov.clamp(0.0, 1.0);
                let prev_scale = if prev[3] > 1.0 { keep / prev[3] } else { keep };
                let bg_a = res_w + prev[3] * prev_scale;
                let bg_target = (res_a.min(1.0) * (1.0 - fold)
                    + cover[p].min(1.0) * (1.0 - fold - own).max(0.0)).min(1.0 - fold);
                let u = 1.0 - blur_weight(radii[p]);
                let bg_scale = if bg_a > 1e-6 { (1.0 - u) + u * (bg_target / bg_a) } else { 0.0 };
                let s_scale = if fi_a > 0.0 { (own + res_w * bg_scale) / fi_a } else { 0.0 };
                let src = &source.px[p * 4..][..4];
                for c in 0..3 {
                    layer[p][c] = src[c] * fold + s[c] * s_scale + prev[c] * prev_scale * bg_scale;
                }
                layer[p][3] = fold + own + bg_a * bg_scale;
                cover[p] = (fold + own + (cover[p] + res_a) * (1.0 - fold)).min(1.0);
            }
        }
    }
}

fn merge_near_band(diff: &[Pixel], source: &Img, layer: &mut [Pixel], cover: &mut [f32]) {
    let (w, h) = (source.w, source.h);
    for y in 0..h {
        let mut sum = [0.0; 4];
        for x in 0..w {
            let p = y * w + x;
            accumulate(&mut sum, diff[p + y]);
            let a = if sum[3] > 1e-6 { sum[3] } else { 0.0 };
            let s = if a > 0.0 { sum } else { [0.0; 4] };
            let keep = 1.0 - a.clamp(0.0, 1.0);
            let prev = layer[p];
            let prev_scale = if prev[3] > 1.0 { keep / prev[3] } else { keep };
            for c in 0..4 { layer[p][c] = s[c] + prev[c] * prev_scale; }
            cover[p] += a;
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
        LensParams { thin_lens: Some(ThinLensParams { focal_mm: 50.0, f_number: 2.0, gate_width_mm: 36.0, near_m: 1.5 }), ..lens() }
    }
    fn full(w: usize, h: usize, alpha: f32) -> Img {
        let mut img = Img::new(w, h); for px in img.px.chunks_exact_mut(4) { px[3] = alpha; } img
    }
    #[test]
    fn physical_uniform_color_survives_band_split() {
        let (w, h) = (17, 11); let (mut img, mut radii) = (full(w, h, 1.0), vec![0.0; w * h]);
        for (p, px) in img.px.chunks_exact_mut(4).enumerate() { px.copy_from_slice(&[0.7, 0.4, 0.2, 1.0]); radii[p] = -7.0 + 14.0 * (p % w) as f32 / (w - 1) as f32; }
        render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 8.0); for px in img.px.chunks_exact(4) { assert!((px[0]-0.7).abs()<1e-5 && (px[1]-0.4).abs()<1e-5 && (px[2]-0.2).abs()<1e-5 && px[3]==1.0, "{px:?}"); }
    }
    #[test]
    fn physical_point_light_keeps_energy_across_both_bands() {
        let mut img = full(15, 15, 1.0); img.px[112 * 4] = 1.0;
        render_capped(&mut img, &[3.0; 225], &[false; 225], &physical_lens(), 6.0); let center = img.px[112 * 4]; assert!((center - 1.0 / 29.0).abs() < 1e-6 && (center - img.px[115 * 4]).abs() < 1e-6 && img.px[116 * 4].abs() < 1e-6, "center {center}");
    }
    #[test]
    fn physical_inner_far_band_occludes_outer_far_band() {
        let (w, h) = (24, 24); let (mut img, mut radii) = (full(w, h, 1.0), vec![4.0; w * h]);
        for (p, px) in img.px.chunks_exact_mut(4).enumerate() { let v = if p % w < 8 { 1.0 } else { 0.0 }; px.copy_from_slice(&[v, v, v, 1.0]); if v > 0.0 { radii[p] = 20.0; } }
        render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 24.0); assert!(img.px[(12 * w + 16) * 4] < 1e-4, "outer white leaked");
    }
    #[test]
    fn physical_outer_near_band_composites_in_front_of_inner() {
        let (w, h) = (32, 24); let (mut outer, mut inner) = (Img::new(w, h), Img::new(w, h)); let (mut r_out, mut r_in) = (vec![-4.0; w * h], vec![-4.0; w * h]);
        for (p, px) in outer.px.chunks_exact_mut(4).enumerate() { let v = if p % w < 12 { 0.0 } else { 1.0 }; px.copy_from_slice(&[v, v, v, 1.0]); inner.px[p * 4..][..4].copy_from_slice(px); if v == 0.0 { r_out[p] = -15.0; } else { r_in[p] = -15.0; } }
        let p = (12 * w + 10) * 4;
        render_capped(&mut outer, &r_out, &vec![false; w * h], &physical_lens(), 24.0); render_capped(&mut inner, &r_in, &vec![false; w * h], &physical_lens(), 24.0);
        assert!(outer.px[p] < 0.35 && inner.px[p] > outer.px[p] + 0.15, "{} {}", outer.px[p], inner.px[p]);
    }
    #[test]
    fn physical_polygon_aperture_keeps_highlight_shape() {
        let (w, h) = (15, 15); let mut lens = physical_lens(); lens.roundness = 0.0; let mut img = full(w, h, 1.0); img.px[(7 * w + 7) * 4] = 1.0;
        render_capped(&mut img, &vec![3.0; w * h], &vec![false; w * h], &lens, 6.0); assert!(img.px[(9 * w + 9) * 4].abs() < 1e-6 && img.px[(8 * w + 8) * 4] > 1e-4);
    }
    #[test]
    fn physical_preserves_protected_and_transparent_pixels() {
        let (w, h) = (21, 9); let n = w * h; let mut img = full(w, h, 1.0); let (mut radii, mut protect) = (vec![5.0; n], vec![false; n]);
        let (src, guarded, clear, nei) = ((4 * w + 10) * 4, (4 * w + 12) * 4, (4 * w + 1) * 4, (4 * w + 17) * 4);
        img.px[src..][..4].copy_from_slice(&[1.0, 0.0, 0.0, 1.0]); img.px[guarded..][..4].copy_from_slice(&[0.2, 0.3, 0.4, 1.0]); img.px[clear..][..4].copy_from_slice(&[0.9, 0.8, 0.7, 0.0]); radii[guarded / 4] = 8.0; protect[guarded / 4] = true; radii[clear / 4] = 8.0; render_capped(&mut img, &radii, &protect, &physical_lens(), 16.0);
        assert_eq!(&img.px[guarded..][..4], &[0.2, 0.3, 0.4, 1.0]); assert_eq!(&img.px[clear..][..4], &[0.9, 0.8, 0.7, 0.0]); assert!(img.px[nei + 1] < 1e-5 && img.px[nei + 2] < 1e-5);
    }
    #[test]
    fn physical_transition_does_not_leak_background_through_solid_subject() {
        let (w, h) = (24, 24); for sign in [1.0f32, -1.0] {
            let (mut img, mut radii) = (full(w, h, 1.0), vec![16.0; w * h]);
            for (p, px) in img.px.chunks_exact_mut(4).enumerate() { let dark = (8..16).contains(&(p % w)) && (8..16).contains(&(p / w)); let v = if dark { 0.0 } else { 1.0 }; px.copy_from_slice(&[v, v, v, 1.0]); if dark { radii[p] = sign; } }
            render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 16.0); assert!(img.px[(12 * w + 12) * 4] < 1e-4, "leak sign {sign}");
        }
    }
    #[test]
    fn physical_far_split_preserves_coverage_behind_near_spill() {
        let (w, h) = (80, 80); let shot = |far_r: f32| {
            let (mut img, mut radii) = (full(w, h, 1.0), vec![far_r; w * h]);
            for (p, px) in img.px.chunks_exact_mut(4).enumerate() { let near = (38..42).contains(&(p % w)); let v = if near { 0.0 } else { 1.0 }; px.copy_from_slice(&[v, v, v, 1.0]); if near { radii[p] = -2.0; } }
            render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 24.0); img.px[(40 * w + 38) * 4]
        };
        let (split, edge) = (shot(12.0), shot(13.2)); assert!((split - edge).abs() < 0.01, "split dip: {split} vs {edge}");
    }
    #[test]
    fn physical_tiny_alpha_survives_large_radius_scatter() {
        for sign in [1.0f32, -1.0] {
            let (w, h) = (9, 9); let mut img = Img::new(w, h); let p = (4 * w + 4) * 4; let mut radii = vec![0.0; w * h]; img.px[p..][..4].copy_from_slice(&[1.0, 1.0, 1.0, 1.0 / 255.0]); radii[p / 4] = 40.0 * sign;
            render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 48.0); assert_eq!(&img.px[p..][..4], &[1.0, 1.0, 1.0, 1.0 / 255.0], "sign {sign}");
        }
    }
    #[test]
    fn physical_foreground_spill_coverage_is_stable_across_subject_focus() {
        let (w, h) = (80, 80); let spill = |r_subject: f32| {
            let (mut img, mut radii) = (full(w, h, 1.0), vec![r_subject; w * h]);
            for (p, px) in img.px.chunks_exact_mut(4).enumerate() { let fg = p % w <= 36; px.copy_from_slice(&if fg { [1.0, 0.0, 0.0, 1.0] } else { [0.0, 0.0, 1.0, 1.0] }); if fg { radii[p] = -40.0; } }
            render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 64.0); img.px[(40 * w + 40) * 4]
        };
        let base = spill(0.0); assert!(base > 0.1 && base < 0.9, "coverage {base}");
        for r in [-2.0f32, -1.0, 1.0, 2.0] { assert!((spill(r) - base).abs() < 0.005, "shift at r={r}: {} vs {base}", spill(r)); }
    }
    #[test]
    fn physical_far_outer_stays_visible_behind_partial_far_inner() {
        let (w, h) = (40, 40); for (radius, alpha) in [(-1.0f32, 1.0f32), (0.0, 0.5)] {
            let (mut img, mut radii) = (full(w, h, 1.0), vec![4.0; w * h]);
            for (p, px) in img.px.chunks_exact_mut(4).enumerate() { if p % w < 16 { px.copy_from_slice(&[1.0, 1.0, 1.0, 1.0]); radii[p] = 20.0; } else { px.copy_from_slice(&[0.0, 0.0, 1.0, 0.5]); } }
            let p = 20 * w + 22; img.px[p * 4..][..4].copy_from_slice(&[0.0, 0.0, 0.0, alpha]); radii[p] = radius; render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 24.0); assert!(img.px[p * 4] > 0.02, "far_outer erased r={radius} a={alpha}: {}", img.px[p * 4]);
        }
    }
    #[test]
    fn physical_r_half_crossing_with_foreground_spill_is_continuous() {
        let (w, h) = (80, 80); let shot = |r: f32| {
            let (mut img, mut radii) = (full(w, h, 1.0), vec![12.0; w * h]);
            for (p, px) in img.px.chunks_exact_mut(4).enumerate() { if p % w < 44 { px.copy_from_slice(&[1.0, 0.0, 0.0, 1.0]); radii[p] = -20.0; } else if p == 40 * w + 50 { px.copy_from_slice(&[0.0, 0.0, 1.0, 0.5]); radii[p] = r; } else { px.copy_from_slice(&[1.0; 4]); } }
            render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 40.0); let c = &img.px[(40 * w + 50) * 4..][..4]; [c[0], c[1], c[2]]
        };
        let (a, b) = (shot(0.5), shot(0.501)); assert!(a[1] > 0.05, "semi-transparent sharp erased background: {a:?}");
        for i in 0..3 { assert!((a[i] - b[i]).abs() < 0.01, "r0.5 seam {i}: {a:?} vs {b:?}"); }
    }
    #[test]
    fn physical_near_split_sweep_over_sharp_subject_is_continuous() {
        let (w, h) = (80, 80); let mut prev = None::<[f32; 3]>;
        for step in 0..=8 {
            let r_fg = -12.6 + 0.15 * step as f32; let (mut img, mut radii) = (full(w, h, 1.0), vec![r_fg; w * h]);
            for (p, px) in img.px.chunks_exact_mut(4).enumerate() { let subject = (38..42).contains(&(p % w)) && (38..42).contains(&(p / w)); if subject { px.copy_from_slice(&[0.0, 0.0, 1.0, 1.0]); radii[p] = 0.0; } else { px.copy_from_slice(&[1.0, 0.0, 0.0, 1.0]); } }
            render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 24.0); let c = &img.px[(40 * w + 40) * 4..][..4]; let cur = [c[0], c[1], c[2]];
            if let Some(prev) = prev { for i in 0..3 { assert!((cur[i] - prev[i]).abs() < 0.01, "split seam step {step}: {prev:?} vs {cur:?}"); } } prev = Some(cur);
        }
    }
    #[test]
    fn physical_tiny_alpha_band_does_not_mismatch_rgb_and_alpha() {
        for v in [5e-7f32, -5e-7] {
            let img = full(1, 1, 1.0); let mut diff = vec![[0.0; 4]; 2]; diff[0] = [v; 4];
            let (mut l, mut c) = (vec![[1e-6; 4]], vec![1e-6]); merge_far_inner(&diff, &img, &[0.0], &[false], &mut l, &mut c);
            assert_eq!(l[0], [1e-6; 4]); assert!((c[0] - 1e-6).abs() < 1e-9);
            let (mut l, mut c) = (vec![[9.0; 4]], vec![9.0]); merge_far_outer(&diff, &img, &mut l, &mut c); assert_eq!((l[0], c[0]), ([0.0; 4], 0.0));
        }
    }
    #[test]
    fn physical_far_inner_merge_occludes_outer_and_preserves_coverage() {
        let inner = |r: f32, alpha: f32, prev: Pixel, cov: f32, fi: f32| {
            let mut src = Img::new(1, 1); src.px.copy_from_slice(&[0.0, 1.0, 0.0, alpha]); let mut diff = vec![[0.0; 4]; 2]; diff[0] = [0.0, 0.0, fi, fi]; let (mut l, mut c) = (vec![prev], vec![cov]); merge_far_inner(&diff, &src, &[r], &[false], &mut l, &mut c); (l[0], c[0])
        };
        for r in [0.501, 1.499] { let (l, _) = inner(r, 0.5, [1.0, 0.0, 0.0, 1.0], 1.0, 1.0); assert!(l[0] / l[3] < 1e-4 && l[1] > 0.0, "far_outer leaked r={r}: {l:?}"); }
        let (a, _) = inner(1.499, 1.0, [1.0, 0.0, 0.0, 1.55], 0.8, 0.1); let (b, _) = inner(1.501, 1.0, [1.0, 0.0, 0.0, 1.55], 0.8, 0.1);
        for c in 0..3 { assert!((a[c] / a[3] - b[c] / b[3]).abs() < 1e-3, "overlap seam ch{c}: {a:?} vs {b:?}"); }
        let (_, ca) = inner(1.499, 1.0, [0.0; 4], 0.8, 0.6); let (_, cb) = inner(1.501, 1.0, [0.0; 4], 0.8, 0.6); assert!((ca - cb).abs() < 1e-3 && ca > 0.99, "far cover seam {ca} vs {cb}");
    }
    #[test]
    fn physical_near_inner_does_not_steal_outer_occlusion() {
        let (w, h) = (64, 64); let (mut img, mut radii) = (full(w, h, 1.0), vec![-16.0; w * h]);
        for (p, px) in img.px.chunks_exact_mut(4).enumerate() { let t = p % w == 32 && p / w == 32; px.copy_from_slice(if t { &[0.0, 0.0, 1.0, 1.0] } else { &[1.0, 0.0, 0.0, 1.0] }); if t { radii[p] = -1.0; } }
        render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 24.0); let q = (32 * w + 32) * 4; assert!(img.px[q] > 0.99 && img.px[q + 2] < 0.01, "outer occlusion stolen: {:?}", &img.px[q..][..4]);
    }
    #[test]
    fn physical_near_split_semi_transparent_sweep_is_continuous() {
        let shot = |rt: f32| {
            let (w, h) = (48, 48); let (mut img, mut radii) = (full(w, h, 1.0), vec![-4.0; w * h]);
            for (p, px) in img.px.chunks_exact_mut(4).enumerate() {
                let (x, y) = (p % w, p / w);
                if x.abs_diff(24) <= 1 && y.abs_diff(24) <= 1 { px.copy_from_slice(&[0.0, 1.0, 0.0, 0.5]); radii[p] = rt; }
                else if x > 26 { px.copy_from_slice(&[0.0, 0.0, 1.0, 1.0]); radii[p] = 8.0; } else { px.copy_from_slice(&[1.0, 0.0, 0.0, 1.0]); }
            }
            render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 8.0); let q = (24 * w + 24) * 4; [img.px[q], img.px[q + 1], img.px[q + 2]]
        };
        let (a, b) = (shot(-1.499), shot(-1.501)); for c in 0..3 { assert!((a[c] - b[c]).abs() < 0.01, "near -1.5 seam ch{c}: {a:?} vs {b:?}"); }
    }
    #[test]
    fn physical_r_half_crossing_over_mixed_far_bands_is_continuous() {
        let (w, h, cx, cy) = (48, 48, 24, 24);
        let shot = |scene: u8, r: f32| {
            let (mut img, mut radii) = (full(w, h, 1.0), vec![0.0; w * h]);
            for p in 0..w * h {
                let (x, y) = (p % w, p / w); let (dx, dy) = (x.abs_diff(cx), y.abs_diff(cy)); let d2 = dx * dx + dy * dy;
                let px = &mut img.px[p * 4..][..4];
                if p == cy * w + cx { px.copy_from_slice(&[0.0, 0.0, 1.0, 0.5]); radii[p] = r; }
                else if scene == 0 && d2 <= 4 { px.copy_from_slice(&[1.0; 4]); radii[p] = 2.0; }
                else if scene == 0 && d2 <= 36 { px.copy_from_slice(&[0.0, 1.0, 0.0, 1.0]); radii[p] = 6.0; }
                else if scene == 1 && x < cx { px.copy_from_slice(&[1.0; 4]); radii[p] = 4.0; }
                else if scene == 1 { px.copy_from_slice(&[0.0, 1.0, 0.0, 1.0]); radii[p] = 20.0; }
                else { px.copy_from_slice(&[0.0; 4]); }
            }
            render_capped(&mut img, &radii, &vec![false; w * h], &physical_lens(), 24.0); let q = (cy * w + cx) * 4; [img.px[q], img.px[q + 1], img.px[q + 2]]
        };
        for scene in [0u8, 1] { let (a, b) = (shot(scene, 0.5), shot(scene, 0.501));
            assert!(a[1] > 0.01 && a[2] > 0.01, "scene {scene} missing background/sharp mix: {a:?}");
            for c in 0..3 { assert!((a[c] - b[c]).abs() < 0.01, "scene {scene} r0.5 seam ch{c}: {a:?} vs {b:?}"); }
        }
    }
}
