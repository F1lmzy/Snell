import { expect, test, type Page } from '@playwright/test';

/**
 * Deterministic depth-session coverage: replaces only the depth worker with a
 * controllable in-page mock and proxies the real render worker so delayed
 * replies / forwarded SET_DEPTH messages can be inspected.
 */
async function setupDepthHarness(page: Page) {
  await page.route('**/models/depthpro2-s-v1/manifest.json', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ size: 12_345_678 }) }),
  );
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    const h = {
      config: {
        loadHold: false,
        loadDelayMs: 0,
        failLoadQueue: [] as ('depth-error' | 'worker')[],
        inferHold: false,
        inferDelayMs: 0,
        depthValueHold: false,
        frameHold: false,
        holdDepthPreview: false,
      },
      depthWorkers: [] as any[],
      renderWorkers: [] as any[],
      depthPosts: [] as any[],
      renderPosts: [] as any[],
      pendingLoads: [] as any[],
      pendingInfers: [] as any[],
      pendingDepthValues: [] as any[],
      pendingFrames: [] as any[],
      frameReplies: [] as any[],
      pendingBitmaps: [] as any[],
      createdBitmaps: [] as any[],
      releaseLoads() {
        for (const item of h.pendingLoads.splice(0)) {
          item.worker.emit({ type: 'LOADED', backend: 'wasm', cached: false });
        }
      },
      releaseInfers(opts?: { imageId?: number; value?: number; width?: number; height?: number; data?: Float32Array }) {
        for (const rec of h.pendingInfers.splice(0)) {
          const width = opts?.width ?? rec.width;
          const height = opts?.height ?? rec.height;
          const data = opts?.data ?? new Float32Array(width * height).fill(opts?.value ?? 0.5);
          rec.worker.emit({
            type: 'DEPTH',
            requestId: rec.requestId,
            imageId: opts?.imageId ?? rec.imageId,
            width,
            height,
            data,
            inferMs: 5,
          });
        }
      },
      releaseDepthValues() {
        for (const item of h.pendingDepthValues.splice(0)) item.release();
      },
    };
    (window as any).__harness = h;

    const bitmapCloses = new WeakMap<object, { closed: boolean }>();
    const protoClose = ImageBitmap.prototype.close;
    ImageBitmap.prototype.close = function (this: ImageBitmap) {
      const rec = bitmapCloses.get(this);
      if (rec) rec.closed = true;
      return protoClose.call(this);
    };
    const nativeCreateImageBitmap = (window as any).createImageBitmap.bind(window);
    (window as any).createImageBitmap = (source: any, ...rest: any[]) => {
      if (h.config.holdDepthPreview && source instanceof ImageData) {
        return new Promise((resolve) => {
          void nativeCreateImageBitmap(source, ...rest).then((bmp: ImageBitmap) => {
            const rec = { closed: false };
            bitmapCloses.set(bmp, rec);
            h.createdBitmaps.push(rec);
            h.pendingBitmaps.push({ release: () => resolve(bmp) });
          });
        });
      }
      return nativeCreateImageBitmap(source, ...rest);
    };

    class ListenerTarget {
      private listeners = new Map<string, Set<(ev: any) => void>>();
      addEventListener(type: string, cb: (ev: any) => void) {
        let set = this.listeners.get(type);
        if (!set) this.listeners.set(type, (set = new Set()));
        set.add(cb);
      }
      removeEventListener(type: string, cb: (ev: any) => void) {
        this.listeners.get(type)?.delete(cb);
      }
      dispatch(type: string, ev: any) {
        for (const cb of [...(this.listeners.get(type) ?? [])]) cb(ev);
      }
    }

    let depthSeq = 0;
    class MockDepthWorker extends ListenerTarget {
      id = ++depthSeq;
      terminated = false;
      constructor() {
        super();
        h.depthWorkers.push(this);
      }
      emit(data: any) {
        this.dispatch('message', { data });
      }
      postMessage(msg: any) {
        h.depthPosts.push({ workerId: this.id, type: msg.type, requestId: msg.requestId, imageId: msg.imageId });
        if (msg.type === 'LOAD') {
          if (h.config.loadHold) {
            h.pendingLoads.push({ worker: this, workerId: this.id });
            return;
          }
          const failure = h.config.failLoadQueue.shift();
          const respond = () => {
            if (failure === 'worker') {
              this.dispatch('error', new Event('error'));
            } else if (failure === 'depth-error') {
              this.emit({ type: 'DEPTH_ERROR', message: 'manifest fetch failed' });
            } else {
              this.emit({ type: 'LOAD_PROGRESS', loaded: 1, total: 2 });
              this.emit({ type: 'LOADED', backend: 'wasm', cached: false });
            }
          };
          if (h.config.loadDelayMs > 0) setTimeout(respond, h.config.loadDelayMs);
          else setTimeout(respond, 0);
        } else if (msg.type === 'INFER') {
          const rec = {
            worker: this,
            workerId: this.id,
            requestId: msg.requestId,
            imageId: msg.imageId,
            width: msg.width,
            height: msg.height,
          };
          if (h.config.inferHold) {
            h.pendingInfers.push(rec);
            return;
          }
          const respond = () => {
            const data = new Float32Array(rec.width * rec.height).fill(0.5);
            this.emit({
              type: 'DEPTH',
              requestId: rec.requestId,
              imageId: rec.imageId,
              width: rec.width,
              height: rec.height,
              data,
              inferMs: 5,
            });
          };
          if (h.config.inferDelayMs > 0) setTimeout(respond, h.config.inferDelayMs);
          else setTimeout(respond, 0);
        }
      }
      terminate() {
        this.terminated = true;
      }
    }

    let renderSeq = 0;
    class RenderProxy extends ListenerTarget {
      id = ++renderSeq;
      private inner: Worker;
      constructor(url: string | URL, opts?: WorkerOptions) {
        super();
        this.inner = new NativeWorker(url, opts);
        h.renderWorkers.push(this);
        this.inner.addEventListener('message', (ev: MessageEvent) => {
          if (ev.data?.type === 'FRAME') {
            h.frameReplies.push({ requestId: ev.data.requestId, at: performance.now() });
          }
          if (ev.data?.type === 'DEPTH_VALUE' && h.config.depthValueHold) {
            h.pendingDepthValues.push({ release: () => this.dispatch('message', ev) });
            return;
          }
          if (ev.data?.type === 'FRAME' && h.config.frameHold) {
            h.pendingFrames.push({ heldAt: performance.now(), release: () => this.dispatch('message', ev) });
            return;
          }
          this.dispatch('message', ev);
        });
        this.inner.addEventListener('error', (ev) => this.dispatch('error', ev));
      }
      postMessage(msg: any, transfer?: Transferable[]) {
        const rec: any = {
          workerId: this.id,
          type: msg.type,
          requestId: msg.requestId,
          imageId: msg.imageId,
          postedAt: performance.now(),
        };
        if (msg.type === 'PREVIEW') {
          rec.mode = msg.mode;
          rec.purpose = msg.purpose;
          rec.settingsRevision = msg.settingsRevision;
          rec.stockNull = msg.settings?.engine?.stock === null;
        }
        h.renderPosts.push(rec);
        if (transfer?.length) this.inner.postMessage(msg, transfer);
        else this.inner.postMessage(msg);
      }
      terminate() {
        this.inner.terminate();
      }
    }

    (window as any).Worker = function (url: string | URL, opts?: WorkerOptions) {
      if (String(url).includes('depth.worker')) return new MockDepthWorker();
      return new RenderProxy(url, opts);
    };
  });
}

