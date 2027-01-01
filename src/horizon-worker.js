// Web Worker: Decompresses Copernicus PMD1 & AWS Skadi HGT 30m DEM tiles, merges multi-pack named peaks,
// and computes 360° 9-band horizons + visible terrain/coastal features (R_eff ≈ 7,323 km).

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;
const R_EARTH = 6371000.0;
const REFRACTION_K = 0.13;
const R_EFF = R_EARTH / (1.0 - REFRACTION_K); // ~7,322,989 m

const NUM_RAYS = 1440; // 0.25° angular resolution across full 360°
// 11 fine depth bands (from 25m ultra-close headlands out to 300 km / 186 mi tall-mountain horizons)
const BAND_LIMITS_M = [300, 800, 1800, 3500, 7000, 14000, 28000, 55000, 100000, 175000, 300000];
const NUM_BANDS = BAND_LIMITS_M.length;
const MAX_RANGE_M = BAND_LIMITS_M[NUM_BANDS - 1];

// Precompute adaptive radial stepping schedule (20m near observer -> 1100m past 175 km)
const STEP_DISTS = [];
const STEP_BAND = [];
{
  let d = 25;
  let b = 0;
  while (d <= MAX_RANGE_M) {
    while (b < NUM_BANDS - 1 && d > BAND_LIMITS_M[b]) b++;
    STEP_DISTS.push(d);
    STEP_BAND.push(b);
    if (d < 800) d += 20;
    else if (d < 2500) d += 35;
    else if (d < 6000) d += 75;
    else if (d < 16000) d += 140;
    else if (d < 40000) d += 260;
    else if (d < 100000) d += 450;
    else if (d < 175000) d += 750;
    else d += 1100;
  }
}
const NUM_STEPS = STEP_DISTS.length;
const STEP_DIST_F32 = new Float32Array(STEP_DISTS);
const STEP_BAND_U8 = new Uint8Array(STEP_BAND);
const STEP_COS_ANG = new Float64Array(NUM_STEPS);
const STEP_SIN_ANG = new Float64Array(NUM_STEPS);
const STEP_CURV_DROP = new Float32Array(NUM_STEPS);
for (let i = 0; i < NUM_STEPS; i++) {
  const dist = STEP_DISTS[i];
  const ang = dist / R_EARTH;
  STEP_COS_ANG[i] = Math.cos(ang);
  STEP_SIN_ANG[i] = Math.sin(ang);
  STEP_CURV_DROP[i] = (dist * dist) / (2.0 * R_EFF);
}

const demCache = new Map();
let cachedPeaks = null; // v2: [lat, lon, ele, importance, cat, name]

async function gunzipBuffer(buf) {
  // Auto-detect gzip magic bytes (0x1f 0x8b): some static hosts/CDNs transparently decompress .gz responses
  const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (head.length < 2 || head[0] !== 0x1f || head[1] !== 0x8b) {
    return buf;
  }
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Browser lacks gzip DecompressionStream (update Safari/Chrome or open in main browser)');
  }
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).arrayBuffer();
}

function decodePmd1(rawBuf, lod = 'near') {
  const dv = new DataView(rawBuf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'PMD1') throw new Error('Invalid DEM magic: ' + magic);

  const width = dv.getUint16(4, true);
  const height = dv.getUint16(6, true);
  const minLat = dv.getFloat32(8, true);
  const maxLat = dv.getFloat32(12, true);
  const minLon = dv.getFloat32(16, true);
  const maxLon = dv.getFloat32(20, true);
  const flags = dv.getUint32(28, true);

  const n = width * height;
  const full = new Int16Array(n);
  const bytes = new Uint8Array(rawBuf);

  if (flags & 1) {
    const hiOff = 32;
    const loOff = 32 + n;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      let prev = 0;
      for (let x = 0; x < width; x++) {
        const i = row + x;
        const u = (bytes[hiOff + i] << 8) | bytes[loOff + i];
        const delta = (u >>> 1) ^ -(u & 1);
        prev += delta;
        full[i] = prev;
      }
    }
  } else {
    full.set(new Int16Array(rawBuf, 32, n));
  }

  // Far halo tiles (>95 km) downsample to ~300m (~260 KB RAM) for 300 km views with tiny mobile memory
  if (lod === 'far' && width > 600) {
    const stride = 8;
    const dw = Math.floor((width - 1) / stride) + 1;
    const dh = Math.floor((height - 1) / stride) + 1;
    const small = new Int16Array(dw * dh);
    for (let y = 0; y < dh; y++) {
      const sy = Math.min(height - 1, y * stride) * width;
      const dy = y * dw;
      for (let x = 0; x < dw; x++) {
        small[dy + x] = full[sy + Math.min(width - 1, x * stride)];
      }
    }
    return { width: dw, height: dh, minLat, maxLat, minLon, maxLon, data: small, lod: 'far' };
  }

  return { width, height, minLat, maxLat, minLon, maxLon, data: full, lod: 'near' };
}

