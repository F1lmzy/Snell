/**
 * Image IO: format sniffing, bounded header parsing, EXIF orientation/focal,
 * and Canvas 2D decode/encode. Environment-agnostic (render worker or main
 * thread fallback); uses OffscreenCanvas when available, else DOM canvas.
 */
import type { ErrorCode } from '../protocol';

export const LIMIT_BYTES = 30 * 1024 * 1024;
export const LIMIT_MP = 24_000_000;
export const LIMIT_SIDE = 8192;

export type Sniffed =
  | { kind: 'jpeg' }
  | { kind: 'png' }
  | { kind: 'webp' }
  | { kind: 'heif' }
  | { kind: 'gif' }
  | { kind: 'other' };

export interface HeaderInfo {
  kind: 'jpeg' | 'png' | 'webp';
  width: number;
  height: number;
  animated: boolean;
  mime: string;
}

export class IoError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'IoError';
  }
}

export function sniff(head: Uint8Array): Sniffed {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return { kind: 'jpeg' };
  }
  if (
    head.length >= 8 &&
    head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
    head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a
  ) {
    return { kind: 'png' };
  }
  if (
    head.length >= 12 && head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 &&
    head[3] === 0x46 && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 &&
    head[11] === 0x50
  ) {
    return { kind: 'webp' };
  }
  if (head.length >= 12 && head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) {
    const brand = String.fromCharCode(head[8], head[9], head[10], head[11]);
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'].includes(brand)) {
      return { kind: 'heif' };
    }
    if (brand === 'mif1' || brand === 'msf1') {
      // HEIF-family container; may still be HEIC. Treat as HEIF hint.
      return { kind: 'heif' };
    }
  }
  if (head.length >= 6 && head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) {
    return { kind: 'gif' };
  }
  return { kind: 'other' };
}

function u16be(b: Uint8Array, o: number) {
  return (b[o] << 8) | b[o + 1];
}
function u32be(b: Uint8Array, o: number) {
  return (b[o] * 2 ** 24 + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]) >>> 0;
}
function u32le(b: Uint8Array, o: number) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) + b[o + 3] * 2 ** 24) >>> 0;
}

export function parsePng(bytes: Uint8Array): { width: number; height: number; animated: boolean } {
  // bytes must start with the PNG signature; scan chunks until IHDR/IDAT.
  let o = 8;
  let width = 0;
  let height = 0;
  let animated = false;
  let seenIdat = false;
  while (o + 8 <= bytes.length) {
    const len = u32be(bytes, o);
    const type =
      String.fromCharCode(bytes[o + 4], bytes[o + 5], bytes[o + 6], bytes[o + 7]);
    if (type === 'IHDR') {
      width = u32be(bytes, o + 8);
      height = u32be(bytes, o + 12);
    } else if (type === 'acTL' && !seenIdat) {
      animated = true;
    } else if (type === 'IDAT') {
      seenIdat = true;
      break;
    }
    if (len > 100_000_000) break;
    o += 12 + len;
    if (bytes.length < 200_000 && o >= bytes.length) break; // header-only buffer
    if (o > 1_000_000) break; // only need the head
  }
  if (!width || !height) throw new IoError('DECODE_FAILED', 'bad PNG header');
  return { width, height, animated };
}

export function parseWebp(bytes: Uint8Array): { width: number; height: number; animated: boolean } {
  const fourcc = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  let o = 12;
  let width = 0;
  let height = 0;
  let animated = false;
  while (o + 8 <= bytes.length && o < 1_000_000) {
    const id = fourcc(o);
    if (o + 8 > bytes.length) break;
    const size = u32le(bytes, o + 4);
    const d = o + 8;
    if (id === 'VP8X') {
      const flags = bytes[d];
      if (flags & 0x02) animated = true;
      width = (bytes[d + 4] | (bytes[d + 5] << 8) | (bytes[d + 6] << 16)) + 1;
      height = (bytes[d + 7] | (bytes[d + 8] << 8) | (bytes[d + 9] << 16)) + 1;
    } else if (id === 'VP8 ') {
      // Frame tag (3 bytes) + start code + 14-bit w/h.
      if (d + 10 <= bytes.length) {
        width = bytes[d + 6] | ((bytes[d + 7] & 0x3f) << 8);
        height = bytes[d + 8] | ((bytes[d + 9] & 0x3f) << 8);
      }
      break;
    } else if (id === 'VP8L') {
      if (d + 5 <= bytes.length && bytes[d] === 0x2f) {
        const v = u32le(bytes, d + 1);
        width = (v & 0x3fff) + 1;
        height = ((v >> 14) & 0x3fff) + 1;
      }
      break;
    } else if (id === 'ANIM' || id === 'ANMF') {
      animated = true;
    }
    o = d + size + (size & 1);
  }
  if (!width || !height) throw new IoError('DECODE_FAILED', 'bad WebP header');
  return { width, height, animated };
}

