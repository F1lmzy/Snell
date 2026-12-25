import { expect, test, type Page } from '@playwright/test';

/** Pure resolver coverage via Vite so catalog `import.meta.glob`/JSON loading match the app. */
async function openResolver(page: Page) {
  await page.route(/\/$/, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }),
  );
  await page.goto('/');
}

test('paired recipes select kit defaults in one change and preserve lens session state', async ({ page }) => {
  await openResolver(page);
  const r = await page.evaluate(async () => {
    const m: any = await import('/src/presets/resolve.ts');
    const base = m.defaultSettings();
    const start = {
      ...base,
      overrides: { grain: 80 },
      lens: { ...base.lens, enabled: true, profileId: 'prime-50', focalMm: 50, aperture: 5.6, focus: 0.37, framing: 'match', overlay: true },
    };
    return {
      start,
      paired: m.applyRecipe(start, 'rangefinder-35-kit'),
      medium: m.applyRecipe(start, 'medium-format-65-kit'),
      unpaired: m.applyRecipe(start, 'pocket-35'),
      thumbnailLike: m.applyRecipe({ ...base, lens: { ...base.lens, enabled: false } }, 'rangefinder-35-kit'),
      unknownSame: m.applyRecipe(start, 'not-a-recipe') === start,
    };
  });

  expect(r.start.lens.profileId).toBe('prime-50');
  expect(r.paired).toMatchObject({ recipeId: 'rangefinder-35-kit', cameraId: 'rangefinder-35', stockId: 'sunny-200', overrides: {} });
  expect(r.paired.lens).toMatchObject({
    enabled: true, profileId: 'prime-35-rf', focalMm: 35, aperture: 1.4,
    focus: 0.37, framing: 'match', overlay: true,
  });
  expect(r.medium.lens).toMatchObject({
    profileId: 'prime-65-mf', focalMm: 65, aperture: 2.8,
    enabled: true, focus: 0.37, framing: 'match', overlay: true,
  });
  // Unpaired recipes keep whatever lens the user had selected.
  expect(r.unpaired.cameraId).toBe('pocket-35');
  expect(r.unpaired.stockId).toBe('portrait-400');
  expect(r.unpaired.lens).toEqual(r.start.lens);
  // Thumbnail/recipe previews with Lens off never flip it on.
  expect(r.thumbnailLike.lens).toMatchObject({ enabled: false, profileId: 'prime-35-rf', focalMm: 35, aperture: 1.4 });
  expect(r.unknownSame).toBe(true);
});

test('reset restores paired kit lens defaults while stock swaps leave lens state alone', async ({ page }) => {
  await openResolver(page);
  const r = await page.evaluate(async () => {
    const m: any = await import('/src/presets/resolve.ts');
    const kitBase = m.applyRecipe(m.defaultSettings(), 'rangefinder-35-kit');
    const drifted = {
      ...kitBase,
      stockId: 'vivid-slide-50', exposureEv: 1.2, warmth: -20, strength: 60,
      overrides: { grain: 75, vignette: 50 },
      lens: { ...kitBase.lens, enabled: true, profileId: 'prime-50', focalMm: 50, aperture: 8, focus: 0.22, framing: 'match', overlay: true },
    };
    const unpairedBase = m.applyRecipe(m.defaultSettings(), 'pocket-35');
    const unpaired = {
      ...unpairedBase, stockId: 'sunny-200', exposureEv: -1, overrides: { grain: 10 },
      lens: { ...unpairedBase.lens, enabled: true, profileId: 'prime-85', focalMm: 85, aperture: 4, focus: 0.8, framing: 'match', overlay: true },
    };
    return {
      drifted,
      swapped: m.swapStock(drifted, 'portrait-400'),
      resetPaired: m.resetToRecipe(drifted),
      unpairedLens: unpaired.lens,
      resetUnpaired: m.resetToRecipe(unpaired),
    };
  });

  expect(r.swapped.stockId).toBe('portrait-400');
  expect(r.swapped.recipeId).toBe('rangefinder-35-kit');
  expect(r.swapped.cameraId).toBe('rangefinder-35');
  expect(r.swapped.overrides).toEqual(r.drifted.overrides);
  expect(r.swapped.lens).toEqual(r.drifted.lens);
  expect(r.swapped.exposureEv).toBe(r.drifted.exposureEv);

  expect(r.resetPaired).toMatchObject({
    recipeId: 'rangefinder-35-kit', cameraId: 'rangefinder-35', stockId: 'sunny-200',
    exposureEv: 0, warmth: 0, strength: 100, overrides: {},
  });
  expect(r.resetPaired.lens).toMatchObject({
    enabled: true, profileId: 'prime-35-rf', focalMm: 35, aperture: 1.4,
    focus: 0.22, framing: 'match', overlay: true,
  });
  // Unpaired recipes retain the manual lens selection on reset.
  expect(r.resetUnpaired).toMatchObject({
    recipeId: 'pocket-35', cameraId: 'pocket-35', stockId: 'portrait-400', exposureEv: 0, overrides: {},
  });
  expect(r.resetUnpaired.lens).toEqual(r.unpairedLens);
});

