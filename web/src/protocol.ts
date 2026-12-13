/**
 * Main thread <-> render worker protocol (web/src/render/render.worker.ts).
 * See docs/architecture.md for sequencing rules.
 */
import type { EngineParams } from './engine/types';
import type { Rect } from './presets/types';

export type ErrorCode =
  | 'UNSUPPORTED_FORMAT'
  | 'HEIC_UNSUPPORTED'
  | 'ANIMATED_IMAGE'
  | 'IMAGE_TOO_LARGE'
  | 'DECODE_FAILED'
  | 'OUT_OF_MEMORY'
  | 'ENCODE_FAILED'
  | 'WASM_UNAVAILABLE'
  | 'PRESET_INVALID'
  | 'DEPTH_FAILED'
  | 'CANCELLED'
  | 'INTERNAL';

/** Output of resolveSettings() (web/src/presets/resolve.ts). Self-contained snapshot. */
export interface ResolvedSettings {
  /** `seed` and `stock.lutId` are placeholders; the worker fills them in. */
  engine: EngineParams;
  /** LUT the stock needs; the worker fetches, validates and registers it, then sets engine.stock.lutId. */
  lut: { key: string; url: string; size: number; sha256: string } | null;
  /** Framing crop in oriented source pixels (Lens "match framing"); null = full source. */
  frame: Rect | null;
}

export type ViewMode = 'after' | 'original';

export type ToWorker =
  | { type: 'OPEN'; requestId: number; imageId: number; file: File; seed: number }
  | {
      type: 'PREVIEW';
      requestId: number;
      imageId: number;
      settingsRevision: number;
      settings: ResolvedSettings;
      /** Render size of the whole frame (fit mode) or of the crop (detail mode). */
      outputWidth: number;
      outputHeight: number;
      /** Detail mode: crop in oriented *frame* pixels at native resolution (1:1). Absent in fit mode. */
      crop?: Rect;
      /** 'original' renders the normalized source with the same frame/crop/scale and no processing. */
      mode: ViewMode;
      /** 'drag' previews may be coalesced/dropped aggressively. */
      purpose: 'drag' | 'settled';
    }
  | {
      type: 'THUMBNAILS';
      requestId: number;
      imageId: number;
      /** Long edge in px (192). */
      size: number;
      items: { key: string; settings: ResolvedSettings }[];
    }
  | {
      type: 'EXPORT';
      requestId: number;
      imageId: number;
      settingsRevision: number;
      settings: ResolvedSettings;
      format: 'image/jpeg' | 'image/png';
      /** 0.6..1.0 */
      quality: number;
      outputWidth: number;
      outputHeight: number;
    }
  | { type: 'DEPTH_INPUT'; requestId: number; imageId: number; maxSide: number; multipleOf: number }
  | { type: 'SET_DEPTH'; imageId: number; width: number; height: number; data: Float32Array }
  | { type: 'CLEAR_DEPTH'; imageId: number }
  | { type: 'CLEAR_MASK'; imageId: number }
  | { type: 'SET_MASK'; imageId: number; width: number; height: number; data: Uint8Array }
  | { type: 'DEPTH_SAMPLE'; requestId: number; imageId: number; u: number; v: number; radius: number }
  | { type: 'CANCEL'; requestId: number }
  | { type: 'DISPOSE'; imageId: number }
  /** Reply to an IO_REQUEST (main-thread Canvas fallback). */
  | { type: 'IO_RESULT'; ioId: number; ok: true; pixels?: Uint8ClampedArray; width?: number; height?: number; blob?: Blob }
  | { type: 'IO_RESULT'; ioId: number; ok: false; message: string };

export interface Capabilities {
  simd: boolean;
  /** createImageBitmap + OffscreenCanvas 2D usable inside the worker. */
  workerDecode: boolean;
  workerEncode: boolean;
  engineVersion: string;
}

export type FromWorker =
  | { type: 'INIT'; capabilities: Capabilities }
  | {
      type: 'READY';
      requestId: number;
      imageId: number;
      /** Oriented source dimensions. */
      width: number;
      height: number;
      /** Size of the decoded fit-preview source held by the worker. */
      previewWidth: number;
      previewHeight: number;
      mime: string;
      /** EXIF FocalLengthIn35mmFilm when present. */
      focal35mm: number | null;
      hasAlpha: boolean;
    }
  | {
      type: 'FRAME';
      requestId: number;
      imageId: number;
      settingsRevision: number;
      mode: ViewMode;
      width: number;
      height: number;
      crop?: Rect;
      bitmap: ImageBitmap;
      renderMs: number;
    }
  | { type: 'THUMBNAIL'; requestId: number; imageId: number; key: string; bitmap: ImageBitmap }
  | {
      type: 'PROGRESS';
      requestId: number;
      imageId: number;
      phase: 'decode' | 'render' | 'encode';
      done: number;
      total: number;
    }
  | {
      type: 'EXPORTED';
      requestId: number;
      imageId: number;
      settingsRevision: number;
      blob: Blob;
      mime: string;
      width: number;
      height: number;
    }
  | { type: 'DEPTH_INPUT_RESULT'; requestId: number; imageId: number; width: number; height: number; pixels: Uint8ClampedArray }
  | { type: 'DEPTH_VALUE'; requestId: number; imageId: number; value: number }
  | {
      type: 'ERROR';
      requestId?: number;
      imageId?: number;
      code: ErrorCode;
      recoverable: boolean;
      message: string;
    }
  /** Worker asks the main thread to decode/encode with Canvas 2D when worker IO is unavailable. */
  | {
      type: 'IO_REQUEST';
      ioId: number;
      op: 'decode';
      file: File;
      /** Source rect in oriented pixels, drawn into targetW x targetH. */
      sx: number;
      sy: number;
      sw: number;
      sh: number;
      targetW: number;
      targetH: number;
    }
  | {
      type: 'IO_REQUEST';
      ioId: number;
      op: 'encode';
      pixels: Uint8ClampedArray;
      width: number;
      height: number;
      format: 'image/jpeg' | 'image/png';
      quality: number;
    };

/** Main thread <-> depth worker (web/src/depth/depth.worker.ts). */
export type ToDepthWorker =
  | { type: 'LOAD'; modelBaseUrl: string; ortBaseUrl: string }
  | { type: 'INFER'; requestId: number; imageId: number; width: number; height: number; pixels: Uint8ClampedArray }
  | { type: 'RELEASE' };

export type FromDepthWorker =
  | { type: 'LOAD_PROGRESS'; loaded: number; total: number }
  | { type: 'LOADED'; backend: string; cached: boolean }
  /** data: 0 = far .. 1 = near (robust-percentile normalized inverse depth), NaN = invalid. */
  | { type: 'DEPTH'; requestId: number; imageId: number; width: number; height: number; data: Float32Array; inferMs: number }
  | { type: 'DEPTH_ERROR'; requestId?: number; message: string };