export function parseJpeg(bytes: Uint8Array): { width: number; height: number } {
  let o = 2;
  while (o + 4 <= bytes.length && o < 1_000_000) {
    if (bytes[o] !== 0xff) throw new IoError('DECODE_FAILED', 'bad JPEG');
    const marker = bytes[o + 1];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      o += 2;
      continue;
    }
    if (o + 4 > bytes.length) break;
    const len = u16be(bytes, o + 2);
    if (len < 2) throw new IoError('DECODE_FAILED', 'bad JPEG segment');
    const sof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (sof) {
      if (o + 9 > bytes.length) break;
      return { height: u16be(bytes, o + 5), width: u16be(bytes, o + 7) };
    }
    o += 2 + len;
    if (marker === 0xda) break; // scan data follows
  }
  throw new IoError('DECODE_FAILED', 'no JPEG SOF found');
}

/** EXIF orientation (1-8, default 1) and 35mm-equivalent focal length. */
export function parseExif(bytes: Uint8Array): { orientation: number; focal35mm: number | null } {
  let orientation = 1;
  let focal35mm: number | null = null;
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return { orientation, focal35mm };
  let o = 2;
  while (o + 4 <= bytes.length && o < 1_000_000) {
    if (bytes[o] !== 0xff) break;
    const marker = bytes[o + 1];
    if (marker === 0xda) break;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      o += 2;
      continue;
    }
    const len = u16be(bytes, o + 2);
    if (len < 2 || o + 2 + len > bytes.length + 1_000_000) break;
    if (marker === 0xe1 && len > 8) {
      const d = o + 4;
      if (
        bytes[d] === 0x45 && bytes[d + 1] === 0x78 && bytes[d + 2] === 0x69 &&
        bytes[d + 3] === 0x66 && bytes[d + 4] === 0 && bytes[d + 5] === 0
      ) {
        const t = d + 6;
        const r = parseTiff(bytes, t, Math.min(len - 8, bytes.length - t));
        if (r.orientation) orientation = r.orientation;
        if (r.focal35mm) focal35mm = r.focal35mm;
        break;
      }
    }
    o += 2 + len;
  }
  return { orientation, focal35mm };
}

function parseTiff(bytes: Uint8Array, base: number, len: number): { orientation?: number; focal35mm?: number | null } {
  const out: { orientation?: number; focal35mm?: number | null } = {};
  if (len < 8) return out;
  const le = bytes[base] === 0x49 && bytes[base + 1] === 0x49;
  const be = bytes[base] === 0x4d && bytes[base + 1] === 0x4d;
  if (!le && !be) return out;
  const u16 = (p: number) => (le ? bytes[p] | (bytes[p + 1] << 8) : (bytes[p] << 8) | bytes[p + 1]);
  const u32 = (p: number) =>
    le
      ? (bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16)) + bytes[p + 3] * 2 ** 24
      : (bytes[p] * 2 ** 24 + (bytes[p + 1] << 16) + (bytes[p + 2] << 8) + bytes[p + 3]) >>> 0;
  if (u16(base + 2) !== 42) return out;
  const ifd0 = base + u32(base + 4);
  const readIfd = (off: number) => {
    if (off < base || off + 2 > base + len) return { entries: [] as { tag: number; type: number; val: number }[], next: 0 };
    const n = u16(off);
    if (n > 200 || off + 2 + n * 12 > base + len) return { entries: [] as { tag: number; type: number; val: number }[], next: 0 };
    const entries: { tag: number; type: number; val: number }[] = [];
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      entries.push({ tag: u16(e), type: u16(e + 2), val: u32(e + 8) });
    }
    return { entries, next: 0 };
  };
  const { entries } = readIfd(ifd0);
  let exifOff: number | null = null;
  for (const e of entries) {
    if (e.tag === 0x0112 && (e.type === 3 || e.type === 4)) {
      const v = e.type === 3 ? e.val & 0xffff : e.val;
      if (v >= 1 && v <= 8) out.orientation = v;
    }
    if (e.tag === 0x8769 && e.type === 4) exifOff = base + e.val;
  }
  if (exifOff !== null) {
    const { entries: ex } = readIfd(exifOff);
    for (const e of ex) {
      if (e.tag === 0xa405 && e.type === 3) {
        const v = e.val & 0xffff;
        if (v > 0 && v < 500) out.focal35mm = v;
      }
    }
  }
  return out;
}

export function checkLimits(header: { width: number; height: number }): void {
  if (header.width <= 0 || header.height <= 0 || header.width > LIMIT_SIDE || header.height > LIMIT_SIDE) {
    throw new IoError('IMAGE_TOO_LARGE', `dimensions ${header.width}x${header.height} exceed limits`);
  }
  if (header.width * header.height > LIMIT_MP) {
    throw new IoError('IMAGE_TOO_LARGE', `${Math.round((header.width * header.height) / 1e6)} MP exceeds 24 MP limit`);
  }
}

/** Read the head of a File (enough for all container headers). */
export async function readHead(file: File, n = 1_000_000): Promise<Uint8Array> {
  const buf = await file.slice(0, Math.min(n, file.size)).arrayBuffer();
  return new Uint8Array(buf);
}