test('thin-lens parameters are emitted only when opted-in, enabled and depth-ready', async ({ page }) => {
  await openResolver(page);
  const r = await page.evaluate(async () => {
    const m: any = await import('/src/presets/resolve.ts');
    const cat: any = await import('/src/presets/catalog.ts');
    const ctx = (depthAvailable = true) => ({ sourceWidth: 4000, sourceHeight: 3000, focal35mm: 26, depthAvailable });

    const kit = m.applyRecipe(m.defaultSettings(), 'rangefinder-35-kit');
    const enabled = { ...kit, lens: { ...kit.lens, enabled: true, focus: 0.4 } };
    const rfKeep = m.resolveSettings(enabled, ctx());
    const noDepth = m.resolveSettings(enabled, ctx(false));
    const disabled = m.resolveSettings({ ...enabled, lens: { ...enabled.lens, enabled: false } }, ctx());

    const mf = m.applyRecipe(m.defaultSettings(), 'medium-format-65-kit');
    const mfKeep = m.resolveSettings({ ...mf, lens: { ...mf.lens, enabled: true } }, ctx());

    // Manual selection on a full-frame, unpaired camera still uses the lens sensor width.
    const manual = { ...kit, lens: { ...kit.lens, enabled: true, profileId: 'prime-65-mf', focalMm: 65, aperture: 4 } };
    const manualLens = m.resolveSettings(manual, ctx()).engine.lens;

    const legacy = m.applyRecipe(m.defaultSettings(), 'pocket-35');
    const legacyLens = m.resolveSettings(
      { ...legacy, lens: { ...legacy.lens, enabled: true, profileId: 'prime-35', focalMm: 35, aperture: 2.8 } },
      ctx(),
    ).engine.lens;

    const nearOverride = m.resolveSettings({ ...enabled, lens: { ...enabled.lens, nearM: 2.4 } }, ctx()).engine.lens.thinLens;
    const nearClamped = m.resolveSettings({ ...enabled, lens: { ...enabled.lens, nearM: 0.2 } }, ctx()).engine.lens.thinLens;
    const lensProfile = cat.catalog.lenses.find((l: any) => l.id === 'prime-35-rf');
    const oldMinFocus = lensProfile.minFocusM;
    lensProfile.minFocusM = 1.6;
    const minFocusBound = m.resolveSettings(enabled, ctx()).engine.lens.thinLens;
    lensProfile.minFocusM = oldMinFocus;

    return {
      rfKeep: rfKeep.engine.lens, noDepth: noDepth.engine.lens, disabled: disabled.engine.lens,
      mfKeep: mfKeep.engine.lens, manualLens, legacyLens,
      legacyHasThinLens: Object.prototype.hasOwnProperty.call(legacyLens, 'thinLens'),
      legacyJson: JSON.stringify(legacyLens),
      nearOverride, nearClamped, minFocusBound,
    };
  });

  expect(r.rfKeep.thinLens).toEqual({ focalMm: 35, fNumber: 1.4, gateWidthMm: 36, nearM: 1.2 });
  expect(r.rfKeep.focus).toBe(0.4);
  expect(r.noDepth).toBeNull();
  expect(r.disabled).toBeNull();
  // Physical 65 mm / 43.8 mm gate, not a 35 mm-equivalent conversion.
  expect(r.mfKeep.thinLens).toEqual({ focalMm: 65, fNumber: 2.8, gateWidthMm: 43.8, nearM: 1.2 });
  expect(r.manualLens.thinLens).toEqual({ focalMm: 65, fNumber: 4, gateWidthMm: 43.8, nearM: 1.2 });
  expect(r.legacyLens).not.toBeNull();
  expect(r.legacyHasThinLens).toBe(false);
  expect(r.legacyJson).not.toContain('thinLens');
  expect(r.legacyLens.focus).toBeCloseTo(0.6, 6);
  expect(r.nearOverride.nearM).toBe(2.4);
  expect(r.nearClamped.nearM).toBe(0.7);
  expect(r.minFocusBound.nearM).toBe(1.6);
});

