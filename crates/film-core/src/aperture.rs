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

fn scatter(buf: &mut [Pixel], img: &Img, p: usize, k: &Kernel) {
    let x = (p % img.w) as isize;
    let y = (p / img.w) as isize;
    let src = &img.px[p * 4..][..4];
    let w = src[3] * k.weight;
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
    let mut far = vec![[0.0; 4]; (img.w + 1) * img.h];
    let mut near = vec![[0.0; 4]; far.len()];
    let mut kernels = std::collections::HashMap::new();
    for (p, &r) in radii.iter().enumerate() {
        if r.abs() < 1.0 || img.px[p * 4 + 3] == 0.0 {
            continue;
        }
        let key = (r.abs() * 4.0).round() as usize;
        let k = kernels
            .entry(key)
            .or_insert_with(|| kernel(key as f32 * 0.25, lens));
        scatter(if r < 0.0 { &mut near } else { &mut far }, img, p, k);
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
}
