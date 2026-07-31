#!/usr/bin/env node
/**
 * One-off repair of the REST_RAW table imported before the fetch rules were
 * fixed. Run once; a fresh `node tools/fetch-pois.mjs` produces a clean table
 * directly and makes this a no-op.
 *
 *   node tools/clean-rest.mjs [--dry]
 *
 * It only ever REMOVES. Two things went in that should not have:
 *
 *  1. Commercial travel centres. The query asked for highway=services as well as
 *     highway=rest_area, and in the US that tag means Pilot, TA, Flying J — and
 *     Love's, which this app already draws as its own layer, so 425 of them
 *     appeared twice, once yellow and once blue.
 *
 *  2. Exit numbers that were never exit numbers. A rest area sits between
 *     interchanges; its `ref` tag is its own facility ID (Capac Rest Area 913,
 *     TA site 0530) or occasionally the route it is on ("I 5"). Blank is right.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { isCommercial, patch, restRows } from './fetch-pois.mjs';

const dry = process.argv.includes('--dry');
const file = new URL('../index.html', import.meta.url);
const html = await readFile(file, 'utf8');

const rows = JSON.parse(/const REST_RAW = (\[[\s\S]*?\]);/.exec(html)[1])
  .map(r => ({ lat: r[0], lon: r[1], st: r[2], hwy: r[3], exit: r[4], name: r[5], dir: r[6] }));

const kept = rows.filter(r => !isCommercial(r.name));
const dropped = rows.length - kept.length;
const hadExit = kept.filter(r => r.exit).length;
kept.forEach(r => { r.exit = ''; });

console.log(`rest areas: ${rows.length} → ${kept.length}`);
console.log(`  dropped ${dropped} commercial travel centres`);
console.log(`  blanked ${hadExit} facility IDs masquerading as exit numbers`);

if (dry) { console.log('\n--dry, nothing written'); process.exit(0); }
await writeFile(file, patch(html, 'REST_RAW', restRows(kept)));
console.log('\nindex.html updated — run tools/check.mjs');
