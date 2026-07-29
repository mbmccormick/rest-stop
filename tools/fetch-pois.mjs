#!/usr/bin/env node
/**
 * Builds the REST_RAW and MCD_RAW tables in index.html from OpenStreetMap.
 *
 *   node tools/fetch-pois.mjs            # refresh everything, rewrite index.html
 *   node tools/fetch-pois.mjs --dry      # fetch and report, write nothing
 *   node tools/fetch-pois.mjs --smoke    # one interstate, seconds, writes nothing
 *   node tools/fetch-pois.mjs --self-test  # exercise the rules, no network
 *
 * HOW IT ASKS
 *
 * The first version of this walked CONUS in a grid and pulled every interstate
 * carriageway with `out geom`, then did the proximity maths locally. That is
 * the whole country's motorway network over the wire, it earned a string of
 * 429s and 504s from the public endpoint inside two minutes, and it deserved
 * them. Overpass can do the spatial work itself, so now it does: `around` on a
 * way set asks the server for things near a road without ever sending the road.
 *
 * The work is also scoped to the shields the app can actually display — the
 * interstates its own Love's stops sit on, read out of RAW — because a rest
 * area on a road with no travel stops has nowhere to appear. That turns a few
 * hundred heavy nationwide queries into a few dozen small ones, which is both
 * far likelier to finish and a great deal politer.
 *
 * WHAT COUNTS
 *
 * Rest areas: highway=rest_area or highway=services within REST_M of an
 * interstate carriageway. That distance is the whole definition of "interstate
 * rest area" — a welcome centre on a US highway two miles away is not one.
 *
 * McDonald's: "directly off an interstate" is measured from the interchange,
 * not the pavement. A store 400 ft from the centerline but with no exit for
 * six miles is useless to a driver, and one a half mile up the crossroad from
 * an exit is exactly what people mean. So the catchment is MCD_M around the
 * motorway_junction nodes, and the nearest of those also hands over the exit
 * number the app puts on the card.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const ENDPOINT = process.env.OVERPASS_URL || 'https://overpass-api.de/api/interpreter';
const REST_M = 400;     // rest area → interstate carriageway, metres
const MCD_M  = 800;     // McDonald's → interstate interchange, metres
const MCD_MI = 0.55;    // the same bound in miles, re-checked locally
const DEDUPE_MI = 0.06; // OSM often carries a node and a building for one store
const PACE_MS = 2500;   // between queries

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

/** The interstates the app can place a POI on: the ones its Love's stops sit on. */
export function shieldsFrom(html) {
  const m = /const RAW = (\[[\s\S]*?\]);/.exec(html);
  if (!m) throw new Error('RAW not found in index.html');
  const refs = new Set();
  for (const row of JSON.parse(m[1])) if (/^I-\d+$/.test(row[6])) refs.add(row[6]);
  return [...refs].sort((a, b) => +a.slice(2) - +b.slice(2));
}

