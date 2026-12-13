#!/usr/bin/env node
/**
 * Generate parametric 33^3 RGB LUTs (uint16 LE, R fastest) for color stocks
 * and patch `presets/stocks.json` sha256 fields.
 *
 * The LUTs are color-only (saturation / warmth / shadow bias). Contrast lives
 * in the tone curves. Deterministic: same inputs, same bytes.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SIZE = 33;

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const smoothstep = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Per-stock color transforms in sRGB-encoded space. */
const TRANSFORMS = {
  'portrait-400': ([r, g, b]) => {
    const y = luma(r, g, b);
    const sat = 0.92;
    let R = y + (r - y) * sat;
    let G = y + (g - y) * sat;
    let B = y + (b - y) * sat;
    // Gentle warm mids, protects neutral highlights.
    const mid = smoothstep(0.15, 0.45, y) * (1 - smoothstep(0.6, 0.95, y));
    R += 0.03 * mid;
    B -= 0.025 * mid;
    return [R, G, B];
  },
  'sunny-200': ([r, g, b]) => {
    const y = luma(r, g, b);
    const mid = smoothstep(0.1, 0.4, y) * (1 - smoothstep(0.65, 0.95, y));
    return [r + 0.045 * mid, g + 0.008 * mid, b - 0.03 * mid];
  },
  'vivid-slide-50': ([r, g, b]) => {
    const y = luma(r, g, b);
    const sat = 1.28;
    let R = y + (r - y) * sat;
    let G = y + (g - y) * (sat + 0.06);
    let B = y + (b - y) * (sat + 0.1);
    // Mild per-channel S for slide contrast (kept smooth for gradients).
    const s = (c) => c + 0.05 * Math.sin(Math.PI * clamp01(c)) * (c - 0.5) * 2;
    return [s(R), s(G), s(B)];
  },
  'tungsten-night-800': ([r, g, b]) => {
    const y = luma(r, g, b);
    // Cool shadow bias.
    const sh = 1 - smoothstep(0.05, 0.35, y);
    let R = r * (1 - 0.14 * sh);
    let G = g * (1 - 0.03 * sh);
    let B = clamp01(b + 0.05 * sh);
    // Faint warm highlights.
    const hi = smoothstep(0.6, 0.95, y);
    R += 0.03 * hi;
    return [R, G, B];
  },
};

function generate(id) {
  const fn = TRANSFORMS[id];
  if (!fn) throw new Error(`no transform for ${id}`);
  const n = SIZE ** 3 * 3;
  const out = Buffer.alloc(n * 2);
  let p = 0;
  for (let bi = 0; bi < SIZE; bi++) {
    for (let gi = 0; gi < SIZE; gi++) {
      for (let ri = 0; ri < SIZE; ri++) {
        const rgb = fn([ri / (SIZE - 1), gi / (SIZE - 1), bi / (SIZE - 1)]);
        for (let c = 0; c < 3; c++) {
          const v = Math.round(clamp01(rgb[c]) * 65535);
          out.writeUInt16LE(v, (p + c) * 2);
        }
        p += 3;
      }
    }
  }
  return out;
}

const stocksPath = join(root, 'presets', 'stocks.json');
const stocks = JSON.parse(readFileSync(stocksPath, 'utf8'));
let dirty = false;
for (const s of stocks.stocks) {
  if (!s.lut) continue;
  const buf = generate(s.id);
  const file = join(root, 'presets', s.lut.file);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, buf);
  const sha = createHash('sha256').update(buf).digest('hex');
  console.log(`${s.id}: ${buf.length} bytes sha256=${sha.slice(0, 16)}…`);
  if (s.lut.sha256 !== sha) {
    s.lut.sha256 = sha;
    dirty = true;
  }
  if (s.lut.size !== SIZE) {
    s.lut.size = SIZE;
    dirty = true;
  }
}
if (dirty) {
  writeFileSync(stocksPath, JSON.stringify(stocks) + '\n');
  console.log('patched presets/stocks.json hashes');
}
