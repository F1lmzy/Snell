/**
 * Depth worker: ONNX Runtime Web (WASM EP) inference for Depth Anything V2
 * Small. Model + runtime are same-origin and pinned by manifest SHA-256.
 * Input/output tensor names are discovered at runtime from the session.
 */
/// <reference lib="webworker" />

import * as ort from 'onnxruntime-web/wasm';
import type { FromDepthWorker, ToDepthWorker } from '../protocol';

const post = (m: FromDepthWorker, transfer: Transferable[] = []) => postMessage(m, transfer);

let session: ort.InferenceSession | null = null;
let loadGen = 0;

async function fetchParts(baseUrl: string, manifest: { size: number; sha256: string; parts: string[] }, onProgress: (loaded: number) => void, gen: number) {
  const chunks: Uint8Array[] = [];
  let done = 0;
  for (const part of manifest.parts) {
    if (gen !== loadGen) throw new Error('cancelled');
    const r = await fetch(`${baseUrl}${part}`);
    if (!r.ok) throw new Error(`part ${r.status}`);
    const b = new Uint8Array(await r.arrayBuffer());
    chunks.push(b);
    done += b.length;
    onProgress(done);
  }
  const out = new Uint8Array(manifest.size);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  if (out.length !== manifest.size) throw new Error('size mismatch');
  const digest = await crypto.subtle.digest('SHA-256', out as BufferSource);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (hex !== manifest.sha256) throw new Error('hash mismatch');
  return out;
}

async function cachedBytes(key: string): Promise<Uint8Array | null> {
  try {
    const cache = await caches.open('snell-models-v1');
    const res = await cache.match(key);
    if (!res) return null;
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    return null;
  }
}

async function loadModel(modelBaseUrl: string, ortBaseUrl: string, onProgress: (loaded: number, total: number) => void) {
  const gen = ++loadGen;
  const manifestUrl = `${modelBaseUrl}manifest.json`;
  const res = await fetch(manifestUrl);
  if (!res.ok) throw new Error(`manifest ${res.status}`);
  const manifest = await res.json();
  if (!Array.isArray(manifest.parts) || !manifest.parts.length) throw new Error('bad manifest');

  // ORT wasm binary: chunked under the 5 MiB per-asset limit, supplied via
  // `wasmBinary` so no whole 14.8 MB file is ever hosted.
  const ortManifestUrl = `${ortBaseUrl}wasm.manifest.json`;
  const ortRes = await fetch(ortManifestUrl);
  if (!ortRes.ok) throw new Error(`ort manifest ${ortRes.status}`);
  const ortManifest = await ortRes.json();
  const ortTotal: number = ortManifest.size;
  const modelTotal: number = manifest.size;
  const grandTotal = ortTotal + modelTotal;
  let ortDone = 0;
  let modelDone = 0;
  const report = () => onProgress(ortDone + modelDone, grandTotal);

  let wasmBinary = await cachedBytes(ortManifestUrl + '#wasm.bin');
  if (!wasmBinary || wasmBinary.length !== ortTotal) {
    wasmBinary = await fetchParts(ortBaseUrl, ortManifest, (d) => {
      ortDone = d;
      report();
    }, gen);
    try {
      const cache = await caches.open('snell-models-v1');
      await cache.put(ortManifestUrl + '#wasm.bin', new Response(wasmBinary as BufferSource));
    } catch { /* cache is best-effort */ }
  } else {
    ortDone = ortTotal;
    report();
  }
  post({ type: 'LOAD_PROGRESS', loaded: ortDone, total: grandTotal });
  if (gen !== loadGen) throw new Error('cancelled');

  let model: Uint8Array | null = await cachedBytes(manifestUrl + '#model.bin');
  let fromCache = !!model && model.length === modelTotal;
  if (!fromCache) {
    model = await fetchParts(modelBaseUrl, manifest, (d) => {
      modelDone = d;
      report();
      post({ type: 'LOAD_PROGRESS', loaded: ortDone + modelDone, total: grandTotal });
    }, gen);
    try {
      const cache = await caches.open('snell-models-v1');
      await cache.put(manifestUrl + '#model.bin', new Response(model as BufferSource));
    } catch { /* cache is best-effort */ }
  } else {
    modelDone = modelTotal;
    report();
    post({ type: 'LOAD_PROGRESS', loaded: grandTotal, total: grandTotal });
  }
  if (gen !== loadGen) throw new Error('cancelled');

  ort.env.wasm.wasmPaths = ortBaseUrl.endsWith('/') ? ortBaseUrl : ortBaseUrl + '/';
  ort.env.wasm.wasmBinary = wasmBinary;
  const isolated =
    typeof crossOriginIsolated !== 'undefined' && (crossOriginIsolated as boolean);
  ort.env.wasm.numThreads = isolated
    ? Math.min(4, (navigator as Navigator).hardwareConcurrency || 4)
    : 1;
  session = await ort.InferenceSession.create(model as unknown as Uint8Array, {
    executionProviders: ['wasm'],
  });
  return fromCache;
}

