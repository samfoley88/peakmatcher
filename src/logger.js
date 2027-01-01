// Lightweight client-side diagnostic logger for tester troubleshooting.
// Keeps an in-memory ring buffer (300 entries) + small localStorage tail (60 entries across reloads)
// and builds a single plain-text report ready for one-tap clipboard copy.

export const APP_VERSION = 'v30';

const LOG_STORAGE_KEY = 'peakmatcher-logs-v1';
const MAX_MEM_ENTRIES = 300;
const MAX_PERSIST_ENTRIES = 60;

const entries = [];
let persistTimer = null;
let errorCount = 0;
let lastErrorMsg = '';
let errorListener = null;

export function setErrorListener(fn) {
  errorListener = typeof fn === 'function' ? fn : null;
}

export function getErrorStats() {
  return { errorCount, lastErrorMsg };
}

function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 MB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 100 * 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatClockMs(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function serializeData(data) {
  if (data === undefined || data === null) return '';
  if (data instanceof Error) {
    return `${data.name}: ${data.message}${data.stack ? ' | ' + String(data.stack).split('\n')[1]?.trim() : ''}`;
  }
  if (typeof data === 'string') return data;
  try {
    const s = JSON.stringify(data);
    return s.length > 260 ? s.slice(0, 257) + '...' : s;
  } catch {
    return String(data);
  }
}

// Restore a short tail from previous session so reload/crash issues remain visible
try {
  const raw = localStorage.getItem(LOG_STORAGE_KEY);
  if (raw) {
    const prev = JSON.parse(raw);
    if (Array.isArray(prev) && prev.length > 0) {
      entries.push('--- Previous session tail ---');
      for (const line of prev.slice(-MAX_PERSIST_ENTRIES)) {
        if (typeof line === 'string') entries.push(line);
      }
      entries.push('--- Current session ---');
    }
  }
} catch { /* ignore */ }

function schedulePersist() {
  if (persistTimer !== null) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      const tail = entries
        .filter((l) => !l.startsWith('--- '))
        .slice(-MAX_PERSIST_ENTRIES);
      localStorage.setItem(LOG_STORAGE_KEY, JSON.stringify(tail));
    } catch { /* ignore */ }
  }, 600);
}

function pushEntry(level, tag, msg, data, notifyUi = false) {
  const extra = serializeData(data);
  const fullMsg = `${msg}${extra ? ' ' + extra : ''}`;
  const line = `[${formatClockMs(Date.now())}] [${level}] [${tag}] ${fullMsg}`;
  entries.push(line);
  if (entries.length > MAX_MEM_ENTRIES) {
    entries.splice(0, entries.length - MAX_MEM_ENTRIES);
  }
  if (level === 'ERROR') {
    errorCount++;
    lastErrorMsg = `[${tag}] ${fullMsg}`;
    if (notifyUi && errorListener) {
      try { errorListener(tag, fullMsg); } catch { /* ignore */ }
    }
  }
  schedulePersist();
}

export function logInfo(tag, msg, data) {
  pushEntry('INFO', tag, msg, data);
}

export function logWarn(tag, msg, data) {
  pushEntry('WARN', tag, msg, data);
}

export function logError(tag, msg, data, showBanner = true) {
  pushEntry('ERROR', tag, msg, data, showBanner);
}

export function getLogCount() {
  return entries.filter((l) => !l.startsWith('--- ')).length;
}