// Parse tileId like "N50W005" or "S12E045" -> { minLat, maxLat, minLon, maxLon }
function parseTileIdBounds(tileId) {
  const m = /^([NS])(\d{2})([EW])(\d{3})$/i.exec(tileId || '');
  if (!m) throw new Error('Invalid DEM tile ID: ' + tileId);
  const minLat = (m[1].toUpperCase() === 'S' ? -1 : 1) * parseInt(m[2], 10);
  const minLon = (m[3].toUpperCase() === 'W' ? -1 : 1) * parseInt(m[4], 10);
  return { minLat, maxLat: minLat + 1, minLon, maxLon: minLon + 1 };
}

// Decode AWS Open Data Skadi / SRTM .hgt (big-endian Int16, 3601x3601 30m or 1201x1201 90m).
// Two-tier LOD:
//  - 'near' (<=95 km): 1801x1801 (~55m, 6.5 MB RAM) for crisp ridges
//  - 'far'  (95..300 km): 361x361 (~300m, 260 KB RAM) so 30+ far tiles use <8 MB total RAM
function decodeHgt(rawBuf, tileId, lod = 'near') {
  const { minLat, maxLat, minLon, maxLon } = parseTileIdBounds(tileId);
  const totalSamples = rawBuf.byteLength >>> 1;
  const srcDim = Math.round(Math.sqrt(totalSamples));
  if (srcDim * srcDim !== totalSamples || (srcDim !== 3601 && srcDim !== 1201)) {
    throw new Error(`Unexpected HGT size (${rawBuf.byteLength} bytes) for ${tileId}`);
  }
  const dv = new DataView(rawBuf);
  const stride = lod === 'far' ? (srcDim === 3601 ? 10 : 4) : (srcDim === 3601 ? 2 : 1);
  const dstDim = Math.floor((srcDim - 1) / stride) + 1;
  const out = new Int16Array(dstDim * dstDim);

  for (let y = 0; y < dstDim; y++) {
    const srcRow = (y * stride) * srcDim;
    const dstRow = y * dstDim;
    for (let x = 0; x < dstDim; x++) {
      const val = dv.getInt16((srcRow + x * stride) << 1, false);
      // Clamp AWS Skadi ocean bathymetry (<0m seafloor) & voids (-32768) to 0m sea level
      out[dstRow + x] = val < 0 ? 0 : val;
    }
  }
  return { width: dstDim, height: dstDim, minLat, maxLat, minLon, maxLon, data: out, lod };
}

function decodeDemTile(rawBuf, tileId, lod = 'near') {
  if (rawBuf.byteLength >= 32) {
    const dv = new DataView(rawBuf);
    if (
      dv.getUint8(0) === 0x50 && // 'P'
      dv.getUint8(1) === 0x4d && // 'M'
      dv.getUint8(2) === 0x44 && // 'D'
      dv.getUint8(3) === 0x31    // '1'
    ) {
      return decodePmd1(rawBuf, lod);
    }
  }
  return decodeHgt(rawBuf, tileId, lod);
}

let activeTileGrid = new Map();

function rebuildActiveTileGrid() {
  activeTileGrid = new Map();
  for (const tile of demCache.values()) {
    const lf = Math.round(tile.minLat);
    const lof = Math.round(tile.minLon);
    activeTileGrid.set(lf * 1000 + lof, tile);
  }
}

function sampleDem(lat, lon) {
  const lf = Math.floor(lat);
  const lof = Math.floor(lon);
  const tile = activeTileGrid.get(lf * 1000 + lof);
  if (!tile) return 0;

  const w = tile.width;
  const h = tile.height;
  const u = (lon - tile.minLon) * (w - 1);
  const v = (tile.maxLat - lat) * (h - 1);

  const x0 = Math.max(0, Math.min(w - 2, u | 0));
  const y0 = Math.max(0, Math.min(h - 2, v | 0));
  const fx = Math.max(0, Math.min(1, u - x0));
  const fy = Math.max(0, Math.min(1, v - y0));

  const data = tile.data;
  const row0 = y0 * w + x0;
  const row1 = row0 + w;
  const top = data[row0] + (data[row0 + 1] - data[row0]) * fx;
  const bot = data[row1] + (data[row1 + 1] - data[row1]) * fx;
  return top + (bot - top) * fy;
}

