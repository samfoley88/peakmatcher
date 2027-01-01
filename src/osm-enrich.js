// Automatic Local OpenStreetMap Overpass Enrichment (tiny ~5–150 KB per 0.5° cell, cached permanently in IndexedDB)
// Pulls local peaks, hills, capes, beaches, islands, forts, castles, lighthouses, viewpoints & villages
// uniformly anywhere on Earth.

import { logInfo, logWarn } from './logger.js';

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

export function osmCellForLatLon(lat, lon) {
  const cLat = Math.floor(lat * 2) / 2;
  const cLon = Math.floor(lon * 2) / 2;
  const key = `osm:${cLat.toFixed(1)}_${cLon.toFixed(1)}`;
  // Query a 0.7° x 0.7° box (~25-45 km in every direction from anywhere in the 0.5° cell)
  const minLat = Math.max(-85, +(cLat - 0.1).toFixed(2));
  const maxLat = Math.min(85, +(cLat + 0.6).toFixed(2));
  const minLon = Math.max(-180, +(cLon - 0.1).toFixed(2));
  const maxLon = Math.min(180, +(cLon + 0.6).toFixed(2));
  return { key, cLat, cLon, bbox: [minLat, minLon, maxLat, maxLon] };
}

function parseNumber(val, maxVal = 9000) {
  if (val === undefined || val === null) return NaN;
  const s = String(val).trim().replace(',', '.');
  const m = /-?\d+(?:\.\d+)?/.exec(s);
  if (!m) return NaN;
  let num = parseFloat(m[0]);
  if (/ft|feet/i.test(s)) num *= 0.3048;
  if (num < -500 || num > maxVal) return NaN;
  return num;
}

