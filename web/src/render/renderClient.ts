/**
 * Main-thread RenderClient: owns the Worker lifecycle, request ids, image
 * sessions, latest-wins preview guards, export jobs, IO fallback wiring and
 * crash recovery (respawn + re-open from the retained File).
 */
import type {
  Capabilities,
  FromWorker,
  ResolvedSettings,
  ToWorker,
  ViewMode,
} from '../protocol';
import type { Rect } from '../presets/types';
import {
  RenderError,
  type ExportJob,
  type ExportRequest,
  type ExportResult,
  type FrameResult,
  type ImageInfo,
  type PreviewRequest,
  type RenderClientApi,
} from './clientApi';
import { attachMainThreadIO } from './mainThreadIO';

export class RenderClient implements RenderClientApi {
  private worker: Worker | null = null;
  private ioDetach: (() => void) | null = null;
  private reqSeq = 1;
  private imgSeq = 1;
  private reqs = new Map<
    number,
    { resolve: (m: FromWorker) => void; reject: (e: RenderError) => void; imageId?: number }
  >();
  private thumbSubs = new Map<number, (key: string, bmp: ImageBitmap) => void>();
  private progressSubs = new Map<number, (phase: 'decode' | 'render' | 'encode', done: number, total: number) => void>();
  private restartCbs = new Set<() => void>();
  private lastFile: File | null = null;
  private lastSeed = 0;
  private currentImageId = 0;
  private capabilitiesPromise: Promise<Capabilities>;
  private capabilitiesResolve!: (c: Capabilities) => void;
  private capabilitiesReject!: (e: RenderError) => void;
  private previewGen = 0;
  private lastPreviewGenSent = 0;

  constructor() {
    this.capabilitiesPromise = new Promise<Capabilities>((res, rej) => {
      this.capabilitiesResolve = res;
      this.capabilitiesReject = rej;
    });
    this.spawn();
  }

  get capabilities(): Promise<Capabilities> {
    return this.capabilitiesPromise;
  }

  private spawn() {
    this.worker = new Worker(new URL('./render.worker.ts', import.meta.url), { type: 'module' });
    this.ioDetach?.();
    this.ioDetach = attachMainThreadIO(this.worker);
    this.worker.addEventListener('message', (ev: MessageEvent<FromWorker>) => this.onMessage(ev.data));
    this.worker.addEventListener('error', () => this.onCrash());
  }

  private post(msg: ToWorker, transfer: Transferable[] = []) {
    this.worker?.postMessage(msg, transfer);
  }

  private onCrash() {
    // Worker crashed: fail in-flight requests, respawn, notify for re-open.
    for (const [, r] of this.reqs) {
      r.reject(new RenderError('INTERNAL', true, 'render worker restarted'));
    }
    this.reqs.clear();
    try {
      this.worker?.terminate();
    } catch { /* noop */ }
    this.capabilitiesPromise = new Promise<Capabilities>((res, rej) => {
      this.capabilitiesResolve = res;
      this.capabilitiesReject = rej;
    });
    // capabilities field is readonly-bound to the first promise; expose latest via getter below.
    this.spawn();
    for (const cb of this.restartCbs) {
      try {
        cb();
      } catch { /* noop */ }
    }
  }

  private onMessage(m: FromWorker) {
    switch (m.type) {
      case 'INIT':
        this.capabilitiesResolve(m.capabilities);
        return;
      case 'READY':
      case 'FRAME':
      case 'EXPORTED':
      case 'DEPTH_VALUE':
      case 'DEPTH_INPUT_RESULT': {
        const r = this.reqs.get(m.requestId);
        if (r) {
          this.reqs.delete(m.requestId);
          r.resolve(m);
        } else if (m.type === 'FRAME') {
          m.bitmap.close(); // superseded
        }
        if (m.type === 'FRAME') this.lastPreviewGenSent = Math.max(this.lastPreviewGenSent, 0);
        return;
      }
      case 'THUMBNAIL': {
        this.thumbSubs.get(m.requestId)?.(m.key, m.bitmap);
        return;
      }
      case 'PROGRESS': {
        this.progressSubs.get(m.requestId)?.(m.phase, m.done, m.total);
        return;
      }
      case 'ERROR': {
        if (m.code === 'WASM_UNAVAILABLE' && m.requestId === undefined) {
          this.capabilitiesReject(new RenderError(m.code, m.recoverable, m.message));
          return;
        }
        if (m.requestId !== undefined) {
          const r = this.reqs.get(m.requestId);
          if (r) {
            this.reqs.delete(m.requestId);
            r.reject(new RenderError(m.code, m.recoverable, m.message));
            return;
          }
        }
        // Unsolicited error (e.g. depth set on dead image): surface via console.
        console.warn('[render]', m.code, m.message);
        return;
      }
    }
  }