// Capture uncaught errors, promise rejections, and console warnings/errors automatically
let hooksInstalled = false;
export function installGlobalErrorHooks() {
  if (hooksInstalled || typeof window === 'undefined') return;
  hooksInstalled = true;

  window.addEventListener('error', (e) => {
    const loc = e.filename ? `${e.filename.split('/').pop()}:${e.lineno}:${e.colno}` : '';
    pushEntry('ERROR', 'WINDOW', `${e.message || 'Uncaught error'}${loc ? ` (${loc})` : ''}`, e.error, true);
  });

  window.addEventListener('unhandledrejection', (e) => {
    const reason = e.reason;
    const msg = reason instanceof Error ? `${reason.name}: ${reason.message}` : serializeData(reason);
    pushEntry('ERROR', 'PROMISE', `Unhandled rejection: ${msg}`, undefined, true);
  });

  const origWarn = console.warn.bind(console);
  console.warn = (...args) => {
    origWarn(...args);
    try {
      pushEntry('WARN', 'CONSOLE', args.map(serializeData).join(' '));
    } catch { /* ignore */ }
  };

  const origError = console.error.bind(console);
  console.error = (...args) => {
    origError(...args);
    try {
      pushEntry('ERROR', 'CONSOLE', args.map(serializeData).join(' '));
    } catch { /* ignore */ }
  };
}

async function withTimeout(promise, ms = 1200, fallback = null) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