async function openSample(page: Page) {
  await page.getByRole('button', { name: 'Try a sample photo' }).click();
  await page.getByRole('heading', { name: 'Camera recipe' }).waitFor({ timeout: 60_000 });
}

async function dropPhoto(page: Page, name: string) {
  const dt = await page.evaluateHandle(async (fileName) => {
    const blob = await (await fetch('/ridgeline.jpg')).blob();
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([blob], fileName, { type: 'image/jpeg' }));
    return dataTransfer;
  }, name);
  await page.locator('main.editor').dispatchEvent('drop', { dataTransfer: dt });
  await expect(page.locator('p[role="status"]')).toContainText(`Opened ${name}`);
}

async function analyzeSuccess(page: Page) {
  await page.getByRole('button', { name: 'Analyze depth' }).click();
  await expect(page.getByText('Depth ready', { exact: true })).toBeVisible({ timeout: 60_000 });
}

const setConfig = (page: Page, patch: Record<string, unknown>) =>
  page.evaluate((p) => Object.assign((window as any).__harness.config, p), patch);

const countPosts = (page: Page, kind: 'depth' | 'render', type: string) =>
  page.evaluate(
    ([k, t]) => {
      const h = (window as any).__harness;
      const posts = k === 'depth' ? h.depthPosts : h.renderPosts;
      return posts.filter((p: any) => p.type === t).length;
    },
    [kind, type] as const,
  );

const canvasHash = (page: Page) =>
  page.evaluate(() => {
    const canvas = document.querySelector('canvas.photo') as HTMLCanvasElement;
    const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    let hash = 2166136261;
    for (let i = 0; i < data.length; i += 4) {
      hash ^= data[i];
      hash = Math.imul(hash, 16777619);
      hash ^= data[i + 1];
      hash = Math.imul(hash, 16777619);
      hash ^= data[i + 2];
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  });

const waitPreviewsSettled = async (page: Page) => {
  await page.waitForTimeout(50);
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const h = (window as any).__harness;
          const last = h.renderPosts.filter((p: any) => p.type === 'PREVIEW').at(-1);
          return !!last && last.purpose === 'settled' && h.frameReplies.some((r: any) => r.requestId === last.requestId);
        }),
      { timeout: 15_000 },
    )
    .toBe(true);
};

const holdFirstLut = async (page: Page) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markHit!: () => void;
  const hit = new Promise<void>((resolve) => {
    markHit = resolve;
  });
  let first = true;
  await page.route('**/luts/*.bin', async (route) => {
    if (first) {
      first = false;
      markHit();
      try {
        await gate;
        await route.continue();
      } catch {
        /* request aborted by a terminated worker */
      }
    } else {
      try {
        await route.continue();
      } catch {
        /* noop */
      }
    }
  });
  return { hit, release };
};

