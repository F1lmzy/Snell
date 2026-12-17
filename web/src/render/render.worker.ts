/**
 * Render worker: owns the open File, decoded sources, LUT cache, depth/mask
 * and the active job (spec §5, docs/architecture.md). All look computation
 * runs in worker WASM; optional main-thread Canvas fallback does decode/encode
 * only. Single-threaded: one active render at a time, latest-wins previews.
 */
/// <reference lib="webworker" />

import type { EngineApi, EngineParams } from '../engine/types';
import type { ErrorCode, FromWorker, ResolvedSettings, ToWorker } from '../protocol';
import {
  LIMIT_BYTES,
  IoError,
  checkLimits,
  decodeRegion,
  headerFromBytes,
  ioCapabilities,
  parseExif,
  readHead,
  sniff,
  toImageData,
} from './imageIO';
import { loadEngine, type LoadedEngine } from './wasmLoader';
import { sha256Hex } from '../util/sha256';

const PREVIEW_LONG_EDGE = 1600;
const TILE_CORE = 512;

interface ImageState {
  imageId: number;
  file: File;
  seed: number;
  width: number; // oriented source dims
  height: number;
  headerW: number;
  headerH: number;
  preview: ImageBitmap | null; // fit source, long edge <= 1600
  full: ImageBitmap | null; // native-res source, cached while detail/export active
  mime: string;
  focal35mm: number | null;
  hasAlpha: boolean;
}

let loaded: LoadedEngine | null = null;
let caps: { simd: boolean; workerDecode: boolean; workerEncode: boolean } = {
  simd: false,
  workerDecode: false,
  workerEncode: false,
};
let current: ImageState | null = null;
let seq = 1;
const pendingIo = new Map<number, { resolve: (v: ToWorker) => void }>();

// Serial scheduler with latest-wins coalescing for previews/thumbnails.
interface Task {
  msg: ToWorker;
  dropKey: string | null; // PREVIEW/THUMBNAILS coalesce by this key
}
const queue: Task[] = [];
let pumping = false;
let cancelled = new Set<number>();
let lastSentRevision = new Map<number, number>(); // imageId -> settingsRevision
let pendingExport: Extract<ToWorker, { type: 'EXPORT' }> | null = null;

const post = (m: FromWorker | ToWorker, transfer: Transferable[] = []) => postMessage(m, transfer);

function errToCode(e: unknown): { code: ErrorCode; message: string } {
  if (e instanceof IoError) return { code: e.code, message: e.message };
  if (e instanceof Error) {
    if (/memory|allocat/i.test(e.message)) return { code: 'OUT_OF_MEMORY', message: e.message };
    return { code: 'INTERNAL', message: e.message };
  }
  return { code: 'INTERNAL', message: String(e) };
}

function error(requestId: number | undefined, imageId: number | undefined, e: unknown, recoverable = true) {
  const { code, message } = errToCode(e);
  post({ type: 'ERROR', requestId, imageId, code, recoverable, message });
}

// ---------- main-thread IO fallback ----------

function ioRequestDecode(
  file: File, sx: number, sy: number, sw: number, sh: number, targetW: number, targetH: number,
): Promise<Extract<ToWorker, { type: 'IO_RESULT' }>> {
  return new Promise((resolve) => {
    const ioId = seq++;
    pendingIo.set(ioId, { resolve: (v) => resolve(v as Extract<ToWorker, { type: 'IO_RESULT' }>) });
    const msg: FromWorker = { type: 'IO_REQUEST', ioId, op: 'decode', file, sx, sy, sw, sh, targetW, targetH };
    post(msg);
  });
}

function ioRequestEncode(
  pixels: Uint8ClampedArray, width: number, height: number,
  format: 'image/jpeg' | 'image/png', quality: number,
): Promise<Extract<ToWorker, { type: 'IO_RESULT' }>> {
  return new Promise((resolve) => {
    const ioId = seq++;
    pendingIo.set(ioId, { resolve: (v) => resolve(v as Extract<ToWorker, { type: 'IO_RESULT' }>) });
    const msg: FromWorker = { type: 'IO_REQUEST', ioId, op: 'encode', pixels, width, height, format, quality };
    post(msg);
  });
}

