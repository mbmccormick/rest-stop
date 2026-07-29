#!/usr/bin/env node
/**
 * Builds the REST_RAW and MCD_RAW tables in index.html from OpenStreetMap.
 *
 *   node tools/fetch-pois.mjs            # fetch everything, rewrite index.html
 *   node tools/fetch-pois.mjs --dry      # fetch and report, write nothing
 *   node tools/fetch-pois.mjs --smoke    # one box, seconds, proves the endpoint works
 *   node tools/fetch-pois.mjs --self-test  # exercise the filters, no network
 *
 * Needs plain outbound HTTPS to an Overpass endpoint and takes a few minutes:
 * CONUS is walked as a grid of boxes because a nationwide query times out.
 *
 * WHAT COUNTS
 *
 * Rest areas: highway=rest_area or highway=services within REST_MI of an
 * interstate carriageway. That distance is the whole definition of "interstate
 * rest area" — a welcome centre on a US highway two miles away is not one.
 *
 * McDonald's: "directly off an interstate" is measured from the interchange,
 * not from the pavement. A store 400 ft from the centerline but with no exit
 * for six miles is useless to a driver, and one a half mile up the crossroad
 * from an exit is exactly what people mean. So the test is distance to the
 * nearest motorway_junction node on an interstate, and that junction also
 * hands over the exit number and the shield the store gets filed under.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const ENDPOINT = process.env.OVERPASS_URL || 'https://overpass-api.de/api/interpreter';
const REST_MI = 0.25;   // rest area → interstate carriageway
const MCD_MI  = 0.50;   // McDonald's → interstate interchange
const DEDUPE_MI = 0.06; // OSM often carries a node and a building for one store

/* ---------- geometry (mirrors the app's own helpers) ---------- */
const R = 3958.8, rad = d => d * Math.PI / 180;
export function miles(a, b, c, d) {
  const dLat = rad(c - a), dLon = rad(d - b);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
export function segDist(plat, plon, alat, alon, blat, blon) {
  const kx = 69.17 * Math.cos(rad(plat)), ky = 69.05;
  const ax = (alon - plon) * kx, ay = (alat - plat) * ky;
  const bx = (blon - plon) * kx, by = (blat - plat) * ky;
  const vx = bx - ax, vy = by - ay, L = vx * vx + vy * vy;
  let t = L ? -(ax * vx + ay * vy) / L : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(ax + t * vx, ay + t * vy);
}

/* A flat grid bucketed by ~0.5° cell keeps the nearest-neighbour scans linear
   instead of turning 3,000 stores × 30,000 junctions into 90M comparisons. */
export function grid(items, cell = 0.5) {
  const g = new Map();
  const key = (la, lo) => `${Math.floor(la / cell)}:${Math.floor(lo / cell)}`;
  items.forEach(it => {
    const k = key(it.lat, it.lon);
    if (!g.has(k)) g.set(k, []);
    g.get(k).push(it);
  });
  return {
    near(lat, lon) {
      const out = [];
      const ci = Math.floor(lat / cell), cj = Math.floor(lon / cell);
      for (let i = ci - 1; i <= ci + 1; i++)
        for (let j = cj - 1; j <= cj + 1; j++) {
          const b = g.get(`${i}:${j}`);
          if (b) out.push(...b);
        }
      return out;
    }
  };
}

/* ---------- the rules ---------- */

/** Nearest interstate interchange, or null past the cutoff. */
export function nearestJunction(lat, lon, jgrid, limitMi = MCD_MI) {
  let best = null, bd = Infinity;
  for (const j of jgrid.near(lat, lon)) {
    const d = miles(lat, lon, j.lat, j.lon);
    if (d < bd) { bd = d; best = j; }
  }
  return bd <= limitMi ? { junction: best, mi: bd } : null;
}

/** Nearest interstate carriageway segment, or null past the cutoff. */
export function nearestInterstate(lat, lon, wgrid, limitMi = REST_MI) {
  let best = null, bd = Infinity;
  for (const w of wgrid.near(lat, lon)) {
    for (let i = 0; i < w.geom.length - 1; i++) {
      const a = w.geom[i], b = w.geom[i + 1];
      const d = segDist(lat, lon, a.lat, a.lon, b.lat, b.lon);
      if (d < bd) { bd = d; best = w; }
    }
  }
  return bd <= limitMi ? { way: best, mi: bd } : null;
}

/** Interstate refs come through as "I 70", "I-70;I-76", "I 70;US 40". */
export function normRef(ref) {
  if (!ref) return null;
  for (const part of String(ref).split(';')) {
    const m = /^\s*I[\s-]*(\d+)\s*$/i.exec(part);
    if (m) return 'I-' + m[1];
  }
  return null;
}

export function exitOf(tags = {}) {
  const v = tags.ref || tags['exit:ref'] || '';
  return String(v).split(';')[0].trim().slice(0, 12);
}

/** Drop the duplicate mappings of one store. */
export function dedupe(rows, limitMi = DEDUPE_MI) {
  const g = grid(rows, 0.05), kept = [];
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r)) continue;
    for (const o of g.near(r.lat, r.lon))
      if (o !== r && !seen.has(o) && miles(r.lat, r.lon, o.lat, o.lon) <= limitMi) seen.add(o);
    kept.push(r);
  }
  return kept;
}