function classifyOsmElement(el) {
  const t = el.tags;
  if (!t) return null;
  const name = (t['name:en'] || t.name || '').trim();
  if (name.length < 2) return null;

  const lat = typeof el.lat === 'number' ? el.lat : el.center?.lat;
  const lon = typeof el.lon === 'number' ? el.lon : el.center?.lon;
  if (typeof lat !== 'number' || typeof lon !== 'number') return null;

  const nat = t.natural || '';
  const hist = t.historic || '';
  const mm = t.man_made || '';
  const place = t.place || '';
  const tourism = t.tourism || '';

  let cat = -1;
  let sub = '';

  if (nat === 'peak' || nat === 'volcano') {
    cat = 0;
    if (nat === 'volcano') sub = 'volcano';
  } else if (nat === 'hill' || nat === 'ridge' || nat === 'saddle' || nat === 'arete') {
    cat = 1;
    if (nat === 'ridge' || nat === 'arete') sub = 'ridge';
    else if (nat === 'saddle') sub = 'pass';
  } else if (nat === 'cape' || nat === 'cliff' || nat === 'headland' || nat === 'peninsula') {
    cat = 2;
    sub = nat === 'cliff' ? 'cliff' : nat === 'cape' ? 'cape' : 'headland';
  } else if (nat === 'island' || nat === 'islet' || nat === 'rock') {
    cat = 3;
    if (nat === 'rock') sub = 'rock';
  } else if (mm === 'lighthouse' || t['seamark:type'] === 'light_major' || t['seamark:type'] === 'light_minor') {
    cat = 4;
    sub = 'lighthouse';
  } else if (mm === 'breakwater') {
    cat = 4;
    sub = 'breakwater';
  } else if (hist === 'fort' || hist === 'castle' || hist === 'ruins') {
    cat = 4;
    sub = hist;
  } else if (hist === 'monument' || hist === 'memorial' || mm === 'tower' || mm === 'beacon' || mm === 'cairn' || mm === 'windmill') {
    cat = 4;
    sub = mm || hist;
  } else if (tourism === 'viewpoint') {
    cat = 1;
    sub = 'viewpoint';
  } else if (nat === 'bay' || nat === 'beach') {
    cat = 5;
    if (nat === 'beach') sub = 'beach';
  } else if (place === 'city' || place === 'town' || place === 'village') {
    cat = 6;
    sub = place;
  }

  if (cat < 0) return null;

  const rawEle = parseNumber(t.ele, 9000);
  let ele = Number.isFinite(rawEle) ? Math.max(0, Math.round(rawEle)) : 0;

  let structH = 0;
  for (const hc of [t.height, t['seamark:landmark:height']]) {
    const h = parseNumber(hc, 1000);
    if (Number.isFinite(h) && h > structH) structH = Math.round(h);
  }
  let focalEle = 0;
  for (const fc of [t['seamark:light:height'], t['seamark:light:2:height'], t['seamark:light:1:height']]) {
    const f = parseNumber(fc, 1000);
    if (Number.isFinite(f) && f > focalEle) focalEle = Math.round(f);
  }
  if (cat === 4) {
    if (structH > 0 && ele === 0) ele = structH;
    if (focalEle > ele) ele = focalEle;
  }

  let pop = 0;
  if (t.population) {
    const pNum = parseInt(String(t.population).replace(/[,\.\s]/g, ''), 10);
    if (Number.isFinite(pNum) && pNum > 0) pop = pNum;
  }

  let wiki = '';
  if (t.wikipedia) {
    const ws = String(t.wikipedia).trim();
    const m = /^en:(.+)$/i.exec(ws);
    if (m) wiki = m[1].trim();
    else if (!/^[a-z]{2,3}:/i.test(ws)) wiki = ws;
  }

  const catBase =
    cat === 0 ? 120
      : cat === 1 ? 88
      : cat === 2 ? 138
      : cat === 3 ? 142
      : cat === 4 ? (sub === 'lighthouse' ? 175 : 120)
      : cat === 5 ? 70
      : place === 'city' ? 130 : place === 'town' ? 105 : 62;
  const wikiBonus = wiki || t.wikidata ? 70 : 0;
  const popBonus = pop > 0 ? Math.min(60, Math.log10(pop) * 11) : 0;
  const imp = Math.round((catBase + ele * 0.45 + wikiBonus + popBonus) * 10) / 10;

  const meta = {};
  if (sub) meta.s = sub;
  if (t.start_date) meta.b = String(t.start_date).trim();
  if (structH > 0) meta.h = structH;
  if (pop > 0) meta.p = pop;
  if (t.operator || t['heritage:operator']) meta.o = String(t.operator || t['heritage:operator']).trim();
  if (t.alt_name && String(t.alt_name).trim() !== name) meta.a = String(t.alt_name).trim();
  if (tourism === 'viewpoint') meta.v = 1;
  if (wiki) meta.w = wiki;
  if (t.description) meta.d = String(t.description).trim().slice(0, 240);

  const tuple = [
    Math.round(lat * 100000) / 100000,
    Math.round(lon * 100000) / 100000,
    ele,
    imp,
    cat,
    name,
  ];
  if (Object.keys(meta).length > 0) tuple.push(meta);
  return tuple;
}