async function decodeViaFallback(
  file: File, sx: number, sy: number, sw: number, sh: number, tw: number, th: number,
) {
  const res = await ioRequestDecode(file, sx, sy, sw, sh, tw, th);
  if (!res.ok || !res.pixels || !res.width || !res.height) {
    throw new IoError('DECODE_FAILED', (res as { message?: string }).message ?? 'fallback decode failed');
  }
  return { data: res.pixels, width: res.width, height: res.height };
}

// ---------- LUTs ----------

const lutIds = new Map<string, number>();
let nextLutId = 1;

async function ensureLut(engine: EngineApi, lut: ResolvedSettings['lut']): Promise<number | null> {
  if (!lut) return null;
  const hit = lutIds.get(lut.key);
  if (hit !== undefined) return hit;
  let buf: ArrayBuffer;
  try {
    const res = await fetch(lut.url);
    if (!res.ok) throw new Error(`LUT fetch ${res.status}`);
    buf = await res.arrayBuffer();
  } catch (e) {
    throw new IoError('PRESET_INVALID', `cannot load LUT: ${(e as Error).message}`);
  }
  if (buf.byteLength !== lut.size ** 3 * 3 * 2) {
    throw new IoError('PRESET_INVALID', 'LUT byte length mismatch');
  }
  const hex = await sha256Hex(new Uint8Array(buf));
  if (hex !== lut.sha256) throw new IoError('PRESET_INVALID', 'LUT hash mismatch');
  const id = nextLutId++;
  try {
    engine.register_lut(id, lut.size, new Uint8Array(buf));
  } catch (e) {
    throw new IoError('PRESET_INVALID', `LUT rejected: ${String(e)}`);
  }
  lutIds.set(lut.key, id);
  return id;
}

function snapshot(_engine: EngineApi, st: ImageState, settings: ResolvedSettings, lutId: number | null): string {
  const eng: EngineParams = {
    ...settings.engine,
    seed: st.seed,
    stock: settings.engine.stock
      ? { ...settings.engine.stock, lutId }
      : null,
  };
  return JSON.stringify(eng);
}

// ---------- decode paths ----------

async function decodeFullRegion(
  st: ImageState, sx: number, sy: number, sw: number, sh: number, tw: number, th: number,
): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
  if (caps.workerDecode) {
    return decodeRegion(st.file, sx, sy, sw, sh, tw, th);
  }
  return decodeViaFallback(st.file, sx, sy, sw, sh, tw, th);
}

function drawFitSource(
  preview: ImageBitmap, st: ImageState,
  frame: { x: number; y: number; width: number; height: number } | null,
  outW: number, outH: number,
): OffscreenCanvas {
  const c = new OffscreenCanvas(outW, outH);
  const ctx = c.getContext('2d', { colorSpace: 'srgb', willReadFrequently: true })!;
  const k = preview.width / st.width;
  const sx = frame ? frame.x * k : 0;
  const sy = frame ? frame.y * k : 0;
  const sw = frame ? frame.width * k : preview.width;
  const sh = frame ? frame.height * k : preview.height;
  ctx.drawImage(preview, sx, sy, sw, sh, 0, 0, outW, outH);
  return c;
}

