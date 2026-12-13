#!/usr/bin/env node
/**
 * Validate the preset catalog (spec §4): reference integrity, finite numeric
 * ranges, tone-curve monotonicity + domain, LUT dimensions + hashes.
 * Exit non-zero on any failure. Run: `node scripts/validate-presets.mjs`.
 */
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];
const err = (m) => errors.push(m);
const num = (v) => typeof v === 'number' && Number.isFinite(v);

function load(name) {
  try {
    return JSON.parse(readFileSync(join(root, 'presets', name), 'utf8'));
  } catch (e) {
    err(`cannot read presets/${name}: ${e.message}`);
    return null;
  }
}

const cameras = load('cameras.json');
const stocks = load('stocks.json');
const recipes = load('recipes.json');
const lenses = load('lenses.json');

const camById = new Map((cameras?.cameras ?? []).map((c) => [`${c.id}@${c.revision}`, c]));
const stockById = new Map((stocks?.stocks ?? []).map((s) => [`${s.id}@${s.revision}`, s]));

function checkProfile(p, kind) {
  if (typeof p.id !== 'string' || !p.id) err(`${kind}: bad id`);
  if (!Number.isInteger(p.revision) || p.revision < 1) err(`${kind} ${p.id}: bad revision`);
  if (typeof p.name !== 'string' || !p.name) err(`${kind} ${p.id}: bad name`);
}

function checkTone(tone, label) {
  if (!Array.isArray(tone) || tone.length < 2) return err(`${label}: tone needs >= 2 points`);
  let px = -Infinity;
  let py = 0;
  for (const pt of tone) {
    if (!Array.isArray(pt) || pt.length !== 2 || !num(pt[0]) || !num(pt[1])) {
      return err(`${label}: bad tone point ${JSON.stringify(pt)}`);
    }
    const [x, y] = pt;
    if (!(x >= 0 && x <= 1.25)) return err(`${label}: tone x out of [0,1.25]: ${x}`);
    if (!(y >= 0 && y <= 1)) return err(`${label}: tone y out of [0,1]: ${y}`);
    if (!(x > px)) return err(`${label}: tone x not strictly increasing at ${x}`);
    if (y < py - 1e-6) return err(`${label}: tone not non-decreasing at ${x}`);
    px = x;
    py = y;
  }
}

for (const c of cameras?.cameras ?? []) {
  checkProfile(c, 'camera');
  for (const k of ['vignette', 'softness', 'bloom']) {
    const v = c.defaults?.[k];
    if (!num(v) || v < 0 || v > 100) err(`camera ${c.id}: defaults.${k} out of 0..100`);
  }
  if (!c.provenance?.method) err(`camera ${c.id}: missing provenance.method`);
}