test('delayed or mismatched DEPTH replies are discarded before caching or forwarding', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await setupDepthHarness(page);
  await page.goto('/');
  await openSample(page);
  await page.getByLabel('Lens blur').check();
  await setConfig(page, { inferHold: true });
  await page.getByRole('button', { name: 'Analyze depth' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__harness.pendingInfers.length)).toBe(1);

  // A reply tagged with the wrong imageId must not be cached/forwarded.
  await page.evaluate(() => (window as any).__harness.releaseInfers({ imageId: 999999, value: 0.9 }));
  await page.waitForTimeout(150);
  expect(await countPosts(page, 'render', 'SET_DEPTH')).toBe(0);
  await expect(page.getByText('Depth ready', { exact: true })).toHaveCount(0);
  await expect(page.locator('.error-banner')).toHaveCount(0);

  // Retry succeeds on the same photo.
  await setConfig(page, { inferHold: false });
  await analyzeSuccess(page);

  // A delayed reply from the previous photo is ignored after switching photos.
  await page.getByLabel('Lens blur').uncheck();
  await page.getByLabel('Lens blur').check();
  await setConfig(page, { inferHold: true });
  await page.getByRole('button', { name: 'Analyze depth' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__harness.pendingInfers.length)).toBe(1);
  const before = await countPosts(page, 'render', 'SET_DEPTH');
  await dropPhoto(page, 'second.jpg');
  await page.evaluate(() => (window as any).__harness.releaseInfers());
  await page.waitForTimeout(150);
  expect(await countPosts(page, 'render', 'SET_DEPTH')).toBe(before);
  await expect(page.getByText('Depth ready', { exact: true })).toHaveCount(0);
  await expect(page.locator('.error-banner')).toHaveCount(0);

  // The new photo analyzes cleanly.
  await setConfig(page, { inferHold: false });
  await page.getByLabel('Lens blur').check();
  await analyzeSuccess(page);
  expect(errors).toEqual([]);
});

test('cancel during model load rejects cleanly and allows a retry', async ({ page }) => {
  await setupDepthHarness(page);
  await page.goto('/');
  await openSample(page);
  await page.getByLabel('Lens blur').check();
  await setConfig(page, { loadHold: true });
  await page.getByRole('button', { name: 'Analyze depth' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__harness.pendingLoads.length)).toBe(1);

  // Lens off cancels the pending load; a stale LOADED reply must be ignored.
  await page.getByLabel('Lens blur').uncheck();
  await page.evaluate(() => (window as any).__harness.releaseLoads());
  await page.waitForTimeout(150);
  expect(await page.evaluate(() => (window as any).__harness.depthWorkers[0].terminated)).toBe(true);
  await expect(page.locator('.error-banner')).toHaveCount(0);

  // Re-enabling Lens and retrying starts a fresh load and succeeds.
  await page.getByLabel('Lens blur').check();
  await setConfig(page, { loadHold: false });
  await analyzeSuccess(page);

  // Clear also cancels a pending load without errors.
  await page.getByLabel('Lens blur').uncheck();
  await page.getByLabel('Lens blur').check();
  await setConfig(page, { loadHold: true });
  await page.getByRole('button', { name: 'Analyze depth' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__harness.pendingLoads.length)).toBe(1);
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Try a sample photo' })).toBeVisible();
  await page.evaluate(() => (window as any).__harness.releaseLoads());
  await expect(page.locator('.error-banner')).toHaveCount(0);
});

test('Lens off via undo cancels work, clears depth and leaves invalid comparison modes', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await setupDepthHarness(page);
  await page.goto('/');
  await openSample(page);
  await page.getByLabel('Lens blur').check();
  await setConfig(page, { inferHold: true });
  await page.getByRole('button', { name: 'Analyze depth' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__harness.pendingInfers.length)).toBe(1);

  // Undo returns to lens-off while inference is pending.
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByLabel('Lens blur')).not.toBeChecked();
  await page.evaluate(() => (window as any).__harness.releaseInfers());
  await page.waitForTimeout(150);
  expect(await countPosts(page, 'render', 'SET_DEPTH')).toBe(0);
  await expect(page.getByText('Depth ready', { exact: true })).toHaveCount(0);
  await expect(page.locator('.error-banner')).toHaveCount(0);

  // Analyze again, start a focus sample, switch to Depth map, then undo Lens off.
  await page.getByLabel('Lens blur').check();
  await setConfig(page, { inferHold: false });
  await analyzeSuccess(page);
  await setConfig(page, { depthValueHold: true });
  const canvas = page.locator('canvas.photo');
  const box = (await canvas.boundingBox())!;
  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await expect.poll(() => page.evaluate(() => (window as any).__harness.renderPosts.some((p: any) => p.type === 'DEPTH_SAMPLE'))).toBe(true);
  await page.getByRole('button', { name: 'Depth map' }).click();
  await expect(canvas).toHaveAttribute('aria-label', 'Depth map');

  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByLabel('Lens blur')).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'Depth map' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Lens only' })).toHaveCount(0);
  await expect(canvas).toHaveAttribute('aria-label', 'Filtered photo');
  await setConfig(page, { depthValueHold: false });
  await page.evaluate(() => (window as any).__harness.releaseDepthValues());
  await page.waitForTimeout(150);
  await expect(page.locator('p[role="status"]')).not.toContainText('Focus updated.');
  await expect(page.locator('.error-banner')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('Lens on reuses the depth map across recipe, stock, lens, aperture and framing changes', async ({ page }) => {
  await setupDepthHarness(page);
  await page.goto('/');
  await openSample(page);
  await page.getByRole('button', { name: 'Pocket 35' }).click();
  await page.getByLabel('Lens blur').check();
  await analyzeSuccess(page);
  const before = {
    loads: await countPosts(page, 'depth', 'LOAD'),
    infers: await countPosts(page, 'depth', 'INFER'),
  };

  await page.getByRole('button', { name: 'Night Compact' }).click();
  await page.getByRole('button', { name: 'Vivid Slide 50' }).click();
  await page.getByLabel('Lens profile').selectOption('prime-50');
  const aperture = page.getByLabel('Aperture');
  await aperture.fill('5.6');
  await aperture.blur();
  await page.getByRole('button', { name: 'Match framing' }).click();
  await page.waitForTimeout(500);

  await expect(page.getByText('Depth ready', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Lens only' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Depth map' })).toBeVisible();
  expect(await countPosts(page, 'depth', 'LOAD')).toBe(before.loads);
  expect(await countPosts(page, 'depth', 'INFER')).toBe(before.infers);
});