function u8view(data: Uint8ClampedArray): Uint8Array {
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function imageDataFromOut(out: Uint8Array, w: number, h: number): ImageData {
  return toImageData(out, w, h);
}

/** Composite straight-alpha sRGB pixels onto white in linear light (for JPEG). */
const DEC_TBL = (() => {
  const t = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const e = i / 255;
    t[i] = e <= 0.04045 ? e / 12.92 : Math.pow((e + 0.055) / 1.055, 2.4);
  }
  return t;
})();
function compositeOnWhite(data: Uint8ClampedArray) {
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3] / 255;
    if (a >= 1) continue;
    if (a <= 0) {
      data[i] = data[i + 1] = data[i + 2] = 255;
      continue;
    }
    for (let c = 0; c < 3; c++) {
      const lin = DEC_TBL[data[i + c]] * a + (1 - a);
      const e = lin <= 0.0031308 ? lin * 12.92 : 1.055 * Math.pow(lin, 1 / 2.4) - 0.055;
      data[i + c] = Math.round(Math.min(1, Math.max(0, e)) * 255);
    }
    data[i + 3] = 255;
  }
}

// ---------- tasks ----------

async function taskOpen(msg: Extract<ToWorker, { type: 'OPEN' }>) {
  const { requestId, imageId, file, seed } = msg;
  try {
    if (file.size > LIMIT_BYTES) throw new IoError('IMAGE_TOO_LARGE', 'file exceeds 30 MiB');
    const head = await readHead(file);
    const sn = sniff(new Uint8Array(head));
    if (sn.kind === 'heif') throw new IoError('HEIC_UNSUPPORTED', 'HEIC is not supported; choose a JPEG, PNG or WebP');
    if (sn.kind === 'gif') throw new IoError('ANIMATED_IMAGE', 'animated images are not supported');
    if (sn.kind !== 'jpeg' && sn.kind !== 'png' && sn.kind !== 'webp') {
      throw new IoError('UNSUPPORTED_FORMAT', 'use JPEG, PNG or still WebP');
    }
    const header = headerFromBytes(sn.kind, new Uint8Array(head));
    if (header.animated) throw new IoError('ANIMATED_IMAGE', 'animated images are not supported');
    checkLimits(header);
    const { orientation, focal35mm } = sn.kind === 'jpeg' ? parseExif(new Uint8Array(head)) : { orientation: 1, focal35mm: null };
    const swap = orientation >= 5 && orientation <= 8;
    const width = swap ? header.height : header.width;
    const height = swap ? header.width : header.height;
    checkLimits({ width, height });
    // Decode the fit-preview source (long edge <= 1600) before promoting.
    const k = Math.min(1, PREVIEW_LONG_EDGE / Math.max(width, height));
    const pvW = Math.max(1, Math.round(width * k));
    const pvH = Math.max(1, Math.round(height * k));
    let decoded;
    try {
      decoded = await (caps.workerDecode
        ? decodeRegion(file, 0, 0, header.width, header.height, pvW, pvH)
        : decodeViaFallback(file, 0, 0, header.width, header.height, pvW, pvH));
    } catch (e) {
      if (e instanceof IoError) throw e;
      throw new IoError('DECODE_FAILED', 'browser decode failed');
    }
    if (decoded.width !== pvW || decoded.height !== pvH) {
      throw new IoError('DECODE_FAILED', 'decoded size mismatch');
    }
    const bmp = await createImageBitmap(toImageData(decoded.data, decoded.width, decoded.height));
    // Promote: only now replace the current image.
    if (current) {
      current.preview?.close();
      current.full?.close();
    }
    lastSentRevision.delete(imageId);
    current = {
      imageId, file, seed, width, height,
      headerW: header.width, headerH: header.height,
      preview: bmp, full: null,
      mime: (file.type || header.mime).split(';')[0],
      focal35mm, hasAlpha: hasAlphaQuick(decoded.data),
    };
    // Depth and correction masks belong to the previous image session.
    try {
      loaded?.engine.clear_depth();
      loaded?.engine.clear_mask();
    } catch { /* noop */ }
    post({
      type: 'READY', requestId, imageId, width, height,
      previewWidth: pvW, previewHeight: pvH,
      mime: current.mime, focal35mm, hasAlpha: current.hasAlpha,
    });
  } catch (e) {
    const { code, message } = errToCode(e);
    const recoverable = code !== 'IMAGE_TOO_LARGE' || true;
    post({ type: 'ERROR', requestId, imageId, code, recoverable, message });
  }
}

