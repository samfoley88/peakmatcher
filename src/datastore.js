// Global Multi-Pack Offline IndexedDB Datastore (v3)
// - Supports 3-level hierarchy: Country -> Nation/State/Province -> Sub-region
// - Supports download, update, and removal at ANY hierarchy level OR by X-mile radius around observer
// - Shares deduplicated 1°x1° DEM tiles across packs (AWS Open Data Skadi 30m HGT worldwide)
// - Detects Wi-Fi vs Mobile Data & never silently downloads tiles over cellular

import { logInfo, logWarn } from './logger.js';

const DB_NAME = 'peakmatcher-offline-v1';
const DB_VERSION = 1;
const DEG = Math.PI / 180;
const KM_PER_MILE = 1.609344;
// Effective Earth diameter factor with standard atmospheric refraction (2 * R_eff / 1000 ≈ 14.646 km per metre of height)
const TWO_REFF_KM_PER_M = 14.646;
const MAX_SIGHTLINE_HALO_KM = 225;

// Practical clear-air sightline distance in km between vantage (h1M) and target mountain (h2M).
// Combines geometric Earth-curvature horizon with a realistic prominence/haze ceiling so
// flatlands/low hills stay compact (~30-65 km) while 4,000m-8,800m giants reach up to 225 km.
export function calcSightlineKm(h1M, h2M) {
  const geomKm =
    Math.sqrt(TWO_REFF_KM_PER_M * Math.max(25, h1M || 0)) +
    Math.sqrt(TWO_REFF_KM_PER_M * Math.max(0, h2M || 0));
  const practicalHazeCapKm = Math.min(MAX_SIGHTLINE_HALO_KM, 25 + 0.048 * Math.max(0, h2M || 0));
  return Math.min(geomKm, practicalHazeCapKm);
}

async function gunzipJsonResponse(resp) {
  const buf = await resp.arrayBuffer();
  const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  let raw = buf;
  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('Browser lacks gzip DecompressionStream (update Safari/Chrome or open in main browser)');
    }
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    raw = await new Response(stream).arrayBuffer();
  }
  return JSON.parse(new TextDecoder().decode(raw));
}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      if (!db.objectStoreNames.contains('dem')) db.createObjectStore('dem');
      if (!db.objectStoreNames.contains('peaks')) db.createObjectStore('peaks');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGet(db, store, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbPut(db, store, key, val) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const req = tx.objectStore(store).put(val, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function idbDelete(db, store, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const req = tx.objectStore(store).delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function idbClear(db, store) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const req = tx.objectStore(store).clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function idbKeys(db, store) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAllKeys();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export function formatBytesMb(bytes) {
  if (!bytes || bytes <= 0) return '0 MB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 100 * 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function parseTileId(tileId) {
  const m = /^([NS])(\d{2})([EW])(\d{3})$/.exec(tileId);
  if (!m) return null;
  const lat = (m[1] === 'S' ? -1 : 1) * parseInt(m[2], 10);
  const lon = (m[3] === 'W' ? -1 : 1) * parseInt(m[4], 10);
  return { lat, lon, band: m[1] + m[2] };
}

export function tileIdForLatLon(lat, lon) {
  const lf = Math.floor(lat);
  const lof = Math.floor(lon);
  const ns = lf >= 0 ? 'N' : 'S';
  const ew = lof >= 0 ? 'E' : 'W';
  return `${ns}${String(Math.abs(lf)).padStart(2, '0')}${ew}${String(Math.abs(lof)).padStart(3, '0')}`;
}

async function fetchWithRetry(url, opts = {}, retries = 2) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (opts.signal?.aborted) throw new DOMException('Download cancelled', 'AbortError');
    try {
      const resp = await fetch(url, opts);
      if (resp.ok) return resp;
      // Don't retry permanent 404/403 errors
      if (resp.status === 404 || resp.status === 403) {
        throw new Error(`HTTP ${resp.status}`);
      }
      lastErr = new Error(`HTTP ${resp.status}`);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      lastErr = err;
    }
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
    }
  }
  throw lastErr || new Error('Network error');
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * DEG;
  const dLon = (lon2 - lon1) * DEG;
  const a =
    Math.sin(dLat * 0.5) ** 2 +
    Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLon * 0.5) ** 2;
  return 2 * 6371.0 * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Shortest distance in km from point (lat, lon) to rectangle [minLat..maxLat, minLon..maxLon]
function distToBoxKm(lat, lon, minLat, maxLat, minLon, maxLon) {
  const cLat = Math.max(minLat, Math.min(maxLat, lat));
  const cLon = Math.max(minLon, Math.min(maxLon, lon));
  if (cLat === lat && cLon === lon) return 0;
  return haversineKm(lat, lon, cLat, cLon);
}

// Detect Wi-Fi vs Mobile Data (Android Chrome Network Information API)
export function getNetworkInfo() {
  const online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
  if (!online) {
    return {
      online: false,
      isWifi: false,
      isCellular: false,
      isUnverifiedMobile: false,
      saveData: false,
      type: 'none',
      label: 'Offline',
    };
  }
  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
  const type = conn?.type || 'unknown';
  const eff = conn?.effectiveType || '';
  const saveData = Boolean(conn?.saveData);

  if (type === 'wifi' || type === 'ethernet') {
    return {
      online: true,
      isWifi: true,
      isCellular: false,
      isUnverifiedMobile: false,
      saveData,
      type,
      effectiveType: eff,
      label: type === 'wifi' ? 'Wi-Fi' : 'Ethernet',
    };
  }
  if (type === 'cellular' || saveData) {
    const effTag = eff ? eff.toUpperCase() : 'Cellular';
    return {
      online: true,
      isWifi: false,
      isCellular: true,
      isUnverifiedMobile: false,
      saveData,
      type: type === 'cellular' ? 'cellular' : 'save-data',
      effectiveType: eff,
      label: saveData ? `Mobile / Data Saver (${effTag})` : `Mobile Data (${effTag})`,
    };
  }
  const isMobileUa =
    typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
  return {
    online: true,
    isWifi: false,
    isCellular: false,
    isUnverifiedMobile: isMobileUa,
    saveData: false,
    type: 'unknown',
    effectiveType: eff,
    label: isMobileUa
      ? eff
        ? `Online (${eff.toUpperCase()} · Wi-Fi unverified)`
        : 'Online (Wi-Fi unverified)'
      : eff
        ? `Online (${eff.toUpperCase()})`
        : 'Online',
  };
}