  private call<T extends FromWorker>(msg: ToWorker, transfer: Transferable[] = [], imageId?: number): Promise<T> {
    const requestId = (msg as { requestId?: number }).requestId ?? 0;
    return new Promise<T>((resolve, reject) => {
      this.reqs.set(requestId, {
        resolve: (m) => resolve(m as T),
        reject,
        imageId,
      });
      this.post(msg, transfer);
    });
  }

  onRestart(cb: () => void): () => void {
    this.restartCbs.add(cb);
    return () => {
      this.restartCbs.delete(cb);
    };
  }

  async open(file: File): Promise<ImageInfo> {
    const requestId = this.reqSeq++;
    const imageId = this.imgSeq++;
    const seed = (Math.random() * 0xffffffff) >>> 0;
    const msg: ToWorker = { type: 'OPEN', requestId, imageId, file, seed };
    const res = await this.call<Extract<FromWorker, { type: 'READY' }>>(msg, [], imageId);
    if (res.type !== 'READY') throw new RenderError('INTERNAL', true, 'open failed');
    this.lastFile = file;
    this.lastSeed = seed;
    this.currentImageId = imageId;
    return {
      imageId,
      fileName: file.name,
      width: res.width,
      height: res.height,
      previewWidth: res.previewWidth,
      previewHeight: res.previewHeight,
      mime: res.mime,
      focal35mm: res.focal35mm,
      hasAlpha: res.hasAlpha,
    };
  }

  /** Re-open the retained file after a crash (used by the restart hook). */
  async reopenAfterCrash(): Promise<ImageInfo | null> {
    if (!this.lastFile) return null;
    return this.open(this.lastFile);
  }

  get seed(): number {
    return this.lastSeed;
  }

  async preview(req: PreviewRequest): Promise<FrameResult | null> {
    const gen = ++this.previewGen;
    const requestId = this.reqSeq++;
    const msg: ToWorker = {
      type: 'PREVIEW',
      requestId,
      imageId: this.currentImageId,
      settingsRevision: req.settingsRevision,
      settings: req.settings,
      outputWidth: req.outputWidth,
      outputHeight: req.outputHeight,
      crop: req.crop,
      mode: req.mode,
      purpose: req.purpose,
    };
    try {
      const res = await this.call<Extract<FromWorker, { type: 'FRAME' }>>(msg, [], this.currentImageId);
      if (gen < this.previewGen) {
        res.bitmap.close(); // superseded by a newer preview
        return null;
      }
      return {
        settingsRevision: res.settingsRevision,
        mode: res.mode as ViewMode,
        width: res.width,
        height: res.height,
        crop: res.crop as Rect | undefined,
        bitmap: res.bitmap,
        renderMs: res.renderMs,
      };
    } catch (e) {
      if (e instanceof RenderError && e.code === 'CANCELLED') return null;
      throw e;
    }
  }

  async thumbnails(
    size: number,
    items: { key: string; settings: ResolvedSettings }[],
    onThumb: (key: string, bitmap: ImageBitmap) => void,
  ): Promise<void> {
    const requestId = this.reqSeq++;
    this.thumbSubs.set(requestId, onThumb);
    const done = new Promise<void>((resolve, reject) => {
      this.reqs.set(requestId, {
        resolve: () => {
          this.thumbSubs.delete(requestId);
          resolve();
        },
        reject: (e) => {
          this.thumbSubs.delete(requestId);
          reject(e);
        },
      });
    });
    // THUMBNAIL messages stream; resolve when the worker finishes the batch:
    // the worker has no completion message, so resolve after all items arrive.
    let remaining = items.length;
    const prev = this.thumbSubs.get(requestId)!;
    this.thumbSubs.set(requestId, (key, bmp) => {
      prev(key, bmp);
      if (--remaining <= 0) {
        const r = this.reqs.get(requestId);
        if (r) {
          this.reqs.delete(requestId);
          this.thumbSubs.delete(requestId);
          r.resolve({ type: 'THUMBNAIL', requestId, imageId: 0, key: '', bitmap: bmp } as unknown as FromWorker);
        }
      }
    });
    this.post({ type: 'THUMBNAILS', requestId, imageId: this.currentImageId, size, items });
    return done;
  }