export function buildRestAreas(elements, wgrid) {
  const out = [];
  for (const el of elements) {
    const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
    if (lat == null || lon == null) continue;
    const t = el.tags || {};
    const hit = nearestInterstate(lat, lon, wgrid);
    if (!hit) continue;                                   // not on an interstate
    const hwy = normRef(hit.way.ref);
    if (!hwy) continue;
    const dir = /north/i.test(t.direction) ? 'North' : /south/i.test(t.direction) ? 'South'
              : /east/i.test(t.direction) ? 'East' : /west/i.test(t.direction) ? 'West' : '';
    out.push({
      lat, lon, st: t['addr:state'] || hit.way.st || '', hwy, exit: exitOf(t),
      name: (t.name || '').slice(0, 40), dir,
    });
  }
  return dedupe(out);
}

export function buildMcds(elements, jgrid) {
  const out = [];
  for (const el of elements) {
    const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
    if (lat == null || lon == null) continue;
    const t = el.tags || {};
    const hit = nearestJunction(lat, lon, jgrid);
    if (!hit) continue;                                   // not off an interchange
    out.push({
      lat, lon,
      city: (t['addr:city'] || '').slice(0, 28),
      st: (t['addr:state'] || hit.junction.st || '').slice(0, 2),
      hwy: hit.junction.hwy,
      exit: hit.junction.exit || '',
    });
  }
  return dedupe(out);
}

/* ---------- emit ---------- */
const n5 = v => +(+v).toFixed(5);
const q = s => JSON.stringify(s ?? '');

export function restRows(rows) {
  return rows.map(r => `[${n5(r.lat)},${n5(r.lon)},${q(r.st)},${q(r.hwy)},${q(r.exit)},${q(r.name)},${q(r.dir)}]`);
}
export function mcdRows(rows) {
  return rows.map(r => `[${n5(r.lat)},${n5(r.lon)},${q(r.city)},${q(r.st)},${q(r.hwy)},${q(r.exit)}]`);
}

export function patch(html, name, rows) {
  const re = new RegExp(`(/\\* BEGIN ${name} \\*/\\n)[\\s\\S]*?(\\n/\\* END ${name} \\*/)`);
  if (!re.test(html)) throw new Error(`markers for ${name} not found in index.html`);
  const body = rows.length ? `const ${name} = [\n${rows.join(',\n')}\n];` : `const ${name} = [];`;
  return html.replace(re, `$1${body}$2`);
}

/* ---------- overpass ---------- */
const BOXES = (() => {                     // CONUS in ~5° boxes
  const out = [];
  for (let lat = 24; lat < 50; lat += 5)
    for (let lon = -125; lon < -66; lon += 5)
      out.push([lat, lon, Math.min(lat + 5, 50), Math.min(lon + 5, -66)]);
  return out;
})();

