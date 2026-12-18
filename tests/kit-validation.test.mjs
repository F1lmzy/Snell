import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateKitCatalog } from '../scripts/kit-validation.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const names = ['cameras', 'stocks', 'recipes', 'lenses'];
const readRaw = (name) => readFileSync(join(root, 'presets', `${name}.json`), 'utf8');
const rawFiles = () => Object.fromEntries(names.map((name) => [name, readRaw(name)]));
const loadCatalog = () =>
  Object.fromEntries(names.map((name) => [name, JSON.parse(readRaw(name))[name]]));
const fresh = () => structuredClone(loadCatalog());

function kitCatalog() {
  const c = fresh();
  c.cameras.find((x) => x.id === 'pocket-35').gateMm = { width: 36, height: 24 };
  c.lenses.find((x) => x.id === 'prime-50').stoppedDownDefaults = { vignette: 35, softness: 60 };
  c.recipes.find((x) => x.id === 'pocket-35').lens = { id: 'prime-50', revision: 1 };
  return c;
}

function hasError(catalog, pattern) {
  const errors = validateKitCatalog(catalog);
  assert.ok(
    errors.some((e) => pattern.test(e)),
    `expected error matching ${pattern}, got ${JSON.stringify(errors)}`,
  );
}

test('legacy fixtures pass and validation never mutates catalog files or input', () => {
  const before = rawFiles();
  const catalog = loadCatalog();
  const snapshot = structuredClone(catalog);
  assert.deepEqual(validateKitCatalog(catalog), []);
  assert.deepEqual(catalog, snapshot);
  const bad = fresh();
  bad.cameras[0].defaults.vignette = 101;
  bad.recipes[0].camera.revision = 99;
  assert.ok(validateKitCatalog(bad).length > 0);
  assert.deepEqual(rawFiles(), before);
});

test('optional gate, lens ref and stopped-down defaults pass when coherent', () => {
  assert.deepEqual(validateKitCatalog(kitCatalog()), []);
});

test('unique ids are enforced in every collection for ID-only lookup', () => {
  for (const key of names) {
    const c = fresh();
    c[key].push({ ...structuredClone(c[key][0]), revision: 2 });
    hasError(c, /duplicate id/);
  }
});

test('recipe references require exact revision pins', () => {
  const cases = [
    [(c) => { c.recipes[0].camera.revision = 2; }, /dangling camera ref/],
    [(c) => { c.recipes[0].stock.revision = 2; }, /dangling stock ref/],
    [(c) => { c.recipes[0].lens = { id: 'prime-50', revision: 2 }; }, /dangling lens ref/],
    [(c) => { c.recipes[0].lens = { id: 'prime-50', revision: 1.5 }; }, /bad lens ref/],
    [(c) => { c.cameras[0].revision = 0; }, /bad revision/],
  ];
  for (const [mutate, pattern] of cases) {
    const c = fresh();
    mutate(c);
    hasError(c, pattern);
  }
});

test('gate dimensions and paired sensor-width agreement are validated', () => {
  for (const patch of [{ width: 0 }, { height: -1 }, { width: Number.POSITIVE_INFINITY }, { height: Number.NaN }]) {
    const c = kitCatalog();
    Object.assign(c.cameras.find((x) => x.id === 'pocket-35').gateMm, patch);
    hasError(c, /gateMm width\/height must be positive finite/);
  }
  const mismatch = kitCatalog();
  mismatch.lenses.find((x) => x.id === 'prime-50').sensorWidthMm = 24;
  hasError(mismatch, /does not match lens prime-50 sensorWidthMm/);
  const missingGate = kitCatalog();
  delete missingGate.cameras.find((x) => x.id === 'pocket-35').gateMm;
  hasError(missingGate, /lens pairing requires camera pocket-35 gateMm/);
});

