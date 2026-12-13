//! Separable approximately-Gaussian blur with clamped edges.
//!
//! Three sliding-window box passes of radius `round(sigma)` approximate a
//! Gaussian of that sigma (variance adds: 3 * (r^2/3) = r^2 for large r).
//! Clamping to the input buffer matches the worker's frame-clamped tile
//! expansion, which is what makes tiled and untiled renders agree.

/// Blur one channel in place (ping-pong through `tmp`). No-op for radius 0.
pub fn blur_channel(data: &mut [f32], tmp: &mut [f32], w: usize, h: usize, sigma: f32) {
    let r = sigma.round() as usize;
    if r == 0 || w == 0 || h == 0 {
        return;
    }
    debug_assert_eq!(data.len(), w * h);
    debug_assert_eq!(tmp.len(), w * h);
    for _ in 0..3 {
        box_pass_h(data, tmp, w, h, r);
        box_pass_h(tmp, data, w, h, r);
        // reuse the horizontal routine vertically via transposed indexing below
        box_pass_v(data, tmp, w, h, r);
        box_pass_v(tmp, data, w, h, r);
    }
}

fn box_pass_h(src: &[f32], dst: &mut [f32], w: usize, h: usize, r: usize) {
    let width = 2 * r + 1;
    for y in 0..h {
        let row = y * w;
        // Window for x = 0 covers taps [-r, r] clamped to the row.
        let mut acc = 0.0f64;
        for k in 0..width {
            acc += src[row + k.saturating_sub(r).min(w - 1)] as f64;
        }
        for x in 0..w {
            dst[row + x] = (acc / width as f64) as f32;
            // Clamped-edge sliding update: the entering and leaving taps
            // both clamp to the row ends.
            let add = src[row + (x + r + 1).min(w - 1)];
            let sub = src[row + x.saturating_sub(r)];
            acc += add as f64 - sub as f64;
        }
    }
}

fn box_pass_v(src: &[f32], dst: &mut [f32], w: usize, h: usize, r: usize) {
    let width = 2 * r + 1;
    for x in 0..w {
        // Window for y = 0 covers taps [-r, r] clamped to the column.
        let mut acc = 0.0f64;
        for k in 0..width {
            acc += src[k.saturating_sub(r).min(h - 1) * w + x] as f64;
        }
        for y in 0..h {
            dst[y * w + x] = (acc / width as f64) as f32;
            let add = src[(y + r + 1).min(h - 1) * w + x];
            let sub = src[y.saturating_sub(r) * w + x];
            acc += add as f64 - sub as f64;
        }
    }
}

/// Straight-alpha RGBA image in linear light.
#[derive(Clone)]
pub struct Img {
    pub w: usize,
    pub h: usize,
    /// Row-major RGBA, RGB straight (non-premultiplied).
    pub px: Vec<f32>,
}

impl Img {
    pub fn new(w: usize, h: usize) -> Self {
        Img {
            w,
            h,
            px: vec![0.0; w * h * 4],
        }
    }

    pub fn from_rgba8(data: &[u8], w: usize, h: usize, decode: impl Fn(u8) -> f32) -> Self {
        assert_eq!(data.len(), w * h * 4);
        let mut px = vec![0.0f32; w * h * 4];
        for i in 0..w * h {
            px[i * 4] = decode(data[i * 4]);
            px[i * 4 + 1] = decode(data[i * 4 + 1]);
            px[i * 4 + 2] = decode(data[i * 4 + 2]);
            px[i * 4 + 3] = data[i * 4 + 3] as f32 / 255.0;
        }
        Img { w, h, px }
    }
}

/// Alpha-weighted blur: blur premultiplied RGB and alpha, then unpremultiply.
/// Fully transparent pixels stay exactly zero and never bleed color into
/// visible neighbors.
pub fn blur_premul(src: &Img, sigma: f32) -> Img {
    let r = sigma.round() as usize;
    if r == 0 {
        return src.clone();
    }
    let n = src.w * src.h;
    let mut planes: Vec<Vec<f32>> = vec![vec![0.0; n]; 4];
    for i in 0..n {
        let a = src.px[i * 4 + 3];
        planes[0][i] = src.px[i * 4] * a;
        planes[1][i] = src.px[i * 4 + 1] * a;
        planes[2][i] = src.px[i * 4 + 2] * a;
        planes[3][i] = a;
    }
    let mut tmp = vec![0.0f32; n];
    for p in planes.iter_mut() {
        blur_channel(p, &mut tmp, src.w, src.h, sigma);
    }
    let mut out = Img::new(src.w, src.h);
    for i in 0..n {
        let a = planes[3][i];
        out.px[i * 4 + 3] = a;
        if a > 1e-6 {
            out.px[i * 4] = planes[0][i] / a;
            out.px[i * 4 + 1] = planes[1][i] / a;
            out.px[i * 4 + 2] = planes[2][i] / a;
        }
    }
    out
}

/// Blur a single-channel mask.
pub fn blur_mask(src: &[f32], w: usize, h: usize, sigma: f32) -> Vec<f32> {
    let mut data = src.to_vec();
    let mut tmp = vec![0.0f32; w * h];
    blur_channel(&mut data, &mut tmp, w, h, sigma);
    data
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn impulse_response_sums_to_one() {
        let (w, h) = (65, 65);
        let mut d = vec![0.0f32; w * h];
        d[(h / 2) * w + w / 2] = 1.0;
        let mut t = vec![0.0f32; w * h];
        blur_channel(&mut d, &mut t, w, h, 4.0);
        let sum: f32 = d.iter().sum();
        assert!((sum - 1.0).abs() < 1e-4, "sum {sum}");
        // Peak decays with distance from center.
        let c = d[(h / 2) * w + w / 2];
        let edge = d[0];
        assert!(c > edge && edge >= 0.0);
    }

    #[test]
    fn transparent_pixels_never_bleed() {
        // Opaque white pixel surrounded by transparent pixels with garbage RGB.
        let mut img = Img::new(9, 9);
        for i in 0..81 {
            img.px[i * 4] = 5.0;
            img.px[i * 4 + 1] = -3.0;
            img.px[i * 4 + 2] = 9.0;
            img.px[i * 4 + 3] = 0.0;
        }
        img.px[4 * 9 * 4 + 4 * 4 + 0] = 1.0;
        img.px[4 * 9 * 4 + 4 * 4 + 1] = 1.0;
        img.px[4 * 9 * 4 + 4 * 4 + 2] = 1.0;
        img.px[4 * 9 * 4 + 4 * 4 + 3] = 1.0;
        let b = blur_premul(&img, 2.0);
        // A far transparent pixel: alpha stays ~0, so its premultiplied
        // (effective) contribution is ~0 even though straight RGB is white-ish.
        assert!(b.px[3] < 0.05, "alpha {}", b.px[3]);
        assert!(b.px[0] * b.px[3] < 0.05, "premul r {}", b.px[0] * b.px[3]);
        // Center stays ~white.
        let c = 40 * 4;
        assert!((b.px[c] - 1.0).abs() < 0.05, "{}", b.px[c]);
    }
}