test('vignette and softness defaults interpolate in log f-number space with overrides winning', async ({ page }) => {
  await openResolver(page);
  const r = await page.evaluate(async () => {
    const m: any = await import('/src/presets/resolve.ts');
    const kit = m.applyRecipe(m.defaultSettings(), 'rangefinder-35-kit');
    const withLens = (patch: any, overrides: any = {}) => ({ ...kit, overrides, lens: { ...kit.lens, enabled: true, ...patch } });
    const read = (s: any) => ({ vignette: m.defaultValue(s, 'vignette'), softness: m.defaultValue(s, 'softness') });
    const overridden = withLens({ aperture: 16 }, { vignette: 77, softness: 0 });
    const resolved = m.resolveSettings(overridden, { sourceWidth: 4000, sourceHeight: 3000, focal35mm: 26, depthAvailable: true });
    return {
      open: read(withLens({ aperture: 1.4 })),
      middle: read(withLens({ aperture: Math.sqrt(1.4 * 16) })),
      stopped: read(withLens({ aperture: 16 })),
      clampedHigh: read(withLens({ aperture: 64 })),
      legacy: read(withLens({ profileId: 'prime-35', focalMm: 35, aperture: 16 })),
      overrideDefaults: read(overridden),
      effectiveV: m.effectiveValue(overridden, 'vignette'),
      effectiveS: m.effectiveValue(overridden, 'softness'),
      engineV: resolved.engine.vignette,
      engineS: resolved.engine.softness,
    };
  });

  expect(r.open).toEqual({ vignette: 36, softness: 24 });
  expect(r.middle.vignette).toBeCloseTo(24, 10);
  expect(r.middle.softness).toBeCloseTo(16, 10);
  expect(r.stopped).toEqual({ vignette: 12, softness: 8 });
  expect(r.clampedHigh).toEqual({ vignette: 12, softness: 8 });
  expect(r.legacy).toEqual({ vignette: 20, softness: 15 });
  expect(r.overrideDefaults).toEqual({ vignette: 12, softness: 8 });
  expect(r.effectiveV).toBe(77);
  expect(r.effectiveS).toBe(0);
  expect(r.engineV).toBeCloseTo(0.77, 10);
  expect(r.engineS).toBe(0);
});

test('portrait Keep/Match framing, no-depth and legacy snapshots align without double crop', async ({ page }) => {
  await openResolver(page);
  const r = await page.evaluate(async () => {
    const m: any = await import('/src/presets/resolve.ts');
    const ctx = { sourceWidth: 3000, sourceHeight: 4000, focal35mm: 26, depthAvailable: true };
    const kit = m.applyRecipe(m.defaultSettings(), 'medium-format-65-kit');
    const enabled = { ...kit, lens: { ...kit.lens, enabled: true, focus: 0.5, framing: 'keep' } };
    const keepRes = m.resolveSettings(enabled, ctx);
    const match = { ...enabled, lens: { ...enabled.lens, framing: 'match' } };
    const node = { ...ctx, depthAvailable: false };
    const portrait = {
      ...m.defaultSettings(),
      lens: { ...m.defaultSettings().lens, enabled: true, profileId: 'prime-85', focalMm: 85, aperture: 1.2, framing: 'match' },
    };
    const portraitRes = m.resolveSettings(portrait, ctx);
    return {
      frameKeep: keepRes.frame, keepLens: keepRes.engine.lens,
      frameMatch: m.computeFrame(match, ctx), matchLens: m.resolveSettings(match, ctx).engine.lens,
      noDepthFrame: m.computeFrame(match, node), noDepthLens: m.resolveSettings(match, node).engine.lens,
      portraitFrame: m.computeFrame(portrait, ctx), portraitLens: portraitRes.engine.lens,
    };
  });

  expect(r.frameKeep).toBeNull();
  expect(r.keepLens.depthRect).toEqual([0, 0, 1, 1]);
  expect(r.keepLens.thinLens).toEqual({ focalMm: 65, fNumber: 2.8, gateWidthMm: 43.8, nearM: 1.2 });

  const k = 26 / (65 * (36 / 43.8));
  const width = Math.round(3000 * k);
  const height = Math.round(4000 * k);
  const x = Math.round((3000 - width) / 2);
  const y = Math.round((4000 - height) / 2);
  expect(r.frameMatch).toEqual({ x, y, width, height });
  expect(r.matchLens.depthRect).toEqual([x / 3000, y / 4000, (x + width) / 3000, (y + height) / 4000]);
  expect(r.matchLens.thinLens).toEqual({ focalMm: 65, fNumber: 2.8, gateWidthMm: 43.8, nearM: 1.2 });
  expect(r.noDepthFrame).toEqual(r.frameMatch);
  expect(r.noDepthLens).toBeNull();

  // Portrait orientation with the 85mm portrait lens crops symmetrically and stays legacy.
  expect(r.portraitFrame).not.toBeNull();
  expect(r.portraitFrame.x).toBeGreaterThan(0);
  expect(r.portraitFrame.y).toBeGreaterThan(0);
  expect(r.portraitFrame.x * 2 + r.portraitFrame.width).toBe(3000);
  expect(r.portraitFrame.y * 2 + r.portraitFrame.height).toBe(4000);
  expect(r.portraitLens.depthRect).toEqual([
    r.portraitFrame.x / 3000, r.portraitFrame.y / 4000,
    (r.portraitFrame.x + r.portraitFrame.width) / 3000, (r.portraitFrame.y + r.portraitFrame.height) / 4000,
  ]);
  expect(Object.prototype.hasOwnProperty.call(r.portraitLens, 'thinLens')).toBe(false);
});