/** Overpass ref match for one shield: refs read "I 70", "I-70", "US 40;I 70". */
export function refRegex(shield) {
  return `(^|;)[ ]*I[ -]${shield.slice(2)}[ ]*($|;)`;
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

/* The server has already limited these to things beside this shield, so the
   road is known and only the presentable fields are left to pull out. */
export function buildRestAreas(elements, hwy) {
  const out = [];
  for (const el of elements) {
    const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
    if (lat == null || lon == null) continue;
    const t = el.tags || {};
    const d = t.direction || '';
    const dir = /north/i.test(d) ? 'North' : /south/i.test(d) ? 'South'
              : /east/i.test(d) ? 'East' : /west/i.test(d) ? 'West' : '';
    out.push({
      lat, lon, st: (t['addr:state'] || '').slice(0, 2), hwy, exit: exitOf(t),
      name: (t.name || '').slice(0, 40), dir,
    });
  }
  return dedupe(out);
}

/* Same, except the nearest interchange is still worth finding locally: it is
   what supplies the exit number, and it re-checks the catchment the server
   applied so a stray result cannot slip through. */
export function buildMcds(elements, jgrid, hwy) {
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
      st: (t['addr:state'] || '').slice(0, 2),
      hwy,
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

/* Overpass answers 406 to a request that will not say who it is — node's fetch
   introduces itself as "node" — and their usage policy asks for a real one
   anyway, so name the project and point at the repo. */
const UA = 'rest-stop/1.0 (+https://github.com/mbmccormick/rest-stop)';
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* The public endpoint runs a slot system, and a throttled client that retries
   in two seconds is just asking again for the same refusal. Back off in the
   tens of seconds and mean it. */
const BACKOFF = [5, 15, 30, 60, 90];

async function overpass(query) {
  for (let i = 0; i <= BACKOFF.length; i++) {
    let res;
    try {
      res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json',
          'User-Agent': UA,
        },
        body: new URLSearchParams({ data: query }),
      });
    } catch (e) {
      if (i === BACKOFF.length) throw e;
      console.warn(`    network error (${e.message}), retrying in ${BACKOFF[i]}s`);
      await sleep(BACKOFF[i] * 1000);
      continue;
    }
    if (res.ok) return (await res.json()).elements || [];
    if ([429, 503, 504].includes(res.status)) {
      if (i === BACKOFF.length) throw new Error(`overpass ${res.status}: still throttled after ${BACKOFF.length} waits`);
      console.warn(`    overpass ${res.status}, waiting ${BACKOFF[i]}s`);
      await sleep(BACKOFF[i] * 1000);
      continue;
    }
    throw new Error(`overpass ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  throw new Error('overpass: retries exhausted');
}

/* three small questions per shield, none of which move any geometry */
const Q = {
  junctions: ref => `[out:json][timeout:120];
    way[highway=motorway][ref~"${ref}"]->.i;
    node(w.i)[highway=motorway_junction];
    out;`,
  rest: ref => `[out:json][timeout:120];
    way[highway=motorway][ref~"${ref}"]->.i;
    (
      node(around.i:${REST_M})[highway~"^(rest_area|services)$"];
      way(around.i:${REST_M})[highway~"^(rest_area|services)$"];
    );
    out center tags;`,
  mcd: ref => `[out:json][timeout:120];
    way[highway=motorway][ref~"${ref}"]->.i;
    node(w.i)[highway=motorway_junction]->.j;
    nwr(around.j:${MCD_M})["brand:wikidata"="Q38076"];
    out center tags;`,
};

async function main() {
  const smoke = process.argv.includes('--smoke');
  const dry = process.argv.includes('--dry') || smoke;

  const file = new URL('../index.html', import.meta.url);
  let html = await readFile(file, 'utf8');
  const shields = smoke ? ['I-70'] : shieldsFrom(html);
  console.log(`${shields.length} shield${shields.length > 1 ? 's' : ''}: ${shields.join(' ')}`);
  if (dry) console.log('(nothing will be written)');

  const rest = [], mcd = [];
  for (const hwy of shields) {
    const ref = refRegex(hwy);
    process.stdout.write(`  ${hwy} … `);

    const junctions = (await overpass(Q.junctions(ref)))
      .map(j => ({ lat: j.lat, lon: j.lon, exit: exitOf(j.tags) }));
    await sleep(PACE_MS);

    const r = buildRestAreas(await overpass(Q.rest(ref)), hwy);
    await sleep(PACE_MS);

    const m = buildMcds(await overpass(Q.mcd(ref)), grid(junctions), hwy);
    await sleep(PACE_MS);

    rest.push(...r); mcd.push(...m);
    console.log(`${junctions.length} exits · ${r.length} rest areas · ${m.length} McDonald's`);
  }

  const restAll = dedupe(rest), mcdAll = dedupe(mcd);
  console.log(`\ntotal: ${restAll.length} rest areas, ${mcdAll.length} McDonald's`);

  if (dry) return;
  html = patch(html, 'REST_RAW', restRows(restAll));
  html = patch(html, 'MCD_RAW', mcdRows(mcdAll));
  await writeFile(file, html);
  console.log('index.html updated. Data © OpenStreetMap contributors (ODbL).');
}

/* ---------- self test ----------
   Fixtures, not data: a few hand-placed points that each land on one side of a
   rule, so the filters can be checked without touching the network. */
