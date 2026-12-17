/** Lazy depth orchestration: load model, analyze current image, push depth. */
import type { FromDepthWorker, ToDepthWorker } from '../protocol';
import { RenderError, type DepthClientApi, type DepthProgress, type RenderClientApi } from '../render/clientApi';

export const MODEL_BASE_URL = '/models/depthpro2-s-v1/';
export const ORT_BASE_URL = '/ort/1.31.1/';

export interface DepthMapPreview {
  width: number;
  height: number;
  pixels: Uint8ClampedArray<ArrayBuffer>;
}

interface PendingInfer {
  resolve: (v: { inferMs: number }) => void;
  reject: (e: Error) => void;
  gen: number;
  imageId: number;
}

interface LoadWaiter {
  resolve: () => void;
  reject: (e: Error) => void;
  gen: number;
}

export class DepthClient implements DepthClientApi {
  private worker: Worker | null = null;
  private reqSeq = 1;
  private pending = new Map<number, PendingInfer>();
  private loadWaiters: LoadWaiter[] = [];
  private loaded = false;
  /** Monotonic run generation; bumped on every analyze start and cancel. */
  private gen = 0;
  private progress: { gen: number; imageId: number; cb: (p: DepthProgress) => void } | null = null;
  private lastDepth: { imageId: number; width: number; height: number; data: Float32Array } | null = null;

  constructor(private render: RenderClientApi) {}