/* Overpass answers 406 to a request that will not say who it is — node's fetch
   sends "User-Agent: node" — and their usage policy asks for a real one anyway,
   so identify the project and point at the repo. */
const UA = 'rest-stop/1.0 (+https://github.com/mbmccormick/rest-stop)';

async function overpass(query, tries = 4) {
  for (let i = 0; i < tries; i++) {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
        'User-Agent': UA,
      },
      body: new URLSearchParams({ data: query }),
    });
    if (res.ok) return (await res.json()).elements || [];
    if (res.status === 429 || res.status === 504) {
      const wait = 2 ** (i + 1) * 1000;
      console.warn(`  overpass ${res.status}, retrying in ${wait / 1000}s`);
      await new Promise(r => setTimeout(r, wait));
      continue;
    }
    throw new Error(`overpass ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  throw new Error('overpass: retries exhausted');
}

const SMOKE = process.argv.includes('--smoke');

async function sweep(label, build) {
  const all = [];
  for (const [s, w, n, e] of (SMOKE ? [[38, -95, 40, -93]] : BOXES)) {
    const bbox = `${s},${w},${n},${e}`;
    process.stdout.write(`  ${label} ${bbox} … `);
    const els = await overpass(build(bbox));
    console.log(els.length);
    all.push(...els);
    await new Promise(r => setTimeout(r, 1200));   // be a good Overpass citizen
  }
  return all;
}

async function main() {
  const dry = process.argv.includes('--dry') || SMOKE;
  if (SMOKE) console.log('smoke run: one box over western Missouri, nothing written\n');

  console.log('interstate carriageways');
  const ways = (await sweep('ways', b =>
    `[out:json][timeout:180];way["highway"="motorway"]["ref"~"^I[ -][0-9]+"](${b});out geom tags;`))
    .filter(w => w.geometry?.length > 1)
    .map(w => ({ ref: w.tags.ref, st: '', geom: w.geometry }))
    .filter(w => normRef(w.ref));

  console.log('interchanges');
  const junctions = (await sweep('exits', b =>
    `[out:json][timeout:180];node["highway"="motorway_junction"](${b});out;`))
    .map(j => ({ lat: j.lat, lon: j.lon, exit: exitOf(j.tags), hwy: null, st: '', tags: j.tags }));

  // A junction node carries no shield of its own, so borrow the nearest carriageway's.
  const wgrid = grid(ways.flatMap(w => w.geom.map(g => ({ lat: g.lat, lon: g.lon, w }))).map(p => ({ ...p, geom: [p] })), 0.5);
  const wayGrid = {
    near(lat, lon) {
      const seen = new Set(), out = [];
      for (const p of wgrid.near(lat, lon)) if (!seen.has(p.w)) { seen.add(p.w); out.push(p.w); }
      return out;
    }
  };
  for (const j of junctions) {
    const hit = nearestInterstate(j.lat, j.lon, wayGrid, 0.15);
    j.hwy = hit ? normRef(hit.way.ref) : null;
  }
  const onInterstate = junctions.filter(j => j.hwy);
  console.log(`  ${onInterstate.length} of ${junctions.length} interchanges are interstate`);

  console.log('rest areas');
  const restEls = await sweep('rest', b =>
    `[out:json][timeout:180];nwr["highway"~"^(rest_area|services)$"](${b});out center tags;`);

  console.log("McDonald's");
  const mcdEls = await sweep('mcd', b =>
    `[out:json][timeout:180];nwr["amenity"="fast_food"]["brand:wikidata"="Q38076"](${b});out center tags;`);

  const rest = buildRestAreas(restEls, wayGrid);
  const mcd = buildMcds(mcdEls, grid(onInterstate, 0.5));
  console.log(`\n  rest areas: ${rest.length} of ${restEls.length} are on an interstate`);
  console.log(`  McDonald's: ${mcd.length} of ${mcdEls.length} are off an interstate exit`);

  if (dry) return;
  let html = await readFile('index.html', 'utf8');
  html = patch(html, 'REST_RAW', restRows(rest));
  html = patch(html, 'MCD_RAW', mcdRows(mcd));
  await writeFile('index.html', html);
  console.log('\nindex.html updated. Data © OpenStreetMap contributors (ODbL).');
}