export async function buildDiagnosticReport({
  state,
  compass,
  datastore,
  netInfo = null,
  pinnedCount = 0,
  rangeCounts = null,
}) {
  const now = new Date();
  const netLabel = netInfo?.label || (navigator.onLine ? 'Online' : 'Offline');
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    window.navigator?.standalone === true;

  const [geoPerm, storageEst, swReg, dsDiag] = await Promise.all([
    withTimeout(
      navigator.permissions?.query?.({ name: 'geolocation' }).then((r) => r.state),
      500,
      'unknown'
    ),
    withTimeout(navigator.storage?.estimate?.(), 500, null),
    withTimeout(navigator.serviceWorker?.getRegistration?.(), 500, null),
    datastore ? withTimeout(datastore.getDiagnostics(), 800, null) : Promise.resolve(null),
  ]);

  const swState = swReg
    ? `active=${Boolean(swReg.active)} waiting=${Boolean(swReg.waiting)} controller=${Boolean(navigator.serviceWorker?.controller)}`
    : 'none';

  const storageLine = storageEst
    ? `${fmtBytes(storageEst.usage || 0)} / ${fmtBytes(storageEst.quota || 0)}`
    : 'unavailable';

  const hasLoc = typeof state?.lat === 'number' && typeof state?.lon === 'number';
  const locLine = hasLoc
    ? `source=${state.locationSource} | name="${state.locationName}" | coords=${state.lat.toFixed(5)}, ${state.lon.toFixed(5)} | acc=${state.gpsAccuracyM !== null ? `±${state.gpsAccuracyM}m` : 'n/a'}`
    : `source=${state?.locationSource || 'none'} | coords=none`;

  const lc = state?.lastCompute;
  const computeLine = lc
    ? `inCoverage=${lc.inCoverage} | groundEle=${lc.groundEle}m | obsEle=${lc.obsEle}m | sky=${lc.skylineMinDeg ?? '?'}°..${lc.skylineMaxDeg ?? '?'}° (span=${lc.skylineSpanDeg ?? '?'}°) | farSky=${lc.farthestSkylineDistM ? (lc.farthestSkylineDistM / 1000).toFixed(1) + 'km' : '0km'} | workerTiles=${lc.loadedTilesCount ?? '?'}${lc.loadedTileIds?.length ? ' [' + lc.loadedTileIds.slice(0, 8).join(',') + ']' : ''} | workerPeaks=${lc.loadedPeaksCount ?? '?'} | peaks=${lc.peaks?.length ?? 0} | inRange(vis=${rangeCounts?.visible ?? '?'}, hid=${rangeCounts?.hidden ?? '?'}) | elapsed=${lc.elapsedMs}ms | nearest=${lc.nearestPeak?.name || 'none'}`
    : 'not computed yet';

  const compassLine = compass
    ? `active=${Boolean(state?.compassActive)} | source=${compass.source} | abs=${compass.isAbsolute} | heading=${Number(state?.headingDeg ?? 0).toFixed(1)}° | raw=${Number(compass.rawHeadingDeg ?? 0).toFixed(1)}° | cal=${Math.round(compass.calibrationOffsetDeg)}° | decl=${Number(compass.declinationDeg ?? 0).toFixed(1)}° | lastEvtAge=${compass.lastEventTime ? Math.round(performance.now() - compass.lastEventTime) + 'ms' : 'never'}`
    : 'n/a';

  const settingsLine = state
    ? `view=${state.viewMode || 'horizon'} | unit=${state.distUnit} | los=${state.showHidden ? 'showHidden' : 'visibleOnly'} | autoRange=${state.autoRange} | min=${state.minDistM}m | max=${Math.round(state.maxDistM)}m | fov=${Math.round(state.fovDeg)}° | eye=+${state.eyeHeightM}m | relief=${state.reliefMode} | theme=${state.theme} | pins=${pinnedCount}`
    : 'n/a';

  const dsLines = [];
  if (dsDiag) {
    dsLines.push(
      `Datastore: catalog=${dsDiag.catalogVersion || 'none'} | cachedBytes=${fmtBytes(dsDiag.cachedBytes)} | persisted=${dsDiag.persisted}`
    );
    const tilePreview =
      dsDiag.tileIds.length > 20
        ? `${dsDiag.tileIds.slice(0, 20).join(', ')} (+${dsDiag.tileIds.length - 20} more)`
        : dsDiag.tileIds.join(', ') || 'none';
    dsLines.push(`DEM Tiles (${dsDiag.tileIds.length}): ${tilePreview}`);
    dsLines.push(
      `Feature Packs (${dsDiag.installedPacks.length}): ${dsDiag.installedPacks.join(', ') || 'none'}`
    );
    dsLines.push(
      `OSM Cells (${dsDiag.osmCells.length}): ${dsDiag.osmCells.join(', ') || 'none'}`
    );
    if (Array.isArray(dsDiag.waterCells)) {
      dsLines.push(
        `Water Cells (${dsDiag.waterCells.length}): ${dsDiag.waterCells.join(', ') || 'none'}`
      );
    }
  } else {
    dsLines.push('Datastore: unavailable');
  }

  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
  const netExtra = conn
    ? `type=${conn.type || 'n/a'}, eff=${conn.effectiveType || 'n/a'}, downlink=${conn.downlink ?? 'n/a'}, saveData=${Boolean(conn.saveData)}`
    : 'no NetworkInfo API';

  const ua = navigator.userAgent || '';
  const inAppMatch = /(FBAN|FBAV|Instagram|Line\/|MicroMessenger|WhatsApp|Snapchat|Twitter|LinkedInApp|; wv\))/i.exec(ua);
  const capsLine = [
    `secure=${Boolean(window.isSecureContext)}`,
    `gzipStream=${typeof DecompressionStream === 'function'}`,
    `worker=${typeof Worker === 'function'}`,
    `idb=${typeof indexedDB !== 'undefined'}`,
    `geo=${'geolocation' in navigator}`,
    `orient=${'DeviceOrientationEvent' in window}`,
    `inApp=${inAppMatch ? inAppMatch[1] : 'no'}`,
  ].join(' | ');

  const lines = [
    `=== PeakMatcher Diagnostic Log (${APP_VERSION}) ===`,
    `Time: ${now.toISOString()} (local ${formatClockMs(now.getTime())})`,
    `URL: ${window.location.href}`,
    `Mode: ${isStandalone ? 'PWA standalone' : 'Browser'} | Viewport: ${window.innerWidth}x${window.innerHeight} @${window.devicePixelRatio || 1}x | Online: ${navigator.onLine}`,
    `Capabilities: ${capsLine}`,
    `Network: ${netLabel} (${netExtra})`,
    `UA: ${ua}`,
    `SW: ${swState}`,
    `Permissions: geolocation=${geoPerm || 'unknown'} | Storage: ${storageLine}`,
    ...dsLines,
    `Location: ${locLine}`,
    `Compass: ${compassLine}`,
    `Settings: ${settingsLine}`,
    `Horizon: ${computeLine}`,
    `Errors: count=${errorCount}${lastErrorMsg ? ' | last=' + lastErrorMsg : ''}`,
    '',
    `--- Events (${getLogCount()}) ---`,
    ...entries,
  ];

  return lines.join('\n');
}