test('physical controls reuse one inference across focus, undo/redo, profile, scale, aperture and framing', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await setupDepthHarness(page);
  await page.goto('/');
  await openSample(page);

  // Legacy profiles keep the existing controls only.
  await page.getByRole('button', { name: 'Pocket 35' }).click();
  await page.getByLabel('Lens blur').check();
  await expect(page.getByLabel('Virtual nearest distance')).toHaveCount(0);
  await expect(page.getByText(/^Format:/)).toHaveCount(0);
  await page.getByLabel('Lens blur').uncheck();

  await page.getByRole('button', { name: 'Rangefinder 35 Kit' }).click();
  await expect(page.getByText(/Lens blur → Analyze depth/)).toBeVisible();
  await page.getByLabel('Lens blur').check();
  await expect(page.getByText(/Format: 36×24 mm · Actual focal length: 35 mm · f-number: f\/1\.4/)).toBeVisible();
  await expect(page.getByText(/Depth is relative, not measured metres/)).toBeVisible();
  const near = page.getByLabel('Virtual nearest distance');
  await expect(near).toBeVisible();
  await expect(near).toHaveAttribute('min', '0.7');

  await analyzeSuccess(page);
  const before = {
    loads: await countPosts(page, 'depth', 'LOAD'),
    infers: await countPosts(page, 'depth', 'INFER'),
  };
  expect(before).toEqual({ loads: 1, infers: 1 });

  const canvas = page.locator('canvas.photo');
  const box = (await canvas.boundingBox())!;
  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await expect(page.locator('p[role="status"]')).toContainText('Focus updated.');
  await expect(page.getByText(/Virtual focus: 2\.4 m/)).toBeVisible();

  await near.fill('2.4');
  await near.blur();
  await page.getByLabel('Lens profile').selectOption('prime-65-mf');
  await expect(page.getByText(/Format: 43\.8 mm sensor width · Actual focal length: 65 mm · f-number: f\/2\.8/)).toBeVisible();
  await expect(near).toHaveAttribute('min', '0.75');
  const aperture = page.getByLabel('Aperture');
  await aperture.fill('5.6');
  await aperture.blur();
  await page.getByRole('button', { name: 'Match framing' }).click();
  await page.getByRole('button', { name: 'Undo' }).click();
  await page.getByRole('button', { name: 'Redo' }).click();
  await page.waitForTimeout(300);

  await expect(page.getByText('Depth ready', { exact: true })).toBeVisible();
  expect(await countPosts(page, 'depth', 'LOAD')).toBe(before.loads);
  expect(await countPosts(page, 'depth', 'INFER')).toBe(before.infers);

  // Disabling Lens and changing photos still discard the analyzed map.
  await page.getByLabel('Lens blur').uncheck();
  await expect(page.getByText('Depth ready', { exact: true })).toHaveCount(0);
  await page.getByLabel('Lens blur').check();
  await expect(page.getByRole('button', { name: 'Analyze depth' })).toBeVisible();
  await analyzeSuccess(page);
  await dropPhoto(page, 'second.jpg');
  await expect(page.getByLabel('Lens blur')).not.toBeChecked();
  await expect(page.getByText('Depth ready', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Analyze depth' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('physical virtual focus shows infinity for zero inverse depth', async ({ page }) => {
  await setupDepthHarness(page);
  await page.goto('/');
  await openSample(page);
  await page.getByRole('button', { name: 'Medium Format 65 Kit' }).click();
  await page.getByLabel('Lens blur').check();
  await expect(page.getByText(/Format: 43\.8×32\.9 mm · Actual focal length: 65 mm · f-number: f\/2\.8/)).toBeVisible();
  await expect(page.getByLabel('Virtual nearest distance')).toHaveAttribute('min', '0.75');
  await setConfig(page, { inferHold: true });
  await page.getByRole('button', { name: 'Analyze depth' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__harness.pendingInfers.length)).toBe(1);
  await page.evaluate(() => (window as any).__harness.releaseInfers({ value: 0 }));
  await expect(page.getByText('Depth ready', { exact: true })).toBeVisible();
  const canvas = page.locator('canvas.photo');
  const box = (await canvas.boundingBox())!;
  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await expect(page.locator('p[role="status"]')).toContainText('Focus updated.');
  await expect(page.getByText(/Virtual focus: ∞/)).toBeVisible();
});

test('model/worker failure keeps the film edit, exports film-only, and retries cleanly', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await setupDepthHarness(page);
  await page.goto('/');
  await openSample(page);
  await page.getByRole('button', { name: 'Pocket 35' }).click();
  await page.getByLabel('Lens blur').check();
  await setConfig(page, { failLoadQueue: ['depth-error', 'worker'] });

  await page.getByRole('button', { name: 'Analyze depth' }).click();
  await expect(page.locator('.error-banner')).toBeVisible();
  await expect(page.locator('.error-banner')).toContainText(/your film edit is kept/i);
  await expect(page.getByRole('button', { name: 'Pocket 35' })).toHaveAttribute('aria-pressed', 'true');

  // Film-only export works while depth is unavailable.
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const sizeValues = await page.getByLabel('Size').locator('option').evaluateAll((els) =>
    els.map((e) => (e as HTMLOptionElement).value),
  );
  if (sizeValues.includes('web')) await page.getByLabel('Size').selectOption('web');
  const download = page.waitForEvent('download', { timeout: 120_000 });
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await expect(page.getByRole('link', { name: /^Save / })).toBeVisible({ timeout: 120_000 });
  await page.getByRole('link', { name: /^Save / }).click();
  expect(await (await download).path()).toBeTruthy();
  await page.getByRole('button', { name: 'Close' }).click();

  // Retry after a dead worker fails once more, then succeeds on a fresh worker.
  const workersBefore = await page.evaluate(() => (window as any).__harness.depthWorkers.length);
  await page.getByRole('button', { name: 'Analyze depth' }).click();
  await expect(page.locator('.error-banner')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Analyze depth' })).toBeEnabled();
  await analyzeSuccess(page);
  const workersAfter = await page.evaluate(() => (window as any).__harness.depthWorkers.length);
  expect(workersAfter).toBeGreaterThan(workersBefore);
  expect(errors).toEqual([]);
});

/* ----- failing reproductions for T2 depth scoping defects ----- */

test('repro: fast-path CLEAR_DEPTH overtakes queued SET_DEPTH', async ({ page }) => {
  await setupDepthHarness(page);
  const lut = await holdFirstLut(page);
  await page.goto('/');
  await openSample(page);
  await lut.hit;

  // The render worker is busy awaiting a held LUT fetch; queue SET_DEPTH then
  // shortcut CLEAR_DEPTH on the fast path, exactly like Lens off during a render.
  await page.evaluate(() => {
    const h = (window as any).__harness;
    const proxy = h.renderWorkers.find((w: any) => !w.terminated) ?? h.renderWorkers[0];
    const imageId = h.renderPosts.find((p: any) => p.type === 'OPEN')?.imageId ?? 1;
    h.sampleReplies = [];
    proxy.addEventListener('message', (ev: any) => {
      if (ev.data?.type === 'DEPTH_VALUE') h.sampleReplies.push(ev.data);
    });
    proxy.postMessage({
      type: 'SET_DEPTH', imageId, width: 4, height: 4, data: new Float32Array(16).fill(0.5),
    });
    proxy.postMessage({ type: 'CLEAR_DEPTH', imageId });
    proxy.postMessage({
      type: 'DEPTH_SAMPLE', requestId: 900001, imageId, u: 0.5, v: 0.5, radius: 0.02,
    });
  });
  lut.release();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const h = (window as any).__harness;
        return h.sampleReplies.find((r: any) => r.requestId === 900001)?.value ?? 'pending';
      }),
    { timeout: 15_000 },
  )
    .not.toBe('pending');
  const value = await page.evaluate(() => {
    const h = (window as any).__harness;
    return h.sampleReplies.find((r: any) => r.requestId === 900001)?.value;
  });
  expect(String(value)).toBe('NaN');
});