export function headerFromBytes(kind: 'jpeg' | 'png' | 'webp', bytes: Uint8Array): HeaderInfo {
  if (kind === 'png') {
    const p = parsePng(bytes);
    return { kind, mime: 'image/png', ...p };
  }
  if (kind === 'webp') {
    const p = parseWebp(bytes);
    return { kind, mime: 'image/webp', ...p };
  }
  const p = parseJpeg(bytes);
  return { kind, mime: 'image/jpeg', animated: false, ...p };
}

function makeCanvas(w: number, h: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined') {
    try {
      return new OffscreenCanvas(w, h);
    } catch {
      // fall through to DOM canvas
    }
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function ctx2d(canvas: OffscreenCanvas | HTMLCanvasElement) {
  const ctx = (canvas as OffscreenCanvas).getContext('2d', {
    colorSpace: 'srgb',
    willReadFrequently: true,
  } as CanvasRenderingContext2DSettings) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) throw new IoError('DECODE_FAILED', 'no 2d context');
  return ctx as CanvasRenderingContext2D & OffscreenCanvasRenderingContext2D;
}

export interface DecodedImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  hasAlpha: boolean;
}

/**
 * Decode a region of the file into upright sRGB RGBA8. Uses
 * createImageBitmap imageOrientation:'from-image' so EXIF orientation is
 * applied by the verified browser path.
 */
export async function decodeRegion(
  file: File,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  targetW: number,
  targetH: number,
): Promise<DecodedImage> {
  if (typeof createImageBitmap === 'undefined') {
    throw new IoError('DECODE_FAILED', 'createImageBitmap unavailable');
  }
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file, sx, sy, sw, sh, {
      imageOrientation: 'from-image',
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'default',
      resizeWidth: targetW,
      resizeHeight: targetH,
      resizeQuality: 'high',
    });
  } catch {
    // Retry without resize (some browsers restrict resize + svg, etc.).
    try {
      bmp = await createImageBitmap(file, sx, sy, sw, sh, {
        imageOrientation: 'from-image',
        premultiplyAlpha: 'none',
        colorSpaceConversion: 'default',
      });
    } catch {
      throw new IoError('DECODE_FAILED', 'browser decode failed');
    }
  }
  try {
    const w = targetW > 0 ? targetW : bmp.width;
    const h = targetH > 0 ? targetH : bmp.height;
    const canvas = makeCanvas(w, h);
    const ctx = ctx2d(canvas);
    ctx.drawImage(bmp, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    let hasAlpha = false;
    for (let i = 3; i < img.data.length; i += 4096 * 4) {
      if (img.data[i] < 255) {
        hasAlpha = true;
        break;
      }
    }
    if (!hasAlpha) {
      // Sparse check above can miss; scan alpha fully for small images.
      if (img.data.length < 4_000_000) {
        for (let i = 3; i < img.data.length; i += 4) {
          if (img.data[i] < 255) {
            hasAlpha = true;
            break;
          }
        }
      }
    }
    return { data: img.data, width: w, height: h, hasAlpha };
  } finally {
    bmp.close();
  }
}

/** Encode RGBA8 pixels to Blob; verifies the returned MIME type. */
export async function encodePixels(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  format: 'image/jpeg' | 'image/png',
  quality: number,
): Promise<Blob> {
  const canvas = makeCanvas(width, height);
  const ctx = ctx2d(canvas);
  ctx.putImageData(toImageData(pixels, width, height), 0, 0);
  const blob: Blob | null =
    'convertToBlob' in canvas
      ? await (canvas as OffscreenCanvas).convertToBlob({ type: format, quality })
      : await new Promise((res) =>
          (canvas as HTMLCanvasElement).toBlob(res as BlobCallback, format, quality),
        );  if (!blob) throw new IoError('ENCODE_FAILED', 'encoder returned nothing');
  if (format === 'image/png' && blob.type !== 'image/png') {
    throw new IoError('ENCODE_FAILED', `MIME mismatch: ${blob.type}`);
  }
  if (format === 'image/jpeg' && blob.type !== 'image/jpeg') {
    // Some encoders fall back to PNG when asked for JPEG.
    throw new IoError('ENCODE_FAILED', `MIME mismatch: ${blob.type}`);
  }
  return blob;
}

/** Wrap pixel bytes in ImageData without copying (satisfies strict DOM typings). */
export function toImageData(pixels: Uint8Array | Uint8ClampedArray, w: number, h: number): ImageData {
  const view = new Uint8ClampedArray(pixels.buffer as ArrayBuffer, pixels.byteOffset, pixels.byteLength);
  return new ImageData(view, w, h);
}

/** Worker/main-thread capability probe for the INIT message. */
export function ioCapabilities(): { workerDecode: boolean; workerEncode: boolean } {
  let workerDecode = false;
  let workerEncode = false;
  try {
    workerDecode =
      typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined';
    if (workerDecode) {
      const c = new OffscreenCanvas(1, 1);
      workerDecode = !!c.getContext('2d');
      workerEncode = typeof c.convertToBlob === 'function';
    }
  } catch {
    workerDecode = false;
    workerEncode = false;
  }
  return { workerDecode, workerEncode };
}
