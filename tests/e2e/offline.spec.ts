import { expect, test } from '@playwright/test';

/**
 * Privacy gate (spec §7): after the app + required presets load, the full
 * film flow works with the network blocked. No request may carry user bytes.
 */
test('film flow works fully offline after presets load', async ({ page, context }) => {
  test.setTimeout(180_000);
  const outbound: string[] = [];
  page.on('request', (r) => outbound.push(`${r.method()} ${new URL(r.url()).pathname}`));
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  await page.goto('/');
  await page.getByRole('button', { name: 'Try a sample photo' }).click();
  await page.getByRole('heading', { name: 'Camera recipe' }).waitFor({ timeout: 60_000 });
  await page.waitForTimeout(2000);
  await page.getByRole('button', { name: 'Night Compact' }).click();
  await page.waitForTimeout(3000);
  // Required presets are now in memory. Cut the network.
  outbound.length = 0;
  await context.route('**', (route) => route.abort());

  // Adjust, compare, and export while offline.
  await page.getByRole('button', { name: 'Split' }).click();
  const split = page.getByLabel('Split position');
  await split.fill('25');
  await page.waitForTimeout(2500);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const download = page.waitForEvent('download', { timeout: 120_000 });
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await expect(page.getByRole('link', { name: /^Save / })).toBeVisible({ timeout: 120_000 });
  const saveHref = await page.getByRole('link', { name: /^Save / }).getAttribute('href');
  expect(saveHref?.startsWith('blob:')).toBe(true);
  await page.getByRole('link', { name: /^Save / }).click();
  const dl = await download;
  expect(await dl.path()).toBeTruthy();

  // While offline, nothing left the device (only blob: save, no fetches).
  expect(outbound).toEqual([]);
  expect(errors).toEqual([]);
});