/* ---------- self test ----------
   Fixtures, not data: a few hand-placed points that each land on one side of a
   rule, so the filters can be checked without touching the network. */
function selfTest() {
  const i70 = {
    ref: 'I 70', st: 'MO',
    geom: [{ lat: 39.0, lon: -94.0 }, { lat: 39.0, lon: -93.0 }],   // due-east line
  };
  const wgrid = grid([{ lat: 39.0, lon: -94.0, geom: i70.geom, ref: i70.ref, st: 'MO' }], 0.5);
  const jgrid = grid([{ lat: 39.0, lon: -93.5, exit: '41', hwy: 'I-70', st: 'MO' }], 0.5);
  const fail = [];
  const ok = (name, cond) => { if (!cond) fail.push(name); };

  ok('normRef I 70', normRef('I 70') === 'I-70');
  ok('normRef I-70;US 40', normRef('I-70;US 40') === 'I-70');
  ok('normRef US 40 rejected', normRef('US 40') === null);
  ok('normRef empty', normRef('') === null);

  // rest area 0.1 mi off the carriageway is in; 2 mi off is out
  const rest = buildRestAreas([
    { lat: 39.0015, lon: -93.6, tags: { highway: 'rest_area', name: 'Mineola Rest Area', direction: 'eastbound' } },
    { lat: 39.03,   lon: -93.6, tags: { highway: 'rest_area', name: 'Far From It' } },
  ], wgrid);
  ok('rest area on the interstate kept', rest.length === 1);
  ok('rest area hwy tagged', rest[0]?.hwy === 'I-70');
  ok('rest area direction read', rest[0]?.dir === 'East');

  // McDonald's 0.3 mi from the exit is in; one 0.4 mi from the pavement but
  // 8 mi from any exit is out — that is the whole point of the junction rule
  const mcd = buildMcds([
    { lat: 39.004, lon: -93.5, tags: { 'addr:city': 'Concordia', 'addr:state': 'MO' } },
    { lat: 39.006, lon: -93.9, tags: { 'addr:city': 'Nowhere', 'addr:state': 'MO' } },
  ], jgrid);
  ok('McDonald\'s at the exit kept', mcd.length === 1);
  ok('McDonald\'s exit number borrowed', mcd[0]?.exit === '41');
  ok('McDonald\'s far from any exit dropped', !mcd.some(m => m.city === 'Nowhere'));

  // duplicate mappings of one store collapse
  ok('dedupe collapses twins', dedupe([
    { lat: 39.0, lon: -93.5 }, { lat: 39.0004, lon: -93.5001 },
  ]).length === 1);

  // emitters and the marker patch
  ok('rest row shape', restRows(rest)[0] === '[39.0015,-93.6,"MO","I-70","","Mineola Rest Area","East"]');
  ok('mcd row shape', mcdRows(mcd)[0] === '[39.004,-93.5,"Concordia","MO","I-70","41"]');
  const html = '/* BEGIN MCD_RAW */\nconst MCD_RAW = [];\n/* END MCD_RAW */';
  ok('patch rewrites between markers',
    patch(html, 'MCD_RAW', ['[1,2]']) === '/* BEGIN MCD_RAW */\nconst MCD_RAW = [\n[1,2]\n];\n/* END MCD_RAW */');
  ok('patch restores empty', patch(html, 'MCD_RAW', []) === html);

  if (fail.length) { console.error('FAIL:\n  ' + fail.join('\n  ')); process.exit(1); }
  console.log('self-test: all checks passed');
}

/* only when run directly — the filters are importable for tests */
const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (import.meta.url === entry) {
  if (process.argv.includes('--self-test')) selfTest();
  else main().catch(e => { console.error(e.message); process.exit(1); });
}