  private failInFlight(err: RenderError): void {
    const waiters = this.loadWaiters;
    this.loadWaiters = [];
    for (const x of waiters) x.reject(err);
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) p.reject(err);
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      const w = new Worker(new URL('./depth.worker.ts', import.meta.url), { type: 'module' });
      this.worker = w;
      w.addEventListener('error', () => {
        if (this.worker !== w) return;
        // Worker failed to start or crashed: fail fast and allow a fresh retry.
        this.failInFlight(new RenderError('DEPTH_FAILED', true, 'depth worker failed to start'));
        this.loaded = false;
        this.progress = null;
        this.worker = null;
        try {
          w.terminate();
        } catch { /* noop */ }
      });
      w.addEventListener('message', (ev: MessageEvent<FromDepthWorker>) => {
        if (this.worker !== w) return;
        const m = ev.data;
        if (m.type === 'LOADED') {
          this.loaded = true;
          // Download progress is finished once the model is loaded.
          if (this.progress && this.progress.gen === this.gen) this.progress = null;
          const waiters = this.loadWaiters;
          this.loadWaiters = [];
          for (const x of waiters) {
            if (x.gen === this.gen) x.resolve();
            else x.reject(new RenderError('CANCELLED', true, 'cancelled'));
          }
        } else if (m.type === 'LOAD_PROGRESS') {
          const p = this.progress;
          if (p && p.gen === this.gen && p.imageId === this.renderImageId()) {
            p.cb({ phase: 'download', loaded: m.loaded, total: m.total });
          }
        } else if (m.type === 'DEPTH') {
          const p = this.pending.get(m.requestId);
          if (!p) return;
          this.pending.delete(m.requestId);
          if (p.gen !== this.gen || p.imageId !== m.imageId || m.imageId !== this.renderImageId()) {
            p.reject(new RenderError('CANCELLED', true, 'stale depth result'));
            return;
          }
          // Retain a copy for the depth-map preview; forward the original.
          this.lastDepth = { imageId: m.imageId, width: m.width, height: m.height, data: m.data.slice() };
          try {
            this.render.setDepth(m.width, m.height, m.data);
          } catch { /* render worker will report */ }
          p.resolve({ inferMs: m.inferMs });
        } else if (m.type === 'DEPTH_ERROR') {
          if (m.requestId !== undefined) {
            const p = this.pending.get(m.requestId);
            if (!p) return;
            this.pending.delete(m.requestId);
            if (p.gen !== this.gen) p.reject(new RenderError('CANCELLED', true, 'cancelled'));
            else p.reject(new RenderError('DEPTH_FAILED', true, m.message));
          } else {
            const waiters = this.loadWaiters;
            this.loadWaiters = [];
            for (const x of waiters) {
              if (x.gen === this.gen) x.reject(new RenderError('DEPTH_FAILED', true, m.message));
              else x.reject(new RenderError('CANCELLED', true, 'cancelled'));
            }
          }
        }
      });
    }
    return this.worker;
  }

  /**
   * Visualize the last analyzed depth map (magma colormap, bright = near).
   * Rendered on the main thread from the retained copy; the render worker
   * keeps its own transferred copy. Null when nothing was analyzed.
   */
  depthPreview(): DepthMapPreview | null {
    const d = this.lastDepth;
    if (!d || d.imageId !== this.renderImageId()) return null;
    const n = d.width * d.height;
    const pixels = new Uint8ClampedArray(n * 4);
    // Magma-ish stops: black -> purple -> magenta -> orange -> pale yellow.
    const stops: [number, [number, number, number]][] = [
      [0.0, [0, 0, 4]],
      [0.25, [59, 15, 79]],
      [0.5, [131, 38, 129]],
      [0.75, [241, 96, 93]],
      [1.0, [252, 253, 191]],
    ];
    for (let i = 0; i < n; i++) {
      const raw = d.data[i];
      const t = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0;
      let s = 0;
      while (s < stops.length - 2 && t > stops[s + 1][0]) s++;
      const [t0, c0] = stops[s];
      const [t1, c1] = stops[s + 1];
      const f = (t - t0) / Math.max(1e-6, t1 - t0);
      pixels[i * 4] = Math.round(c0[0] + (c1[0] - c0[0]) * f);
      pixels[i * 4 + 1] = Math.round(c0[1] + (c1[1] - c0[1]) * f);
      pixels[i * 4 + 2] = Math.round(c0[2] + (c1[2] - c0[2]) * f);
      pixels[i * 4 + 3] = 255;
    }
    return { width: d.width, height: d.height, pixels };
  }

  async modelSize(): Promise<number> {
    const res = await fetch(`${MODEL_BASE_URL}manifest.json`);
    if (!res.ok) throw new RenderError('DEPTH_FAILED', true, 'depth model unavailable');
    const manifest = await res.json();
    return manifest.size as number;
  }

  private load(onProgress: (p: DepthProgress) => void, gen: number, imageId: number): Promise<void> {
    this.progress = { gen, imageId, cb: onProgress };
    if (this.loaded && this.worker) return Promise.resolve();
    const w = this.ensureWorker();
    const p = new Promise<void>((resolve, reject) => this.loadWaiters.push({ resolve, reject, gen }));
    onProgress({ phase: 'download', loaded: 0, total: 1 });
    const msg: ToDepthWorker = { type: 'LOAD', modelBaseUrl: MODEL_BASE_URL, ortBaseUrl: ORT_BASE_URL };
    w.postMessage(msg);
    return p;
  }

  private assertCurrent(gen: number, imageId: number): void {
    if (this.gen !== gen) throw new RenderError('CANCELLED', true, 'cancelled');
    if (this.renderImageId() !== imageId) throw new RenderError('CANCELLED', true, 'image changed');
  }

  private renderImageId(): number {
    return (this.render as { imageId?: number }).imageId ?? 0;
  }

  async analyze(onProgress: (p: DepthProgress) => void): Promise<{ inferMs: number }> {
    const gen = ++this.gen;
    // A new run supersedes any in-flight load/inference from an older run.
    if (this.pending.size || this.loadWaiters.length) {
      this.failInFlight(new RenderError('CANCELLED', true, 'cancelled'));
      const old = this.worker;
      this.worker = null;
      this.loaded = false;
      try {
        old?.terminate();
      } catch { /* noop */ }
    }
    const imageId = this.renderImageId();
    this.progress = { gen, imageId, cb: onProgress };
    try {
      await this.load(onProgress, gen, imageId);
      // Load-phase progress is over; delayed LOAD_PROGRESS must not overwrite analyze status.
      if (this.progress?.gen === gen) this.progress = null;
      this.assertCurrent(gen, imageId);
      onProgress({ phase: 'analyze', loaded: 0, total: 1 });
      const input = await this.render.depthInput(384, 1);
      this.assertCurrent(gen, imageId);
      const requestId = this.reqSeq++;
      const w = this.ensureWorker();
      const done = new Promise<{ inferMs: number }>((resolve, reject) => {
        this.pending.set(requestId, { resolve, reject, gen, imageId });
      });
      w.postMessage(
        { type: 'INFER', requestId, imageId, width: input.width, height: input.height, pixels: input.pixels } satisfies ToDepthWorker,
        [input.pixels.buffer as ArrayBuffer],
      );
      const res = await done;
      this.assertCurrent(gen, imageId);
      return res;
    } finally {
      if (this.progress?.gen === gen) this.progress = null;
    }
  }

  cancel(): void {
    this.gen++;
    this.progress = null;
    this.lastDepth = null;
    this.failInFlight(new RenderError('CANCELLED', true, 'cancelled'));
    const w = this.worker;
    this.worker = null;
    this.loaded = false;
    try {
      w?.terminate();
    } catch { /* noop */ }
  }

  release(): void {
    this.loaded = false;
    this.progress = null;
    try {
      this.worker?.postMessage({ type: 'RELEASE' } satisfies ToDepthWorker);
    } catch { /* noop */ }
  }
}