export async function fetchLocalOsmPeaks(lat, lon) {
  const cell = osmCellForLatLon(lat, lon);
  const [s, w, n, e] = cell.bbox;
  const box = `${s},${w},${n},${e}`;

  const query =
    `[out:json][timeout:14][maxsize:4194304];(` +
    `node["natural"~"^(peak|volcano|hill|ridge|saddle|cape|cliff|headland|peninsula|island|islet|bay|beach|rock)$"]["name"](${box});` +
    `way["natural"~"^(cape|cliff|headland|peninsula|island|islet|bay|beach)$"]["name"](${box});` +
    `node["historic"~"^(fort|castle|ruins|monument|memorial)$"]["name"](${box});` +
    `way["historic"~"^(fort|castle)$"]["name"](${box});` +
    `node["man_made"~"^(lighthouse|breakwater|tower|beacon|cairn|windmill)$"]["name"](${box});` +
    `way["man_made"~"^(lighthouse|breakwater)$"]["name"](${box});` +
    `nwr["seamark:type"="light_major"]["name"](${box});` +
    `node["tourism"="viewpoint"]["name"](${box});` +
    `node["place"~"^(city|town|village)$"]["name"](${box});` +
    `);out center tags 1600;`;

  let lastErr = null;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    const t0 = performance.now();
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 14000) : null;
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          Accept: 'application/json',
        },
        body: 'data=' + encodeURIComponent(query),
        signal: ctrl?.signal,
      });
      if (timer) clearTimeout(timer);
      if (!resp.ok) {
        lastErr = new Error(`Overpass HTTP ${resp.status}`);
        logWarn('OSM', `${cell.key} failed on ${endpoint}: HTTP ${resp.status}`);
        continue;
      }
      const data = await resp.json();
      const rawEls = Array.isArray(data?.elements) ? data.elements : [];

      const candidates = [];
      for (let i = 0; i < rawEls.length; i++) {
        const tup = classifyOsmElement(rawEls[i]);
        if (tup) candidates.push(tup);
      }
      candidates.sort((a, b) => b[3] - a[3]);

      const terrain = [];
      const settlements = [];
      const seen = new Set();
      const lighthouses = [];

      for (let i = 0; i < candidates.length; i++) {
        const tup = candidates[i];
        const norm = tup[5].toLowerCase().replace(/[^a-z0-9]/g, '');
        const dedupeKey = `${Math.round(tup[0] * 250)}:${Math.round(tup[1] * 250)}:${norm}`;
        if (seen.has(dedupeKey)) continue;
        if (tup[6]?.s === 'lighthouse') {
          let dupLh = false;
          for (let j = 0; j < lighthouses.length; j++) {
            const lh = lighthouses[j];
            const dLat = (tup[0] - lh[0]) * 111.32;
            const dLon = (tup[1] - lh[1]) * 111.32 * Math.cos((tup[0] * Math.PI) / 180);
            if (dLat * dLat + dLon * dLon < 0.16) {
              dupLh = true;
              break;
            }
          }
          if (dupLh) continue;
          lighthouses.push(tup);
        }
        seen.add(dedupeKey);
        if (tup[4] === 6) settlements.push(tup);
        else terrain.push(tup);
      }

      const peaks = [...terrain.slice(0, 950), ...settlements.slice(0, 180)];
      peaks.sort((a, b) => b[3] - a[3]);

      const payload = {
        schema: 'peakmatcher-peaks-v3',
        pack: cell.key,
        source: 'osm-live',
        bbox: cell.bbox,
        count: peaks.length,
        peaks,
      };
      const buf = new TextEncoder().encode(JSON.stringify(payload)).buffer;
      logInfo(
        'OSM',
        `Enriched ${cell.key}: ${peaks.length} landmarks (${Math.round(buf.byteLength / 1024)} KB, ${Math.round(performance.now() - t0)}ms)`
      );
      return { cell, count: peaks.length, buffer: buf };
    } catch (err) {
      if (timer) clearTimeout(timer);
      lastErr = err;
      logWarn('OSM', `${cell.key} error on ${endpoint}: ${err?.message || err}`);
    }
  }
  throw lastErr || new Error('OpenStreetMap Overpass unavailable');
}

// --- Local OpenStreetMap Named Rivers & Lakes/Reservoirs (simplified polylines cached offline) ---

export function waterCellForLatLon(lat, lon) {
  const cLat = Math.floor(lat * 2) / 2;
  const cLon = Math.floor(lon * 2) / 2;
  const key = `water:${cLat.toFixed(1)}_${cLon.toFixed(1)}`;
  const minLat = Math.max(-85, +(cLat - 0.08).toFixed(2));
  const maxLat = Math.min(85, +(cLat + 0.58).toFixed(2));
  const minLon = Math.max(-180, +(cLon - 0.08).toFixed(2));
  const maxLon = Math.min(180, +(cLon + 0.58).toFixed(2));
  return { key, cLat, cLon, bbox: [minLat, minLon, maxLat, maxLon] };
}

function ptSegDist2(p, a, b) {
  const dx = b.lon - a.lon;
  const dy = b.lat - a.lat;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return (p.lon - a.lon) ** 2 + (p.lat - a.lat) ** 2;
  let t = ((p.lon - a.lon) * dx + (p.lat - a.lat) * dy) / len2;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const px = a.lon + t * dx;
  const py = a.lat + t * dy;
  return (p.lon - px) ** 2 + (p.lat - py) ** 2;
}

