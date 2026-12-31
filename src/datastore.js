// Multi-pack Offline IndexedDB datastore + Wi-Fi / Mobile Data detector
// Shares deduplicated 1°x1° Copernicus DEM tiles across regional packs & never downloads silently on cellular.

const DB_NAME = 'peakmatcher-offline-v1';
const DB_VERSION = 1;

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
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Detect Wi-Fi vs Mobile Data (Android Chrome Network Information API)
export function getNetworkInfo() {
  const online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
  if (!online) {
    return { online: false, isWifi: false, isCellular: false, saveData: false, type: 'none', label: 'Offline' };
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
      saveData,
      type: type === 'cellular' ? 'cellular' : 'save-data',
      effectiveType: eff,
      label: saveData ? `Mobile / Data Saver (${effTag})` : `Mobile Data (${effTag})`,
    };
  }
  const isMobileUa = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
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
    this.manifest = null;
  }

  async init() {
    this.db = await openDb();
    try {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
      const resp = await fetch('./data/manifest.json', {
        cache: 'no-cache',
        signal: ctrl?.signal,
      });
      if (timer) clearTimeout(timer);
      if (resp.ok) {
        this.manifest = await resp.json();
        await idbPut(this.db, 'meta', 'manifest', this.manifest);
        return this.manifest;
      }
    } catch {
      // Offline or timed out — fall through to IndexedDB
    }
    const cached = await idbGet(this.db, 'meta', 'manifest');
    if (!cached) {
      throw new Error('No offline manifest cached yet. Connect once to download a terrain pack.');
    }
    this.manifest = cached;
    return cached;
  }

  _peaksVersionKey(manifest) {
    if (!manifest?.peaks) return 'none';
    return `${manifest.generatedUtc || ''}:${manifest.peaks.count || 0}:${manifest.peaks.bytes || 0}`;
  }

  getPacks() {
    if (!this.manifest) return [];
    if (Array.isArray(this.manifest.packs) && this.manifest.packs.length > 0) {
      return this.manifest.packs;
    }
    // Backwards-compatible fallback for v1 manifest
    return [
      {
        id: 'region-full',
        name: this.manifest.region || 'Offline Region Pack',
        description: `All ${this.manifest.tiles?.length || 0} terrain tiles + ${this.manifest.peaks?.count || 0} features`,
        tileIds: (this.manifest.tiles || []).map((t) => t.id),
        bytes: this.manifest.totalBytes || 0,
        recommended: true,
      },
    ];
  }

  _tileInfoMap() {
    const map = new Map();
    for (const t of this.manifest?.tiles || []) map.set(t.id, t);
    return map;
  }

  async getPackStatuses() {
    const demKeys = new Set(await idbKeys(this.db, 'dem'));
    const hasPeaks = Boolean(await idbGet(this.db, 'peaks', 'global-pack'));
    const cachedPeaksVer = await idbGet(this.db, 'meta', 'peaksVersion');
    const targetPeaksVer = this._peaksVersionKey(this.manifest);
    const peaksUpToDate = hasPeaks && cachedPeaksVer === targetPeaksVer;
    const peaksBytes = this.manifest?.peaks?.bytes || 0;
    const tileMap = this._tileInfoMap();

    return this.getPacks().map((pack) => {
      let cachedTiles = 0;
      let cachedBytes = 0;
      let missingBytes = 0;
      let totalBytes = peaksBytes;

      for (const id of pack.tileIds || []) {
        const info = tileMap.get(id);
        const b = info?.bytes || 0;
        totalBytes += b;
        if (demKeys.has(id)) {
          cachedTiles++;
          cachedBytes += b;
        } else {
          missingBytes += b;
        }
      }

      if (hasPeaks) cachedBytes += peaksBytes;
      if (!peaksUpToDate) missingBytes += peaksBytes;

      const totalTiles = (pack.tileIds || []).length;
      const installed = hasPeaks && totalTiles > 0 && cachedTiles >= totalTiles;
      const updateAvailable = installed && !peaksUpToDate;

      return {
        ...pack,
        cachedTiles,
        totalTiles,
        cachedBytes,
        missingBytes,
        totalBytes,
        installed,
        updateAvailable,
      };
    });
  }

  async getCacheSummary() {
    const demKeys = await idbKeys(this.db, 'dem');
    const hasPeaks = Boolean(await idbGet(this.db, 'peaks', 'global-pack'));
    const cachedPeaksVer = await idbGet(this.db, 'meta', 'peaksVersion');
    const peaksUpToDate = hasPeaks && cachedPeaksVer === this._peaksVersionKey(this.manifest);
    const totalTiles = this.manifest ? this.manifest.tiles.length : demKeys.length;
    const cachedTileSet = new Set(demKeys);
    let cachedBytes = 0;
    if (this.manifest) {
      for (const t of this.manifest.tiles) {
        if (cachedTileSet.has(t.id)) cachedBytes += t.bytes || 0;
      }
      if (hasPeaks && this.manifest.peaks) cachedBytes += this.manifest.peaks.bytes || 0;
    }

    let persisted = false;
    let quotaBytes = null;
    try {
      if (navigator.storage?.persisted) persisted = await navigator.storage.persisted();
      if (navigator.storage?.estimate) {
        const est = await navigator.storage.estimate();
        quotaBytes = est.quota || null;
      }
    } catch { /* ignore */ }

    return {
      cachedTiles: demKeys.length,
      totalTiles,
      hasPeaks,
      peaksUpToDate,
      cachedBytes,
      totalBytes: this.manifest?.totalBytes || cachedBytes,
      persisted,
      quotaBytes,
      hasAnyData: hasPeaks && demKeys.length > 0,
      ready: hasPeaks && totalTiles > 0 && demKeys.length >= totalTiles,
    };
  }

  async refreshPeaksOnly(onProgress) {
    if (!this.manifest?.peaks?.file) return false;
    const targetVer = this._peaksVersionKey(this.manifest);
    const cachedVer = await idbGet(this.db, 'meta', 'peaksVersion');
    const existing = await idbGet(this.db, 'peaks', 'global-pack');
    if (existing && cachedVer === targetVer) return false;

    onProgress?.({ label: 'Updating named features…', pct: 50 });
    const resp = await fetch('./' + this.manifest.peaks.file, { cache: 'no-cache' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const buf = await resp.arrayBuffer();
    await idbPut(this.db, 'peaks', 'global-pack', buf);
    await idbPut(this.db, 'meta', 'peaksVersion', targetVer);
    onProgress?.({ label: 'Features updated', pct: 100 });
    return true;
  }

  async downloadPack(packId, onProgress) {
    if (!this.manifest) await this.init();
    const pack = this.getPacks().find((p) => p.id === packId);
    if (!pack) throw new Error('Unknown dataset pack: ' + packId);

    const tileMap = this._tileInfoMap();
    const existingDem = new Set(await idbKeys(this.db, 'dem'));
    const existingPeaks = Boolean(await idbGet(this.db, 'peaks', 'global-pack'));
    const cachedPeaksVer = await idbGet(this.db, 'meta', 'peaksVersion');
    const targetPeaksVer = this._peaksVersionKey(this.manifest);
    const peaksUpToDate = existingPeaks && cachedPeaksVer === targetPeaksVer;

    const missingTiles = [];
    let totalToFetch = 0;
    for (const id of pack.tileIds || []) {
      const info = tileMap.get(id);
      if (info && !existingDem.has(id)) {
        missingTiles.push(info);
        totalToFetch += info.bytes || 0;
      }
    }
    const needPeaks = !peaksUpToDate && Boolean(this.manifest.peaks?.file);
    if (needPeaks) totalToFetch += this.manifest.peaks.bytes || 0;

    let doneBytes = 0;
    const denom = Math.max(1, totalToFetch);
    const report = (label) => {
      onProgress?.({
        label,
        doneBytes,
        totalBytes: totalToFetch,
        pct: Math.min(100, Math.round((doneBytes / denom) * 100)),
      });
    };

    if (needPeaks) {
      report('Downloading named features…');
      const resp = await fetch('./' + this.manifest.peaks.file, { cache: 'no-cache' });
      if (!resp.ok) throw new Error('Failed to fetch features: HTTP ' + resp.status);
      const buf = await resp.arrayBuffer();
      await idbPut(this.db, 'peaks', 'global-pack', buf);
      await idbPut(this.db, 'meta', 'peaksVersion', targetPeaksVer);
      doneBytes += this.manifest.peaks.bytes || buf.byteLength;
      report('Features cached');
    }

    for (const tile of missingTiles) {
      report(`Downloading ${tile.id} (${formatBytesMb(tile.bytes)})…`);
      const resp = await fetch('./' + tile.file);
      if (!resp.ok) throw new Error(`Failed to fetch DEM tile ${tile.id}: HTTP ${resp.status}`);
      const buf = await resp.arrayBuffer();
      await idbPut(this.db, 'dem', tile.id, buf);
      doneBytes += tile.bytes || buf.byteLength;
      report(`Cached ${tile.id}`);
    }

    if (navigator.storage?.persist) {
      try { await navigator.storage.persist(); } catch { /* ignore */ }
    }

    report('Pack ready offline');
    return await this.getCacheSummary();
  }

  async removePack(packId) {
    const pack = this.getPacks().find((p) => p.id === packId);
    if (!pack) return { removedCount: 0, keptPackName: null };
    // Remove tiles in this pack that are not required by another smaller installed pack
    const statuses = await this.getPackStatuses();
    const keepTiles = new Set();
    let keptPackName = null;
    for (const st of statuses) {
      if (st.id !== packId && st.installed && st.totalTiles < (pack.tileIds || []).length) {
        keptPackName = st.name;
        for (const tid of st.tileIds || []) keepTiles.add(tid);
      }
    }
    let removedCount = 0;
    for (const tid of pack.tileIds || []) {
      if (!keepTiles.has(tid)) {
        await idbDelete(this.db, 'dem', tid);
        removedCount++;
      }
    }
    return { removedCount, keptPackName };
  }

  async clearAllOfflineData() {
    await idbClear(this.db, 'dem');
    await idbClear(this.db, 'peaks');
    await idbDelete(this.db, 'meta', 'peaksVersion');
  }

  async getPeaksGzBuffer() {
    return (await idbGet(this.db, 'peaks', 'global-pack')) || null;
  }

  // Returns ONLY cached tiles intersecting observer's 95km radius (never triggers hidden mobile-data downloads)
  async getCachedRelevantTileInfos(lat, lon, maxRangeKm = 95) {
    if (!this.db || !this.manifest?.tiles) return [];
    const cachedKeys = new Set(await idbKeys(this.db, 'dem'));
    const dLat = maxRangeKm / 111.0;
    const dLon = maxRangeKm / (111.0 * Math.max(0.15, Math.cos((lat * Math.PI) / 180)));
    const minLat = lat - dLat;
    const maxLat = lat + dLat;
    const minLon = lon - dLon;
    const maxLon = lon + dLon;

    return this.manifest.tiles.filter((t) => {
      if (!cachedKeys.has(t.id)) return false;
      return (t.lat + 1) >= minLat && t.lat <= maxLat && (t.lon + 1) >= minLon && t.lon <= maxLon;
    });
  }

  async getCachedDemTileGzBuffer(tileId) {
    return (await idbGet(this.db, 'dem', tileId)) || null;
  }
}