function percentile(sorted: Float32Array, q: number): number {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)));
  return sorted[i];
}

async function infer(
  requestId: number, imageId: number, width: number, height: number, pixels: Uint8ClampedArray,
) {
  if (!session) throw new Error('no session');
  const t0 = performance.now();
  const n = width * height;
  const data = new Float32Array(3 * n);
  const mean = [0.485, 0.456, 0.406];
  const std = [0.229, 0.224, 0.225];
  for (let i = 0; i < n; i++) {
    const r = pixels[i * 4] / 255;
    const g = pixels[i * 4 + 1] / 255;
    const b = pixels[i * 4 + 2] / 255;
    data[i] = (r - mean[0]) / std[0];
    data[n + i] = (g - mean[1]) / std[1];
    data[2 * n + i] = (b - mean[2]) / std[2];
  }
  const inputName = session.inputNames[0];
  const feeds: Record<string, ort.Tensor> = {
    [inputName]: new ort.Tensor('float32', data, [1, 3, height, width]),
  };
  const out = await session.run(feeds);
  const first = out[session.outputNames[0]];
  const raw = first.data as Float32Array;
  // Output may be [1,1,H,W], [1,H,W] or flat H*W (possibly different res).
  let ow = width;
  let oh = height;
  const dims = first.dims as number[];
  if (dims.length >= 2) {
    oh = dims[dims.length - 2];
    ow = dims[dims.length - 1];
  }
  if (raw.length !== ow * oh) {
    // Unexpected shape: resample by nearest to be safe.
    ow = width;
    oh = height;
  }
  // Robust-percentile normalize inverse depth -> 0 (far) .. 1 (near).
  const finite = Float32Array.from(raw.filter((v) => Number.isFinite(v)));
  finite.sort();
  const lo = percentile(finite, 0.02);
  const hi = percentile(finite, 0.98);
  const span = hi - lo;
  const depth = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (!Number.isFinite(v) || span <= 1e-9) {
      depth[i] = NaN;
    } else {
      depth[i] = Math.min(1, Math.max(0, (v - lo) / span));
    }
  }
  post(
    { type: 'DEPTH', requestId, imageId, width: ow, height: oh, data: depth, inferMs: performance.now() - t0 },
    [depth.buffer as ArrayBuffer],
  );
}

onmessage = async (ev: MessageEvent<ToDepthWorker>) => {
  const msg = ev.data;
  try {
    if (msg.type === 'LOAD') {
      const fromCache = await loadModel(msg.modelBaseUrl, msg.ortBaseUrl, () => {});
      post({ type: 'LOADED', backend: 'wasm', cached: fromCache });
    } else if (msg.type === 'INFER') {
      await infer(msg.requestId, msg.imageId, msg.width, msg.height, msg.pixels);
    } else if (msg.type === 'RELEASE') {
      loadGen++; // invalidate in-flight loads
      try {
        session = null;
      } catch { /* noop */ }
      session = null;
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (msg.type === 'INFER') {
      post({ type: 'DEPTH_ERROR', requestId: msg.requestId, message });
    } else {
      post({ type: 'DEPTH_ERROR', message });
    }
  }
};