function hasAlphaQuick(data: Uint8ClampedArray): boolean {
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 255) return true;
  }
  return false;
}

function getImage(imageId: number, requestId: number): ImageState {
  if (!current || current.imageId !== imageId) {
    throw new IoError('INTERNAL', 'no such image');
  }
  void requestId;
  return current;
}

async function renderFit(
  st: ImageState, settings: ResolvedSettings, outW: number, outH: number, mode: 'after' | 'original',
): Promise<ImageBitmap> {
  const engine = loaded!.engine;
  if (!st.preview) throw new IoError('INTERNAL', 'no preview source');
  const canvas = drawFitSource(st.preview, st, settings.frame, outW, outH);
  const ctx = canvas.getContext('2d', { colorSpace: 'srgb', willReadFrequently: true })!;
  if (mode === 'original') {
    return createImageBitmap(canvas);
  }
  const lutId = await ensureLut(engine, settings.lut);
  const paramsJson = snapshot(engine, st, settings, lutId);
  const src = ctx.getImageData(0, 0, outW, outH);
  const out = engine.render(paramsJson, outW, outH, 0, 0, outW, outH, u8view(src.data), 0, 0, outW, outH);
  ctx.putImageData(imageDataFromOut(out, outW, outH), 0, 0);
  return createImageBitmap(canvas);
}

async function taskPreview(msg: Extract<ToWorker, { type: 'PREVIEW' }>) {
  const { requestId, imageId, settings, settingsRevision, outputWidth, outputHeight, crop, mode } = msg;
  try {
    const st = getImage(imageId, requestId);
    if (cancelled.has(requestId)) return;
    const t0 = performance.now();
    let bitmap: ImageBitmap;
    if (!crop) {
      bitmap = await renderFit(st, settings, outputWidth, outputHeight, mode);
    } else {
      bitmap = await renderDetail(st, settings, crop, outputWidth, outputHeight, mode);
    }
    if (cancelled.has(requestId)) {
      bitmap.close();
      return;
    }
    const sent = lastSentRevision.get(imageId) ?? -1;
    if (settingsRevision < sent) {
      bitmap.close(); // stale
      return;
    }
    lastSentRevision.set(imageId, settingsRevision);
    post(
      {
        type: 'FRAME', requestId, imageId, settingsRevision, mode,
        width: bitmap.width, height: bitmap.height,
        crop: crop ?? undefined, bitmap, renderMs: performance.now() - t0,
      },
      [bitmap],
    );
  } catch (e) {
    if (!cancelled.has(requestId)) error(requestId, imageId, e);
  }
}

async function ensureFull(st: ImageState): Promise<ImageBitmap> {
  if (st.full) return st.full;
  try {
    const d = await decodeFullRegion(st, 0, 0, st.headerW, st.headerH, st.width, st.height);
    const bmp = await createImageBitmap(toImageData(d.data, d.width, d.height));
    st.full = bmp;
    return bmp;
  } catch (e) {
    if (e instanceof IoError) throw e;
    throw new IoError('OUT_OF_MEMORY', 'full-resolution decode failed');
  }
}