for (const s of stocks?.stocks ?? []) {
  checkProfile(s, 'stock');
  if (s.kind !== 'color' && s.kind !== 'mono') err(`stock ${s.id}: bad kind`);
  for (const k of ['grain', 'halation']) {
    const v = s.defaults?.[k];
    if (!num(v) || v < 0 || v > 100) err(`stock ${s.id}: defaults.${k} out of 0..100`);
  }
  checkTone(s.tone, `stock ${s.id}`);
  const g = s.grain ?? {};
  if (!num(g.size) || g.size < 0.5 || g.size > 4) err(`stock ${s.id}: grain.size out of range`);
  if (!num(g.amplitude) || g.amplitude < 0 || g.amplitude > 0.08) err(`stock ${s.id}: grain.amplitude out of range`);
  for (let i = 0; i < 3; i++) {
    if (!num(g.response?.[i]) || g.response[i] < 0 || g.response[i] > 2) err(`stock ${s.id}: grain.response[${i}] out of range`);
  }
  if (!num(g.color) || g.color < 0 || g.color > 1) err(`stock ${s.id}: grain.color out of range`);
  for (let i = 0; i < 3; i++) {
    if (!num(s.halation?.tint?.[i]) || s.halation.tint[i] < 0 || s.halation.tint[i] > 1) err(`stock ${s.id}: halation.tint[${i}] out of range`);
  }
  if (!num(s.halation?.gain) || s.halation.gain < 0 || s.halation.gain > 0.3) err(`stock ${s.id}: halation.gain out of range`);
  if (s.kind === 'mono') {
    if (s.lut !== null) err(`stock ${s.id}: mono must have lut null`);
    if (!Array.isArray(s.monoWeights) || s.monoWeights.length !== 3 || !s.monoWeights.every(num)) {
      err(`stock ${s.id}: bad monoWeights`);
    }
    if (g.color !== 0) err(`stock ${s.id}: mono grain.color must be 0`);
    if (s.halation.gain !== 0) err(`stock ${s.id}: mono halation.gain must be 0`);
  } else {
    if (s.monoWeights !== null) err(`stock ${s.id}: color must have monoWeights null`);
    if (!s.lut || typeof s.lut.file !== 'string' || s.lut.size !== 33) {
      err(`stock ${s.id}: bad lut ref`);
    } else {
      const p = join(root, 'presets', s.lut.file);
      if (!existsSync(p)) {
        err(`stock ${s.id}: missing LUT file ${s.lut.file} (run gen:luts)`);
      } else {
        const bytes = statSync(p).size;
        if (bytes !== 33 ** 3 * 3 * 2) err(`stock ${s.id}: LUT byte size ${bytes}`);
        if (s.lut.sha256 === 'PENDING' || !/^[0-9a-f]{64}$/.test(s.lut.sha256 ?? '')) {
          err(`stock ${s.id}: LUT sha256 not pinned (run gen:luts)`);
        } else {
          const sha = createHash('sha256').update(readFileSync(p)).digest('hex');
          if (sha !== s.lut.sha256) err(`stock ${s.id}: LUT hash mismatch`);
        }
      }
    }
  }
}

for (const r of recipes?.recipes ?? []) {
  checkProfile(r, 'recipe');
  if (!camById.has(`${r.camera?.id}@${r.camera?.revision}`)) err(`recipe ${r.id}: dangling camera ref`);
  if (!stockById.has(`${r.stock?.id}@${r.stock?.revision}`)) err(`recipe ${r.id}: dangling stock ref`);
}

for (const l of lenses?.lenses ?? []) {
  checkProfile(l, 'lens');
  if (!num(l.sensorWidthMm) || l.sensorWidthMm <= 0) err(`lens ${l.id}: bad sensorWidthMm`);
  const [f0, f1] = l.focalRangeMm ?? [];
  if (!num(f0) || !num(f1) || f0 <= 0 || f1 < f0) err(`lens ${l.id}: bad focalRangeMm`);
  const [n0, n1] = l.apertureRange ?? [];
  if (!num(n0) || !num(n1) || n0 <= 0 || n1 < n0) err(`lens ${l.id}: bad apertureRange`);
  if (!num(l.defaultAperture) || l.defaultAperture < n0 || l.defaultAperture > n1) err(`lens ${l.id}: defaultAperture out of range`);
  if (!Number.isInteger(l.blades) || (l.blades !== 0 && (l.blades < 5 || l.blades > 15))) err(`lens ${l.id}: bad blades`);
  if (!num(l.stoppedDownRoundness) || l.stoppedDownRoundness < 0 || l.stoppedDownRoundness > 1) err(`lens ${l.id}: bad stoppedDownRoundness`);
  if (!num(l.minFocusM) || l.minFocusM <= 0) err(`lens ${l.id}: bad minFocusM`);
  for (const k of ['vignette', 'softness']) {
    const v = l.defaults?.[k];
    if (!num(v) || v < 0 || v > 100) err(`lens ${l.id}: defaults.${k} out of 0..100`);
  }
}

if (errors.length) {
  console.error(`preset validation failed (${errors.length}):`);
  for (const e of errors) console.error(` - ${e}`);
  process.exit(1);
}
const counts = `cameras=${cameras.cameras.length} stocks=${stocks.stocks.length} recipes=${recipes.recipes.length} lenses=${lenses.lenses.length}`;
console.log(`presets OK (${counts})`);