// Local 3x3 (~60-90m) max sample so shoreline headlands/points get their actual cliff crest height
function sampleDemLocalMax(lat, lon) {
  const lf = Math.floor(lat);
  const lof = Math.floor(lon);
  const tile = activeTileGrid.get(lf * 1000 + lof);
  if (!tile) return 0;

  const w = tile.width;
  const h = tile.height;
  const cx = Math.max(0, Math.min(w - 1, Math.round((lon - tile.minLon) * (w - 1))));
  const cy = Math.max(0, Math.min(h - 1, Math.round((tile.maxLat - lat) * (h - 1))));
  const data = tile.data;
  let best = -500;
  for (let dy = -2; dy <= 2; dy++) {
    const y = cy + dy;
    if (y < 0 || y >= h) continue;
    const row = y * w;
    for (let dx = -2; dx <= 2; dx++) {
      const x = cx + dx;
      if (x < 0 || x >= w) continue;
      const val = data[row + x];
      if (val > best) best = val;
    }
  }
  return best > -400 ? best : 0;
}

function hasDemCoverage(lat, lon) {
  const lf = Math.floor(lat);
  const lof = Math.floor(lon);
  return activeTileGrid.has(lf * 1000 + lof);
}

function distanceAndBearing(lat1Rad, lon1Rad, sinLat1, cosLat1, lat2Deg, lon2Deg) {
  const lat2 = lat2Deg * DEG;
  const lon2 = lon2Deg * DEG;
  const dLat = lat2 - lat1Rad;
  const dLon = lon2 - lon1Rad;

  const sinDLat = Math.sin(dLat * 0.5);
  const sinDLon = Math.sin(dLon * 0.5);
  const cosLat2 = Math.cos(lat2);
  const a = sinDLat * sinDLat + cosLat1 * cosLat2 * sinDLon * sinDLon;
  const distM = 2.0 * R_EARTH * Math.asin(Math.min(1.0, Math.sqrt(a)));

  const y = Math.sin(dLon) * cosLat2;
  const x = cosLat1 * Math.sin(lat2) - sinLat1 * cosLat2 * Math.cos(dLon);
  const azDeg = (Math.atan2(y, x) * RAD + 360.0) % 360.0;
  return { distM, azDeg };
}

// Theoretical sea-level horizon distance in meters from observer elevation (includes refraction)
function calcSeaHorizonM(obsEleM) {
  const h = Math.max(1.5, obsEleM);
  return Math.round(Math.max(4000, Math.min(MAX_RANGE_M, Math.sqrt(2.0 * R_EFF * h))));
}

// Two-height geometric line-of-sight distance between observer (hObs) and elevated peak/mountain (hTarget)
function calcTwoHeightHorizonM(obsEleM, targetEleM) {
  const d1 = Math.sqrt(2.0 * R_EFF * Math.max(1.5, obsEleM));
  const d2 = Math.sqrt(2.0 * R_EFF * Math.max(0.0, targetEleM));
  return Math.round(Math.min(MAX_RANGE_M, d1 + d2));
}

