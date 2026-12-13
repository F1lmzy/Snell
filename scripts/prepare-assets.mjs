#!/usr/bin/env node
/**
 * Stage runtime assets into web/public (git-ignored):
 *  - web/public/ort/<ver>/        : ORT WASM runtime (mjs + wasm)
 *  - web/public/models/<name>/    : depth model chunks + manifest.json
 *
 * Model source: onnx-community/depth-anything-v2-small INT8 ONNX (Apache-2.0).
 * Chunks are split to stay under the Workers per-asset size limit.
 * Tolerates offline: warns and skips the model (Lens mode reports it).
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, rmSync } from 'node:fs';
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
  rmSync(destDir, { recursive: true, force: true });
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

// 2. Depth model.
const MODEL = 'depth-anything-v2-small-int8';
const destDir = join(root, 'web', 'public', 'models', MODEL);

async function hfPickInt8() {
  const api = 'https://huggingface.co/api/models/onnx-community/depth-anything-v2-small/tree/main/onnx';
  const res = await fetch(api);
  if (!res.ok) throw new Error(`HF api ${res.status}`);
  const files = await res.json();
  const cands = files.filter((f) => /int8/i.test(f.path) && f.path.endsWith('.onnx'));
  if (!cands.length) throw new Error('no int8 onnx found: ' + files.map((f) => f.path).join(', '));
  cands.sort((a, b) => (a.size ?? 9e15) - (b.size ?? 9e15));
  return `https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/main/${cands[0].path}`;
}

try {
  const url = await hfPickInt8();
  console.log(`[prepare:assets] model: ${url}`);
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`download ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  console.log(`[prepare:assets] downloaded ${(buf.length / 1048576).toFixed(1)} MiB`);
  const man = splitBuffer(buf, destDir, 'part');
  writeFileSync(
    join(destDir, 'manifest.json'),
    JSON.stringify({ name: MODEL, version: 1, size: man.size, sha256: man.sha256, parts: man.parts }, null, 2) + '\n',
  );
  console.log(`[prepare:assets] wrote ${man.parts.length} chunk(s) + manifest`);
} catch (e) {
  console.warn(`[prepare:assets] model staging skipped: ${e.message}`);
  console.warn(`[prepare:assets] Lens depth will be unavailable until network access works.`);
}
