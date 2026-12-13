import { expect, test } from '@playwright/test';

test('lens mode analyzes depth and blurs background', async ({ page }) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto('/');
  await page.getByRole('button', { name: 'Try a sample photo' }).click();
  await page.getByRole('heading', { name: 'Camera recipe' }).waitFor({ timeout: 60_000 });
  await page.waitForTimeout(2000);
  await page.getByRole('button', { name: 'Pocket 35' }).click();
  await page.waitForTimeout(1500);

  // Enable lens mode and analyze.
  await page.getByLabel('Lens blur').check();
  await expect(page.getByText('Depth model size')).toBeVisible();
  await page.getByRole('button', { name: 'Analyze depth' }).click();
  await expect(page.getByText('Depth ready', { exact: true })).toBeVisible({ timeout: 240_000 });

  // Switch to Lens only view: canvas must repaint (background blur differs).
  const lensBtn = page.getByRole('button', { name: 'Lens only' });
  await expect(lensBtn).toBeVisible();
  const before = await page.evaluate(() => {
    const c = document.querySelector('canvas.photo') as HTMLCanvasElement;
    return Array.from(c.getContext('2d')!.getImageData(0, 0, 32, 8).data.slice(0, 128));
  });
  await lensBtn.click();
  await page.waitForTimeout(3000);
  const after = await page.evaluate(() => {
    const c = document.querySelector('canvas.photo') as HTMLCanvasElement;
    return Array.from(c.getContext('2d')!.getImageData(0, 0, 32, 8).data.slice(0, 128));
  });
  expect(after.some((v, i) => Math.abs(v - (before[i] as number)) > 1)).toBe(true);
  expect(errors).toEqual([]);

  // Depth-map view: proves the on-device model ran (bright = near).
  await page.getByRole('button', { name: 'Depth map' }).click();
  await page.waitForTimeout(1500);
  const depthPx = await page.evaluate(() => {
    const c = document.querySelector('canvas.photo') as HTMLCanvasElement;
    const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let lit = 0;
    for (let i = 0; i < d.length; i += 40) if (d[i] + d[i + 1] + d[i + 2] > 60) lit++;
    return { w: c.width, lit };
  });
  expect(depthPx.w).toBeGreaterThan(0);
  expect(depthPx.lit).toBeGreaterThan(0);
});