async function renderDetail(
  st: ImageState, settings: ResolvedSettings,
  crop: { x: number; y: number; width: number; height: number },
  outW: number, outH: number, mode: 'after' | 'original',
): Promise<ImageBitmap> {
  const engine = loaded!.engine;
  const full = await ensureFull(st);
  // Render frame = the (possibly match-framed) frame at native 1:1 scale.
  // Engine coordinates stay frame-relative so grain/vignette/depth anchor
  // to the full image exactly like fit and export paths.
  const fx0 = settings.frame ? settings.frame.x : 0;
  const fy0 = settings.frame ? settings.frame.y : 0;
  const fw = settings.frame ? settings.frame.width : st.width;
  const fh = settings.frame ? settings.frame.height : st.height;
  const lutId = mode === 'after' ? await ensureLut(engine, settings.lut) : null;
  const paramsJson = mode === 'after' ? snapshot(engine, st, settings, lutId) : '';
  const margin = mode === 'after' ? engine.margin(paramsJson, fw, fh) : 0;
  const sx = Math.max(fx0, fx0 + crop.x - margin);
  const sy = Math.max(fy0, fy0 + crop.y - margin);
  const ex = Math.min(fx0 + fw, fx0 + crop.x + crop.width + margin);
  const ey = Math.min(fy0 + fh, fy0 + crop.y + crop.height + margin);
  const iw = Math.max(1, ex - sx);
  const ih = Math.max(1, ey - sy);
  // Draw the expanded region at native scale.
  const c = new OffscreenCanvas(iw, ih);
  const ctx = c.getContext('2d', { colorSpace: 'srgb', willReadFrequently: true })!;
  const kk = full.width / st.width;
  ctx.drawImage(full, sx * kk, sy * kk, iw * kk, ih * kk, 0, 0, iw, ih);
  if (mode === 'original') {
    const out = new OffscreenCanvas(crop.width, crop.height);
    const octx = out.getContext('2d', { colorSpace: 'srgb' })!;
    octx.drawImage(c, crop.x + fx0 - sx, crop.y + fy0 - sy, crop.width, crop.height, 0, 0, crop.width, crop.height);
    return createImageBitmap(out);
  }
  const src = ctx.getImageData(0, 0, iw, ih);
  const out = engine.render(
    paramsJson, fw, fh,
    sx - fx0, sy - fy0, iw, ih, u8view(src.data),
    crop.x, crop.y, outW, outH,
  );
  const outC = new OffscreenCanvas(outW, outH);
  outC.getContext('2d')!.putImageData(imageDataFromOut(out, outW, outH), 0, 0);
  return createImageBitmap(outC);
}

async function taskThumbnails(msg: Extract<ToWorker, { type: 'THUMBNAILS' }>) {
  const { requestId, imageId, size, items } = msg;
  try {
    const st = getImage(imageId, requestId);
    if (!st.preview) throw new IoError('INTERNAL', 'no preview source');
    for (const item of items) {
      if (cancelled.has(requestId)) return;
      const aspectSrc = st.preview;
      const k = size / Math.max(aspectSrc.width, aspectSrc.height);
      const outW = Math.max(1, Math.round(aspectSrc.width * k));
      const outH = Math.max(1, Math.round(aspectSrc.height * k));
      const bitmap = await renderFit(st, item.settings, outW, outH, 'after');
      if (cancelled.has(requestId)) {
        bitmap.close();
        return;
      }
      post({ type: 'THUMBNAIL', requestId, imageId, key: item.key, bitmap }, [bitmap]);
    }
  } catch (e) {
    if (!cancelled.has(requestId)) error(requestId, imageId, e);
  }
}

function yieldSoon() {
  return new Promise((r) => setTimeout(r, 0));
}