test('repro: Undo lens-off from Lens only does not dispatch a film-stripped preview', async ({ page }) => {
  await setupDepthHarness(page);
  await page.goto('/');
  await openSample(page);
  await waitPreviewsSettled(page);
  await page.getByRole('button', { name: 'Pocket 35' }).click();
  await waitPreviewsSettled(page);
  await page.getByLabel('Lens blur').check();
  await waitPreviewsSettled(page);
  await analyzeSuccess(page);
  await page.getByRole('button', { name: 'Lens only' }).click();
  await expect(page.getByRole('button', { name: 'Lens only' })).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(300);
  const before = await page.evaluate(() => (window as any).__harness.renderPosts.length);

  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByLabel('Lens blur')).not.toBeChecked();
  await page.waitForTimeout(250);
  const stale = await page.evaluate((n) => {
    const h = (window as any).__harness;
    return h.renderPosts
      .slice(n)
      .filter((p: any) => p.type === 'PREVIEW' && p.stockNull === true);
  }, before);
  expect(stale).toEqual([]);
});

test('repro: superseded drag preview is closed instead of painted during debounce', async ({ page }) => {
  await setupDepthHarness(page);
  await page.goto('/');
  await openSample(page);
  await waitPreviewsSettled(page);
  await page.getByRole('button', { name: 'Pocket 35' }).click();
  await waitPreviewsSettled(page);
  await page.getByLabel('Lens blur').check();
  await waitPreviewsSettled(page);
  await analyzeSuccess(page);
  await waitPreviewsSettled(page);
  const before = await canvasHash(page);
  await setConfig(page, { frameHold: true });

  const beforePosts = await page.evaluate(() => (window as any).__harness.renderPosts.length);
  await page.getByRole('button', { name: 'Lens only' }).click();
  const timing = await page.evaluate(async (n) => {
    const h = (window as any).__harness;
    const started = performance.now();
    let preview: any = null;
    while (!preview) {
      preview = h.renderPosts.slice(n).find((p: any) => p.type === 'PREVIEW');
      if (preview) break;
      if (performance.now() - started > 1000) throw new Error('no PREVIEW posted after Lens only');
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const afterBtn = [...document.querySelectorAll('button')].find(
      (b) => b.textContent === 'After',
    ) as HTMLButtonElement;
    const clickAt = performance.now();
    afterBtn.click();
    while (afterBtn.getAttribute('aria-pressed') !== 'true') {
      if (performance.now() - started > 1500) throw new Error('After mode did not commit');
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    const frameWait = performance.now();
    while (h.pendingFrames.length === 0) {
      if (performance.now() - frameWait > 900) throw new Error('held FRAME never arrived');
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const previews = h.renderPosts.slice(n).filter((p: any) => p.type === 'PREVIEW').length;
    const frame = h.pendingFrames.shift();
    frame.release();
    return {
      effectToClick: clickAt - preview.postedAt,
      previews,
    };
  }, beforePosts);
  expect(timing.effectToClick).toBeLessThan(120);
  expect(timing.previews).toBe(1);

  // The 200 ms settled preview is still held; the canvas must keep its old frame.
  await page.waitForTimeout(400);
  expect(await canvasHash(page)).toBe(before);
});

test('repro: delayed LOAD_PROGRESS after LOADED does not overwrite Analyzing status', async ({ page }) => {
  await setupDepthHarness(page);
  await page.goto('/');
  await openSample(page);
  await waitPreviewsSettled(page);
  await page.getByLabel('Lens blur').check();
  await waitPreviewsSettled(page);
  await setConfig(page, { inferHold: true });
  await page.getByRole('button', { name: 'Analyze depth' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__harness.pendingInfers.length)).toBe(1);
  await expect(page.getByText('Analyzing depth…', { exact: true })).toBeVisible();

  await page.evaluate(() => {
    const h = (window as any).__harness;
    const worker = h.depthWorkers[h.depthWorkers.length - 1];
    worker.emit({ type: 'LOAD_PROGRESS', loaded: 1, total: 2 });
  });
  await page.waitForTimeout(100);
  await expect(page.getByText(/Downloading depth model/)).toHaveCount(0);
  await expect(page.getByText('Analyzing depth…', { exact: true })).toBeVisible();
});

test('repro: depth-map preview bitmap raced with cancelDepthWork is closed', async ({ page }) => {
  await setupDepthHarness(page);
  await page.goto('/');
  await openSample(page);
  await waitPreviewsSettled(page);
  await page.getByLabel('Lens blur').check();
  await waitPreviewsSettled(page);
  await analyzeSuccess(page);
  await waitPreviewsSettled(page);
  await setConfig(page, { holdDepthPreview: true });

  await page.getByRole('button', { name: 'Depth map' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__harness.pendingBitmaps.length)).toBe(1);
  await page.evaluate(() => {
    const h = (window as any).__harness;
    const proxy = h.renderWorkers.find((w: any) => !w.terminated);
    const post = proxy.postMessage.bind(proxy);
    proxy.postMessage = (msg: any, transfer?: Transferable[]) => {
      if (msg.type === 'CLEAR_DEPTH' && h.pendingBitmaps.length) {
        // cancelDepthWork() has bumped depthRunRef; settle createImageBitmap now.
        h.pendingBitmaps.shift().release();
      }
      return post(msg, transfer);
    };
  });
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Undo') as any;
    const key = Object.keys(btn).find((k) => k.startsWith('__reactProps$'));
    btn[key].onClick();
  });
  await expect(page.getByLabel('Lens blur')).not.toBeChecked();
  await expect.poll(() => page.evaluate(() => (window as any).__harness.createdBitmaps.length)).toBeGreaterThan(0);
  await page.waitForTimeout(100);
  const closed = await page.evaluate(() => (window as any).__harness.createdBitmaps[0].closed);
  expect(closed).toBe(true);
});

test('repro: live slider drag keeps its in-flight preview across settings ticks', async ({ page }) => {
  await setupDepthHarness(page);
  await page.goto('/');
  // Use a tiny photo so the drag preview finishes well inside the 120 ms throttle window.
  const pngBase64 = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 64;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#4080c0';
    ctx.fillRect(0, 0, 64, 64);
    ctx.fillStyle = '#e0a040';
    ctx.fillRect(16, 16, 32, 32);
    return c.toDataURL('image/png').split(',')[1];
  });
  await page.locator('input[type="file"]').setInputFiles({
    name: 'tiny.png',
    mimeType: 'image/png',
    buffer: Buffer.from(pngBase64, 'base64'),
  });
  await expect(page.locator('p[role="status"]')).toContainText('Opened tiny.png');
  await page.getByRole('button', { name: 'Pocket 35' }).click();
  await waitPreviewsSettled(page);
  await page.waitForTimeout(150);
  const before = await canvasHash(page);
  await setConfig(page, { frameHold: true });
  const beforePosts = await page.evaluate(() => (window as any).__harness.renderPosts.length);
  const result = await page.evaluate(async (n) => {
    const h = (window as any).__harness;
    const input = document.querySelector('input[aria-label="Exposure"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    const set = (v: string) => {
      setter.call(input, v);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const started = performance.now();
    set('-1');
    let preview: any = null;
    while (!preview) {
      preview = h.renderPosts.slice(n).find((p: any) => p.type === 'PREVIEW');
      if (preview) break;
      if (performance.now() - started > 1000) throw new Error('no PREVIEW posted after slider input');
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    // Wait until the drag FRAME is ready (held by the proxy), then trigger another
    // settings tick inside the 120 ms drag throttle window.
    const frameWait = performance.now();
    while (h.pendingFrames.length === 0) {
      if (performance.now() - frameWait > 900) throw new Error('held FRAME never arrived');
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const elapsed = performance.now() - preview.postedAt;
    set('-2');
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const previews = h.renderPosts.slice(n).filter((p: any) => p.type === 'PREVIEW').length;
    h.pendingFrames.shift().release();
    return { previews, elapsed };
  }, beforePosts);
  expect(result.elapsed).toBeLessThan(120);
  expect(result.previews).toBe(1);

  // The released drag FRAME must paint; the later settled FRAME stays held.
  await page.waitForTimeout(350);
  expect(await canvasHash(page)).not.toBe(before);
});

test('repro: clear during in-flight export settles and resets exporting', async ({ page }) => {
  await setupDepthHarness(page);
  const lut = await holdFirstLut(page);
  await page.goto('/');
  await openSample(page);
  await lut.hit;
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__harness.renderPosts.some((p: any) => p.type === 'EXPORT')))
    .toBe(true);
  await page.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Try a sample photo' })).toBeVisible();
  lut.release();

  await openSample(page);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Export', exact: true })).toBeEnabled();
});

