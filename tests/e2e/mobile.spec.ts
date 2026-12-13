import { expect, test } from '@playwright/test';

test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });

/** Small-phone layout: no page-level horizontal overflow, reachable Save. */
test('360px phone layout has no horizontal overflow', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto('/');
  await page.getByRole('button', { name: 'Try a sample photo' }).click();
  await page.getByRole('heading', { name: 'Camera recipe' }).waitFor({ timeout: 60_000 });
  await page.waitForTimeout(2500);
  await page.getByRole('button', { name: 'Pocket 35' }).click();
  await page.waitForTimeout(2500);

  const overflow = await page.evaluate(() => ({
    doc: document.scrollingElement!.scrollWidth,
    win: window.innerWidth,
  }));
  expect(overflow.doc).toBeLessThanOrEqual(overflow.win + 1);

  // Touch targets: recipe strip buttons are at least 44px tall.
  const minTarget = await page.evaluate(() => {
    const els = [...document.querySelectorAll('.thumb, .chip, .btn')];
    return Math.min(...els.map((e) => (e as HTMLElement).getBoundingClientRect().height));
  });
  expect(minTarget).toBeGreaterThanOrEqual(44);

  // Save dialog opens and shows exact output dimensions.
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText(/Output: \d+×\d+ px/)).toBeVisible();
  expect(errors).toEqual([]);
});
