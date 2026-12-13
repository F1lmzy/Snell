/**
 * Main-thread API the UI uses. Implemented by RenderClient (render/renderClient.ts) and
 * DepthClient (depth/depthClient.ts). UI code depends only on these interfaces.
 */
import type { Capabilities, ErrorCode, ResolvedSettings, ViewMode } from '../protocol';
import type { Rect } from '../presets/types';

export class RenderError extends Error {
  constructor(
    public code: ErrorCode,
    public recoverable: boolean,
    message: string,
  ) {
    super(message);
    this.name = 'RenderError';
  }
}

export interface ImageInfo {
  imageId: number;
  fileName: string;
  width: number;
  height: number;
  previewWidth: number;
  previewHeight: number;
  mime: string;
  focal35mm: number | null;
  hasAlpha: boolean;
}

export interface PreviewRequest {
  settings: ResolvedSettings;
  settingsRevision: number;
  outputWidth: number;
  outputHeight: number;
  /** Detail mode crop in frame pixels at native resolution. */
  crop?: Rect;
  mode: ViewMode;
  purpose: 'drag' | 'settled';
}

export interface FrameResult {
  settingsRevision: number;
  mode: ViewMode;
  width: number;
  height: number;
  crop?: Rect;
  /** Caller owns it and must close() it when replaced. */
  bitmap: ImageBitmap;
  renderMs: number;
}

export interface ExportRequest {
  settings: ResolvedSettings;
  settingsRevision: number;
  format: 'image/jpeg' | 'image/png';
  quality: number;
  outputWidth: number;
  outputHeight: number;
}

export interface ExportResult {
  blob: Blob;
  mime: string;
  width: number;
  height: number;
}

export interface ExportJob {
  promise: Promise<ExportResult>;
  cancel(): void;
}

export interface RenderClientApi {
  readonly capabilities: Promise<Capabilities>;
  /** Opens a new image session. On failure rejects with RenderError and keeps the current image. */
  open(file: File): Promise<ImageInfo>;
  /** Latest-wins: resolves null when superseded by a newer preview or a stale revision. */
  preview(req: PreviewRequest): Promise<FrameResult | null>;
  /** Streams thumbnails (bitmaps owned by caller). Superseded by a newer call. */
  thumbnails(size: number, items: { key: string; settings: ResolvedSettings }[], onThumb: (key: string, bitmap: ImageBitmap) => void): Promise<void>;
  export(req: ExportRequest, onProgress: (phase: 'decode' | 'render' | 'encode', done: number, total: number) => void): ExportJob;
  depthInput(maxSide: number, multipleOf: number): Promise<{ width: number; height: number; pixels: Uint8ClampedArray }>;
  setDepth(width: number, height: number, data: Float32Array): void;
  clearDepth(): void;
  setMask(width: number, height: number, data: Uint8Array): void;
  clearMask(): void;
  /** u,v in normalized oriented-source coordinates. NaN when no depth. */
  sampleDepth(u: number, v: number, radius: number): Promise<number>;
  /** Clear the image: cancels work, releases resources, terminates the worker (respawned lazily). */
  clear(): void;
  /** Subscribe to recoverable worker restarts (crash recovery). Returns unsubscribe. */
  onRestart(cb: () => void): () => void;
}

export interface DepthProgress {
  phase: 'download' | 'init' | 'analyze';
  loaded: number;
  total: number;
}

export interface DepthClientApi {
  /** Size in bytes of the model download (from the manifest), for display before enabling. */
  modelSize(): Promise<number>;
  /**
   * Load the model if needed, analyze the current image and push the depth map to the
   * render worker. Rejects with RenderError('DEPTH_FAILED', true, ...) on failure.
   */
  analyze(onProgress: (p: DepthProgress) => void): Promise<{ inferMs: number }>;
  cancel(): void;
  /** Free the ONNX session (e.g. before a big export on low-memory devices). */
  release(): void;
}