function simplifyGeom(geom, tolDeg = 0.0007) {
  const n = geom.length;
  if (n <= 2) return geom;
  const tol2 = tolDeg * tolDeg;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length > 0) {
    const [first, last] = stack.pop();
    let maxD2 = 0;
    let idx = -1;
    for (let i = first + 1; i < last; i++) {
      const d2 = ptSegDist2(geom[i], geom[first], geom[last]);
      if (d2 > maxD2) {
        maxD2 = d2;
        idx = i;
      }
    }
    if (maxD2 > tol2 && idx > first) {
      keep[idx] = 1;
      stack.push([first, idx], [idx, last]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push(geom[i]);
  }
  return out;
}

function packGeomFeature(name, geom, tolDeg, minPts) {
  if (!Array.isArray(geom) || geom.length < minPts) return null;
  const simp = simplifyGeom(geom, tolDeg);
  if (simp.length < minPts) return null;
  let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
  const coords = new Array(simp.length * 2);
  for (let i = 0; i < simp.length; i++) {
    const la = Math.round(simp[i].lat * 10000) / 10000;
    const lo = Math.round(simp[i].lon * 10000) / 10000;
    if (la < minLat) minLat = la;
    if (la > maxLat) maxLat = la;
    if (lo < minLon) minLon = lo;
    if (lo > maxLon) maxLon = lo;
    coords[i * 2] = la;
    coords[i * 2 + 1] = lo;
  }
  return [name, [minLat, minLon, maxLat, maxLon], coords];
}

export async function fetchLocalOsmWater(lat, lon) {
  const cell = waterCellForLatLon(lat, lon);
  const [s, w, n, e] = cell.bbox;
  const box = `${s},${w},${n},${e}`;

  const query =
    `[out:json][timeout:14][maxsize:4194304];` +
    `(way["waterway"="river"]["name"](${box}););out tags geom 420;` +
    `(way["natural"="water"]["name"](${box});way["water"="reservoir"](${box}););out tags geom 140;`;

  let lastErr = null;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    const t0 = performance.now();
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 14000) : null;
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          Accept: 'application/json',
        },
        body: 'data=' + encodeURIComponent(query),
        signal: ctrl?.signal,
      });
      if (timer) clearTimeout(timer);
      if (!resp.ok) {
        lastErr = new Error(`Overpass water HTTP ${resp.status}`);
        logWarn('WATER', `${cell.key} failed on ${endpoint}: HTTP ${resp.status}`);
        continue;
      }
      const data = await resp.json();
      const rawEls = Array.isArray(data?.elements) ? data.elements : [];

      const rivers = [];
      const lakes = [];
      const seenIds = new Set();

      for (let i = 0; i < rawEls.length; i++) {
        const el = rawEls[i];
        if (!el || seenIds.has(el.id) || !Array.isArray(el.geometry)) continue;
        seenIds.add(el.id);
        const t = el.tags || {};
        const name = (t['name:en'] || t.name || '').trim();
        if (t.waterway === 'river') {
          const packed = packGeomFeature(name, el.geometry, 0.00075, 2);
          if (packed) rivers.push(packed);
        } else if (t.natural === 'water' || t.water === 'reservoir') {
          // Skip tiny garden ponds (< ~120m across)
          const packed = packGeomFeature(name, el.geometry, 0.00055, 4);
          if (packed) {
            const b = packed[1];
            if (b[2] - b[0] >= 0.0012 || b[3] - b[1] >= 0.0018) {
              lakes.push(packed);
            }
          }
        }
      }

      const payload = {
        schema: 'peakmatcher-water-v1',
        cell: cell.key,
        bbox: cell.bbox,
        rivers,
        lakes,
      };
      const approxKb = Math.round(JSON.stringify(payload).length / 1024);
      logInfo(
        'WATER',
        `Cached ${cell.key}: ${rivers.length} river segments, ${lakes.length} lakes (~${approxKb} KB, ${Math.round(performance.now() - t0)}ms)`
      );
      return { cell, count: rivers.length + lakes.length, payload };
    } catch (err) {
      if (timer) clearTimeout(timer);
      lastErr = err;
      logWarn('WATER', `${cell.key} error on ${endpoint}: ${err?.message || err}`);
    }
  }
  throw lastErr || new Error('OpenStreetMap water Overpass unavailable');
}
