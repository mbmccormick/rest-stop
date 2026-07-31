#!/usr/bin/env node
/**
 * Validates index.html. No dependencies, runs in about a second.
 *
 *   node tools/check.mjs [path/to/index.html]
 *
 * The point is the generated tables: REST_RAW and MCD_RAW are written by a
 * script talking to a third-party API, so a bad run can put a syntax error or a
 * store in the Atlantic into the one file this app is made of. The app has no
 * build step to catch that and no server to notice it — the first thing that
 * fails is someone's phone at an exit ramp. So the shape of every row gets
 * checked here instead.
 */

import { readFile } from 'node:fs/promises';
import { isCommercial } from './fetch-pois.mjs';

const CONUS = { lat: [24, 50], lon: [-125, -66] };
const fail = [];
const bad = (what, why) => fail.push(`${what}: ${why}`);

const target = process.argv[2]
  ? new URL(process.argv[2], `file://${process.cwd()}/`)
  : new URL('../index.html', import.meta.url);
const html = await readFile(target, 'utf8');

/* 1. the inline script has to parse — new Function compiles without running */
const script = /<script>([\s\S]*?)<\/script>/.exec(html);
if (!script) bad('index.html', 'no inline <script> found');
else {
  try { new Function(script[1]); }
  catch (e) { bad('inline script', `syntax error — ${e.message}`); }
}

/* 2. the markers the fetch script patches between must survive edits */
for (const name of ['REST_RAW', 'MCD_RAW'])
  for (const edge of ['BEGIN', 'END'])
    if (!html.includes(`/* ${edge} ${name} */`)) bad('markers', `missing /* ${edge} ${name} */`);

/* 3. one entry per layer in every palette array */
const arr = name => {
  const m = new RegExp(`const ${name}\\s*= (\\[[^\\n]*?\\]);`).exec(html);
  if (!m) { bad(name, 'not found'); return null; }
  try { return JSON.parse(m[1]); }
  catch (e) { bad(name, `not parseable — ${e.message}`); return null; }
};
const palettes = { KIND: arr('KIND'), COLOR: arr('COLOR'), EDGE: arr('EDGE'), CLS: arr('CLS'), LABEL: arr('LABEL') };
const sizes = Object.entries(palettes).filter(([, v]) => v).map(([k, v]) => `${k}=${v.length}`);
if (new Set(sizes.map(s => s.split('=')[1])).size > 1) bad('palettes', `lengths disagree — ${sizes.join(' ')}`);
if (palettes.COLOR?.some(c => !/^#[0-9A-Fa-f]{6}$/.test(c))) bad('COLOR', 'not all six-digit hex');

/* 4. the tables */
const table = name => {
  const m = new RegExp(`const ${name}\\s*= (\\[[\\s\\S]*?\\]);`).exec(html);
  if (!m) { bad(name, 'not found'); return null; }
  try { return JSON.parse(m[1]); }
  catch (e) { bad(name, `not valid JSON — ${e.message}`); return null; }
};

const inBox = (lat, lon) =>
  typeof lat === 'number' && typeof lon === 'number' &&
  lat >= CONUS.lat[0] && lat <= CONUS.lat[1] && lon >= CONUS.lon[0] && lon <= CONUS.lon[1];
const str = v => typeof v === 'string';
const shield = v => str(v) && /^I-\d+$/.test(v);

const RAW = table('RAW');
if (RAW) {
  if (!RAW.length) bad('RAW', 'empty — the Love\'s stops are the app');
  const seen = new Set();
  RAW.forEach((r, i) => {
    const at = `RAW[${i}]`;
    if (r.length !== 11) return bad(at, `expected 11 fields, got ${r.length}`);
    if (typeof r[0] !== 'number') bad(at, 'store number is not a number');
    if (seen.has(r[0])) bad(at, `duplicate store #${r[0]}`); else seen.add(r[0]);
    if (!inBox(r[1], r[2])) bad(at, `coordinates outside the lower 48 — ${r[1]},${r[2]}`);
    if (!str(r[3]) || !r[3]) bad(at, 'no city');
    if (!str(r[4]) || r[4].length !== 2) bad(at, `state is not two letters — ${JSON.stringify(r[4])}`);
    // only travel stops are carried; Country Stores and Speedco were dropped
    if (r[7] !== 0) bad(at, `kind ${r[7]} is not a travel stop`);
  });
}

const REST = table('REST_RAW');
if (REST) REST.forEach((r, i) => {
  const at = `REST_RAW[${i}]`;
  if (r.length !== 7) return bad(at, `expected 7 fields, got ${r.length}`);
  if (!inBox(r[0], r[1])) bad(at, `coordinates outside the lower 48 — ${r[0]},${r[1]}`);
  if (!shield(r[3])) bad(at, `highway is not an interstate — ${JSON.stringify(r[3])}`);
  if (![r[2], r[4], r[5], r[6]].every(str)) bad(at, 'state, exit, name and direction must be strings');
  if (r[6] && !['North', 'South', 'East', 'West'].includes(r[6])) bad(at, `odd direction — ${r[6]}`);
  // a rest area sits between interchanges: it has no exit number, and its `ref`
  // tag is a facility ID (Capac Rest Area 913) that must never be read as one
  if (r[4]) bad(at, `rest areas have no exit number — got ${JSON.stringify(r[4])}`);
  // Pilot, TA, Love's and friends are travel centres, not public rest areas;
  // Love's in particular is already its own layer and would appear twice
  if (isCommercial(r[5])) bad(at, `commercial travel centre in the rest area table — ${JSON.stringify(r[5])}`);
});

const MCD = table('MCD_RAW');
if (MCD) MCD.forEach((r, i) => {
  const at = `MCD_RAW[${i}]`;
  if (r.length !== 6) return bad(at, `expected 6 fields, got ${r.length}`);
  if (!inBox(r[0], r[1])) bad(at, `coordinates outside the lower 48 — ${r[0]},${r[1]}`);
  if (!shield(r[4])) bad(at, `highway is not an interstate — ${JSON.stringify(r[4])}`);
  if (![r[2], r[3], r[5]].every(str)) bad(at, 'city, state and exit must be strings');
});

if (fail.length) {
  console.error(`index.html failed ${fail.length} check${fail.length > 1 ? 's' : ''}:`);
  for (const f of fail.slice(0, 40)) console.error('  ' + f);
  if (fail.length > 40) console.error(`  … and ${fail.length - 40} more`);
  process.exit(1);
}
console.log(`index.html ok — ${RAW?.length ?? 0} travel stops, ${REST?.length ?? 0} rest areas, ${MCD?.length ?? 0} McDonald's`);