function selfTest() {
  const fail = [];
  const ok = (name, cond) => { if (!cond) fail.push(name); };

  // one junction on a due-east I-70, at -93.5
  const jgrid = grid([{ lat: 39.0, lon: -93.5, exit: '41' }], 0.5);

  ok('normRef I 70', normRef('I 70') === 'I-70');
  ok('normRef I-70;US 40', normRef('I-70;US 40') === 'I-70');
  ok('normRef US 40 rejected', normRef('US 40') === null);
  ok('normRef empty', normRef('') === null);

  // the ref match has to find the shield in a list and not match a longer number
  const re = n => new RegExp(refRegex(n));
  ok('refRegex plain', re('I-70').test('I 70'));
  ok('refRegex hyphen', re('I-70').test('I-70'));
  ok('refRegex in a list', re('I-70').test('US 40;I 70'));
  ok('refRegex trailing', re('I-70').test('I 70;US 40'));
  ok('refRegex not a prefix', !re('I-7').test('I 70'));
  ok('refRegex not a suffix', !re('I-70').test('I 470'));

  // shields come out of RAW, deduped, interstates only, in numeric order
  const html = 'const RAW = [[1,39,-94,"A","MO","","I-70",0,"","",0],'
             + '[2,39,-95,"B","KS","","I-135",0,"","",0],'
             + '[3,39,-96,"C","KS","","US Hwy-81",0,"","",0],'
             + '[4,39,-97,"D","KS","","I-70",0,"","",0]];';
  ok('shieldsFrom picks interstates only', JSON.stringify(shieldsFrom(html)) === '["I-70","I-135"]');

  // the server filtered by road already, so the shield is simply carried through
  const rest = buildRestAreas([
    { lat: 39.0015, lon: -93.6, tags: { highway: 'rest_area', name: 'Mineola Rest Area', direction: 'eastbound' } },
    { type: 'way', center: { lat: 39.002, lon: -93.4 }, tags: { highway: 'services', name: 'Plaza' } },
  ], 'I-70');
  ok('rest areas carry the shield', rest.length === 2 && rest.every(r => r.hwy === 'I-70'));
  ok('rest area direction read', rest[0]?.dir === 'East');
  ok('rest area way centre used', rest[1]?.lat === 39.002);

  // a McDonald's at the exit keeps it; one eight miles down the road does not,
  // which is the whole point of measuring from the interchange
  const mcd = buildMcds([
    { lat: 39.004, lon: -93.5, tags: { 'addr:city': 'Concordia', 'addr:state': 'MO' } },
    { lat: 39.006, lon: -93.9, tags: { 'addr:city': 'Nowhere', 'addr:state': 'MO' } },
  ], jgrid, 'I-70');
  ok("McDonald's at the exit kept", mcd.length === 1);
  ok("McDonald's exit number borrowed", mcd[0]?.exit === '41');
  ok("McDonald's far from any exit dropped", !mcd.some(m => m.city === 'Nowhere'));

  ok('exitOf reads ref', exitOf({ ref: '41' }) === '41');
  ok('exitOf takes the first of many', exitOf({ ref: '41;42' }) === '41');
  ok('exitOf empty', exitOf({}) === '');

  // duplicate mappings of one store collapse
  ok('dedupe collapses twins', dedupe([
    { lat: 39.0, lon: -93.5 }, { lat: 39.0004, lon: -93.5001 },
  ]).length === 1);

  // emitters and the marker patch
  ok('rest row shape', restRows(rest)[0] === '[39.0015,-93.6,"","I-70","","Mineola Rest Area","East"]');
  ok('mcd row shape', mcdRows(mcd)[0] === '[39.004,-93.5,"Concordia","MO","I-70","41"]');
  const marked = '/* BEGIN MCD_RAW */\nconst MCD_RAW = [];\n/* END MCD_RAW */';
  ok('patch rewrites between markers',
    patch(marked, 'MCD_RAW', ['[1,2]']) === '/* BEGIN MCD_RAW */\nconst MCD_RAW = [\n[1,2]\n];\n/* END MCD_RAW */');
  ok('patch restores empty', patch(marked, 'MCD_RAW', []) === marked);

  if (fail.length) { console.error('FAIL:\n  ' + fail.join('\n  ')); process.exit(1); }
  console.log('self-test: all checks passed');
}

/* only when run directly — the filters are importable for tests */
const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (import.meta.url === entry) {
  if (process.argv.includes('--self-test')) selfTest();
  else main().catch(e => { console.error(e.message); process.exit(1); });
}