function computeHorizonAndPeaks(obsLat, obsLon, eyeHeightM) {
  const t0 = performance.now();

  const groundEle = Math.max(0, sampleDem(obsLat, obsLon));
  const obsEle = groundEle + eyeHeightM;
  const seaHorizonM = calcSeaHorizonM(obsEle);
  const inCoverage = hasDemCoverage(obsLat, obsLon);

  const lat0 = obsLat * DEG;
  const lon0 = obsLon * DEG;
  const sinLat0 = Math.sin(lat0);
  const cosLat0 = Math.cos(lat0);

  // Determine active raymarch limit from farthest loaded DEM tile so we never waste cycles beyond cached coverage
  let maxLoadedDistM = 45000;
  for (const tile of activeTileGrid.values()) {
    const corners = [
      [tile.minLat, tile.minLon],
      [tile.minLat, tile.maxLon],
      [tile.maxLat, tile.minLon],
      [tile.maxLat, tile.maxLon],
    ];
    for (let i = 0; i < 4; i++) {
      const { distM } = distanceAndBearing(lat0, lon0, sinLat0, cosLat0, corners[i][0], corners[i][1]);
      if (distM > maxLoadedDistM) maxLoadedDistM = distM;
    }
  }
  const activeRayMaxM = Math.min(MAX_RANGE_M, Math.max(45000, maxLoadedDistM + 5000));

  const bands = [];
  const bandDists = [];
  for (let b = 0; b < NUM_BANDS; b++) {
    const arr = new Float32Array(NUM_RAYS);
    arr.fill(-1.5);
    bands.push(arr);
    bandDists.push(new Float32Array(NUM_RAYS));
  }
  const skylineAngle = new Float32Array(NUM_RAYS);
  const skylineDist = new Float32Array(NUM_RAYS);
  skylineAngle.fill(-1.5);

  // 1. Cast 360° spherical rays into 11 distance bands (up to 300 km), recording crest angle + exact distance
  let farthestSkylineDistM = 0;
  for (let r = 0; r < NUM_RAYS; r++) {
    const azRad = (r * (360.0 / NUM_RAYS)) * DEG;
    const sinAz = Math.sin(azRad);
    const cosAz = Math.cos(azRad);

    let maxSky = -1.5;
    let maxSkyD = 0;

    for (let s = 0; s < NUM_STEPS; s++) {
      const dist = STEP_DIST_F32[s];
      if (dist > activeRayMaxM) break;

      const cosAng = STEP_COS_ANG[s];
      const sinAng = STEP_SIN_ANG[s];

      const sinLat = sinLat0 * cosAng + cosLat0 * sinAng * cosAz;
      const lat = Math.asin(Math.max(-1, Math.min(1, sinLat)));
      const lon = lon0 + Math.atan2(sinAz * sinAng * cosLat0, cosAng - sinLat0 * sinLat);

      const elev = sampleDem(lat * RAD, lon * RAD);
      const angle = Math.atan2(elev - obsEle - STEP_CURV_DROP[s], dist);

      const b = STEP_BAND_U8[s];
      const bArr = bands[b];
      if (angle > bArr[r]) {
        bArr[r] = angle;
        bandDists[b][r] = dist;
      }

      if (angle > maxSky) {
        maxSky = angle;
        maxSkyD = dist;
      }
    }

    skylineAngle[r] = maxSky;
    skylineDist[r] = maxSkyD;
    if (maxSky > -0.025 && maxSkyD > farthestSkylineDistM) {
      farthestSkylineDistM = maxSkyD;
    }
  }

  // 2. Test feature visibility & line-of-sight occlusion across all categories
  const visiblePeaks = [];
  let nearestPeak = null;
  let nearestPeakDist = Infinity;

  if (cachedPeaks && cachedPeaks.length > 0) {
    const dLatBox = MAX_RANGE_M / 111000.0;
    const dLonBox = MAX_RANGE_M / (111000.0 * Math.max(0.15, cosLat0));
    const minLat = obsLat - dLatBox;
    const maxLat = obsLat + dLatBox;
    const minLon = obsLon - dLonBox;
    const maxLon = obsLon + dLonBox;

    for (let i = 0; i < cachedPeaks.length; i++) {
      const p = cachedPeaks[i];
      const pLat = p[0];
      const pLon = p[1];
      if (pLat < minLat || pLat > maxLat || pLon < minLon || pLon > maxLon) continue;

      const { distM, azDeg } = distanceAndBearing(lat0, lon0, sinLat0, cosLat0, pLat, pLon);
      if (distM > MAX_RANGE_M) continue;

      const pEle = p[2];
      const pImp = p[3];
      // Support v3 ([lat,lon,ele,imp,cat,name,meta?]), v2 ([lat,lon,ele,imp,cat,name]), and v1
      const isV2Plus = p.length >= 6;
      const pCat = isV2Plus ? p[4] : 0;
      const pName = isV2Plus ? p[5] : p[4];
      const pMeta = p.length >= 7 && p[6] ? p[6] : null;

      if (distM < nearestPeakDist && pCat <= 3) {
        nearestPeakDist = distM;
        nearestPeak = { name: pName, ele: pEle, distM };
      }

      if (distM < 25) continue;

      // Choose realistic visual target elevation based on feature category
      let effEle;
      if (pCat <= 3) {
        // Peak, hill, headland, or island: snap up to local 60-90m DEM crest so shoreline points sit on cliffs
        const demCrest = sampleDemLocalMax(pLat, pLon);
        effEle = Math.max(pEle, demCrest, pCat >= 2 ? 6 : 0);
      } else if (pCat === 4) {
        // Landmark (lighthouse, breakwater, fort, castle)
        const demCrest = sampleDemLocalMax(pLat, pLon);
        effEle = Math.max(pEle, demCrest, 8);
      } else if (pCat === 5) {
        // Bay: water surface level
        effEle = 2;
      } else {
        // Village / town
        const demPt = sampleDem(pLat, pLon);
        effEle = Math.max(pEle, demPt, 6);
      }

      const curvDrop = (distM * distM) / (2.0 * R_EFF);
      const peakAngle = Math.atan2(effEle - obsEle - curvDrop, distM);

      // Strict line-of-sight occlusion test: cut off any feature hidden behind closer terrain
      const azRad = azDeg * DEG;
      const sinAz = Math.sin(azRad);
      const cosAz = Math.cos(azRad);
      // Keep margin tight so cliffs/headlands right in front of bays or villages are never skipped
      const margin = pCat >= 4
        ? 55
        : pCat >= 2
          ? Math.min(120, Math.max(55, distM * 0.025))
          : Math.min(150, Math.max(60, distM * 0.022));
      const stopDist = Math.max(50, distM - margin);

      let blockingAngle = -1.5;
      for (let s = 0; s < NUM_STEPS; s++) {
        const d = STEP_DIST_F32[s];
        if (d >= stopDist) break;
        const cosAng = STEP_COS_ANG[s];
        const sinAng = STEP_SIN_ANG[s];
        const sinLat = sinLat0 * cosAng + cosLat0 * sinAng * cosAz;
        const lat = Math.asin(Math.max(-1, Math.min(1, sinLat)));
        const lon = lon0 + Math.atan2(sinAz * sinAng * cosLat0, cosAng - sinLat0 * sinLat);
        const h = sampleDem(lat * RAD, lon * RAD);
        const a = Math.atan2(h - obsEle - STEP_CURV_DROP[s], d);
        if (a > blockingAngle) blockingAngle = a;
      }

      // Tight angular tolerance (0.04° for bays/villages/landmarks; 0.11° for summits/headlands to absorb 30m DEM grid rounding)
      const tolRad = pCat >= 4 ? 0.0007 : 0.0019;
      const occluded = peakAngle < blockingAngle - tolRad;

      const rayIdx = Math.round((azDeg / 360.0) * NUM_RAYS) % NUM_RAYS;
      const skyA = skylineAngle[rayIdx];
      const onSkyline = !occluded && peakAngle >= skyA - 0.0045;
      const displayAngle = (onSkyline && pCat <= 3) ? Math.max(peakAngle, skyA) : peakAngle;
      const clearHorizonM = calcTwoHeightHorizonM(obsEle, effEle);

      visiblePeaks.push({
        name: pName,
        lat: pLat,
        lon: pLon,
        ele: Math.round(effEle),
        distM: Math.round(distM),
        clearHorizonM,
        azDeg,
        angleRad: displayAngle,
        cat: pCat,
        imp: pImp,
        onSkyline,
        occluded,
        meta: pMeta,
      });
    }
  }

  // Compute dynamic Auto view distance accounting for tall visible mountains (not just 0m sea horizon!)
  let farthestVisibleMountainM = 0;
  let farthestVisiblePeak = null;
  for (let i = 0; i < visiblePeaks.length; i++) {
    const p = visiblePeaks[i];
    if (p.occluded) continue;
    // Allow tall mountains / skyline peaks out to their true two-height clear-air horizon
    if (p.distM <= p.clearHorizonM && (p.ele >= 350 || p.onSkyline)) {
      if (p.distM > farthestVisibleMountainM) {
        farthestVisibleMountainM = p.distM;
        farthestVisiblePeak = { name: p.name, ele: p.ele, distM: p.distM };
      }
    }
  }
  const autoMaxDistM = Math.round(
    Math.max(
      seaHorizonM,
      Math.min(MAX_RANGE_M, Math.max(farthestSkylineDistM, farthestVisibleMountainM) * 1.05)
    )
  );

  const elapsedMs = Math.round(performance.now() - t0);

  let skyMinRad = Infinity;
  let skyMaxRad = -Infinity;
  for (let r = 0; r < NUM_RAYS; r++) {
    const a = skylineAngle[r];
    if (a > -1.35) {
      if (a < skyMinRad) skyMinRad = a;
      if (a > skyMaxRad) skyMaxRad = a;
    }
  }
  const skylineMinDeg = Number.isFinite(skyMinRad) ? Math.round(skyMinRad * RAD * 100) / 100 : null;
  const skylineMaxDeg = Number.isFinite(skyMaxRad) ? Math.round(skyMaxRad * RAD * 100) / 100 : null;
  const skylineSpanDeg =
    skylineMinDeg !== null && skylineMaxDeg !== null
      ? Math.round((skylineMaxDeg - skylineMinDeg) * 100) / 100
      : 0;

  return {
    obsLat,
    obsLon,
    groundEle: Math.round(groundEle),
    obsEle: Math.round(obsEle),
    seaHorizonM,
    autoMaxDistM,
    farthestVisiblePeak,
    inCoverage,
    loadedTilesCount: demCache.size,
    loadedTileIds: [...demCache.keys()].sort(),
    loadedPeaksCount: cachedPeaks ? cachedPeaks.length : 0,
    skylineMinDeg,
    skylineMaxDeg,
    skylineSpanDeg,
    farthestSkylineDistM: Math.round(farthestSkylineDistM),
    numRays: NUM_RAYS,
    bandLimitsM: BAND_LIMITS_M,
    bands,
    bandDists,
    skylineAngle,
    skylineDist,
    peaks: visiblePeaks,
    nearestPeak: nearestPeak && nearestPeak.distM < 350 ? nearestPeak : null,
    elapsedMs,
  };
}

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'loadPeaks') {
      if (msg.gzBuffer) {
        const raw = await gunzipBuffer(msg.gzBuffer);
        const text = new TextDecoder().decode(raw);
        const parsed = JSON.parse(text);
        cachedPeaks = parsed.peaks || [];
      }
      self.postMessage({ id: msg.id, ok: true, count: cachedPeaks ? cachedPeaks.length : 0 });
      return;
    }

    if (msg.type === 'loadPeaksPacks') {
      const buffers = msg.buffers || [];
      const merged = [];
      const seen = new Set();
      for (let i = 0; i < buffers.length; i++) {
        if (!buffers[i]) continue;
        const raw = await gunzipBuffer(buffers[i]);
        const text = new TextDecoder().decode(raw);
        const parsed = JSON.parse(text);
        const arr = parsed.peaks || [];
        for (let j = 0; j < arr.length; j++) {
          const p = arr[j];
          const name = p.length >= 6 ? p[5] : p[4];
          const norm = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
          const key = `${Math.round(p[0] * 250)}:${Math.round(p[1] * 250)}:${norm}`;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(p);
        }
      }
      cachedPeaks = merged;
      self.postMessage({ id: msg.id, ok: true, count: cachedPeaks.length });
      return;
    }

    if (msg.type === 'loadTile') {
      const wantLod = msg.lod === 'far' ? 'far' : 'near';
      const existing = demCache.get(msg.tileId);
      if ((!existing || (existing.lod === 'far' && wantLod === 'near')) && msg.gzBuffer) {
        const raw = await gunzipBuffer(msg.gzBuffer);
        const grid = decodeDemTile(raw, msg.tileId, wantLod);
        demCache.set(msg.tileId, grid);
        rebuildActiveTileGrid();
      }
      self.postMessage({ id: msg.id, ok: true, tileId: msg.tileId });
      return;
    }

    if (msg.type === 'evictTilesExcept') {
      const keep = new Set(msg.tileIds || []);
      let changed = false;
      for (const tid of [...demCache.keys()]) {
        if (!keep.has(tid)) {
          demCache.delete(tid);
          changed = true;
        }
      }
      if (changed) rebuildActiveTileGrid();
      self.postMessage({ id: msg.id, ok: true, loadedCount: demCache.size });
      return;
    }

    if (msg.type === 'hasTiles') {
      const reqs = msg.tileRequests || (msg.tileIds || []).map((id) => ({ id, lod: 'near' }));
      const missing = [];
      for (let i = 0; i < reqs.length; i++) {
        const r = reqs[i];
        const ex = demCache.get(r.id);
        if (!ex || (ex.lod === 'far' && r.lod === 'near')) {
          missing.push(r);
        }
      }
      self.postMessage({ id: msg.id, ok: true, missing });
      return;
    }

    if (msg.type === 'compute') {
      const result = computeHorizonAndPeaks(msg.lat, msg.lon, msg.eyeHeightM ?? 2.0);
      const transfers = [result.skylineAngle.buffer, result.skylineDist.buffer];
      for (const b of result.bands) transfers.push(b.buffer);
      for (const bd of result.bandDists) transfers.push(bd.buffer);
      self.postMessage({ id: msg.id, ok: true, result }, transfers);
      return;
    }

    if (msg.type === 'renderTopDownMap') {
      const mapRes = renderTopDownReliefMap(
        msg.centerLat,
        msg.centerLon,
        msg.radiusM ?? 25000,
        msg.sizePx ?? 512,
        msg.theme === 'dark' ? 'dark' : 'light'
      );
      self.postMessage({ id: msg.id, ok: true, map: mapRes }, [mapRes.rgbaBuffer]);
      return;
    }
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: err?.message || String(err) });
  }
};

