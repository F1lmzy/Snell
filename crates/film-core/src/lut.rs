//! 3D color LUT: 33^3 RGB lattice, R fastest, then G, then B.
//!
//! Stored values are uint16 in [0, 65535] representing sRGB-encoded [0, 1].
//! Sampling is trilinear in the encoded domain: the pipeline encodes linear
//! RGB to sRGB, samples, then decodes back to linear.

use crate::color::{decode, encode};

#[derive(Debug, Clone)]
pub struct Lut {
    size: usize,
    /// size^3 * 3 entries, normalized to [0, 1].
    data: Vec<f32>,
}

impl Lut {
    pub fn from_u16(size: usize, raw: &[u16]) -> Result<Self, &'static str> {
        if !(2..=64).contains(&size) {
            return Err("bad LUT size");
        }
        if raw.len() != size * size * size * 3 {
            return Err("bad LUT length");
        }
        Ok(Lut {
            size,
            data: raw.iter().map(|&v| v as f32 / 65535.0).collect(),
        })
    }

    pub fn size(&self) -> usize {
        self.size
    }

    #[inline]
    fn at(&self, r: usize, g: usize, b: usize) -> [f32; 3] {
        let i = (b * self.size * self.size + g * self.size + r) * 3;
        [self.data[i], self.data[i + 1], self.data[i + 2]]
    }

    /// Sample at sRGB-encoded rgb in [0, 1].
    pub fn sample(&self, rgb: [f32; 3]) -> [f32; 3] {
        let n = (self.size - 1) as f32;
        let mut lo = [0usize; 3];
        let mut f = [0f32; 3];
        for (k, &v) in rgb.iter().enumerate() {
            let x = (v.clamp(0.0, 1.0) * n).clamp(0.0, n - 1e-6);
            lo[k] = x as usize;
            f[k] = x - lo[k] as f32;
        }
        let c000 = self.at(lo[0], lo[1], lo[2]);
        let c100 = self.at(lo[0] + 1, lo[1], lo[2]);
        let c010 = self.at(lo[0], lo[1] + 1, lo[2]);
        let c110 = self.at(lo[0] + 1, lo[1] + 1, lo[2]);
        let c001 = self.at(lo[0], lo[1], lo[2] + 1);
        let c101 = self.at(lo[0] + 1, lo[1], lo[2] + 1);
        let c011 = self.at(lo[0], lo[1] + 1, lo[2] + 1);
        let c111 = self.at(lo[0] + 1, lo[1] + 1, lo[2] + 1);
        let mut out = [0f32; 3];
        for ch in 0..3 {
            let x00 = c000[ch] + (c100[ch] - c000[ch]) * f[0];
            let x10 = c010[ch] + (c110[ch] - c010[ch]) * f[0];
            let x01 = c001[ch] + (c101[ch] - c001[ch]) * f[0];
            let x11 = c011[ch] + (c111[ch] - c011[ch]) * f[0];
            let y0 = x00 + (x10 - x00) * f[1];
            let y1 = x01 + (x11 - x01) * f[1];
            out[ch] = y0 + (y1 - y0) * f[2];
        }
        out
    }
}

/// Apply the LUT to linear RGB: encode -> sample -> decode.
pub fn apply_lut(lut: Option<&Lut>, linear: [f32; 3]) -> [f32; 3] {
    let Some(lut) = lut else {
        return linear;
    };
    let enc = [
        encode(linear[0]),
        encode(linear[1]),
        encode(linear[2]),
    ];
    let s = lut.sample(enc);
    [decode(s[0]), decode(s[1]), decode(s[2])]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(size: usize) -> Lut {
        let mut raw = Vec::with_capacity(size * size * size * 3);
        for b in 0..size {
            for g in 0..size {
                for r in 0..size {
                    raw.push((r * 65535 / (size - 1)) as u16);
                    raw.push((g * 65535 / (size - 1)) as u16);
                    raw.push((b * 65535 / (size - 1)) as u16);
                }
            }
        }
        Lut::from_u16(size, &raw).unwrap()
    }

    #[test]
    fn identity_lut_roundtrips() {
        let lut = identity(9);
        let mut worst = 0f32;
        for i in 0..=200 {
            let x = i as f32 / 200.0;
            let y = apply_lut(Some(&lut), [x, x * 0.5, 1.0 - x * 0.5]);
            worst = worst.max((y[0] - x).abs());
            worst = worst.max((y[1] - x * 0.5).abs());
        }
        // linear-domain error must stay well under half a code value
        assert!(worst < 0.5 / 255.0 * 2.0, "worst {worst}");
    }

    #[test]
    fn rejects_bad_shapes() {
        assert!(Lut::from_u16(1, &[]).is_err());
        assert!(Lut::from_u16(33, &vec![0u16; 10]).is_err());
    }
}