async function taskExport(msg: Extract<ToWorker, { type: 'EXPORT' }>) {
  const { requestId, imageId, settings, settingsRevision, format, quality, outputWidth, outputHeight } = msg;
  const progress = (phase: 'decode' | 'render' | 'encode', done: number, total: number) =>
    post({ type: 'PROGRESS', requestId, imageId, phase, done, total });
  try {
    const st = getImage(imageId, requestId);
    const engine = loaded!.engine;
    progress('decode', 0, 1);
    // Re-decode the file at export scale (frame-relative).
    const fx0 = settings.frame ? settings.frame.x : 0;
    const fy0 = settings.frame ? settings.frame.y : 0;
    const fw = settings.frame ? settings.frame.width : st.width;
    const fh = settings.frame ? settings.frame.height : st.height;
    let srcBmp: ImageBitmap;
    if (caps.workerDecode) {
      const d = await decodeRegion(st.file, 0, 0, st.headerW, st.headerH, st.width, st.height);
      srcBmp = await createImageBitmap(toImageData(d.data, d.width, d.height));
    } else {
      const d = await decodeViaFallback(st.file, 0, 0, st.headerW, st.headerH, st.width, st.height);
      srcBmp = await createImageBitmap(toImageData(d.data, d.width, d.height));
    }
    progress('decode', 1, 1);
    if (cancelled.has(requestId)) {
      srcBmp.close();
      return;
    }
    // Draw the frame scaled to export size.
    const src = new OffscreenCanvas(outputWidth, outputHeight);
    const sctx = src.getContext('2d', { colorSpace: 'srgb', willReadFrequently: true })!;
    const kk = srcBmp.width / st.width;
    sctx.drawImage(srcBmp, fx0 * kk, fy0 * kk, fw * kk, fh * kk, 0, 0, outputWidth, outputHeight);
    srcBmp.close();
    const lutId = await ensureLut(engine, settings.lut);
    const paramsJson = snapshot(engine, st, settings, lutId);
    const margin = engine.margin(paramsJson, outputWidth, outputHeight);
    let output: OffscreenCanvas;
    try {
      output = new OffscreenCanvas(outputWidth, outputHeight);
      output.getContext('2d', { colorSpace: 'srgb', willReadFrequently: true });
    } catch {
      throw new IoError('OUT_OF_MEMORY', 'cannot allocate export surface; try a smaller size');
    }
    const octx = output.getContext('2d', { colorSpace: 'srgb', willReadFrequently: true })!;
    const tilesX = Math.ceil(outputWidth / TILE_CORE);
    const tilesY = Math.ceil(outputHeight / TILE_CORE);
    const total = tilesX * tilesY;
    let done = 0;
    for (let ty = 0; ty < tilesY; ty++) {
      for (let tx = 0; tx < tilesX; tx++) {
        if (cancelled.has(requestId)) return;
        const ox = tx * TILE_CORE;
        const oy = ty * TILE_CORE;
        const ow = Math.min(TILE_CORE, outputWidth - ox);
        const oh = Math.min(TILE_CORE, outputHeight - oy);
        const ix = Math.max(0, ox - margin);
        const iy = Math.max(0, oy - margin);
        const iw = Math.min(outputWidth, ox + ow + margin) - ix;
        const ih = Math.min(outputHeight, oy + oh + margin) - iy;
        const tile = new OffscreenCanvas(iw, ih);
        const tctx = tile.getContext('2d', { colorSpace: 'srgb', willReadFrequently: true })!;
        tctx.drawImage(src, ix, iy, iw, ih, 0, 0, iw, ih);
        const pixels = tctx.getImageData(0, 0, iw, ih);
        const out = engine.render(
          paramsJson, outputWidth, outputHeight, ix, iy, iw, ih, u8view(pixels.data),
          ox, oy, ow, oh,
        );
        const core = imageDataFromOut(out, ow, oh);
        if (format === 'image/jpeg') compositeOnWhite(core.data);
        octx.putImageData(core, ox, oy);
        done++;
        if (done % 4 === 0 || done === total) {
          progress('render', done, total);
          await yieldSoon();
        }
      }
    }
    if (cancelled.has(requestId)) return;
    progress('encode', 0, 1);
    let blob: Blob;
    if (caps.workerEncode) {
      try {
        blob = await output.convertToBlob({ type: format, quality });
      } catch {
        throw new IoError('ENCODE_FAILED', 'browser encode failed');
      }
    } else {
      const pixels = octx.getImageData(0, 0, outputWidth, outputHeight);
      const res = await ioRequestEncode(pixels.data, outputWidth, outputHeight, format, quality);
      if (!res.ok || !res.blob) throw new IoError('ENCODE_FAILED', 'fallback encode failed');
      blob = res.blob;
    }
    if (format === 'image/jpeg' && blob.type !== 'image/jpeg') {
      throw new IoError('ENCODE_FAILED', `encoder produced ${blob.type}`);
    }
    if (format === 'image/png' && blob.type !== 'image/png') {
      throw new IoError('ENCODE_FAILED', `encoder produced ${blob.type}`);
    }
    progress('encode', 1, 1);
    post(
      { type: 'EXPORTED', requestId, imageId, settingsRevision, blob, mime: blob.type, width: outputWidth, height: outputHeight },
    );
  } catch (e) {
    if (!cancelled.has(requestId)) error(requestId, imageId, e);
  }
}