// Fast separable 5-tap Gaussian blur ([1, 4, 6, 4, 1] / 16) in-place with reusable scratch buffer
function smoothFloatGrid(grid, tmp, w, h, passes) {
  for (let pass = 0; pass < passes; pass++) {
    // Horizontal pass
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const xm2 = x > 1 ? x - 2 : 0;
        const xm1 = x > 0 ? x - 1 : 0;
        const xp1 = x + 1 < w ? x + 1 : w - 1;
        const xp2 = x + 2 < w ? x + 2 : w - 1;
        tmp[row + x] =
          (grid[row + xm2] +
            grid[row + xm1] * 4.0 +
            grid[row + x] * 6.0 +
            grid[row + xp1] * 4.0 +
            grid[row + xp2]) *
          0.0625;
      }
    }
    // Vertical pass
    for (let y = 0; y < h; y++) {
      const ym2 = (y > 1 ? y - 2 : 0) * w;
      const ym1 = (y > 0 ? y - 1 : 0) * w;
      const y0 = y * w;
      const yp1 = (y + 1 < h ? y + 1 : h - 1) * w;
      const yp2 = (y + 2 < h ? y + 2 : h - 1) * w;
      for (let x = 0; x < w; x++) {
        grid[y0 + x] =
          (tmp[ym2 + x] +
            tmp[ym1 + x] * 4.0 +
            tmp[y0 + x] * 6.0 +
            tmp[yp1 + x] * 4.0 +
            tmp[yp2 + x]) *
          0.0625;
      }
    }
  }
}

