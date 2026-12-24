import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

const REAL_MODEL = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../web/public/models/depthpro2-s-v1/manifest.json',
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

test('real Depth Pro 2 S: switch kits, tap focus, compare Lens only/detail and export', async ({ page }) => {
  test.setTimeout(300_000);
  test.skip(
    !existsSync(REAL_MODEL),
    'BLOCKED: local Depth Pro 2 S assets missing; review web/public/depthpro2-license.txt and run npm run prepare:depth',
  );
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto('/');
  await page.getByRole('button', { name: 'Try a sample photo' }).click();
  await page.getByRole('heading', { name: 'Camera recipe' }).waitFor({ timeout: 60_000 });
  await page.waitForTimeout(2000);
  await page.getByRole('button', { name: 'Pocket 35' }).click();
  await page.waitForTimeout(1500);

  // Enable Lens mode and run the real local research export in the worker.
  await page.getByLabel('Lens blur').check();
  await expect(page.getByText('Depth model size')).toBeVisible();
  await page.getByRole('button', { name: 'Analyze depth' }).click();
  await expect(page.getByText('Depth ready', { exact: true })).toBeVisible({ timeout: 240_000 });
  await expect(page.locator('p[role="status"]')).toContainText(/Depth ready in \d/);

  // Switch kits without discarding the inferred map.
  await page.getByRole('button', { name: 'Rangefinder 35 Kit' }).click();
  await expect(page.getByText(/Format: 36×24 mm · Actual focal length: 35 mm · f-number: f\/1\.4/)).toBeVisible();
  await expect(page.getByText('Depth ready', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Medium Format 65 Kit' }).click();
  await expect(page.getByText(/Format: 43\.8×32\.9 mm · Actual focal length: 65 mm · f-number: f\/2\.8/)).toBeVisible();
  await expect(page.getByText('Depth ready', { exact: true })).toBeVisible();

  // Tap the figure in the sample photo to focus on it.
  const canvas = page.locator('canvas.photo');
  const box = (await canvas.boundingBox())!;
  await canvas.click({ position: { x: box.width * 0.32, y: box.height * 0.55 } });
  await expect(page.locator('p[role="status"]')).toContainText('Focus updated.');
  await expect(page.getByText(/Virtual focus: (\d+\.\d m|∞)\./)).toBeVisible();
  await page.waitForTimeout(1200);

  // Lens only must repaint relative to the After film look.
  const after = await canvasHash(page);
  await page.getByRole('button', { name: 'Lens only' }).click();
  await expect(page.getByRole('button', { name: 'Lens only' })).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => canvasHash(page), { timeout: 30_000 }).not.toBe(after);

  // 1:1 detail renders a 560 px native crop and stays nonblank.
  await page.getByLabel('1:1 detail').check();
  await expect.poll(() =>
    page.evaluate(() => {
      const c = document.querySelector('canvas.photo') as HTMLCanvasElement;
      return `${c.width}x${c.height}`;
    }),
  { timeout: 30_000 }).toBe('560x560');
  const detailLit = await page.evaluate(() => {
    const c = document.querySelector('canvas.photo') as HTMLCanvasElement;
    const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let sum = 0, min = 255, max = 0;
    for (let i = 0; i < d.length; i += 64) {
      const v = (d[i] + d[i + 1] + d[i + 2]) / 3;
      sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return { mean: sum / (d.length / 64), range: max - min };
  });
  expect(detailLit.mean).toBeGreaterThan(5);
  expect(detailLit.range).toBeGreaterThan(10);
  await page.getByLabel('1:1 detail').uncheck();

  // Export the full 1600×1200 sample as PNG and confirm nonblank output.
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('radio', { name: 'PNG' }).check();
  await page.getByLabel('Size').selectOption('original');
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await expect(page.getByRole('link', { name: /^Save / })).toBeVisible({ timeout: 120_000 });
  const saved = await page.evaluate(async () => {
    const link = [...document.querySelectorAll('a')].find((a) => /^Save /.test(a.textContent ?? '')) as HTMLAnchorElement;
    const blob = await (await fetch(link.href)).blob();
    const bmp = await createImageBitmap(blob);
    const c = document.createElement('canvas');
    c.width = bmp.width;
    c.height = bmp.height;
    c.getContext('2d')!.drawImage(bmp, 0, 0);
    const width = bmp.width, height = bmp.height;
    bmp.close();
    const d = c.getContext('2d')!.getImageData(0, 0, width, height).data;
    let sum = 0, n = 0, min = 255, max = 0;
    for (let i = 0; i < d.length; i += 256) {
      const v = (d[i] + d[i + 1] + d[i + 2]) / 3;
      sum += v;
      n++;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return { width, height, bytes: blob.size, mean: sum / n, range: max - min };
  });
  expect(saved.width).toBe(1600);
  expect(saved.height).toBe(1200);
  expect(saved.bytes).toBeGreaterThan(50_000);
  expect(saved.mean).toBeGreaterThan(5);
  expect(saved.range).toBeGreaterThan(20);

  const download = page.waitForEvent('download', { timeout: 60_000 });
  await page.getByRole('link', { name: /^Save / }).click();
  expect(await (await download).path()).toBeTruthy();
  expect(errors).toEqual([]);
});