  export(req: ExportRequest, onProgress: (phase: 'decode' | 'render' | 'encode', done: number, total: number) => void): ExportJob {
    const requestId = this.reqSeq++;
    this.progressSubs.set(requestId, onProgress);
    let settled = false;
    const promise = new Promise<ExportResult>((resolve, reject) => {
      this.reqs.set(requestId, {
        resolve: (m) => {
          this.progressSubs.delete(requestId);
          settled = true;
          const e = m as Extract<FromWorker, { type: 'EXPORTED' }>;
          resolve({ blob: e.blob, mime: e.mime, width: e.width, height: e.height });
        },
        reject: (e) => {
          this.progressSubs.delete(requestId);
          settled = true;
          reject(e);
        },
      });
    });
    this.post({
      type: 'EXPORT',
      requestId,
      imageId: this.currentImageId,
      settingsRevision: req.settingsRevision,
      settings: req.settings,
      format: req.format,
      quality: req.quality,
      outputWidth: req.outputWidth,
      outputHeight: req.outputHeight,
    });
    return {
      promise,
      cancel: () => {
        if (!settled) this.post({ type: 'CANCEL', requestId });
      },
    };
  }

  async depthInput(maxSide: number, multipleOf: number) {
    const requestId = this.reqSeq++;
    const res = await this.call<Extract<FromWorker, { type: 'DEPTH_INPUT_RESULT' }>>({
      type: 'DEPTH_INPUT', requestId, imageId: this.currentImageId, maxSide, multipleOf,
    });
    return { width: res.width, height: res.height, pixels: res.pixels };
  }

  setDepth(width: number, height: number, data: Float32Array): void {
    this.post(
      { type: 'SET_DEPTH', imageId: this.currentImageId, width, height, data },
      [data.buffer as ArrayBuffer],
    );
  }

  clearDepth(): void {
    this.post({ type: 'CLEAR_DEPTH', imageId: this.currentImageId });
  }

  setMask(width: number, height: number, data: Uint8Array): void {
    this.post(
      { type: 'SET_MASK', imageId: this.currentImageId, width, height, data },
      [data.buffer as ArrayBuffer],
    );
  }

  clearMask(): void {
    this.post({ type: 'CLEAR_MASK', imageId: this.currentImageId });
  }

  async sampleDepth(u: number, v: number, radius: number): Promise<number> {
    const requestId = this.reqSeq++;
    const res = await this.call<Extract<FromWorker, { type: 'DEPTH_VALUE' }>>({
      type: 'DEPTH_SAMPLE', requestId, imageId: this.currentImageId, u, v, radius,
    });
    return res.value;
  }

  clear(): void {
    if (this.currentImageId) {
      this.worker?.postMessage({ type: 'DISPOSE', imageId: this.currentImageId } satisfies ToWorker);
    }
    this.currentImageId = 0;
    this.lastFile = null;
    // Settle all in-flight work before terminating the worker so callers never hang.
    const cancelled = new RenderError('CANCELLED', true, 'image cleared');
    for (const [, r] of this.reqs) r.reject(cancelled);
    this.reqs.clear();
    this.thumbSubs.clear();
    this.progressSubs.clear();
    this.previewGen++;
    // Terminate the worker to release WASM memory (respawned lazily).
    try {
      this.ioDetach?.();
      this.worker?.terminate();
    } catch { /* noop */ }
    this.worker = null;
    this.capabilitiesPromise = new Promise<Capabilities>((res, rej) => {
      this.capabilitiesResolve = res;
      this.capabilitiesReject = rej;
    });
  }

  /** Ensure a live worker (after clear). */
  ensureWorker(): Promise<Capabilities> {
    if (!this.worker) this.spawn();
    return this.capabilitiesPromise;
  }

  get imageId(): number {
    return this.currentImageId;
  }
}