export class OfflineDatastore {
  constructor() {
    this.db = null;
    this.catalog = null;
    this.nodeById = new Map();
    this.parentById = new Map();
    this.leafPacks = [];
    this.leafById = new Map();
    this.tileIndex = []; // pre-parsed { id, lat, lon, bytes, local, maxElev } for fast global halo scans
    this.tileToLeaves = new Map(); // tileId -> Set<leafPack>
  }

  _indexCatalog(cat) {
    this.catalog = cat;
    this.nodeById.clear();
    this.parentById.clear();
    this.leafPacks = [];
    this.leafById.clear();
    this.tileIndex = [];
    this.tileToLeaves.clear();

    for (const [tid, info] of Object.entries(cat.tiles || {})) {
      const p = parseTileId(tid);
      if (!p) continue;
      this.tileIndex.push({
        id: tid,
        lat: p.lat,
        lon: p.lon,
        bytes: info[0] || 0,
        local: info[1] === 1,
        maxElev: info[2] || 0,
      });
    }

    const walk = (node, parent, pathNames) => {
      const breadcrumb = [...pathNames, node.name];
      node._path = breadcrumb;
      node._pathStr = breadcrumb.join(' › ');
      node._parentId = parent ? parent.id : null;
      this.nodeById.set(node.id, node);
      if (parent) this.parentById.set(node.id, parent);

      if (Array.isArray(node.children) && node.children.length > 0) {
        const tileSet = new Set();
        const leaves = [];
        let peaksCount = 0;
        let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
        for (const ch of node.children) {
          walk(ch, node, breadcrumb);
          for (const t of ch._tileIds) tileSet.add(t);
          for (const l of ch._leafPacks) leaves.push(l);
          peaksCount += ch._peaksCount;
          if (ch.bbox) {
            minLat = Math.min(minLat, ch.bbox[0]);
            minLon = Math.min(minLon, ch.bbox[1]);
            maxLat = Math.max(maxLat, ch.bbox[2]);
            maxLon = Math.max(maxLon, ch.bbox[3]);
          }
        }
        node._tileIds = [...tileSet];
        node._leafPacks = leaves;
        node._peaksCount = peaksCount;
        node._isLeaf = false;
        if (minLat <= maxLat) node.bbox = [minLat, minLon, maxLat, maxLon];
      } else {
        node._tileIds = node.tileIds || [];
        node._leafPacks = [node];
        node._peaksCount = node.peaksCount || 0;
        node._isLeaf = true;
        this.leafPacks.push(node);
        this.leafById.set(node.id, node);
        for (const tid of node._tileIds) {
          let set = this.tileToLeaves.get(tid);
          if (!set) {
            set = new Set();
            this.tileToLeaves.set(tid, set);
          }
          set.add(node);
        }
      }

      // Compute exact full size (deduplicated DEM tiles + all leaf feature packs)
      let demBytes = 0;
      for (const tid of node._tileIds) {
        const info = cat.tiles?.[tid];
        if (info) demBytes += info[0] || 0;
      }
      let peaksBytes = 0;
      for (const lp of node._leafPacks) peaksBytes += lp.peaksBytes || 0;
      node._demBytes = demBytes;
      node._peaksBytes = peaksBytes;
      node._totalBytes = demBytes + peaksBytes;
    };

    for (const root of cat.tree || []) walk(root, null, []);
  }