test('bounded controls reject out-of-range and non-finite values', () => {
  const cases = [
    [(c) => { c.cameras[0].defaults.bloom = 101; }, /defaults\.bloom out of 0\.\.100/],
    [(c) => { c.lenses[0].defaults.vignette = -1; }, /defaults\.vignette out of 0\.\.100/],
    [(c) => { c.stocks[0].defaults.grain = 101; }, /defaults\.grain out of 0\.\.100/],
    [(c) => { c.lenses[0].stoppedDownDefaults = { vignette: 120, softness: 10 }; }, /stoppedDownDefaults\.vignette/],
    [(c) => { c.lenses[0].stoppedDownDefaults = { vignette: 10, softness: Number.NaN }; }, /stoppedDownDefaults\.softness/],
  ];
  for (const [mutate, pattern] of cases) {
    const c = fresh();
    mutate(c);
    hasError(c, pattern);
  }
});

test('malformed profile entries report an error without throwing or cascading', () => {
  const kinds = { cameras: 'camera', stocks: 'stock', recipes: 'recipe', lenses: 'lens' };
  for (const [key, kind] of Object.entries(kinds)) {
    for (const bad of [null, [], 'nope', 42]) {
      const c = fresh();
      c[key].push(bad);
      assert.deepEqual(validateKitCatalog(c), [`${kind}: bad profile entry`]);
    }
    const c = fresh();
    c[key] = null;
    assert.ok(validateKitCatalog(c).includes(`${kind}: collection missing`));
  }
});

test('provenance attribution and reference entries are validated', () => {
  const cases = [
    [(c) => { delete c.cameras[0].provenance.author; }, /missing provenance\.author/],
    [(c) => { c.lenses[0].provenance.license = ' '; }, /missing provenance\.license/],
    [(c) => { c.stocks[0].provenance.method = ''; }, /missing provenance\.method/],
    [(c) => { c.recipes[0].provenance.references = 'nope'; }, /references must be an array/],
    [(c) => { c.cameras[0].provenance.references = [{ label: '', url: 'https://example.com' }]; }, /bad provenance\.references\[0\]/],
    [(c) => { c.cameras[0].provenance.references = [{ label: 'x', url: 'javascript:alert(1)' }]; }, /bad provenance\.references\[0\] URL/],
  ];
  for (const [mutate, pattern] of cases) {
    const c = fresh();
    mutate(c);
    hasError(c, pattern);
  }
});

test('lens optics discriminator accepts only thinLens or an absent field', () => {
  const legacy = fresh();
  delete legacy.lenses.find((x) => x.id === 'prime-35-rf').optics;
  assert.deepEqual(validateKitCatalog(legacy), []);
  for (const optics of ['legacy', '', null, 'thin lens']) {
    const c = fresh();
    c.lenses.find((x) => x.id === 'prime-35-rf').optics = optics;
    hasError(c, /bad optics discriminator/);
  }
});

test('minimum focus must be positive finite and beyond the focal length', () => {
  for (const minFocusM of [0, -0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const c = fresh();
    c.lenses.find((x) => x.id === 'prime-65-mf').minFocusM = minFocusM;
    hasError(c, /minFocusM must be positive finite/);
  }
  for (const minFocusM of [0.065, 0.05]) {
    const c = fresh();
    c.lenses.find((x) => x.id === 'prime-65-mf').minFocusM = minFocusM;
    hasError(c, /minFocusM .* is impossible for 65mm focal length/);
  }
});

test('new kits enforce matched gates and revision-pinned references', () => {
  const mismatch = fresh();
  mismatch.recipes.find((x) => x.id === 'medium-format-65-kit').lens = { id: 'prime-35-rf', revision: 1 };
  hasError(mismatch, /camera gate width 43\.8mm does not match lens prime-35-rf sensorWidthMm 36mm/);
  const staleLens = fresh();
  staleLens.recipes.find((x) => x.id === 'rangefinder-35-kit').lens.revision = 2;
  hasError(staleLens, /dangling lens ref prime-35-rf@2/);
  const staleCamera = fresh();
  staleCamera.recipes.find((x) => x.id === 'medium-format-65-kit').camera.revision = 2;
  hasError(staleCamera, /dangling camera ref medium-format-65@2/);
});
