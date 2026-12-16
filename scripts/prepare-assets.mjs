#!/usr/bin/env node
/**
 * Stage runtime assets into web/public (git-ignored):
 *  - web/public/ort/<ver>/        : ORT WASM runtime (mjs + wasm)
 *  - web/public/models/<name>/    : depth model chunks + manifest.json
 *
 * Model source: Depth Pro 2 S research derivative (scripts/prepare-depth.sh).
 * Chunks are split to stay under the Workers per-asset size limit.
 * Tolerates offline: warns and skips the model (Lens mode reports it).
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, readdirSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const ortVer = pkg.dependencies['onnxruntime-web'];
if (!ortVer) throw new Error('onnxruntime-web not in dependencies');

// 1. ORT runtime: the .mjs glue stays whole (24 KB); the 14.8 MB .wasm binary
// is split into < 5 MiB chunks (Workers per-asset limit) and reassembled
// in the depth worker via `ort.env.wasm.wasmBinary`. Pinned by sha256.
const CHUNK = 4 * 1024 * 1024;

function splitBuffer(buf, destDir, prefix) {
  // Preserve watched directories: replacing them can leave Vite serving index.html.
  mkdirSync(destDir, { recursive: true });
  const parts = [];
  for (let off = 0, i = 0; off < buf.length; off += CHUNK, i++) {
    const name = `${prefix}-${String(i).padStart(3, '0')}.bin`;
    writeFileSync(join(destDir, name), buf.subarray(off, off + CHUNK));
    parts.push(name);
  }
  const sha = createHash('sha256').update(buf).digest('hex');
  writeFileSync(
    join(destDir, `${prefix}.manifest.json`),
    JSON.stringify({ size: buf.length, sha256: sha, parts }, null, 2) + '\n',
  );
  for (const name of readdirSync(destDir)) {
    if (name.startsWith(prefix + '-') && name.endsWith('.bin') && !parts.includes(name)) {
      unlinkSync(join(destDir, name));
    }
  }
  return { size: buf.length, sha256: sha, parts };
}

{
  const dist = join(root, 'node_modules', 'onnxruntime-web', 'dist');
  const dest = join(root, 'web', 'public', 'ort', ortVer);
  mkdirSync(dest, { recursive: true });
  const mjs = join(dist, 'ort-wasm-simd-threaded.mjs');
  if (!existsSync(mjs)) {
    console.warn('[prepare:assets] onnxruntime-web dist missing; run npm install first');
  } else {
    const wasm = readFileSync(join(dist, 'ort-wasm-simd-threaded.wasm'));
    const man = splitBuffer(wasm, dest, 'wasm');
    copyFileSync(mjs, join(dest, 'ort-wasm-simd-threaded.mjs'));
    console.log(`[prepare:assets] staged ort/${ortVer}/ort-wasm-simd-threaded.mjs`);
    console.log(`[prepare:assets] staged ort wasm ${(man.size / 1048576).toFixed(1)} MiB in ${man.parts.length} chunk(s)`);
  }
}

// 2. Stage only a validated local research export. Keep it for offline rebuilds.
const MODEL = 'depthpro2-s-v1';
const destDir = join(root, 'web', 'public', 'models', MODEL);
const manifest = join(destDir, 'manifest.json');
if (process.env.SNELL_DEPTH_ONNX) {
  const man = splitBuffer(readFileSync(process.env.SNELL_DEPTH_ONNX), destDir, 'part');
  writeFileSync(manifest, JSON.stringify({
    name: MODEL, version: 1, ...man,
    license: '/depthpro2-license.txt',
    attribution: 'Apple Machine Learning Research Model is licensed under the Apple Machine Learning Research Model License Agreement.',
    modifications: 'Depth Pro 2 S derivative: single-image 384px ONNX, INT8 MatMul weights, no focal-length estimator.',
  }, null, 2) + '\n');
  console.log(`[prepare:assets] staged ${MODEL} in ${man.parts.length} chunks`);
} else if (!existsSync(manifest)) {
  console.warn('[prepare:assets] Lens unavailable. Review web/public/depthpro2-license.txt then run npm run prepare:depth for research use.');
}
