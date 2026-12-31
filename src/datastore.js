// Offline IndexedDB datastore for global 1°x1° Copernicus DEM tiles (.dem.gz) + OSM/GeoNames features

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

function idbKeys(db, store) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAllKeys();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export class OfflineDatastore {
  constructor() {
    this.db = null;
    this.manifest = null;
  }

  async init() {
    this.db = await openDb();
    // Try network manifest with a 4s timeout so weak hillside signal never hangs offline launch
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
      throw new Error('No offline manifest cached yet. Connect once to download the terrain pack.');
    }
    this.manifest = cached;
    return cached;
  }

  _peaksVersionKey(manifest) {
    if (!manifest?.peaks) return 'none';
    return `${manifest.generatedUtc || ''}:${manifest.peaks.count || 0}:${manifest.peaks.bytes || 0}`;
  }

  async getCacheSummary() {
    const demKeys = await idbKeys(this.db, 'dem');
    const hasPeaks = !!(await idbGet(this.db, 'peaks', 'global-pack'));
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
    try {
      if (navigator.storage?.persisted) persisted = await navigator.storage.persisted();
    } catch { /* ignore */ }

    return {
      cachedTiles: demKeys.length,
      totalTiles,
      hasPeaks,
      cachedBytes,
      totalBytes: this.manifest?.totalBytes || cachedBytes,
      persisted,
      ready: hasPeaks && totalTiles > 0 && demKeys.length >= totalTiles,
    };
  }

  async syncAllOffline(onProgress) {
    if (!this.manifest) await this.init();
    const manifest = this.manifest;
    const existingDem = new Set(await idbKeys(this.db, 'dem'));
    const existingPeaks = !!(await idbGet(this.db, 'peaks', 'global-pack'));
    const cachedPeaksVer = await idbGet(this.db, 'meta', 'peaksVersion');
    const targetPeaksVer = this._peaksVersionKey(manifest);
    const peaksUpToDate = existingPeaks && cachedPeaksVer === targetPeaksVer;

    const totalBytes = manifest.totalBytes || 1;
    let doneBytes = 0;

    for (const t of manifest.tiles) {
      if (existingDem.has(t.id)) doneBytes += t.bytes || 0;
    }
    if (peaksUpToDate && manifest.peaks) {
      doneBytes += manifest.peaks.bytes || 0;
    }

    const report = (label) => {
      if (onProgress) {
        onProgress({
          label,
          doneBytes,
          totalBytes,
          pct: Math.min(100, Math.round((doneBytes / totalBytes) * 100)),
        });
      }
    };

    // 1. Download or refresh peaks/features pack whenever manifest version changes
    if (!peaksUpToDate && manifest.peaks?.file) {
      report('Updating named features pack…');
      try {
        const resp = await fetch('./' + manifest.peaks.file, { cache: 'no-cache' });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const buf = await resp.arrayBuffer();
        await idbPut(this.db, 'peaks', 'global-pack', buf);
        await idbPut(this.db, 'meta', 'peaksVersion', targetPeaksVer);
        doneBytes += manifest.peaks.bytes || buf.byteLength;
        report('Features cached offline');
      } catch (err) {
        // If offline and an older peaks pack is already cached, keep using it gracefully
        if (!existingPeaks) throw new Error('Failed to fetch features pack: ' + err.message);
      }
    }

    // 2. Download any missing DEM tiles into IndexedDB
    for (const tile of manifest.tiles) {
      if (existingDem.has(tile.id)) continue;
      report(`Caching DEM tile ${tile.id}…`);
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

    report('Offline pack ready');
    return await this.getCacheSummary();
  }

  async getPeaksGzBuffer() {
    let buf = await idbGet(this.db, 'peaks', 'global-pack');
    if (!buf && this.manifest?.peaks?.file) {
      const resp = await fetch('./' + this.manifest.peaks.file);
      if (!resp.ok) throw new Error('Cannot fetch features pack offline');
      buf = await resp.arrayBuffer();
      await idbPut(this.db, 'peaks', 'global-pack', buf);
    }
    return buf;
  }

  getRelevantTileInfos(lat, lon, maxRangeKm = 95) {
    if (!this.manifest?.tiles) return [];
    const dLat = maxRangeKm / 111.0;
    const dLon = maxRangeKm / (111.0 * Math.max(0.15, Math.cos((lat * Math.PI) / 180)));
    const minLat = lat - dLat;
    const maxLat = lat + dLat;
    const minLon = lon - dLon;
    const maxLon = lon + dLon;

    return this.manifest.tiles.filter((t) => {
      return (t.lat + 1) >= minLat && t.lat <= maxLat && (t.lon + 1) >= minLon && t.lon <= maxLon;
    });
  }

  async getDemTileGzBuffer(tileInfo) {
    let buf = await idbGet(this.db, 'dem', tileInfo.id);
    if (!buf) {
      const resp = await fetch('./' + tileInfo.file);
      if (!resp.ok) throw new Error(`DEM tile ${tileInfo.id} unavailable offline`);
      buf = await resp.arrayBuffer();
      await idbPut(this.db, 'dem', tileInfo.id, buf);
    }
    return buf;
  }
}
