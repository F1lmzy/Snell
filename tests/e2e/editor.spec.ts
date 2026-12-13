import { expect, test } from '@playwright/test';

/** Core workflow: sample photo -> recipe -> filtered frame -> JPEG export. */
test('sample photo renders a filtered frame and exports JPEG', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Try a sample photo' }).click();
  await expect(page.getByRole('heading', { name: 'Camera recipe' })).toBeVisible({ timeout: 60_000 });
  // Wait for the first filtered/original frame to paint.
  await page.waitForFunction(
    () => {
      const c = document.querySelector('canvas.photo') as HTMLCanvasElement | null;
      if (!c || c.width === 0) return false;
      const ctx = c.getContext('2d')!;
      const d = ctx.getImageData(0, 0, Math.min(32, c.width), Math.min(8, c.height)).data;
      let sum = 0;
      for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
      return sum > 0;
    },
    { timeout: 60_000 },
  );

  // Select a recipe; the frame must stay non-blank and differ from pre-recipe pixels.
  const before = await page.evaluate(() => {
    const c = document.querySelector('canvas.photo') as HTMLCanvasElement;
    const ctx = c.getContext('2d')!;
    return Array.from(ctx.getImageData(0, 0, 16, 16).data.slice(0, 64));
  });
  await page.getByRole('button', { name: 'Disposable Flash' }).click();
  await page.waitForTimeout(2500);
  const after = await page.evaluate(() => {
    const c = document.querySelector('canvas.photo') as HTMLCanvasElement;
    const ctx = c.getContext('2d')!;
    return Array.from(ctx.getImageData(0, 0, 16, 16).data.slice(0, 64));
  });
  expect(after.some((v, i) => Math.abs(v - (before[i] as number)) > 2)).toBe(true);

  // Export JPEG (default size option).
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const sizeValues = await page.getByLabel('Size').locator('option').evaluateAll((els) =>
    els.map((e) => (e as HTMLOptionElement).value),
  );
  expect(sizeValues.length).toBeGreaterThan(0);
  if (sizeValues.includes('web')) await page.getByLabel('Size').selectOption('web');
  const download = page.waitForEvent('download', { timeout: 120_000 });
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await expect(page.getByRole('link', { name: /^Save / })).toBeVisible({ timeout: 120_000 });
  await page.getByRole('link', { name: /^Save / }).click();
  const dl = await download;
  const path = await dl.path();
  expect(path).toBeTruthy();

  // Undo/reset controls exist and work.
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('button', { name: 'Undo' })).toBeEnabled();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('button', { name: 'Disposable Flash' })).toHaveAttribute('aria-pressed', 'false');
  expect(errors.filter((e) => !/favicon/i.test(e))).toEqual([]);
});