/* ----- T8: deterministic aperture quality and export/tile verification ----- */

async function uploadPngFixture(page: Page, name: string, base64: string) {
  await page.locator('input[type="file"]').setInputFiles({
    name, mimeType: 'image/png', buffer: Buffer.from(base64, 'base64'),
  });
  await expect(page.locator('p[role="status"]')).toContainText(`Opened ${name}`);
}

test('wide-open aperture lowers textured background contrast more than stopped-down while subject stays sharp', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await setupDepthHarness(page);
  await page.goto('/');
  const fixture = await page.evaluate(() => {
    const w = 800, h = 600;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d')!;
    for (let y = 0; y < h; y += 4) {
      for (let x = 0; x < w; x += 4) {
        const subject = x >= w * 0.3 && x < w * 0.7 && y >= h * 0.25 && y < h * 0.75;
        const parity = ((x >> 2) + (y >> 2)) & 1;
        const v = subject ? (parity ? 230 : 25) : (parity ? 190 : 65);
        ctx.fillStyle = subject
          ? `rgb(${v},${Math.round(v * 0.75)},${Math.round(v * 0.5)})`
          : `rgb(${Math.round(v * 0.55)},${v},${Math.round(v * 0.7)})`;
        ctx.fillRect(x, y, 4, 4);
      }
    }
    return c.toDataURL('image/png').split(',')[1];
  });
  await uploadPngFixture(page, 'aperture-fixture.png', fixture);
  // Physical 65 mm kit; zero lens spatial defaults and Lens only remove vignette,
  // softness and film stock/color so the remaining difference is aperture only.
  await page.getByRole('button', { name: 'Medium Format 65 Kit' }).click();
  for (const label of ['Vignette', 'Softness']) {
    const input = page.getByLabel(label);
    await input.fill('0');
    await input.blur();
  }
  await page.getByLabel('Lens blur').check();
  await setConfig(page, { inferHold: true });
  await page.getByRole('button', { name: 'Analyze depth' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__harness.pendingInfers.length)).toBe(1);
  await page.evaluate(() => {
    const h = (window as any).__harness;
    const rec = h.pendingInfers[0];
    const w = rec.width, ht = rec.height;
    const data = new Float32Array(w * ht);
    for (let y = 0; y < ht; y++) {
      for (let x = 0; x < w; x++) {
        const subject = x >= w * 0.3 && x < w * 0.7 && y >= ht * 0.25 && y < ht * 0.75;
        data[y * w + x] = subject ? 0.9 : 0.15;
      }
    }
    h.releaseInfers({ data });
  });
  await expect(page.getByText('Depth ready', { exact: true })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Lens only' }).click();
  const canvas = page.locator('canvas.photo');
  const box = (await canvas.boundingBox())!;
  await canvas.click({ position: { x: box.width * 0.5, y: box.height * 0.5 } });
  await expect(page.locator('p[role="status"]')).toContainText('Focus updated.');
  await waitPreviewsSettled(page);

  const contrastAt = async (fNumber: string) => {
    const aperture = page.getByLabel('Aperture');
    await aperture.fill(fNumber);
    await aperture.blur();
    await waitPreviewsSettled(page);
    await page.waitForTimeout(100);
    return page.evaluate(() => {
      const c = document.querySelector('canvas.photo') as HTMLCanvasElement;
      const ctx = c.getContext('2d')!;
      const contrast = (x0: number, y0: number, x1: number, y1: number) => {
        const d = ctx.getImageData(
          Math.floor(x0 * c.width), Math.floor(y0 * c.height),
          Math.floor((x1 - x0) * c.width), Math.floor((y1 - y0) * c.height),
        ).data;
        let sum = 0, sq = 0, n = 0;
        for (let i = 0; i < d.length; i += 4) {
          const lum = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
          sum += lum; sq += lum * lum; n++;
        }
        const mean = sum / n;
        return Math.sqrt(Math.max(0, sq / n - mean * mean));
      };
      return { bg: contrast(0.04, 0.25, 0.24, 0.75), subj: contrast(0.38, 0.33, 0.62, 0.67) };
    });
  };
  const wide = await contrastAt('2.8');
  const stopped = await contrastAt('22');
  expect(wide.bg).toBeLessThan(stopped.bg * 0.75);
  expect(wide.subj).toBeGreaterThan(stopped.subj * 0.9);
  expect(errors).toEqual([]);
});