// Renders a classic Ordnance Survey-inspired offline map with smooth anti-aliased coastlines & orange contours
function renderTopDownReliefMap(centerLat, centerLon, radiusM, sizePx, theme) {
  const t0 = performance.now();
  const S = Math.max(128, Math.min(768, sizePx | 0));
  const R = Math.max(1000, Math.min(320000, radiusM));
  const mPerDegLat = 111320.0;
  const mPerDegLon = 111320.0 * Math.max(0.15, Math.cos(centerLat * DEG));
  const spanM = R * 2.0;

  // Classic OS-style adaptive contour intervals (index contour every 5th line)
  const contourStep =
    R <= 3500 ? 10
      : R <= 10000 ? 20
      : R <= 26000 ? 50
      : R <= 70000 ? 100
      : R <= 160000 ? 200
      : 500;
  const majorContourStep = contourStep * 5;

  const n = S * S;
  const elevGrid = new Float32Array(n);
  const landMask = new Float32Array(n);
  const covGrid = new Uint8Array(n);
  const scratch = new Float32Array(n);
  let maxLandEle = 100;

  for (let y = 0; y < S; y++) {
    const dyM = (0.5 - (y + 0.5) / S) * spanM;
    const lat = centerLat + dyM / mPerDegLat;
    const row = y * S;
    for (let x = 0; x < S; x++) {
      const dxM = ((x + 0.5) / S - 0.5) * spanM;
      const lon = centerLon + dxM / mPerDegLon;
      const idx = row + x;
      if (hasDemCoverage(lat, lon)) {
        covGrid[idx] = 1;
        const e = sampleDem(lat, lon);
        if (e > 0.4) {
          elevGrid[idx] = e;
          landMask[idx] = 1.0;
          if (e > maxLandEle) maxLandEle = e;
        } else {
          elevGrid[idx] = 0.0;
          landMask[idx] = -1.0;
        }
      } else {
        covGrid[idx] = 0;
        elevGrid[idx] = 0.0;
        landMask[idx] = 1.0;
      }
    }
  }

  // Smooth elevation generously (eliminates 60m DEM grid stair-stepping for flowing OS curves)
  // Scale passes gently with zoom so close-up contours stay silky rather than boxy
  const elevPasses = R <= 12000 ? 5 : R <= 40000 ? 4 : 3;
  smoothFloatGrid(elevGrid, scratch, S, S, elevPasses);

  // Smooth signed land/sea mask (2 passes rounds blocky coastal pixels without shifting shoreline bias)
  const coastPasses = R <= 15000 ? 3 : 2;
  smoothFloatGrid(landMask, scratch, S, S, coastPasses);

  const rgba = new Uint8ClampedArray(n * 4);
  const dark = theme === 'dark';

  // Traditional Ordnance Survey palette
  const uncovR = dark ? 14 : 240, uncovG = dark ? 19 : 239, uncovB = dark ? 25 : 233;
  const seaR = dark ? 19 : 199, seaG = dark ? 38 : 230, seaB = dark ? 56 : 245;
  const coastR = dark ? 76 : 42, coastG = dark ? 148 : 132, coastB = dark ? 196 : 184;
  const minCR = dark ? 156 : 214, minCG = dark ? 108 : 142, minCB = dark ? 66 : 78;
  const majCR = dark ? 222 : 182, majCG = dark ? 144 : 92, majCB = dark ? 78 : 32;

  const invC = 1.0 / contourStep;
  const invM = 1.0 / majorContourStep;

  for (let y = 0; y < S; y++) {
    const row = y * S;
    const rowU = (y > 0 ? y - 1 : 0) * S;
    const rowD = (y + 1 < S ? y + 1 : S - 1) * S;
    const outRow = row * 4;

    for (let x = 0; x < S; x++) {
      const idx = row + x;
      const p = outRow + x * 4;

      if (!covGrid[idx]) {
        const hatch = ((x + y) & 15) === 0 ? (dark ? 4 : -5) : 0;
        rgba[p] = uncovR + hatch;
        rgba[p + 1] = uncovG + hatch;
        rgba[p + 2] = uncovB + hatch;
        rgba[p + 3] = 255;
        continue;
      }

      const xL = x > 0 ? x - 1 : 0;
      const xR = x + 1 < S ? x + 1 : S - 1;

      // Signed sub-pixel distance to smooth coastline (positive = inland, negative = sea)
      const lm = landMask[idx];
      const lmx = (landMask[row + xR] - landMask[row + xL]) * 0.5;
      const lmy = (landMask[rowD + x] - landMask[rowU + x]) * 0.5;
      const lmGrad = Math.hypot(lmx, lmy);
      const coastSignedPx = lmGrad > 0.005 ? lm / lmGrad : (lm >= 0 ? 5.0 : -5.0);

      // Clean OS land colour
      const e = elevGrid[idx];
      const upland = e > 250 ? Math.min(1.0, (e - 250) / 900.0) : 0.0;
      let landR, landG, landB;
      if (!dark) {
        landR = 248 - upland * 9;
        landG = 247 - upland * 14;
        landB = 240 - upland * 22;
      } else {
        landR = 20 + upland * 10;
        landG = 25 + upland * 10;
        landB = 32 + upland * 8;
      }

      // Smooth sub-pixel anti-aliased OS contours on land (fwidth-style isoline distance!)
      if (coastSignedPx > 0.4 && e > contourStep * 0.35) {
        const gx = (elevGrid[row + xR] - elevGrid[row + xL]) * 0.5;
        const gy = (elevGrid[rowD + x] - elevGrid[rowU + x]) * 0.5;
        const grad = Math.hypot(gx, gy);

        if (grad > 0.025) {
          // Major index contour (every 5th line, crisp ~1.4px anti-aliased stroke)
          const vMaj = e * invM;
          const dMajPx = (Math.abs(vMaj - Math.round(vMaj)) * majorContourStep) / grad;
          const majAlpha = dMajPx < 1.35 ? Math.min(1.0, (1.35 - dMajPx) * 0.95) * (dark ? 0.88 : 0.92) : 0.0;

          if (majAlpha > 0.01) {
            landR = landR * (1 - majAlpha) + majCR * majAlpha;
            landG = landG * (1 - majAlpha) + majCG * majAlpha;
            landB = landB * (1 - majAlpha) + majCB * majAlpha;
          } else {
            // Minor contour (~0.85px anti-aliased stroke; fades softly on near-vertical cliffs)
            const vMin = e * invC;
            const dMinPx = (Math.abs(vMin - Math.round(vMin)) * contourStep) / grad;
            if (dMinPx < 0.92) {
              const cliffFade = grad > contourStep * 0.85
                ? Math.max(0.0, 1.0 - (grad - contourStep * 0.85) / (contourStep * 0.75))
                : 1.0;
              const minAlpha = Math.min(1.0, (0.92 - dMinPx) * 1.05) * (dark ? 0.58 : 0.66) * cliffFade;
              if (minAlpha > 0.01) {
                landR = landR * (1 - minAlpha) + minCR * minAlpha;
                landG = landG * (1 - minAlpha) + minCG * minAlpha;
                landB = landB * (1 - minAlpha) + minCB * minAlpha;
              }
            }
          }
        }
      }

      // Blend land vs sea cleanly across the 1px coastline edge
      const landMix = coastSignedPx <= -0.5 ? 0.0 : coastSignedPx >= 0.5 ? 1.0 : coastSignedPx + 0.5;
      let rr = seaR * (1 - landMix) + landR * landMix;
      let gg = seaG * (1 - landMix) + landG * landMix;
      let bb = seaB * (1 - landMix) + landB * landMix;

      // Crisp smooth anti-aliased OS cyan-blue coastline stroke right on coastSignedPx = 0
      const absCoast = Math.abs(coastSignedPx);
      if (absCoast < 1.25 && covGrid[row + xL] && covGrid[row + xR] && covGrid[rowU + x] && covGrid[rowD + x]) {
        const ca = Math.min(1.0, (1.25 - absCoast) * 0.95) * (dark ? 0.85 : 0.90);
        rr = rr * (1 - ca) + coastR * ca;
        gg = gg * (1 - ca) + coastG * ca;
        bb = bb * (1 - ca) + coastB * ca;
      }

      rgba[p] = rr < 0 ? 0 : rr > 255 ? 255 : rr | 0;
      rgba[p + 1] = gg < 0 ? 0 : gg > 255 ? 255 : gg | 0;
      rgba[p + 2] = bb < 0 ? 0 : bb > 255 ? 255 : bb | 0;
      rgba[p + 3] = 255;
    }
  }

  return {
    rgbaBuffer: rgba.buffer,
    sizePx: S,
    centerLat,
    centerLon,
    radiusM: R,
    contourStep,
    majorContourStep,
    maxLandEle: Math.round(maxLandEle),
    theme,
    elapsedMs: Math.round(performance.now() - t0),
  };
}