  async _fetchCatalogNetwork() {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const t0 = performance.now();
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 20000) : null;
      try {
        const resp = await fetch('./data/catalog.json.gz', { cache: 'no-cache', signal: ctrl?.signal });
        if (timer) clearTimeout(timer);
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const cat = await gunzipJsonResponse(resp);
        await idbPut(this.db, 'meta', 'catalog', cat);
        this._indexCatalog(cat);
        logInfo('DATA', `Catalog network fetch OK in ${Math.round(performance.now() - t0)}ms (attempt ${attempt + 1})`);
        return cat;
      } catch (err) {
        if (timer) clearTimeout(timer);
        lastErr = err;
        logWarn('DATA', `Catalog fetch attempt ${attempt + 1} failed after ${Math.round(performance.now() - t0)}ms: ${err?.message || err}`);
        if (attempt === 0) await new Promise((r) => setTimeout(r, 900));
      }
    }
    throw lastErr || new Error('Catalog fetch failed');
  }

  async init() {
    this.db = await openDb();
    try {
      const cat = await this._fetchCatalogNetwork();
      logInfo('DATA', `Loaded live catalog v=${cat.v} (${this.tileIndex.length} tiles, ${this.leafPacks.length} packs)`);
      return cat;
    } catch (err) {
      logWarn('DATA', `Live catalog fetch skipped/failed (${err?.message || err}); falling back to cache`);
    }
    const cached = await idbGet(this.db, 'meta', 'catalog');
    if (cached) {
      this._indexCatalog(cached);
      logInfo('DATA', `Loaded cached catalog v=${cached.v} (${this.tileIndex.length} tiles, ${this.leafPacks.length} packs)`);
      return cached;
    }
    throw new Error('Offline catalog not cached yet. Connect briefly to load the region directory.');
  }

  async getInstalledState() {
    if (!this.db) return { demSet: new Set(), packVersions: {}, peakKeys: new Set() };
    const demKeys = await idbKeys(this.db, 'dem');
    const peakKeys = await idbKeys(this.db, 'peaks');
    const packVersions = (await idbGet(this.db, 'meta', 'packVersions')) || {};
    return {
      demSet: new Set(demKeys),
      peakKeys: new Set(peakKeys),
      packVersions,
    };
  }

  // Evaluate exact status of any Country / Region / Sub-region node against IndexedDB
  computeNodeStatus(node, installedState) {
    const { demSet, peakKeys, packVersions } = installedState;
    const tiles = this.catalog?.tiles || {};

    let cachedTiles = 0;
    let cachedDemBytes = 0;
    let missingDemBytes = 0;
    const missingTileIds = [];

    for (const tid of node._tileIds) {
      const bytes = tiles[tid]?.[0] || 0;
      if (demSet.has(tid)) {
        cachedTiles++;
        cachedDemBytes += bytes;
      } else {
        missingDemBytes += bytes;
        missingTileIds.push(tid);
      }
    }

    let cachedPacks = 0;
    let cachedPeaksBytes = 0;
    let missingPeaksBytes = 0;
    let updateBytes = 0;
    const missingPacks = [];
    const updatePacks = [];

    const legacyUpgradeMode =
      demSet.size > 0 && peakKeys.has('global-pack') && Object.keys(packVersions).length === 0;

    for (const lp of node._leafPacks) {
      const pBytes = lp.peaksBytes || 0;
      const hasFile = peakKeys.has(lp.id);
      const cachedV = packVersions[lp.id];
      const allTilesInDem = lp._tileIds.length > 0 && lp._tileIds.every((t) => demSet.has(t));
      if (hasFile) {
        cachedPacks++;
        cachedPeaksBytes += pBytes;
        if (cachedV !== lp.v) {
          updatePacks.push(lp);
          updateBytes += pBytes;
        }
      } else if (legacyUpgradeMode && allTilesInDem) {
        cachedPacks++;
        updatePacks.push(lp);
        updateBytes += pBytes;
      } else {
        missingPacks.push(lp);
        missingPeaksBytes += pBytes;
      }
    }

    const totalTiles = node._tileIds.length;
    const totalPacks = node._leafPacks.length;
    const installed = totalTiles > 0 && cachedTiles >= totalTiles && cachedPacks >= totalPacks;
    const partial = !installed && (cachedTiles > 0 || cachedPacks > 0);
    const updateAvailable = updatePacks.length > 0;
    const downloadBytes = missingDemBytes + missingPeaksBytes + updateBytes;

    return {
      node,
      id: node.id,
      name: node.name,
      level: node.level,
      pathStr: node._pathStr,
      isLeaf: node._isLeaf,
      childCount: node.children ? node.children.length : 0,
      cachedTiles,
      totalTiles,
      cachedPacks,
      totalPacks,
      peaksCount: node._peaksCount,
      totalBytes: node._totalBytes,
      cachedBytes: cachedDemBytes + cachedPeaksBytes,
      missingBytes: downloadBytes,
      updateBytes,
      missingTileIds,
      missingPacks,
      updatePacks,
      installed,
      partial,
      updateAvailable,
    };
  }

  async checkForUpdates() {
    if (!this.db) await this.init();
    const net = getNetworkInfo();
    if (!net.online) {
      return { online: false, updates: [], totalUpdateBytes: 0 };
    }
    await this._fetchCatalogNetwork();
    const inst = await this.getInstalledState();
    const updates = [];
    let totalUpdateBytes = 0;

    // Check every installed leaf pack for newer version; also flag legacy v18 users (cached DEM tiles but zero v3 packs)
    const legacyTilesNoV3Packs = inst.demSet.size > 0 && inst.peakKeys.has('global-pack') && Object.keys(inst.packVersions).length === 0;

    for (const lp of this.leafPacks) {
      const hasFile = inst.peakKeys.has(lp.id);
      if (hasFile && inst.packVersions[lp.id] !== lp.v) {
        updates.push(lp);
        totalUpdateBytes += lp.peaksBytes || 0;
      } else if (legacyTilesNoV3Packs) {
        // Legacy Devon/SW tiles cached -> offer one-tap upgrade to v3 pack(s) covering those tiles
        const allTilesPresent = lp._tileIds.length > 0 && lp._tileIds.every((t) => inst.demSet.has(t));
        if (allTilesPresent) {
          updates.push(lp);
          totalUpdateBytes += lp.peaksBytes || 0;
        }
      }
    }

    return { online: true, updates, totalUpdateBytes, catalogVersion: this.catalog?.v || '' };
  }

  async getCacheSummary() {
    const inst = await this.getInstalledState();
    const tiles = this.catalog?.tiles || {};
    let cachedDemBytes = 0;
    for (const tid of inst.demSet) {
      cachedDemBytes += tiles[tid]?.[0] || 0;
    }
    let cachedPeaksBytes = 0;
    let installedLeafCount = 0;
    let outdatedLeafCount = 0;
    let updateBytes = 0;
    const legacyTilesNoV3 = inst.demSet.size > 0 && inst.peakKeys.has('global-pack') && Object.keys(inst.packVersions).length === 0;

    for (const lp of this.leafPacks) {
      const hasFile = inst.peakKeys.has(lp.id);
      if (hasFile) {
        cachedPeaksBytes += lp.peaksBytes || 0;
        installedLeafCount++;
        if (inst.packVersions[lp.id] !== lp.v) {
          outdatedLeafCount++;
          updateBytes += lp.peaksBytes || 0;
        }
      } else if (legacyTilesNoV3 && lp._tileIds.length > 0 && lp._tileIds.every((t) => inst.demSet.has(t))) {
        outdatedLeafCount++;
        updateBytes += lp.peaksBytes || 0;
      }
    }

    let persisted = false;
    try {
      if (navigator.storage?.persisted) persisted = await navigator.storage.persisted();
    } catch { /* ignore */ }

    const hasAnyPeaks = installedLeafCount > 0 || inst.peakKeys.has('global-pack');

    return {
      cachedTiles: inst.demSet.size,
      installedLeafCount,
      outdatedLeafCount,
      updateBytes,
      cachedBytes: cachedDemBytes + cachedPeaksBytes,
      persisted,
      hasAnyData: inst.demSet.size > 0 && hasAnyPeaks,
      catalogVersion: this.catalog?.v || '',
    };
  }

  // Full-text search across ALL hierarchy levels (Country, Nation/State, County/District, Sub-region, Parks, Cities & Peaks)
  searchCatalog(query, installedState) {
    const q = (query || '').trim().toLowerCase();
    if (!q) return [];
    const tokens = q.split(/\s+/).filter(Boolean);
    const scored = [];

    for (const node of this.nodeById.values()) {
      const nameL = (node.name || '').toLowerCase();
      const descL = (node.desc || '').toLowerCase();
      const countiesRaw = node.counties || '';
      const kwRaw = node.keywords || '';
      const countiesL = countiesRaw.toLowerCase();
      const kwL = kwRaw.toLowerCase();
      const pathL = (node._pathStr || '').toLowerCase();
      const haystack = `${nameL} ${descL} ${countiesL} ${kwL} ${pathL}`;

      let allMatch = true;
      for (const tok of tokens) {
        if (!haystack.includes(tok)) {
          allMatch = false;
          break;
        }
      }
      if (!allMatch) continue;

      // Identify specific county/district/place names that matched when not already in the pack title
      const matchedPlaces = [];
      const seenPlaces = new Set();
      let exactPhraseHit = false;
      let wordBoundaryHit = false;
      const wordRe = new RegExp(`(^|[\\s,-])${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');

      for (const src of [countiesRaw, kwRaw]) {
        if (!src) continue;
        for (const part of src.split(',')) {
          const trimmed = part.trim();
          if (!trimmed) continue;
          const low = trimmed.toLowerCase();
          if (low === q) exactPhraseHit = true;
          if (wordRe.test(trimmed)) wordBoundaryHit = true;
          if (!nameL.includes(q) && (low.includes(q) || tokens.every((t) => low.includes(t)))) {
            if (!seenPlaces.has(low) && matchedPlaces.length < 4) {
              seenPlaces.add(low);
              matchedPlaces.push(trimmed);
            }
          }
        }
      }

      let score = 0;
      if (nameL === q) score += 260;
      else if (exactPhraseHit) score += 210;
      else if (nameL.startsWith(q)) score += 140;
      else if (nameL.includes(q)) score += 95;
      if (wordBoundaryHit) score += 60;
      if (countiesL.includes(q)) score += 75;
      if (kwL.includes(q)) score += 55;
      if (descL.includes(q)) score += 35;
      if (node.level === 'subregion') score += 18;
      else if (node.level === 'region') score += 12;

      const status = this.computeNodeStatus(node, installedState);
      status.matchedPlaces = matchedPlaces;
      scored.push({ score, status });
    }

    scored.sort((a, b) => b.score - a.score || a.status.totalBytes - b.status.totalBytes);
    return scored.slice(0, 60).map((s) => s.status);
  }

  // Compute physics-driven outward sightline halo tiles & cross-border feature packs visible from a region's actual bbox
  // (measures from the true region bbox rather than overhanging 1°x1° square tile corners!).
  computeSightlineHalo(coreTileIds, coreLeafPacks, installedState, coreBbox = null) {
    const tilesMap = this.catalog?.tiles || {};
    const { demSet, peakKeys, packVersions } = installedState;
    const coreTileSet = new Set(coreTileIds);
    const corePackSet = new Set(coreLeafPacks.map((lp) => lp.id));

    if (coreTileIds.length === 0) {
      return { haloTileIds: [], haloLeafPacks: [], haloMissingBytes: 0, haloTotalBytes: 0, tallestPeakM: 0, maxReachKm: 0 };
    }

    // Use true feature bbox from leaf packs (never overhanging outer corners of 1°x1° tiles)
    let cMinLat = 90, cMaxLat = -90, cMinLon = 180, cMaxLon = -180;
    let coreMaxElev = 60;
    if (coreBbox && coreBbox.length === 4) {
      [cMinLat, cMinLon, cMaxLat, cMaxLon] = coreBbox;
    } else {
      for (const lp of coreLeafPacks) {
        if (lp.bbox && lp.bbox.length === 4) {
          if (lp.bbox[0] < cMinLat) cMinLat = lp.bbox[0];
          if (lp.bbox[1] < cMinLon) cMinLon = lp.bbox[1];
          if (lp.bbox[2] > cMaxLat) cMaxLat = lp.bbox[2];
          if (lp.bbox[3] > cMaxLon) cMaxLon = lp.bbox[3];
        }
        if (lp.maxElev && lp.maxElev > coreMaxElev) coreMaxElev = lp.maxElev;
      }
    }
    if (cMinLat > cMaxLat) {
      for (const tid of coreTileIds) {
        const p = parseTileId(tid);
        if (!p) continue;
        if (p.lat < cMinLat) cMinLat = p.lat;
        if (p.lat + 1 > cMaxLat) cMaxLat = p.lat + 1;
        if (p.lon < cMinLon) cMinLon = p.lon;
        if (p.lon + 1 > cMaxLon) cMaxLon = p.lon + 1;
      }
    }
    if (coreMaxElev <= 60) {
      for (const tid of coreTileIds) {
        const elev = tilesMap[tid]?.[2] || 0;
        if (elev > coreMaxElev) coreMaxElev = elev;
      }
    }

    const dLatPad = 2.4;
    const dLonPad = Math.min(10.0, 2.4 / Math.max(0.2, Math.cos(((cMinLat + cMaxLat) * 0.5) * DEG)));
    const haloTileIds = [];
    const haloPackMap = new Map();
    let tallestPeakM = coreMaxElev;
    let maxReachKm = 0;

    for (let i = 0; i < this.tileIndex.length; i++) {
      const t = this.tileIndex[i];
      if (coreTileSet.has(t.id)) continue;
      if (t.lat + 1 < cMinLat - dLatPad || t.lat > cMaxLat + dLatPad) continue;
      if (t.lon + 1 < cMinLon - dLonPad || t.lon > cMaxLon + dLonPad) continue;

      // Exact shortest distance between true region bbox and candidate tile t
      const nearLat = Math.max(cMinLat, Math.min(cMaxLat, t.lat + 0.5));
      const nearLon = Math.max(cMinLon, Math.min(cMaxLon, t.lon + 0.5));
      const minDistKm = distToBoxKm(nearLat, nearLon, t.lat, t.lat + 1, t.lon, t.lon + 1);
      const reachKm = calcSightlineKm(coreMaxElev, t.maxElev);

      if (minDistKm <= reachKm) {
        haloTileIds.push(t.id);
        if (t.maxElev > tallestPeakM) tallestPeakM = t.maxElev;
        if (reachKm > maxReachKm) maxReachKm = reachKm;
        const leaves = this.tileToLeaves.get(t.id);
        if (leaves) {
          for (const lp of leaves) {
            if (!corePackSet.has(lp.id)) haloPackMap.set(lp.id, lp);
          }
        }
      }
    }

    const haloLeafPacks = [...haloPackMap.values()];
    let haloTotalBytes = 0;
    let haloMissingBytes = 0;
    for (const tid of haloTileIds) {
      const b = tilesMap[tid]?.[0] || 0;
      haloTotalBytes += b;
      if (!demSet.has(tid)) haloMissingBytes += b;
    }
    for (const lp of haloLeafPacks) {
      const b = lp.peaksBytes || 0;
      haloTotalBytes += b;
      if (!peakKeys.has(lp.id) || packVersions[lp.id] !== lp.v) haloMissingBytes += b;
    }

    return {
      haloTileIds,
      haloLeafPacks,
      haloTotalBytes,
      haloMissingBytes,
      tallestPeakM,
      maxReachKm: Math.round(maxReachKm),
    };
  }

  // Compute exact tiles + optional tall-mountain horizon halo + suggested regional packs for an X-mile/km travel radius.
  // Measures BOTH core and halo directly from (lat, lon) so overhanging tile corners never inflate the halo!
  getRadiusPlan(lat, lon, radiusMiles, installedState, includeHorizonHalo = true, radiusKmOverride = null) {
    const radiusKm = radiusKmOverride !== null ? Math.max(5, radiusKmOverride) : Math.max(5, radiusMiles) * KM_PER_MILE;
    const tiles = this.catalog?.tiles || {};
    const { demSet, peakKeys, packVersions } = installedState;

    // 1. Core travel-radius tiles + true interior vantage elevation (ignore overhanging far corners!)
    const coreTileIds = [];
    const exactTid = tileIdForLatLon(lat, lon);
    let vantageElev = 60;
    for (let i = 0; i < this.tileIndex.length; i++) {
      const t = this.tileIndex[i];
      const d = distToBoxKm(lat, lon, t.lat, t.lat + 1, t.lon, t.lon + 1);
      if (d <= radiusKm || t.id === exactTid) {
        coreTileIds.push(t.id);
        const dCenter = haversineKm(lat, lon, t.lat + 0.5, t.lon + 0.5);
        if ((dCenter <= radiusKm + 25 || t.id === exactTid) && t.maxElev > vantageElev) {
          vantageElev = t.maxElev;
        }
      }
    }
    coreTileIds.sort();
    const coreTileSet = new Set(coreTileIds);

    // 2. Overlapping core leaf packs
    const overlapping = [];
    for (const lp of this.leafPacks) {
      let overlap = 0;
      for (const tid of lp._tileIds) {
        if (coreTileSet.has(tid)) overlap++;
      }
      if (overlap === 0) continue;
      const b = lp.bbox;
      const dBox = b ? distToBoxKm(lat, lon, b[0], b[2], b[1], b[3]) : 9999;
      if (dBox <= radiusKm + 20) overlapping.push({ lp, overlap, dBox });
    }
    overlapping.sort((a, b) => a.dBox - b.dBox || b.overlap - a.overlap);
    const coreLeafPacks = overlapping.map((o) => o.lp);
    const corePackIds = new Set(coreLeafPacks.map((p) => p.id));

    // 3. Sightline halo measured directly outward from the travel circle edge (radiusKm + practicalSightline(vantage, tile))
    const haloTileIds = [];
    const haloPackMap = new Map();
    let haloTallestPeakM = vantageElev;
    let haloMaxReachKm = 0;

    if (coreTileIds.length > 0) {
      const maxSearchKm = radiusKm + MAX_SIGHTLINE_HALO_KM;
      const dLatPad = maxSearchKm / 111.0 + 1.1;
      const dLonPad = Math.min(20.0, dLatPad / Math.max(0.2, Math.cos(lat * DEG)));

      for (let i = 0; i < this.tileIndex.length; i++) {
        const t = this.tileIndex[i];
        if (coreTileSet.has(t.id)) continue;
        if (t.lat + 1 < lat - dLatPad || t.lat > lat + dLatPad) continue;
        if (t.lon + 1 < lon - dLonPad || t.lon > lon + dLonPad) continue;

        const d = distToBoxKm(lat, lon, t.lat, t.lat + 1, t.lon, t.lon + 1);
        const reachKm = calcSightlineKm(vantageElev, t.maxElev);
        if (d <= radiusKm + reachKm) {
          haloTileIds.push(t.id);
          if (t.maxElev > haloTallestPeakM) haloTallestPeakM = t.maxElev;
          if (reachKm > haloMaxReachKm) haloMaxReachKm = reachKm;
          const leaves = this.tileToLeaves.get(t.id);
          if (leaves) {
            for (const lp of leaves) {
              if (!corePackIds.has(lp.id)) haloPackMap.set(lp.id, lp);
            }
          }
        }
      }
    }

    const haloLeafPacks = [...haloPackMap.values()];
    let haloMissingBytes = 0;
    for (const tid of haloTileIds) {
      if (!demSet.has(tid)) haloMissingBytes += tiles[tid]?.[0] || 0;
    }
    for (const lp of haloLeafPacks) {
      if (!peakKeys.has(lp.id) || packVersions[lp.id] !== lp.v) haloMissingBytes += lp.peaksBytes || 0;
    }

    const tileIds = includeHorizonHalo
      ? [...new Set([...coreTileIds, ...haloTileIds])].sort()
      : coreTileIds;
    const leafPacks = includeHorizonHalo
      ? [...coreLeafPacks, ...haloLeafPacks]
      : coreLeafPacks;

    let totalBytes = 0;
    let missingBytes = 0;
    let coreMissingBytes = 0;
    let cachedTileCount = 0;
    const missingTileIds = [];
    for (const tid of tileIds) {
      const b = tiles[tid]?.[0] || 0;
      totalBytes += b;
      if (demSet.has(tid)) cachedTileCount++;
      else {
        missingBytes += b;
        missingTileIds.push(tid);
        if (coreTileSet.has(tid)) coreMissingBytes += b;
      }
    }
    const missingPacks = [];
    const updatePacks = [];
    for (const lp of leafPacks) {
      const b = lp.peaksBytes || 0;
      totalBytes += b;
      if (!peakKeys.has(lp.id)) {
        missingPacks.push(lp);
        missingBytes += b;
        if (corePackIds.has(lp.id)) coreMissingBytes += b;
      } else if (packVersions[lp.id] !== lp.v) {
        updatePacks.push(lp);
        missingBytes += b;
        if (corePackIds.has(lp.id)) coreMissingBytes += b;
      }
    }

    const suggestedPacks = overlapping
      .slice(0, 5)
      .map((o) => ({
        ...this.computeNodeStatus(o.lp, installedState),
        distKm: Math.round(o.dBox),
      }));

    return {
      lat,
      lon,
      radiusMiles: Math.round(radiusKm / KM_PER_MILE),
      radiusKm: Math.round(radiusKm),
      includeHorizonHalo,
      inSupportedRegion: coreTileIds.length > 0,
      coreTileCount: coreTileIds.length,
      coreMissingBytes,
      haloTileCount: haloTileIds.length,
      haloMissingBytes,
      haloTallestPeakM,
      haloMaxReachKm: Math.round(haloMaxReachKm),
      tileIds,
      missingTileIds,
      cachedTileCount,
      totalTileCount: tileIds.length,
      leafPacks,
      missingPacks,
      updatePacks,
      totalBytes,
      missingBytes,
      ready: tileIds.length > 0 && missingTileIds.length === 0 && missingPacks.length === 0 && updatePacks.length === 0,
      suggestedPacks,
    };
  }

  _tileUrl(tileId) {
    const parsed = parseTileId(tileId);
    const base = this.catalog?.skadiBaseUrl || 'https://elevation-tiles-prod.s3.amazonaws.com/skadi';
    return `${base}/${parsed.band}/${tileId}.hgt.gz`;
  }

  // Download missing/outdated feature packs + missing DEM tiles (deduplicated) with retries,
  // nearest-to-observer priority, live progress, and partial-failure resilience.
  async downloadSelection(
    { tileIds = [], leafPacks = [], label = 'Offline Maps', priorityLat = null, priorityLon = null },
    onProgress,
    abortSignal
  ) {
    if (!this.catalog) await this.init();
    const inst = await this.getInstalledState();
    const tiles = this.catalog.tiles || {};

    const packsToFetch = [];
    let totalToFetch = 0;
    for (const lp of leafPacks) {
      if (!inst.peakKeys.has(lp.id) || inst.packVersions[lp.id] !== lp.v) {
        packsToFetch.push(lp);
        totalToFetch += lp.peaksBytes || 0;
      }
    }

    const tilesToFetch = [];
    const seenTiles = new Set();
    for (const tid of tileIds) {
      if (seenTiles.has(tid)) continue;
      seenTiles.add(tid);
      if (!inst.demSet.has(tid) && tiles[tid]) {
        tilesToFetch.push(tid);
        totalToFetch += tiles[tid][0] || 0;
      }
    }

    // Download tiles closest to the user's current/manual location FIRST so their spot works immediately
    if (typeof priorityLat === 'number' && typeof priorityLon === 'number' && tilesToFetch.length > 1) {
      tilesToFetch.sort((a, b) => {
        const pa = parseTileId(a);
        const pb = parseTileId(b);
        const da = pa ? distToBoxKm(priorityLat, priorityLon, pa.lat, pa.lat + 1, pa.lon, pa.lon + 1) : 1e9;
        const db = pb ? distToBoxKm(priorityLat, priorityLon, pb.lat, pb.lat + 1, pb.lon, pb.lon + 1) : 1e9;
        return da - db;
      });
    }

    const totalItems = packsToFetch.length + tilesToFetch.length;
    if (totalItems === 0) {
      onProgress?.({ label: `${label} already up to date`, pct: 100, doneBytes: 0, totalBytes: 0, doneItems: 0, totalItems: 0 });
      return { summary: await this.getCacheSummary(), failedItems: [] };
    }

    let doneBytes = 0;
    let doneItems = 0;
    const failedItems = [];
    const denom = Math.max(1, totalToFetch);
    const report = (text) => {
      onProgress?.({
        label: text,
        doneBytes,
        totalBytes: totalToFetch,
        doneItems,
        totalItems,
        pct: Math.min(100, Math.round((doneBytes / denom) * 100)),
      });
    };

    const packVersions = { ...inst.packVersions };
    logInfo('DOWNLOAD', `Starting "${label}": ${packsToFetch.length} packs, ${tilesToFetch.length} tiles (${formatBytesMb(totalToFetch)})`);

    for (const lp of packsToFetch) {
      if (abortSignal?.aborted) throw new DOMException('Download cancelled', 'AbortError');
      report(`Features: ${lp.name} (${formatBytesMb(lp.peaksBytes)})`);
      try {
        const resp = await fetchWithRetry('./' + lp.peaksFile, { cache: 'no-cache', signal: abortSignal }, 2);
        const buf = await resp.arrayBuffer();
        await idbPut(this.db, 'peaks', lp.id, buf);
        packVersions[lp.id] = lp.v;
        await idbPut(this.db, 'meta', 'packVersions', packVersions);
        doneBytes += lp.peaksBytes || buf.byteLength;
        doneItems++;
        report(`Saved ${lp.name} features`);
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        logWarn('DOWNLOAD', `Pack failed: ${lp.id} (${err?.message || err})`);
        failedItems.push({ kind: 'pack', id: lp.id, name: lp.name, error: err?.message || String(err) });
      }
    }

    for (const tid of tilesToFetch) {
      if (abortSignal?.aborted) throw new DOMException('Download cancelled', 'AbortError');
      const expectedBytes = tiles[tid]?.[0] || 0;
      report(`Terrain ${tid} (${formatBytesMb(expectedBytes)} · 30m DEM)`);
      try {
        const resp = await fetchWithRetry(this._tileUrl(tid), { signal: abortSignal }, 2);
        const buf = await resp.arrayBuffer();
        await idbPut(this.db, 'dem', tid, buf);
        doneBytes += expectedBytes || buf.byteLength;
        doneItems++;
        report(`Cached ${tid} (${doneItems}/${totalItems})`);
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        logWarn('DOWNLOAD', `Tile failed: ${tid} (${this._tileUrl(tid)}): ${err?.message || err}`);
        failedItems.push({ kind: 'tile', id: tid, name: tid, error: err?.message || String(err) });
      }
    }

    if (navigator.storage?.persist) {
      try { await navigator.storage.persist(); } catch { /* ignore */ }
    }

    logInfo('DOWNLOAD', `Finished "${label}": ok=${doneItems}/${totalItems}, failed=${failedItems.length}`);
    report(failedItems.length > 0 ? `Completed with ${failedItems.length} failed` : `${label} ready offline`);
    return { summary: await this.getCacheSummary(), failedItems };
  }

  async removeSelection({ tileIds = [], leafPacks = [] }) {
    const inst = await this.getInstalledState();
    const removePackIds = new Set(leafPacks.map((lp) => lp.id));
    const packVersions = { ...inst.packVersions };

    // Remove targeted leaf feature packs
    let removedPacks = 0;
    for (const pid of removePackIds) {
      if (inst.peakKeys.has(pid)) {
        await idbDelete(this.db, 'peaks', pid);
        removedPacks++;
      }
      delete packVersions[pid];
    }
    await idbPut(this.db, 'meta', 'packVersions', packVersions);

    // Keep DEM tiles still referenced by ANY remaining installed leaf pack
    const keepTiles = new Set();
    for (const lp of this.leafPacks) {
      if (!removePackIds.has(lp.id) && inst.peakKeys.has(lp.id)) {
        for (const tid of lp._tileIds) keepTiles.add(tid);
      }
    }

    let removedTiles = 0;
    for (const tid of tileIds) {
      if (inst.demSet.has(tid) && !keepTiles.has(tid)) {
        await idbDelete(this.db, 'dem', tid);
        removedTiles++;
      }
    }

    return { removedTiles, removedPacks };
  }

  async clearAllOfflineData() {
    await idbClear(this.db, 'dem');
    await idbClear(this.db, 'peaks');
    await idbDelete(this.db, 'meta', 'packVersions');
    await idbDelete(this.db, 'meta', 'peaksVersion');
    await idbDelete(this.db, 'meta', 'osmCells');
    await idbDelete(this.db, 'meta', 'waterCells');
  }

  async hasOsmCell(cellKey, maxAgeDays = 30) {
    if (!this.db) return false;
    const cells = (await idbGet(this.db, 'meta', 'osmCells')) || {};
    const entry = cells[cellKey];
    if (!entry) return false;
    const exists = Boolean(await idbGet(this.db, 'peaks', cellKey));
    if (!exists) return false;
    return Date.now() - (entry.savedAt || 0) < maxAgeDays * 86400000;
  }

  async saveOsmCell(cellKey, bbox, count, arrayBuffer) {
    if (!this.db) return;
    await idbPut(this.db, 'peaks', cellKey, arrayBuffer);
    const cells = (await idbGet(this.db, 'meta', 'osmCells')) || {};
    cells[cellKey] = { bbox, count, savedAt: Date.now() };
    await idbPut(this.db, 'meta', 'osmCells', cells);
  }

  // Global Natural Earth rivers & lakes (fetched lazily once, cached permanently in IndexedDB)
  async getGlobalWaterData() {
    if (this._globalWaterCache) return this._globalWaterCache;
    if (!this.db) return null;
    const cached = await idbGet(this.db, 'meta', 'waterGlobal');
    if (cached && Array.isArray(cached.rivers)) {
      this._globalWaterCache = cached;
      return cached;
    }
    try {
      const resp = await fetchWithRetry('./data/water-global.json.gz', { cache: 'default' }, 1);
      const obj = await gunzipJsonResponse(resp);
      if (obj && Array.isArray(obj.rivers)) {
        await idbPut(this.db, 'meta', 'waterGlobal', obj);
        this._globalWaterCache = obj;
        logInfo('WATER', `Cached global water layer (${obj.rivers.length} rivers, ${obj.lakes?.length || 0} lakes)`);
        return obj;
      }
    } catch (err) {
      logWarn('WATER', `Global water layer fetch skipped: ${err?.message || err}`);
    }
    return null;
  }

  async hasWaterCell(cellKey, maxAgeDays = 30) {
    if (!this.db) return false;
    const cells = (await idbGet(this.db, 'meta', 'waterCells')) || {};
    const entry = cells[cellKey];
    if (!entry) return false;
    const exists = Boolean(await idbGet(this.db, 'meta', cellKey));
    if (!exists) return false;
    return Date.now() - (entry.savedAt || 0) < maxAgeDays * 86400000;
  }

  async saveWaterCell(cellKey, bbox, count, payload) {
    if (!this.db) return;
    await idbPut(this.db, 'meta', cellKey, payload);
    const cells = (await idbGet(this.db, 'meta', 'waterCells')) || {};
    cells[cellKey] = { bbox, count, savedAt: Date.now() };
    await idbPut(this.db, 'meta', 'waterCells', cells);
  }

  async getCachedWaterNear(lat, lon, maxRangeKm = 260) {
    if (!this.db) return { global: null, local: [] };
    const global = await this.getGlobalWaterData();
    const waterCells = (await idbGet(this.db, 'meta', 'waterCells')) || {};
    const local = [];
    for (const [cellKey, info] of Object.entries(waterCells)) {
      const b = info?.bbox;
      if (!b || distToBoxKm(lat, lon, b[0], b[2], b[1], b[3]) <= maxRangeKm) {
        const obj = await idbGet(this.db, 'meta', cellKey);
        if (obj && (Array.isArray(obj.rivers) || Array.isArray(obj.lakes))) {
          local.push(obj);
        }
      }
    }
    return { global, local };
  }

  async getDiagnostics() {
    if (!this.db) {
      return { catalogVersion: '', cachedBytes: 0, persisted: false, tileIds: [], installedPacks: [], osmCells: [], waterCells: [] };
    }
    const inst = await this.getInstalledState();
    const sum = await this.getCacheSummary();
    const osmMap = (await idbGet(this.db, 'meta', 'osmCells')) || {};
    const waterMap = (await idbGet(this.db, 'meta', 'waterCells')) || {};
    const installedPacks = [];
    for (const lp of this.leafPacks) {
      if (inst.peakKeys.has(lp.id)) {
        const v = inst.packVersions[lp.id] || '?';
        installedPacks.push(`${lp.id}@${v}`);
      }
    }
    const osmCells = Object.entries(osmMap).map(([k, v]) => `${k}(${v?.count ?? '?'})`);
    const waterCells = Object.entries(waterMap).map(([k, v]) => `${k}(${v?.count ?? '?'})`);
    return {
      catalogVersion: sum.catalogVersion,
      cachedBytes: sum.cachedBytes,
      persisted: sum.persisted,
      tileIds: [...inst.demSet].sort(),
      installedPacks,
      osmCells,
      waterCells,
    };
  }

  // Returns ONLY cached DEM tile requests within observer's 300 km sightline range,
  // tagging <=95 km as 'near' (full detail) and 95..300 km as 'far' (260 KB LOD in worker RAM)
  async getCachedRelevantTileRequests(lat, lon, maxRangeKm = 300) {
    if (!this.db) return [];
    const cachedKeys = await idbKeys(this.db, 'dem');
    const result = [];
    for (const tid of cachedKeys) {
      const p = parseTileId(tid);
      if (!p) continue;
      const d = distToBoxKm(lat, lon, p.lat, p.lat + 1, p.lon, p.lon + 1);
      if (d <= maxRangeKm) {
        result.push({ id: tid, lod: d <= 95 ? 'near' : 'far', distKm: d });
      }
    }
    result.sort((a, b) => a.distKm - b.distKm);
    return result;
  }

  async getCachedDemTileGzBuffer(tileId) {
    if (!this.db) return null;
    return (await idbGet(this.db, 'dem', tileId)) || null;
  }

  // Returns cached feature pack buffers (local OSM enrichment first, then regional packs)
  // whose bbox intersects observer's 305 km sightline window
  async getCachedPeaksBuffersNear(lat, lon, maxRangeKm = 305) {
    if (!this.db) return [];
    const peakKeys = new Set(await idbKeys(this.db, 'peaks'));
    const buffers = [];

    // 1. Local auto-enriched OSM cells first so richer OSM metadata/heights win during dedupe
    const osmCells = (await idbGet(this.db, 'meta', 'osmCells')) || {};
    for (const [cellKey, info] of Object.entries(osmCells)) {
      if (!peakKeys.has(cellKey)) continue;
      const b = info?.bbox;
      if (!b || distToBoxKm(lat, lon, b[0], b[2], b[1], b[3]) <= maxRangeKm) {
        const buf = await idbGet(this.db, 'peaks', cellKey);
        if (buf) buffers.push(buf);
      }
    }

    // 2. Downloaded regional packs
    for (const lp of this.leafPacks) {
      if (!peakKeys.has(lp.id)) continue;
      const b = lp.bbox;
      if (!b || distToBoxKm(lat, lon, b[0], b[2], b[1], b[3]) <= maxRangeKm) {
        const buf = await idbGet(this.db, 'peaks', lp.id);
        if (buf) buffers.push(buf);
      }
    }

    // Legacy v18 fallback if user still has old 'global-pack' cached and no v3 packs yet
    if (buffers.length === 0 && peakKeys.has('global-pack')) {
      const legacy = await idbGet(this.db, 'peaks', 'global-pack');
      if (legacy) buffers.push(legacy);
    }

    return buffers;
  }
}