test('export crossing a 512 px tile boundary keeps the preview overlay out of saved pixels', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await setupDepthHarness(page);
  await page.goto('/');
  // 800×600 so the untiled settled preview is native-size and can be compared
  // pixel-for-pixel with the 2×2 tiled export (boundaries at x=512 and y=512).
  const fixture = await page.evaluate(() => {
    const w = 800, h = 600;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d')!;
    const img = ctx.createImageData(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const light = (((x >> 4) + (y >> 4)) & 1) === 0;
        img.data[i] = light ? 235 : 20;
        img.data[i + 1] = light ? 225 : 30;
        img.data[i + 2] = light ? 205 : 45;
        img.data[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return c.toDataURL('image/png').split(',')[1];
  });
  await uploadPngFixture(page, 'tile-overlay-fixture.png', fixture);
  await page.getByRole('button', { name: 'Rangefinder 35 Kit' }).click();
  const grain = page.getByLabel('Grain');
  await grain.fill('0');
  await grain.blur();
  await page.getByLabel('Lens blur').check();
  await setConfig(page, { inferHold: true });
  await page.getByRole('button', { name: 'Analyze depth' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__harness.pendingInfers.length)).toBe(1);
  await page.evaluate(() => {
    const h = (window as any).__harness;
    const rec = h.pendingInfers[0];
    const w = rec.width, ht = rec.height;
    const data = new Float32Array(w * ht);
    for (let y = 0; y < ht; y++) {
      for (let x = 0; x < w; x++) data[y * w + x] = 0.05 + 0.9 * x / (w - 1);
    }
    h.releaseInfers({ data });
  });
  await expect(page.getByText('Depth ready', { exact: true })).toBeVisible({ timeout: 60_000 });
  const canvas = page.locator('canvas.photo');
  const box = (await canvas.boundingBox())!;
  // Focus near the left edge so the x=512 boundary is strongly defocused
  // (thin-lens CoC ~4 px) while high-contrast 16 px blocks cross both seams.
  await canvas.click({ position: { x: box.width * 0.08, y: box.height * 0.5 } });
  await expect(page.locator('p[role="status"]')).toContainText('Focus updated.');
  await waitPreviewsSettled(page);
  const previewOff = await page.evaluate(() => {
    const c = document.querySelector('canvas.photo') as HTMLCanvasElement;
    const ref = new Uint8ClampedArray(c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data);
    (window as any).__tileRef = ref;
    let hash = 2166136261, nonblank = 0;
    for (let i = 0; i < ref.length; i += 4) {
      hash ^= ref[i]; hash = Math.imul(hash, 16777619);
      hash ^= ref[i + 1]; hash = Math.imul(hash, 16777619);
      hash ^= ref[i + 2]; hash = Math.imul(hash, 16777619);
      if (ref[i] + ref[i + 1] + ref[i + 2] > 0) nonblank++;
    }
    return { width: c.width, height: c.height, hash: hash >>> 0, nonblank };
  });
  expect(previewOff).toMatchObject({ width: 800, height: 600, nonblank: 480000 });
  const overlay = page.getByLabel(/Depth overlay/);
  await overlay.check();
  await waitPreviewsSettled(page);
  const previewOn = await canvasHash(page);
  expect(previewOn).not.toBe(previewOff.hash);

  const exportPng = async () => {
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('radio', { name: 'PNG' }).check();
    const oldHref = await page.getByRole('link', { name: /^Save / }).getAttribute('href', { timeout: 500 }).catch(() => null);
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    await expect.poll(async () => {
      const link = page.getByRole('link', { name: /^Save / });
      if (!(await link.count())) return null;
      const href = await link.getAttribute('href');
      return href && href !== oldHref ? href : null;
    }, { timeout: 120_000 }).not.toBeNull();
    const out = await page.evaluate(async () => {
      const link = [...document.querySelectorAll('a')].find((a) => /^Save /.test(a.textContent ?? '')) as HTMLAnchorElement;
      const blob = await (await fetch(link.href)).blob();
      const bmp = await createImageBitmap(blob);
      const width = bmp.width, height = bmp.height;
      const c = document.createElement('canvas'); c.width = width; c.height = height;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      const d = ctx.getImageData(0, 0, width, height).data;
      const ref = (window as any).__tileRef as Uint8ClampedArray;
      let hash = 2166136261, nonblank = 0, maxDiff = 0;
      for (let i = 0; i < d.length; i += 4) {
        hash ^= d[i]; hash = Math.imul(hash, 16777619);
        hash ^= d[i + 1]; hash = Math.imul(hash, 16777619);
        hash ^= d[i + 2]; hash = Math.imul(hash, 16777619);
        if (d[i] + d[i + 1] + d[i + 2] > 0) nonblank++;
        if (ref.length === d.length) {
          for (let k = 0; k < 4; k++) maxDiff = Math.max(maxDiff, Math.abs(d[i + k] - ref[i + k]));
        }
      }
      return { width, height, bytes: blob.size, hash: hash >>> 0, nonblank, maxDiff };
    });
    await page.getByRole('button', { name: 'Close' }).click();
    return out;
  };

  // The tiled export must match the untiled preview at both 512 px seams; only
  // an occasional 1 LSB float rounding difference in the box-blur accumulator
  // is allowed.
  const withOverlay = await exportPng();
  expect(withOverlay).toMatchObject({ width: 800, height: 600, nonblank: 480000 });
  expect(withOverlay.maxDiff).toBeLessThanOrEqual(1);
  expect(withOverlay.bytes).toBeGreaterThan(20_000);
  await overlay.uncheck();
  await waitPreviewsSettled(page);
  expect(await canvasHash(page)).toBe(previewOff.hash);
  const withoutOverlay = await exportPng();
  expect(withOverlay.hash).toBe(withoutOverlay.hash);
  expect(withoutOverlay).toMatchObject({ width: 800, height: 600, nonblank: 480000 });
  expect(withoutOverlay.maxDiff).toBeLessThanOrEqual(1);
  expect(errors).toEqual([]);
});