async function taskDepthInput(msg: Extract<ToWorker, { type: 'DEPTH_INPUT' }>) {
  const { requestId, imageId, maxSide, multipleOf } = msg;
  try {
    const st = getImage(imageId, requestId);
    const k = Math.min(1, maxSide / Math.max(st.width, st.height));
    let w = Math.max(1, Math.round(st.width * k));
    let h = Math.max(1, Math.round(st.height * k));
    w = Math.max(multipleOf, Math.round(w / multipleOf) * multipleOf);
    h = Math.max(multipleOf, Math.round(h / multipleOf) * multipleOf);
    const d = await (caps.workerDecode
      ? decodeRegion(st.file, 0, 0, st.headerW, st.headerH, w, h)
      : decodeViaFallback(st.file, 0, 0, st.headerW, st.headerH, w, h));
    const pixels = d.data;
    post(
      { type: 'DEPTH_INPUT_RESULT', requestId, imageId, width: d.width, height: d.height, pixels },
      [pixels.buffer as ArrayBuffer],
    );
  } catch (e) {
    if (!cancelled.has(requestId)) error(requestId, imageId, e);
  }
}

function taskSetDepth(msg: Extract<ToWorker, { type: 'SET_DEPTH' }>) {
  try {
    const st = getImage(msg.imageId, 0);
    void st;
    loaded!.engine.set_depth(msg.width, msg.height, msg.data);
  } catch (e) {
    error(undefined, msg.imageId, e);
  }
}

function taskSetMask(msg: Extract<ToWorker, { type: 'SET_MASK' }>) {
  try {
    getImage(msg.imageId, 0);
    loaded!.engine.set_mask(msg.width, msg.height, msg.data);
  } catch (e) {
    error(undefined, msg.imageId, e);
  }
}

function taskSample(msg: Extract<ToWorker, { type: 'DEPTH_SAMPLE' }>) {
  try {
    getImage(msg.imageId, msg.requestId);
    const v = loaded!.engine.sample_depth(msg.u, msg.v, msg.radius);
    post({ type: 'DEPTH_VALUE', requestId: msg.requestId, imageId: msg.imageId, value: v });
  } catch (e) {
    error(msg.requestId, msg.imageId, e);
  }
}

function clearDepthState(imageId: number) {
  // Any older SET_DEPTH still waiting in the queue is superseded by this clear.
  for (let i = queue.length - 1; i >= 0; i--) {
    const t = queue[i].msg;
    if (t.type === 'SET_DEPTH' && t.imageId === imageId) queue.splice(i, 1);
  }
  if (current && current.imageId === imageId) {
    try { loaded?.engine.clear_depth(); } catch { /* noop */ }
  }
}

function clearMaskState(imageId: number) {
  // Any older SET_MASK still waiting in the queue is superseded by this clear.
  for (let i = queue.length - 1; i >= 0; i--) {
    const t = queue[i].msg;
    if (t.type === 'SET_MASK' && t.imageId === imageId) queue.splice(i, 1);
  }
  if (current && current.imageId === imageId) {
    try { loaded?.engine.clear_mask(); } catch { /* noop */ }
  }
}

function taskDispose(msg: Extract<ToWorker, { type: 'DISPOSE' }>) {
  if (current && current.imageId === msg.imageId) {
    current.preview?.close();
    current.full?.close();
    current = null;
    try {
      loaded?.engine.clear_depth();
      loaded?.engine.clear_mask();
    } catch { /* noop */ }
  }
  for (let i = queue.length - 1; i >= 0; i--) {
    const t = queue[i].msg;
    if ('imageId' in t && t.imageId === msg.imageId) queue.splice(i, 1);
  }
}

