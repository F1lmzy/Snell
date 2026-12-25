/**
 * Pure kit-metadata validation shared by validate-presets.mjs and unit tests.
 * Returns accumulated error strings; never mutates the catalog.
 */
export const GATE_WIDTH_TOLERANCE_MM = 1e-6;

const num = (v) => typeof v === 'number' && Number.isFinite(v);
const text = (v) => typeof v === 'string' && v.trim().length > 0;

function checkProfile(p, kind, err) {
  const label = `${kind} ${text(p.id) ? p.id : '(missing id)'}`;
  if (!text(p.id)) err(`${kind}: bad id`);
  if (!Number.isInteger(p.revision) || p.revision < 1) err(`${label}: bad revision`);
  if (!text(p.name)) err(`${label}: bad name`);
}

function checkProvenance(p, label, err) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return err(`${label}: missing provenance`);
  for (const k of ['author', 'license', 'method']) {
    if (!text(p[k])) err(`${label}: missing provenance.${k}`);
  }
  if (!Array.isArray(p.references)) return err(`${label}: provenance.references must be an array`);
  p.references.forEach((ref, i) => {
    if (!ref || !text(ref.label) || !text(ref.url)) {
      err(`${label}: bad provenance.references[${i}]`);
      return;
    }
    try {
      const { protocol } = new URL(ref.url);
      if (protocol !== 'http:' && protocol !== 'https:') err(`${label}: bad provenance.references[${i}] URL`);
    } catch {
      err(`${label}: bad provenance.references[${i}] URL`);
    }
  });
}

function checkControls(obj, field, keys, label, err) {
  const values = obj?.[field];
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    return err(`${label}: missing ${field}`);
  }
  for (const k of keys) {
    const v = values[k];
    if (!num(v) || v < 0 || v > 100) err(`${label}: ${field}.${k} out of 0..100`);
  }
}

function checkGate(camera, label, err) {
  if (camera.gateMm === undefined) return;
  const g = camera.gateMm;
  if (!g || typeof g !== 'object' || Array.isArray(g)) return err(`${label}: bad gateMm`);
  if (!num(g.width) || g.width <= 0 || !num(g.height) || g.height <= 0) {
    err(`${label}: gateMm width/height must be positive finite`);
  }
}

function checkRef(ref, index, what, label, err) {
  if (!ref || typeof ref !== 'object' || !text(ref.id) || !Number.isInteger(ref.revision) || ref.revision < 1) {
    err(`${label}: bad ${what} ref`);
    return null;
  }
  const target = index.get(`${ref.id}@${ref.revision}`);
  if (!target) err(`${label}: dangling ${what} ref ${ref.id}@${ref.revision}`);
  return target ?? null;
}

function checkLens(lens, label, err) {
  if (lens.optics !== undefined && lens.optics !== 'thinLens') {
    err(`${label}: bad optics discriminator (expected "thinLens" when present)`);
  }
  if (!num(lens.minFocusM) || lens.minFocusM <= 0) {
    err(`${label}: minFocusM must be positive finite`);
    return;
  }
  const maxFocalMm = Array.isArray(lens.focalRangeMm) ? lens.focalRangeMm[1] : null;
  if (num(maxFocalMm) && maxFocalMm > 0 && lens.minFocusM <= maxFocalMm / 1000) {
    err(`${label}: minFocusM ${lens.minFocusM}m is impossible for ${maxFocalMm}mm focal length`);
  }
}

function checkPair(camera, lens, label, err) {
  if (!camera.gateMm) return err(`${label}: lens pairing requires camera ${camera.id} gateMm`);
  const g = camera.gateMm;
  if (!num(g?.width) || g.width <= 0 || !num(g?.height) || g.height <= 0) return;
  if (!num(lens.sensorWidthMm) || Math.abs(g.width - lens.sensorWidthMm) > GATE_WIDTH_TOLERANCE_MM) {
    err(`${label}: camera gate width ${g.width}mm does not match lens ${lens.id} sensorWidthMm ${lens.sensorWidthMm}mm`);
  }
}

export function validateKitCatalog(catalog) {
  const errors = [];
  const err = (m) => errors.push(m);
  const indexes = {};
  const collections = [
    ['camera', 'cameras'],
    ['stock', 'stocks'],
    ['recipe', 'recipes'],
    ['lens', 'lenses'],
  ];
  for (const [kind, key] of collections) {
    const list = catalog?.[key];
    if (!Array.isArray(list)) {
      err(`${kind}: collection missing`);
      indexes[kind] = new Map();
      continue;
    }
    const index = new Map();
    const seen = new Set();
    for (const p of list) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) {
        err(`${kind}: bad profile entry`);
        continue;
      }
      checkProfile(p, kind, err);
      const label = `${kind} ${text(p.id) ? p.id : '(missing id)'}`;
      if (text(p.id)) {
        if (seen.has(p.id)) err(`${kind} ${p.id}: duplicate id (ID-only lookup requires unique ids)`);
        seen.add(p.id);
        index.set(`${p.id}@${p.revision}`, p);
      }
      checkProvenance(p.provenance, label, err);
      if (kind === 'camera') {
        checkControls(p, 'defaults', ['vignette', 'softness', 'bloom'], label, err);
        checkGate(p, label, err);
      } else if (kind === 'stock') {
        checkControls(p, 'defaults', ['grain', 'halation'], label, err);
      } else if (kind === 'lens') {
        checkControls(p, 'defaults', ['vignette', 'softness'], label, err);
        if (p.stoppedDownDefaults !== undefined) {
          checkControls(p, 'stoppedDownDefaults', ['vignette', 'softness'], label, err);
        }
        checkLens(p, label, err);
      }
    }
    indexes[kind] = index;
  }
  for (const r of Array.isArray(catalog?.recipes) ? catalog.recipes : []) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    const label = `recipe ${text(r.id) ? r.id : '(missing id)'}`;
    const camera = checkRef(r.camera, indexes.camera, 'camera', label, err);
    checkRef(r.stock, indexes.stock, 'stock', label, err);
    if (r.lens !== undefined) {
      const lens = checkRef(r.lens, indexes.lens, 'lens', label, err);
      if (camera && lens) checkPair(camera, lens, label, err);
    }
  }
  return errors;
}
