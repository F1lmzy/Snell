/** Lazy depth orchestration: load model, analyze current image, push depth. */
import type { FromDepthWorker, ToDepthWorker } from '../protocol';
import { RenderError, type DepthClientApi, type DepthProgress, type RenderClientApi } from '../render/clientApi';

export const MODEL_BASE_URL = '/models/depth-anything-v2-small-int8/';
export const ORT_BASE_URL = '/ort/1.31.1/';

export class DepthClient implements DepthClientApi {
  private worker: Worker | null = null;
  private reqSeq = 1;
  private pending = new Map<number, { resolve: (v: { inferMs: number }) => void; reject: (e: Error) => void }>();
  private loadWaiters: { resolve: () => void; reject: (e: Error) => void }[] = [];
  private loaded = false;
  private cancelled = false;

  constructor(private render: RenderClientApi) {}

  private ensureWorker(): Worker {
    if (!this.worker) {
      const w = new Worker(new URL('./depth.worker.ts', import.meta.url), { type: 'module' });
      w.addEventListener('error', () => {
        // Worker failed to start (e.g. module load failure): fail fast.
        const w8s = this.loadWaiters;
        this.loadWaiters = [];
        w8s.forEach((x) => x.reject(new RenderError('DEPTH_FAILED', true, 'depth worker failed to start')));
        for (const [, p] of this.pending) p.reject(new RenderError('DEPTH_FAILED', true, 'depth worker failed to start'));
        this.pending.clear();
      });
      this.worker = w;
      w.addEventListener('message', (ev: MessageEvent<FromDepthWorker>) => {
        const m = ev.data;
        if (m.type === 'LOADED') {
          this.loaded = true;
          const w = this.loadWaiters;
          this.loadWaiters = [];
          w.forEach((x) => x.resolve());
        } else if (m.type === 'LOAD_PROGRESS') {
          this.progressCb?.({ phase: 'download', loaded: m.loaded, total: m.total });
        } else if (m.type === 'DEPTH') {
          const p = this.pending.get(m.requestId);
          if (p) {
            this.pending.delete(m.requestId);
            // Forward to the render worker before resolving.
            try {
              this.render.setDepth(m.width, m.height, m.data);
            } catch { /* render worker will report */ }
            p.resolve({ inferMs: m.inferMs });
          }
        } else if (m.type === 'DEPTH_ERROR') {
          if (m.requestId !== undefined) {
            const p = this.pending.get(m.requestId);
            if (p) {
              this.pending.delete(m.requestId);
              p.reject(new RenderError('DEPTH_FAILED', true, m.message));
            }
          } else {
            const w = this.loadWaiters;
            this.loadWaiters = [];
            w.forEach((x) => x.reject(new RenderError('DEPTH_FAILED', true, m.message)));
          }
        }
      });
    }
    return this.worker;
  }

  private progressCb: ((p: DepthProgress) => void) | null = null;

  async modelSize(): Promise<number> {
    const res = await fetch(`${MODEL_BASE_URL}manifest.json`);
    if (!res.ok) throw new RenderError('DEPTH_FAILED', true, 'depth model unavailable');
    const manifest = await res.json();
    return manifest.size as number;
  }

  private load(onProgress: (p: DepthProgress) => void): Promise<void> {
    this.progressCb = onProgress;
    if (this.loaded && this.worker) return Promise.resolve();
    const w = this.ensureWorker();
    const p = new Promise<void>((resolve, reject) => this.loadWaiters.push({ resolve, reject }));
    onProgress({ phase: 'download', loaded: 0, total: 1 });
    const msg: ToDepthWorker = { type: 'LOAD', modelBaseUrl: MODEL_BASE_URL, ortBaseUrl: ORT_BASE_URL };
    w.postMessage(msg);
    return p;
  }

  async analyze(onProgress: (p: DepthProgress) => void): Promise<{ inferMs: number }> {
    this.cancelled = false;
    const imageId = this.renderImageId();
    await this.load(onProgress);
    if (this.cancelled) throw new RenderError('CANCELLED', true, 'cancelled');
    onProgress({ phase: 'analyze', loaded: 0, total: 1 });
    const input = await this.render.depthInput(518, 14);
    if (this.cancelled) throw new RenderError('CANCELLED', true, 'cancelled');
    if (this.renderImageId() !== imageId) throw new RenderError('CANCELLED', true, 'image changed');
    const requestId = this.reqSeq++;
    const done = new Promise<{ inferMs: number }>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
    });
    this.ensureWorker().postMessage(
      { type: 'INFER', requestId, imageId, width: input.width, height: input.height, pixels: input.pixels } satisfies ToDepthWorker,
      [input.pixels.buffer as ArrayBuffer],
    );
    const res = await done;
    if (this.renderImageId() !== imageId) throw new RenderError('CANCELLED', true, 'image changed');
    return res;
  }

  private renderImageId(): number {
    return (this.render as { imageId?: number }).imageId ?? 0;
  }

  cancel(): void {
    this.cancelled = true;
    for (const [, p] of this.pending) p.reject(new RenderError('CANCELLED', true, 'cancelled'));
    this.pending.clear();
    try {
      this.worker?.terminate();
    } catch { /* noop */ }
    this.worker = null;
    this.loaded = false;
  }

  release(): void {
    try {
      this.worker?.postMessage({ type: 'RELEASE' } satisfies ToDepthWorker);
    } catch { /* noop */ }
  }
}