// ---------- scheduler ----------

function enqueue(msg: ToWorker) {
  let dropKey: string | null = null;
  if (msg.type === 'PREVIEW' || msg.type === 'THUMBNAILS') {
    dropKey = `${msg.type}:${msg.imageId}`;
    for (let i = queue.length - 1; i >= 0; i--) {
      const q = queue[i];
      if (q.dropKey === dropKey) queue.splice(i, 1);
    }
    // A queued export runs first; previews during export collapse to latest.
  }
  if (msg.type === 'EXPORT') {
    pendingExport = msg;
  }
  queue.push({ msg, dropKey });
  void pump();
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length) {
      // Prefer exports in arrival order; previews already coalesced.
      const { msg } = queue.shift()!;
      switch (msg.type) {
        case 'OPEN': await taskOpen(msg); break;
        case 'PREVIEW': await taskPreview(msg); break;
        case 'THUMBNAILS': await taskThumbnails(msg); break;
        case 'EXPORT':
          await taskExport(msg);
          if (pendingExport === msg) pendingExport = null;
          break;
        case 'DEPTH_INPUT': await taskDepthInput(msg); break;
        case 'SET_DEPTH': taskSetDepth(msg); break;
        case 'CLEAR_DEPTH': loaded?.engine.clear_depth(); break;
        case 'SET_MASK': taskSetMask(msg); break;
        case 'CLEAR_MASK': loaded?.engine.clear_mask(); break;
        case 'DEPTH_SAMPLE': taskSample(msg); break;
        case 'CANCEL':
          cancelled.add(msg.requestId);
          for (let i = queue.length - 1; i >= 0; i--) {
            const q = queue[i].msg;
            if ('requestId' in q && q.requestId === msg.requestId) queue.splice(i, 1);
          }
          break;
        case 'DISPOSE': taskDispose(msg); break;
        case 'IO_RESULT': {
          const p = pendingIo.get(msg.ioId);
          if (p) {
            pendingIo.delete(msg.ioId);
            p.resolve(msg);
          }
          break;
        }
      }
    }
  } finally {
    pumping = false;
  }
}

onmessage = async (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  if (!loaded) {
    if (msg.type === 'IO_RESULT') return; // nothing awaiting yet
  }
  if (msg.type === 'CANCEL' || msg.type === 'DISPOSE' || msg.type === 'IO_RESULT' || msg.type === 'CLEAR_DEPTH' || msg.type === 'CLEAR_MASK') {
    // Fast-path control messages: handle inline without queue delay.
    if (msg.type === 'CANCEL') {
      cancelled.add(msg.requestId);
      for (let i = queue.length - 1; i >= 0; i--) {
        const q = queue[i].msg;
        if ('requestId' in q && q.requestId === msg.requestId) queue.splice(i, 1);
      }
      return;
    }
    if (msg.type === 'DISPOSE') {
      taskDispose(msg);
      return;
    }
    if (msg.type === 'IO_RESULT') {
      const p = pendingIo.get(msg.ioId);
      if (p) {
        pendingIo.delete(msg.ioId);
        p.resolve(msg);
      }
      return;
    }
    if (msg.type === 'CLEAR_DEPTH') {
      clearDepthState(msg.imageId);
      return;
    }
    if (msg.type === 'CLEAR_MASK') {
      clearMaskState(msg.imageId);
      return;
    }
  }
  enqueue(msg);
};

// ---------- boot ----------

(async () => {
  try {
    loaded = await loadEngine();
    const io = ioCapabilities();
    caps = { simd: loaded.simd, ...io };
    post({
      type: 'INIT',
      capabilities: { ...caps, engineVersion: loaded.version },
    });
  } catch (e) {
    const { message } = errToCode(e);
    post({ type: 'ERROR', code: 'WASM_UNAVAILABLE', recoverable: false, message });
  }
})();
