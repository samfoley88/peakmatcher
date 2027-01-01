import { OfflineDatastore, getNetworkInfo, formatBytesMb, tileIdForLatLon } from './datastore.js';
import { CompassController } from './compass.js';
import { PanoramaRenderer, formatCardinal, formatDistance, CATEGORY_NAMES, featurePinId } from './renderer.js';
import { TopDownMapRenderer } from './map-renderer.js';
import { getCelestialPositions } from './celestial.js';
import { PacksPageController } from './packs-ui.js';
import { fetchLocalOsmPeaks, osmCellForLatLon, fetchLocalOsmWater, waterCellForLatLon } from './osm-enrich.js';
import {
  APP_VERSION,
  installGlobalErrorHooks,
  setErrorListener,
  logInfo,
  logWarn,
  logError,
  getLogCount,
  buildDiagnosticReport,
} from './logger.js';

installGlobalErrorHooks();

const M_PER_MILE = 1609.344;
const MAX_RANGE_M = 300000;
const DIST_CYCLE_KM = [null, 10, 25, 50, 100, 200, 300];
const DIST_CYCLE_MI = [null, 5, 15, 30, 60, 120, 186];
const MIN_DIST_STEPS_M = [0, 50, 100, 250, 500, 1000, 2000, 5000, 10000];

const SETTINGS_KEY = 'peakmatcher-settings-v3';
const LEGACY_KEYS = ['peakmatcher-settings-v2', 'peakmatcher-settings-v1'];
const PINS_KEY = 'peakmatcher-pins-v1';
const LAST_GPS_KEY = 'peakmatcher-last-gps-v1';
const ABOUT_SEEN_KEY = 'peakmatcher-about-seen-v1';

const DEFAULT_SETTINGS = {
  distUnit: 'km',
  showHidden: false,
  autoRange: true,
  minDistM: 0,
  maxDistM: 22000,
  fovDeg: 55,
  calibrationOffsetDeg: 0,
  eyeHeightM: 2,
  reliefMode: 'relative',
  theme: 'light',
};

function loadSettings() {
  try {
    let raw = localStorage.getItem(SETTINGS_KEY);
    let migrated = false;
    if (!raw) {
      for (const k of LEGACY_KEYS) {
        const legacy = localStorage.getItem(k);
        if (legacy) {
          raw = legacy;
          migrated = true;
          break;
        }
      }
    }
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    const rawFov = typeof parsed.fovDeg === 'number' ? parsed.fovDeg : DEFAULT_SETTINGS.fovDeg;
    // Adopt new 55° default if migrating from previous 48° or 62° defaults
    const fovDeg = migrated && (rawFov === 48 || rawFov === 62)
      ? DEFAULT_SETTINGS.fovDeg
      : Math.max(28, Math.min(110, rawFov));

    return {
      distUnit: parsed.distUnit === 'mi' ? 'mi' : 'km',
      showHidden: Boolean(parsed.showHidden),
      autoRange: typeof parsed.autoRange === 'boolean' ? parsed.autoRange : true,
      minDistM: typeof parsed.minDistM === 'number' ? Math.max(0, Math.min(10000, parsed.minDistM)) : 0,
      maxDistM: typeof parsed.maxDistM === 'number' ? Math.max(1000, Math.min(MAX_RANGE_M, parsed.maxDistM)) : 22000,
      fovDeg,
      calibrationOffsetDeg:
        typeof parsed.calibrationOffsetDeg === 'number'
          ? Math.max(-90, Math.min(90, parsed.calibrationOffsetDeg))
          : 0,
      eyeHeightM: typeof parsed.eyeHeightM === 'number' ? Math.max(2, Math.min(100, parsed.eyeHeightM)) : 2,
      reliefMode: parsed.reliefMode === 'true' ? 'true' : 'relative',
      theme: parsed.theme === 'dark' ? 'dark' : 'light',
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function loadLastGps() {
  try {
    const raw = localStorage.getItem(LAST_GPS_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (typeof obj.lat === 'number' && typeof obj.lon === 'number') return obj;
  } catch { /* ignore */ }
  return null;
}

function saveLastGps(lat, lon, accuracyM) {
  try {
    localStorage.setItem(LAST_GPS_KEY, JSON.stringify({ lat, lon, accuracyM, savedAt: Date.now() }));
  } catch { /* ignore */ }
}

function loadPins() {
  const map = new Map();
  try {
    const raw = localStorage.getItem(PINS_KEY);
    if (!raw) return map;
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (item && item.id && item.name) {
          map.set(item.id, {
            id: item.id,
            name: item.name,
            lat: item.lat,
            lon: item.lon,
            ele: item.ele || 0,
            cat: item.cat ?? 0,
            alwaysShowName: item.alwaysShowName !== false,
          });
        }
      }
    }
  } catch { /* ignore */ }
  return map;
}

const pinnedMap = loadPins();
function savePins() {
  try {
    localStorage.setItem(PINS_KEY, JSON.stringify([...pinnedMap.values()]));
  } catch { /* ignore */ }
}

const initialSettings = loadSettings();
const savedGps = loadLastGps();

const state = {
  lat: savedGps ? savedGps.lat : null,
  lon: savedGps ? savedGps.lon : null,
  locationName: savedGps ? 'Last GPS' : 'Waiting for GPS…',
  locationSource: savedGps ? 'gps' : 'none',
  gpsAccuracyM: savedGps?.accuracyM ?? null,
  eyeHeightM: initialSettings.eyeHeightM,
  headingDeg: 180,
  pitchDeg: 0,
  fovDeg: initialSettings.fovDeg,
  reliefMode: initialSettings.reliefMode,
  distUnit: initialSettings.distUnit,
  showHidden: initialSettings.showHidden,
  autoRange: initialSettings.autoRange,
  minDistM: initialSettings.minDistM,
  maxDistM: initialSettings.maxDistM,
  compassActive: false,
  viewMode: 'horizon', // 'horizon' | 'map'
  theme: initialSettings.theme,
  selectedPeak: null,
  lastCompute: null,
};

function hasLocation() {
  return typeof state.lat === 'number' && typeof state.lon === 'number' && Number.isFinite(state.lat) && Number.isFinite(state.lon);
}

function saveSettings() {
  try {
    const payload = {
      distUnit: state.distUnit,
      showHidden: state.showHidden,
      autoRange: state.autoRange,
      minDistM: state.minDistM,
      maxDistM: state.maxDistM,
      fovDeg: Math.round(state.fovDeg),
      calibrationOffsetDeg: Math.round(compass.calibrationOffsetDeg),
      eyeHeightM: state.eyeHeightM,
      reliefMode: state.reliefMode,
      theme: state.theme,
    };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(payload));
  } catch { /* ignore */ }
}

// DOM references
const canvas = document.getElementById('horizon-canvas');
const bearingText = document.getElementById('bearing-text');
const compassBtn = document.getElementById('compass-btn');
const compassDot = document.getElementById('compass-dot');
const distBtn = document.getElementById('dist-btn');
const gpsBtn = document.getElementById('gps-btn');
const searchBtn = document.getElementById('search-btn');
const reliefBtn = document.getElementById('relief-btn');
const themeBtn = document.getElementById('theme-btn');
const aboutBtn = document.getElementById('about-btn');
const viewModeBtn = document.getElementById('view-mode-btn');
const mapOrientBtn = document.getElementById('map-orient-btn');
const mapRecenterBtn = document.getElementById('map-recenter-btn');
const locSummary = document.getElementById('location-summary');
const locDot = document.getElementById('loc-dot');
const locTitle = document.getElementById('loc-title');
const locSub = document.getElementById('loc-sub');
const statusToast = document.getElementById('status-toast');
const errorBanner = document.getElementById('error-banner');
const errorBannerTitle = document.getElementById('error-banner-title');
const errorBannerMsg = document.getElementById('error-banner-msg');
const errorBannerClose = document.getElementById('error-banner-close');
const errorCopyLogsBtn = document.getElementById('error-copy-logs-btn');
const errorRetryBtn = document.getElementById('error-retry-btn');
const emptyStateCard = document.getElementById('empty-state-card');
const emptyStateTitle = document.getElementById('empty-state-title');
const emptyStateBody = document.getElementById('empty-state-body');
const emptyStateActions = document.getElementById('empty-state-actions');

// Selected feature card
const selectedCard = document.getElementById('selected-card');
const selectedName = document.getElementById('selected-name');
const selectedMeta = document.getElementById('selected-meta');
const selectedFacts = document.getElementById('selected-facts');
const selectedDesc = document.getElementById('selected-desc');
const selectedPinBtn = document.getElementById('selected-pin-btn');
const selectedPinLabelBtn = document.getElementById('selected-pin-label-btn');
const selectedCoordsBtn = document.getElementById('selected-coords-btn');
const selectedCoordsMenu = document.getElementById('selected-coords-menu');
const selectedMapsLink = document.getElementById('selected-maps-link');
const selectedCopyBtn = document.getElementById('selected-copy-btn');
const selectedCoords = document.getElementById('selected-coords');
const selectedWikiLink = document.getElementById('selected-wiki-link');
const selectedClose = document.getElementById('selected-close');

// Search & Favourites sheet
const searchBackdrop = document.getElementById('search-backdrop');
const searchClose = document.getElementById('search-close');
const searchInput = document.getElementById('search-input');
const searchClear = document.getElementById('search-clear');
const searchStatus = document.getElementById('search-status');
const searchList = document.getElementById('search-list');

// Settings & Offline Data sheet
const sheetBackdrop = document.getElementById('sheet-backdrop');
const sheetClose = document.getElementById('sheet-close');
const gpsWarningBanner = document.getElementById('gps-warning-banner');
const sheetGpsBtn = document.getElementById('sheet-gps-btn');
const sheetCoordsBtn = document.getElementById('sheet-coords-btn');
const sheetCoordsMenu = document.getElementById('sheet-coords-menu');
const sheetMapsLink = document.getElementById('sheet-maps-link');
const sheetCopyBtn = document.getElementById('sheet-copy-btn');
const latInput = document.getElementById('lat-input');
const lonInput = document.getElementById('lon-input');
const coordGoBtn = document.getElementById('coord-go-btn');
const unitKmBtn = document.getElementById('unit-km-btn');
const unitMiBtn = document.getElementById('unit-mi-btn');
const losVisibleBtn = document.getElementById('los-visible-btn');
const losHiddenBtn = document.getElementById('los-hidden-btn');
const minDistSlider = document.getElementById('min-dist-slider');
const minDistVal = document.getElementById('min-dist-val');
const distSlider = document.getElementById('dist-slider');
const distVal = document.getElementById('dist-val');
const distAutoBtn = document.getElementById('dist-auto-btn');
const distHint = document.getElementById('dist-hint');
const fovSlider = document.getElementById('fov-slider');
const fovVal = document.getElementById('fov-val');
const calSlider = document.getElementById('cal-slider');
const calVal = document.getElementById('cal-val');
const eyeSlider = document.getElementById('eye-slider');
const eyeVal = document.getElementById('eye-val');
const resetSettingsBtn = document.getElementById('reset-settings-btn');
const sheetAboutBtn = document.getElementById('sheet-about-btn');
const copyLogsBtn = document.getElementById('copy-logs-btn');
const installAppBtn = document.getElementById('install-app-btn');
const netBadge = document.getElementById('net-badge');
const storageBadge = document.getElementById('storage-badge');
const datastoreInfo = document.getElementById('datastore-info');
const openPacksBtn = document.getElementById('open-packs-btn');
const settingsUpdatesBadge = document.getElementById('settings-updates-badge');

// Mobile-data / Download Warning / Startup Suggestion modal
const downloadModal = document.getElementById('download-modal');
const dlModalTitle = document.getElementById('dl-modal-title');
const dlModalBody = document.getElementById('dl-modal-body');
const dlModalExtra = document.getElementById('dl-modal-extra');
const dlConfirmBtn = document.getElementById('dl-confirm-btn');
const dlAltBtn = document.getElementById('dl-alt-btn');
const dlBrowseBtn = document.getElementById('dl-browse-btn');
const dlCancelBtn = document.getElementById('dl-cancel-btn');

// Quick Intro / About modal
const aboutModal = document.getElementById('about-modal');
const aboutCloseBtn = document.getElementById('about-close-btn');

// Fallback Manual Copy Logs modal
const logsModal = document.getElementById('logs-modal');
const logsTextarea = document.getElementById('logs-textarea');
const logsCopyRetryBtn = document.getElementById('logs-copy-retry-btn');
const logsCloseBtn = document.getElementById('logs-close-btn');

// Core modules
const datastore = new OfflineDatastore();
const renderer = new PanoramaRenderer(canvas);
const mapRenderer = new TopDownMapRenderer(canvas);
let worker = null;
let workerReqId = 0;
const workerPending = new Map();
let startupFailed = false;
let hasAnyCachedData = false;

function showErrorBanner(title, detail) {
  errorBannerTitle.textContent = title || 'Something went wrong';
  errorBannerMsg.textContent = String(detail || '').slice(0, 260);
  errorBanner.classList.remove('hidden');
}

function hideErrorBanner() {
  errorBanner.classList.add('hidden');
}

setErrorListener((tag, msg) => {
  const friendlyTitle =
    tag === 'WORKER'
      ? 'Terrain engine error'
      : tag === 'INIT'
        ? 'Startup error'
        : tag === 'COMPUTE'
          ? 'Horizon error'
          : 'App error';
  showErrorBanner(friendlyTitle, msg);
});

errorBannerClose.addEventListener('click', hideErrorBanner);

function rejectAllWorkerPending(err) {
  for (const [id, entry] of workerPending.entries()) {
    clearTimeout(entry.timer);
    workerPending.delete(id);
    entry.reject(err);
  }
}

function initWorker() {
  if (worker) return worker;
  if (typeof Worker !== 'function') {
    logError('WORKER', 'Web Workers are not supported in this browser');
    return null;
  }
  try {
    const w = new Worker('./src/horizon-worker.js');
    w.onmessage = (e) => {
      const { id, ok, error, ...rest } = e.data || {};
      const entry = workerPending.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      workerPending.delete(id);
      if (ok) entry.resolve(rest);
      else entry.reject(new Error(error || 'Worker error'));
    };
    w.onerror = (e) => {
      const loc = e.filename ? `${e.filename.split('/').pop()}:${e.lineno}` : '';
      const msg = `${e.message || 'Worker crashed'}${loc ? ` (${loc})` : ''}`;
      logError('WORKER', msg);
      worker = null;
      rejectAllWorkerPending(new Error(msg));
    };
    w.onmessageerror = () => {
      const msg = 'Worker message deserialization error';
      logError('WORKER', msg);
      worker = null;
      rejectAllWorkerPending(new Error(msg));
    };
    worker = w;
    return w;
  } catch (err) {
    logError('WORKER', 'Failed to create horizon worker', err);
    worker = null;
    return null;
  }
}

function callWorker(msg, transfers = [], timeoutMs = 25000) {
  const w = initWorker();
  if (!w) return Promise.reject(new Error('Horizon worker unavailable in this browser'));
  const id = ++workerReqId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!workerPending.has(id)) return;
      workerPending.delete(id);
      const err = new Error(`Horizon worker timed out (${Math.round(timeoutMs / 1000)}s) on ${msg.type}`);
      logError('WORKER', err.message);
      try { w.terminate(); } catch { /* ignore */ }
      worker = null;
      reject(err);
    }, timeoutMs);
    workerPending.set(id, { resolve, reject, timer });
    try {
      w.postMessage({ ...msg, id }, transfers);
    } catch (err) {
      clearTimeout(timer);
      workerPending.delete(id);
      reject(err);
    }
  });
}

initWorker();

let toastTimer = null;
function showToast(text, persist = false) {
  statusToast.textContent = text;
  statusToast.classList.remove('hidden');
  clearTimeout(toastTimer);
  if (!persist) {
    toastTimer = setTimeout(() => statusToast.classList.add('hidden'), 3000);
  }
}

const compass = new CompassController({
  onUpdate: ({ headingDeg }) => {
    if (!state.compassActive) return;
    state.headingDeg = headingDeg;
    state.pitchDeg = 0;
  },
  onStatus: (text) => {
    if (text && text !== 'Manual pan' && !text.startsWith('Listening')) showToast(text);
  },
});

function updateHudReadouts() {
  const deg = Math.round(((state.headingDeg % 360) + 360) % 360) % 360;
  bearingText.textContent = `${String(deg).padStart(3, '0')}° ${formatCardinal(deg)}`;
}

function getRangeCounts() {
  if (!state.lastCompute?.peaks) return { visible: 0, hidden: 0 };
  let visible = 0;
  let hidden = 0;
  const arr = state.lastCompute.peaks;
  for (let i = 0; i < arr.length; i++) {
    const p = arr[i];
    if (p.distM < state.minDistM || p.distM > state.maxDistM) continue;
    if (p.occluded) hidden++;
    else visible++;
  }
  return { visible, hidden };
}

function getVisibleCountInRange() {
  const { visible, hidden } = getRangeCounts();
  return state.showHidden ? visible + hidden : visible;
}

function nearestMinStepIndex(meters) {
  let bestIdx = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < MIN_DIST_STEPS_M.length; i++) {
    const d = Math.abs(MIN_DIST_STEPS_M[i] - meters);
    if (d < bestDiff) {
      bestDiff = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function updateDistanceUi() {
  const isMi = state.distUnit === 'mi';
  const unitFactor = isMi ? M_PER_MILE : 1000;
  const suffix = isMi ? 'mi' : 'km';
  const maxUnitVal = isMi ? 186 : 300;
  const minUnitVal = isMi ? 1 : 2;
  const val = Math.max(minUnitVal, Math.min(maxUnitVal, Math.round(state.maxDistM / unitFactor)));

  distBtn.textContent = state.autoRange ? `Auto ${val}${suffix}` : `${val}${suffix}`;
  distBtn.classList.toggle('active', !state.autoRange);
  distSlider.min = String(minUnitVal);
  distSlider.max = String(maxUnitVal);
  distSlider.value = String(val);
  distVal.textContent = state.autoRange ? `Auto (${val}${suffix})` : `${val}${suffix}`;
  distAutoBtn.classList.toggle('active', state.autoRange);
  unitKmBtn.classList.toggle('active', !isMi);
  unitMiBtn.classList.toggle('active', isMi);

  minDistSlider.value = String(nearestMinStepIndex(state.minDistM));
  minDistVal.textContent = state.minDistM === 0
    ? (isMi ? '0yd' : '0m')
    : formatDistance(state.minDistM, state.distUnit);

  if (state.lastCompute) {
    const seaVal = ((state.lastCompute.seaHorizonM || state.lastCompute.autoMaxDistM) / unitFactor).toFixed(1);
    const autoVal = (state.lastCompute.autoMaxDistM / unitFactor).toFixed(1);
    const fp = state.lastCompute.farthestVisiblePeak;
    distHint.textContent =
      fp && state.lastCompute.autoMaxDistM > (state.lastCompute.seaHorizonM || 0) * 1.15
        ? `Sea horizon (${state.lastCompute.obsEle}m): ${seaVal} ${suffix} · Tall peaks to ${autoVal} ${suffix} (${fp.name} ${fp.ele}m)`
        : `Clear-air horizon from ${state.lastCompute.obsEle}m ASL ≈ ${autoVal} ${suffix}`;
  }
}

async function copyCoordsToClipboard(lat, lon) {
  const text = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      throw new Error('Clipboard API unavailable');
    }
    showToast(`Copied ${text}`);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast(`Copied ${text}`);
    } catch {
      showToast(`Coordinates: ${text}`);
    } finally {
      ta.remove();
    }
  }
}

function setDistanceUnit(unit) {
  state.distUnit = unit === 'mi' ? 'mi' : 'km';
  saveSettings();
  updateDistanceUi();
  if (state.selectedPeak) selectPeak(state.selectedPeak);
  showToast(state.distUnit === 'mi' ? 'Distance units: miles' : 'Distance units: kilometres');
}

function setShowHidden(show) {
  state.showHidden = Boolean(show);
  saveSettings();
  losVisibleBtn.classList.toggle('active', !state.showHidden);
  losHiddenBtn.classList.toggle('active', state.showHidden);
  if (!state.showHidden && state.selectedPeak?.occluded && !pinnedMap.has(featurePinId(state.selectedPeak))) {
    selectPeak(null);
  }
  updateLocationHud();
  showToast(state.showHidden ? 'Showing hidden items (italic / ◇ behind ridges)' : 'Line-of-sight only (visible items)');
}

function syncSettingsControls() {
  document.documentElement.dataset.theme = state.theme;
  renderer.setTheme(state.theme);
  mapRenderer.setTheme(state.theme);
  if (state.viewMode === 'map') requestMapReliefRefresh(false);
  themeBtn.textContent = state.theme === 'dark' ? '☀' : '◐';

  reliefBtn.textContent = state.reliefMode === 'relative' ? 'Rel' : '1×';
  reliefBtn.classList.toggle('active', state.reliefMode === 'relative');

  losVisibleBtn.classList.toggle('active', !state.showHidden);
  losHiddenBtn.classList.toggle('active', state.showHidden);

  fovSlider.value = String(Math.round(state.fovDeg));
  fovVal.textContent = `${Math.round(state.fovDeg)}°`;

  const cal = Math.round(compass.calibrationOffsetDeg);
  calSlider.value = String(cal);
  calVal.textContent = `${cal >= 0 ? '+' : ''}${cal}°`;

  eyeSlider.value = String(state.eyeHeightM);
  eyeVal.textContent = `+${state.eyeHeightM}m`;

  updateDistanceUi();
}

function resetAllSettings() {
  const eyeChanged = state.eyeHeightM !== DEFAULT_SETTINGS.eyeHeightM;
  state.distUnit = DEFAULT_SETTINGS.distUnit;
  state.showHidden = DEFAULT_SETTINGS.showHidden;
  state.autoRange = DEFAULT_SETTINGS.autoRange;
  state.minDistM = DEFAULT_SETTINGS.minDistM;
  state.maxDistM = state.lastCompute ? state.lastCompute.autoMaxDistM : DEFAULT_SETTINGS.maxDistM;
  state.fovDeg = DEFAULT_SETTINGS.fovDeg;
  state.eyeHeightM = DEFAULT_SETTINGS.eyeHeightM;
  state.reliefMode = DEFAULT_SETTINGS.reliefMode;
  state.theme = DEFAULT_SETTINGS.theme;
  compass.setCalibrationOffset(DEFAULT_SETTINGS.calibrationOffsetDeg);
  try {
    localStorage.removeItem(SETTINGS_KEY);
    for (const k of LEGACY_KEYS) localStorage.removeItem(k);
  } catch { /* ignore */ }
  syncSettingsControls();
  updateLocationHud();
  if (state.selectedPeak) {
    if (state.selectedPeak.occluded && !state.showHidden && !pinnedMap.has(featurePinId(state.selectedPeak))) {
      selectPeak(null);
    } else {
      selectPeak(state.selectedPeak);
    }
  }
  if (eyeChanged) recomputeHorizon();
  showToast('Settings reset to defaults');
}

function buildMapsHref(lat, lon, label) {
  const la = lat.toFixed(5);
  const lo = lon.toFixed(5);
  const ua = navigator.userAgent || '';
  if (/Android/i.test(ua)) {
    const q = encodeURIComponent(`${la},${lo}(${label || 'Location'})`);
    return { href: `geo:${la},${lo}?q=${q}`, external: false };
  }
  if (/iPhone|iPad|iPod/i.test(ua)) {
    return {
      href: `https://maps.apple.com/?ll=${la},${lo}&q=${encodeURIComponent(label || 'Location')}`,
      external: true,
    };
  }
  return {
    href: `https://www.google.com/maps/search/?api=1&query=${la},${lo}`,
    external: true,
  };
}

function applyMapsLink(anchor, lat, lon, label) {
  const { href, external } = buildMapsHref(lat, lon, label);
  anchor.href = href;
  if (external) anchor.target = '_blank';
  else anchor.removeAttribute('target');
}

// Flag low-precision / Approximate GPS clearly on both the main HUD pill and bottom sheet
function updateLocationAccuracyFlags() {
  const acc = state.gpsAccuracyM;
  const isGps = state.locationSource === 'gps' && typeof acc === 'number';

  if (isGps && acc >= 250) {
    locDot.className = 'dot bad';
    locSummary.classList.add('warn-pill');
    gpsWarningBanner.innerHTML =
      `<strong>⚠ Approximate location (±${Math.round(acc)} m)</strong><br>` +
      `Android Chrome is supplying coarse location data, which shifts your position and terrain height. ` +
      `Enable <strong>Use precise location</strong> in <em>Android Settings → Apps → Chrome → Permissions → Location</em>, then tap <strong>Refresh GPS</strong>.`;
    gpsWarningBanner.classList.remove('hidden');
  } else if (isGps && acc > 50) {
    locDot.className = 'dot warn';
    locSummary.classList.remove('warn-pill');
    gpsWarningBanner.innerHTML =
      `<strong>Low GPS precision (±${Math.round(acc)} m)</strong><br>` +
      `Waiting for a tighter satellite lock. Step into clearer sky if the skyline looks slightly offset.`;
    gpsWarningBanner.classList.remove('hidden');
  } else if (isGps) {
    locDot.className = 'dot ok';
    locSummary.classList.remove('warn-pill');
    gpsWarningBanner.classList.add('hidden');
  } else {
    locDot.className = 'dot';
    locSummary.classList.remove('warn-pill');
    gpsWarningBanner.classList.add('hidden');
  }
}

function updateEmptyState() {
  // Hide completely once real horizon terrain is rendered
  if (state.lastCompute?.inCoverage) {
    emptyStateCard.classList.add('hidden');
    return;
  }

  emptyStateActions.innerHTML = '';
  const addBtn = (label, onClick, primary = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `pack-btn${primary ? ' primary' : ''}`;
    b.textContent = label;
    b.addEventListener('click', () => onClick(b));
    emptyStateActions.appendChild(b);
    return b;
  };

  if (!datastoreReady) {
    if (startupFailed) {
      emptyStateTitle.textContent = 'Could Not Load Map Directory';
      emptyStateBody.textContent =
        'Check your internet connection and tap Retry, or copy diagnostic logs to troubleshoot.';
      addBtn('Retry', () => retryStartupOrHorizon(), true);
      addBtn('Copy Logs', (btn) => handleCopyLogs(btn));
    } else {
      emptyStateTitle.textContent = 'Loading Global Map Directory…';
      emptyStateBody.textContent = 'Preparing worldwide offline terrain & peak index.';
    }
    emptyStateCard.classList.remove('hidden');
    return;
  }

  if (!hasLocation()) {
    emptyStateTitle.textContent = 'Waiting for Your Location';
    emptyStateBody.textContent =
      'Allow GPS location access to see peaks around you, or enter coordinates / browse offline maps.';
    addBtn('Locate Me', () => requestGpsLocation(false), true);
    addBtn('Enter Coords', () => openSheet());
    addBtn('Browse Maps', () => packsPage.open('browse'));
    emptyStateCard.classList.remove('hidden');
    return;
  }

  if (!hasAnyCachedData || (state.lastCompute && !state.lastCompute.inCoverage)) {
    const tid = tileIdForLatLon(state.lat, state.lon);
    emptyStateTitle.textContent = 'No Offline Terrain Downloaded Here';
    emptyStateBody.textContent =
      `Terrain tile ${tid} isn't saved on this device yet — download maps for this area to draw the 360° horizon and peaks.`;
    addBtn('Download Maps for Here', () => promptLocationMapsSuggestion(state.locationSource === 'custom' ? 'manual' : 'startup'), true);
    addBtn('Browse Regions', () => packsPage.open('browse'));
    emptyStateCard.classList.remove('hidden');
    return;
  }

  emptyStateTitle.textContent = 'Computing 360° Horizon…';
  emptyStateBody.textContent = `Loading cached terrain for ${state.lat.toFixed(3)}, ${state.lon.toFixed(3)}.`;
  emptyStateCard.classList.remove('hidden');
}

function updateLocationHud() {
  updateLocationAccuracyFlags();
  locTitle.textContent = state.locationName;
  if (!hasLocation()) {
    locSub.textContent = 'Allow GPS or tap to enter coordinates';
    sheetCoordsBtn.classList.add('hidden');
    sheetCoordsMenu.classList.add('hidden');
    updateEmptyState();
    return;
  }
  sheetCoordsBtn.classList.remove('hidden');
  const elevPart = state.lastCompute ? `${state.lastCompute.obsEle}m` : '…';
  const { visible, hidden } = getRangeCounts();
  const countInRange = state.showHidden ? visible + hidden : visible;
  const peakPart = !state.lastCompute
    ? 'computing…'
    : !state.showHidden && visible === 0 && hidden > 0
      ? `0 visible (${hidden} hidden)`
      : `${countInRange} features`;
  const nearPart = state.lastCompute?.nearestPeak ? ` · near ${state.lastCompute.nearestPeak.name}` : '';
  locSub.textContent = `${state.lat.toFixed(4)}, ${state.lon.toFixed(4)} · ${elevPart} · ${peakPart}${nearPart}`;
  applyMapsLink(sheetMapsLink, state.lat, state.lon, state.locationName);
  updateEmptyState();
}

function updateSelectedPinControls(peak) {
  if (!peak) return;
  const id = featurePinId(peak);
  const pin = pinnedMap.get(id);
  if (pin) {
    selectedPinBtn.textContent = '★ Pinned';
    selectedPinBtn.classList.add('pinned');
    selectedPinLabelBtn.textContent = pin.alwaysShowName ? 'Show: Always' : 'Show: Dot';
    selectedPinLabelBtn.classList.toggle('pinned', pin.alwaysShowName);
    selectedPinLabelBtn.classList.remove('hidden');
  } else {
    selectedPinBtn.textContent = '☆ Pin';
    selectedPinBtn.classList.remove('pinned');
    selectedPinLabelBtn.classList.add('hidden');
  }
}

function togglePinFeature(peak, defaultAlwaysShow = true) {
  if (!peak) return;
  const id = featurePinId(peak);
  if (pinnedMap.has(id)) {
    pinnedMap.delete(id);
    showToast(`Unpinned ${peak.name}`);
  } else {
    pinnedMap.set(id, {
      id,
      name: peak.name,
      lat: peak.lat,
      lon: peak.lon,
      ele: peak.ele || 0,
      cat: peak.cat ?? 0,
      alwaysShowName: defaultAlwaysShow,
    });
    showToast(`Pinned ★ ${peak.name}`);
  }
  savePins();
  if (state.selectedPeak && featurePinId(state.selectedPeak) === id) {
    updateSelectedPinControls(state.selectedPeak);
  }
}

function togglePinAlwaysLabel(id) {
  const pin = pinnedMap.get(id);
  if (!pin) return;
  pin.alwaysShowName = !pin.alwaysShowName;
  savePins();
  if (state.selectedPeak && featurePinId(state.selectedPeak) === id) {
    updateSelectedPinControls(state.selectedPeak);
  }
  showToast(pin.alwaysShowName ? `${pin.name}: Show Always` : `${pin.name}: Show Dot only`);
}

function selectPeak(peak) {
  state.selectedPeak = peak;
  renderer.setSelectedPeak(peak || null);
  mapRenderer.setSelectedPeak(peak || null);
  if (!peak) {
    selectedCard.classList.add('hidden');
    return;
  }

  updateSelectedPinControls(peak);

  const m = peak.meta || {};
  const distStr = formatDistance(peak.distM, state.distUnit);
  const brg = Math.round(peak.azDeg) % 360;
  const typeLabel = m.s || CATEGORY_NAMES[peak.cat ?? 0] || 'peak';
  const obsEle = state.lastCompute?.obsEle;
  const relDiff = typeof obsEle === 'number' ? Math.round(peak.ele - obsEle) : null;
  const relStr =
    relDiff !== null && (peak.cat ?? 0) <= 3
      ? ` (${relDiff >= 0 ? '+' : '−'}${Math.abs(relDiff)}m)`
      : '';
  const elePart = (peak.cat ?? 0) <= 4 && peak.ele > 4 ? `${peak.ele}m${relStr} · ` : '';
  const losTag = peak.occluded ? ' · behind ridge' : peak.onSkyline ? ' · skyline' : '';

  selectedName.textContent = peak.name;
  selectedMeta.textContent = `${typeLabel} · ${elePart}${distStr} · ${String(brg).padStart(3, '0')}° ${formatCardinal(brg)}${losTag}`;

  const facts = [];
  if (m.b) facts.push(`Built ${m.b}`);
  if (m.h) facts.push(`${m.h}m tall`);
  if (m.p) facts.push(`Pop. ${Number(m.p).toLocaleString()}`);
  if (m.o) facts.push(m.o);
  if (m.v) facts.push('Viewpoint');
  if (m.a) facts.push(`Also: ${m.a}`);
  if (facts.length > 0) {
    selectedFacts.textContent = facts.join(' · ');
    selectedFacts.classList.remove('hidden');
  } else {
    selectedFacts.textContent = '';
    selectedFacts.classList.add('hidden');
  }

  if (m.d) {
    selectedDesc.textContent = m.d;
    selectedDesc.classList.remove('hidden');
  } else {
    selectedDesc.textContent = '';
    selectedDesc.classList.add('hidden');
  }

  selectedCoordsMenu.classList.add('hidden');
  if (typeof peak.lat === 'number' && typeof peak.lon === 'number') {
    applyMapsLink(selectedMapsLink, peak.lat, peak.lon, peak.name);
    selectedCoords.textContent = `${peak.lat.toFixed(4)}, ${peak.lon.toFixed(4)}`;
    selectedCoordsBtn.classList.remove('hidden');
  } else {
    selectedCoordsBtn.classList.add('hidden');
  }

  if (m.w) {
    selectedWikiLink.href = `https://en.wikipedia.org/wiki/${encodeURIComponent(m.w.replace(/ /g, '_'))}`;
    selectedWikiLink.classList.remove('hidden');
  } else {
    selectedWikiLink.classList.add('hidden');
  }

  selectedCard.classList.remove('hidden');
}

// Compute horizon from cached offline tiles only (never triggers stealth mobile-data fetches)
let datastoreReady = false;
let computeNonce = 0;
let lastLoadedPeaksLat = null;
let lastLoadedPeaksLon = null;

async function syncWorkerPeaksForCurrentLocation(force = false) {
  if (!datastoreReady || !hasLocation()) return;
  const movedKm =
    lastLoadedPeaksLat === null
      ? Infinity
      : Math.hypot(
          (state.lat - lastLoadedPeaksLat) * 111.32,
          (state.lon - lastLoadedPeaksLon) * 111.32 * Math.cos((state.lat * Math.PI) / 180)
        );
  if (!force && movedKm < 20) return;

  const buffers = await datastore.getCachedPeaksBuffersNear(state.lat, state.lon, 305);
  const copies = buffers.map((b) => b.slice(0));
  await callWorker({ type: 'loadPeaksPacks', buffers: copies }, copies);
  lastLoadedPeaksLat = state.lat;
  lastLoadedPeaksLon = state.lon;
}

// Automatic tiny (~5–150 KB) OpenStreetMap enrichment for any 0.5° cell worldwide
const osmInFlight = new Set();
const osmFailedSession = new Set();
const waterInFlight = new Set();
const waterFailedSession = new Set();
let mapReliefTimer = null;
let mapReliefNonce = 0;

async function refreshMapWaterLayer() {
  if (!datastoreReady || !hasLocation()) return;
  try {
    const water = await datastore.getCachedWaterNear(state.lat, state.lon, 260);
    mapRenderer.setWaterData(water);
  } catch (err) {
    console.warn('Map water layer load skipped:', err?.message || err);
  }
}

async function maybeAutoFetchWaterForCurrentLocation() {
  if (!datastoreReady || !hasLocation()) return;
  const net = getNetworkInfo();
  if (!net.online) return;
  const lat = state.lat;
  const lon = state.lon;

  // Ensure global Natural Earth major rivers/lakes are cached offline once too
  datastore.getGlobalWaterData().catch(() => {});

  const cell = waterCellForLatLon(lat, lon);
  if (waterInFlight.has(cell.key) || waterFailedSession.has(cell.key)) return;
  if (await datastore.hasWaterCell(cell.key, 30)) return;

  waterInFlight.add(cell.key);
  try {
    const res = await fetchLocalOsmWater(lat, lon);
    await datastore.saveWaterCell(res.cell.key, res.cell.bbox, res.count, res.payload);
    if (hasLocation() && waterCellForLatLon(state.lat, state.lon).key === cell.key) {
      await refreshMapWaterLayer();
    }
  } catch (err) {
    console.warn('Local OSM water enrichment skipped:', err?.message || err);
    waterFailedSession.add(cell.key);
  } finally {
    waterInFlight.delete(cell.key);
  }
}

async function requestMapReliefRefresh(force = false) {
  if (state.viewMode !== 'map' || !datastoreReady || !hasLocation()) return;
  if (!force && !mapRenderer.needsReliefRefresh()) return;
  const params = mapRenderer.getRecommendedReliefParams();
  if (!params) return;
  const myNonce = ++mapReliefNonce;
  try {
    const { map } = await callWorker({
      type: 'renderTopDownMap',
      ...params,
    });
    if (myNonce !== mapReliefNonce) return;
    mapRenderer.setReliefMap(map);
  } catch (err) {
    logWarn('MAP', `Relief raster skipped: ${err?.message || err}`);
  }
}

function scheduleMapReliefRefresh(delayMs = 150) {
  clearTimeout(mapReliefTimer);
  mapReliefTimer = setTimeout(() => {
    requestMapReliefRefresh(false);
  }, delayMs);
}

function setViewMode(mode) {
  const next = mode === 'map' ? 'map' : 'horizon';
  if (state.viewMode === next) return;
  state.viewMode = next;
  logInfo('UI', `Switched view mode to ${next}`);

  const isMap = next === 'map';
  viewModeBtn.textContent = isMap ? 'Horizon' : 'Map';
  viewModeBtn.classList.toggle('active', isMap);
  reliefBtn.classList.toggle('hidden', isMap);
  mapOrientBtn.classList.toggle('hidden', !isMap);
  if (!isMap) {
    mapRecenterBtn.classList.add('hidden');
    if (state.selectedPeak && !state.compassActive) {
      state.headingDeg = state.selectedPeak.azDeg;
      state.pitchDeg = 0;
    }
  } else {
    if (hasLocation()) {
      if (mapRenderer.viewLat === null || mapRenderer.isFollowingUser) {
        mapRenderer.centerOn(state.lat, state.lon, state.maxDistM);
      }
      refreshMapWaterLayer();
      requestMapReliefRefresh(true);
      maybeAutoFetchWaterForCurrentLocation();
    }
  }
}

async function maybeAutoFetchOsmForCurrentLocation() {
  if (!datastoreReady || !hasLocation()) return;
  const net = getNetworkInfo();
  if (!net.online) return;
  const lat = state.lat;
  const lon = state.lon;

  const cell = osmCellForLatLon(lat, lon);
  if (osmInFlight.has(cell.key) || osmFailedSession.has(cell.key)) return;
  if (await datastore.hasOsmCell(cell.key, 30)) return;

  osmInFlight.add(cell.key);
  try {
    const res = await fetchLocalOsmPeaks(lat, lon);
    await datastore.saveOsmCell(res.cell.key, res.cell.bbox, res.count, res.buffer);
    if (res.count > 0 && hasLocation() && osmCellForLatLon(state.lat, state.lon).key === cell.key) {
      await syncWorkerPeaksForCurrentLocation(true);
      await recomputeHorizon(true);
      showToast(`Added ${res.count} local OpenStreetMap landmarks offline`);
    }
  } catch (err) {
    console.warn('Local OSM enrichment skipped:', err?.message || err);
    osmFailedSession.add(cell.key);
  } finally {
    osmInFlight.delete(cell.key);
  }
}

async function recomputeHorizon(suppressSummaryToast = false) {
  const myNonce = ++computeNonce;
  if (!hasLocation()) {
    updateLocationHud();
    return;
  }
  compass.setLocation(state.lat, state.lon);
  updateLocationHud();
  if (!datastoreReady) return;

  try {
    await syncWorkerPeaksForCurrentLocation(false);
    if (myNonce !== computeNonce) return;

    const tileRequests = await datastore.getCachedRelevantTileRequests(state.lat, state.lon, 300);
    await callWorker({ type: 'evictTilesExcept', tileIds: tileRequests.map((r) => r.id) });
    if (myNonce !== computeNonce) return;

    if (tileRequests.length > 0) {
      const { missing } = await callWorker({ type: 'hasTiles', tileRequests });
      for (const req of missing) {
        const gzBuf = await datastore.getCachedDemTileGzBuffer(req.id);
        if (!gzBuf) continue;
        showToast(`Loading offline DEM ${req.id}…`, true);
        const copy = gzBuf.slice(0);
        await callWorker({ type: 'loadTile', tileId: req.id, lod: req.lod, gzBuffer: copy }, [copy]);
        if (myNonce !== computeNonce) return;
      }
    }

    const { result } = await callWorker({
      type: 'compute',
      lat: state.lat,
      lon: state.lon,
      eyeHeightM: state.eyeHeightM,
    });
    if (myNonce !== computeNonce) return;

    state.lastCompute = result;
    if (state.autoRange) {
      state.maxDistM = result.autoMaxDistM;
    }
    renderer.setHorizonData(result);
    mapRenderer.setHorizonData(result);
    mapRenderer.clearReliefMap();
    if (mapRenderer.isFollowingUser) {
      mapRenderer.centerOn(state.lat, state.lon, state.maxDistM);
    }
    updateDistanceUi();
    updateLocationHud();

    const rc = getRangeCounts();
    logInfo(
      'COMPUTE',
      `lat=${state.lat.toFixed(4)} lon=${state.lon.toFixed(4)} cov=${result.inCoverage} ground=${result.groundEle}m obs=${result.obsEle}m sky=${result.skylineMinDeg}..${result.skylineMaxDeg}deg(span=${result.skylineSpanDeg}) wTiles=${result.loadedTilesCount} wPeaks=${result.loadedPeaksCount} inRange(vis=${rc.visible},hid=${rc.hidden}) ${result.elapsedMs}ms`
    );

    if (!result.inCoverage) {
      const missingTid = tileIdForLatLon(state.lat, state.lon);
      showToast(`Terrain tile ${missingTid} not downloaded yet — tap Download to add this area`);
      // Automatically prompt to download offline maps when landing in an uncached region (manual location or travel!)
      if (!packsPage.isOpen && !packsPage.isDownloading && !isAboutOpen() && downloadModal.classList.contains('hidden')) {
        maybePromptAreaDownload(state.locationSource === 'custom');
      }
    } else {
      hideErrorBanner();
      // Auto-enrich local landmarks & rivers/lakes from OpenStreetMap in the background (cached offline)
      maybeAutoFetchOsmForCurrentLocation();
      maybeAutoFetchWaterForCurrentLocation();
      if (state.viewMode === 'map') {
        refreshMapWaterLayer();
        requestMapReliefRefresh(true);
      }

      if (!suppressSummaryToast && !(state.locationSource === 'gps' && state.gpsAccuracyM >= 250)) {
        const { visible, hidden } = rc;
        const rangeStr = formatDistance(state.maxDistM, state.distUnit);
        if (!state.showHidden && visible === 0 && hidden > 0) {
          showToast(
            `0 visible within ${rangeStr} (${hidden} hidden behind nearby hills/trees) — try Show hidden or +Eye Height`
          );
        } else {
          const shown = state.showHidden ? visible + hidden : visible;
          showToast(`${shown} features within ${rangeStr} (${result.elapsedMs}ms)`);
        }
      }
    }
  } catch (err) {
    logError('COMPUTE', 'Horizon computation failed', err);
    console.error(err);
    showToast('Horizon error: ' + err.message);
  }
}

function setLocation(lat, lon, name, source, accuracyM = null) {
  state.lat = lat;
  state.lon = lon;
  state.locationName = name;
  state.locationSource = source;
  state.gpsAccuracyM = accuracyM;
  latInput.value = lat.toFixed(5);
  lonInput.value = lon.toFixed(5);
  selectPeak(null);
  recomputeHorizon();
}

let gpsWatchId = null;
let gpsWatchStopTimer = null;

function stopGpsWatch() {
  if (gpsWatchId !== null && navigator.geolocation) {
    navigator.geolocation.clearWatch(gpsWatchId);
    gpsWatchId = null;
  }
  if (gpsWatchStopTimer !== null) {
    clearTimeout(gpsWatchStopTimer);
    gpsWatchStopTimer = null;
  }
}

function requestGpsLocation(silentStart = false) {
  if (!navigator.geolocation) {
    logWarn('GPS', 'navigator.geolocation unavailable');
    if (!silentStart) showToast('Geolocation not supported by this browser');
    return;
  }
  stopGpsWatch();
  logInfo('GPS', `Starting high-accuracy watch (silent=${silentStart})`);
  if (!silentStart) showToast('Acquiring GPS satellites… (up to 45s offline)', true);

  let gotFix = false;
  let bestAcc = Infinity;

  gpsWatchStopTimer = setTimeout(() => {
    if (!gotFix) {
      logWarn('GPS', 'High-accuracy watch timed out after 45s with no fix');
      if (!silentStart) showToast('GPS timed out — step into clear sky or warm GPS in Maps');
    }
    stopGpsWatch();
  }, 45000);

  gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude, longitude, accuracy } = pos.coords;
      const acc = Math.round(accuracy || 0);
      const movedM =
        gotFix && hasLocation()
          ? Math.hypot(
              (latitude - state.lat) * 111320,
              (longitude - state.lon) * 111320 * Math.cos((latitude * Math.PI) / 180)
            )
          : Infinity;

      if (!gotFix || (acc > 0 && acc < bestAcc * 0.7) || movedM > 25) {
        gotFix = true;
        if (acc > 0) bestAcc = Math.min(bestAcc, acc);
        const isApprox = acc >= 250;
        const isLow = acc > 50 && acc < 250;
        const label = isApprox
          ? `Approx GPS (±${acc}m)`
          : isLow
            ? `GPS (±${acc}m)`
            : `My GPS (±${acc}m)`;
        logInfo('GPS', `Fix accepted: ${latitude.toFixed(5)}, ${longitude.toFixed(5)} (±${acc}m)`);
        saveLastGps(latitude, longitude, acc);
        setLocation(latitude, longitude, label, 'gps', acc);
        if (awaitingStartupSuggestion) {
          maybeShowStartupSuggestion();
        }
        if (!silentStart) closeSheet();
        if (isApprox) {
          showToast(
            `⚠ Approximate GPS (±${acc}m) — enable "Use precise location" for Chrome in Android Settings`,
            true
          );
        }
      }

      if (acc > 0 && acc <= 25) {
        stopGpsWatch();
      }
    },
    (err) => {
      logWarn('GPS', `Watch error code=${err.code} (${err.message || 'unknown'})`);
      if (err.code === 1) {
        stopGpsWatch();
        if (!silentStart) showToast('Location blocked — check Chrome Site Settings → Location');
        if (awaitingStartupSuggestion && !hasLocation()) {
          maybeShowStartupSuggestion();
        }
      } else if (err.code === 2) {
        if (!gotFix && !silentStart) {
          showToast('Waiting for GPS signal (check Android Location is on)…', true);
        }
      } else if (err.code === 3) {
        if (!gotFix) {
          navigator.geolocation.getCurrentPosition(
            (pos) => {
              // Never overwrite a user's manually chosen coordinates with a delayed fallback GPS fix
              if (state.locationSource === 'custom') return;
              const { latitude, longitude, accuracy } = pos.coords;
              const acc = Math.round(accuracy || 0);
              const label = acc >= 250 ? `Approx GPS (±${acc}m)` : `My GPS (±${acc}m)`;
              logInfo('GPS', `Fallback coarse fix: ${latitude.toFixed(5)}, ${longitude.toFixed(5)} (±${acc}m)`);
              saveLastGps(latitude, longitude, acc);
              setLocation(latitude, longitude, label, 'gps', acc);
              if (awaitingStartupSuggestion) maybeShowStartupSuggestion();
            },
            (err2) => {
              logWarn('GPS', `Fallback coarse fix failed code=${err2?.code} (${err2?.message || ''})`);
              if (!silentStart) showToast('GPS timed out — check clear sky or Android Location');
            },
            { enableHighAccuracy: false, timeout: 10000, maximumAge: 120000 }
          );
        }
        stopGpsWatch();
      }
    },
    { enableHighAccuracy: true, timeout: 45000, maximumAge: 30000 }
  );
}

async function startCompass(isAuto = false) {
  // iOS Safari requires a direct user tap for requestPermission(); don't fail noisily on auto-start
  if (
    isAuto &&
    typeof DeviceOrientationEvent !== 'undefined' &&
    typeof DeviceOrientationEvent.requestPermission === 'function'
  ) {
    return false;
  }
  const ok = await compass.start();
  if (ok) {
    state.compassActive = true;
    state.pitchDeg = 0;
    compassBtn.classList.add('active');
    compassDot.className = 'dot live';
    if (!isAuto) showToast('Compass active — drag left/right to fine-tune');
  }
  return ok;
}

async function toggleCompass() {
  if (state.compassActive) {
    compass.stop();
    state.compassActive = false;
    compassBtn.classList.remove('active');
    compassDot.className = 'dot';
    return;
  }
  await startCompass(false);
}

// --- Shared Confirmation / Startup Suggestion Modal & Offline Maps Subpage ---

let pendingModal = null;
let awaitingStartupSuggestion = false;
let deferredStartupSuggestion = false;
let startupSuggestionTimer = null;
let lastAutoPromptTileId = null;

function hasSeenAbout() {
  try {
    return localStorage.getItem(ABOUT_SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

function markAboutSeen() {
  try {
    localStorage.setItem(ABOUT_SEEN_KEY, '1');
  } catch { /* ignore */ }
}

function isAboutOpen() {
  return !aboutModal.classList.contains('hidden');
}

function openAboutModal() {
  aboutModal.classList.remove('hidden');
}

function closeAboutModal() {
  markAboutSeen();
  aboutModal.classList.add('hidden');
  if (deferredStartupSuggestion) {
    deferredStartupSuggestion = false;
    maybeShowStartupSuggestion();
  } else if (
    state.lastCompute &&
    !state.lastCompute.inCoverage &&
    !packsPage.isOpen &&
    !packsPage.isDownloading &&
    downloadModal.classList.contains('hidden')
  ) {
    maybePromptAreaDownload(state.locationSource === 'custom');
  }
}

aboutBtn.addEventListener('click', openAboutModal);
sheetAboutBtn.addEventListener('click', () => {
  closeSheet();
  openAboutModal();
});
aboutCloseBtn.addEventListener('click', closeAboutModal);
aboutModal.addEventListener('click', (e) => {
  if (e.target === aboutModal) closeAboutModal();
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!logsModal.classList.contains('hidden')) closeLogsModal();
    else if (isAboutOpen()) closeAboutModal();
  }
});

function showDownloadConfirm({
  title,
  body,
  extraHtml = null,
  confirmLabel,
  altLabel = null,
  browseLabel = null,
  cancelLabel = 'Wait for Wi-Fi',
  onConfirm,
  onAlt = null,
  onBrowse = null,
}) {
  dlModalTitle.textContent = title;
  dlModalBody.textContent = body;
  if (extraHtml) {
    dlModalExtra.innerHTML = extraHtml;
    dlModalExtra.classList.remove('hidden');
  } else {
    dlModalExtra.innerHTML = '';
    dlModalExtra.classList.add('hidden');
  }
  dlConfirmBtn.textContent = confirmLabel;
  dlCancelBtn.textContent = cancelLabel;
  if (altLabel && onAlt) {
    dlAltBtn.textContent = altLabel;
    dlAltBtn.classList.remove('hidden');
  } else {
    dlAltBtn.classList.add('hidden');
  }
  if (browseLabel && onBrowse) {
    dlBrowseBtn.textContent = browseLabel;
    dlBrowseBtn.classList.remove('hidden');
  } else {
    dlBrowseBtn.classList.add('hidden');
  }
  pendingModal = { onConfirm, onAlt, onBrowse };
  downloadModal.classList.remove('hidden');
}

function closeDownloadModal() {
  downloadModal.classList.add('hidden');
  pendingModal = null;
}

dlConfirmBtn.addEventListener('click', async () => {
  const fn = pendingModal?.onConfirm;
  closeDownloadModal();
  if (fn) await fn();
});

dlAltBtn.addEventListener('click', async () => {
  const fn = pendingModal?.onAlt;
  closeDownloadModal();
  if (fn) await fn();
});

dlBrowseBtn.addEventListener('click', async () => {
  const fn = pendingModal?.onBrowse;
  closeDownloadModal();
  if (fn) await fn();
});

dlCancelBtn.addEventListener('click', closeDownloadModal);

async function handleOfflineDataChanged() {
  await syncWorkerPeaksForCurrentLocation(true);
  await refreshDatastoreUi();
  await recomputeHorizon();
}

const packsPage = new PacksPageController({
  datastore,
  getState: () => state,
  showToast,
  showConfirmModal: showDownloadConfirm,
  onDataChanged: handleOfflineDataChanged,
});

openPacksBtn.addEventListener('click', () => {
  closeSheet();
  packsPage.open();
});

// Suggest offline maps for current/manual location (assumes 50 mi / 80 km travel radius + horizon view).
// Triggered automatically on initial startup, when entering a manual location without cached maps,
// or when travelling via GPS into an uncached 1°x1° tile.
async function promptLocationMapsSuggestion(reason = 'startup') {
  if (!datastoreReady || !datastore.catalog) return;
  if (!hasLocation()) {
    logInfo('UI', 'Startup suggestion with no GPS fix yet — offering browse / manual entry');
    showDownloadConfirm({
      title: 'Location Needed for Nearby Maps',
      body: 'PeakMatcher does not have a GPS fix yet. Allow location access, enter coordinates manually in Settings, or browse worldwide regions to download offline terrain.',
      confirmLabel: 'Browse Worldwide Regions',
      altLabel: 'Enter Coordinates Manually',
      browseLabel: 'Retry GPS Location',
      cancelLabel: 'Dismiss',
      onConfirm: () => packsPage.open('browse'),
      onAlt: () => openSheet(),
      onBrowse: () => requestGpsLocation(false),
    });
    return;
  }
  const tid = tileIdForLatLon(state.lat, state.lon);
  lastAutoPromptTileId = tid;

  const inst = await datastore.getInstalledState();
  const isMi = state.distUnit === 'mi';
  const plan = datastore.getRadiusPlan(state.lat, state.lon, 50, inst, true, isMi ? null : 80);
  const corePlan = datastore.getRadiusPlan(state.lat, state.lon, 50, inst, false, isMi ? null : 80);
  const net = getNetworkInfo();
  const distStr = isMi ? '50 miles' : '80 km';

  if (!net.online) {
    showToast(`Offline — connect briefly to download terrain tile ${tid} for this area`, true);
    return;
  }

  if (!plan.inSupportedRegion) {
    showDownloadConfirm({
      title: 'No Land Terrain at These Coordinates',
      body: `Coordinates ${state.lat.toFixed(4)}, ${state.lon.toFixed(4)} (${tid}) appear to be open ocean or outside 30m DEM coverage. Browse worldwide regions to choose a land pack.`,
      confirmLabel: 'Browse Worldwide Regions',
      cancelLabel: 'Dismiss',
      onConfirm: () => packsPage.open('browse'),
    });
    return;
  }

  // If everything in the 50 mi / 80 km plan is already downloaded, nothing to prompt
  if (plan.ready || plan.missingBytes <= 0) return;

  const packListHtml = plan.suggestedPacks
    .slice(0, 3)
    .map(
      (p) =>
        `• <strong>${p.name}</strong> (${formatBytesMb(p.missingBytes || p.totalBytes)} · ${p.totalTiles} tiles)`
    )
    .join('<br>');

  const netNote = net.isCellular
    ? `⚠ You are on ${net.label} — check sizes before downloading.`
    : `Connected via ${net.label}. Once downloaded, maps work 100% offline.`;

  const reachStr = isMi
    ? `${Math.round(plan.haloMaxReachKm / 1.609344)} mi`
    : `${plan.haloMaxReachKm} km`;
  const haloLine =
    plan.haloTileCount > 0
      ? `<div style="margin-top:4px;font-size:11px;color:var(--ink-muted)">Includes +${plan.haloTileCount} surrounding horizon tiles (sees peaks up to ${plan.haloTallestPeakM.toLocaleString()}m out to ${reachStr})</div>`
      : '';

  const extraHtml =
    `<div><strong>Suggested for ${distStr} travel + horizon view</strong> (${plan.totalTileCount} tiles · ${formatBytesMb(plan.missingBytes)}):</div>` +
    `<div style="margin-top:4px">${packListHtml || 'Local 30m terrain & named peaks'}</div>` +
    haloLine;

  const offerCoreAlt =
    corePlan.missingBytes > 0 && plan.missingBytes - corePlan.missingBytes > 4 * 1024 * 1024;
  const heading =
    reason === 'manual'
      ? `Download Maps for Manual Point?`
      : `Suggested Offline Maps (${distStr})`;
  const intro =
    reason === 'manual'
      ? `Terrain for ${state.lat.toFixed(4)}, ${state.lon.toFixed(4)} (${tid}) isn't downloaded yet. `
      : `Based on your location (${state.locationName}), here are the offline terrain & peak packs covering a ${distStr} travel radius and surrounding skyline. `;

  showDownloadConfirm({
    title: heading,
    body: `${intro}${netNote}`,
    extraHtml,
    confirmLabel: `Download ${distStr} + Horizon (${formatBytesMb(plan.missingBytes)})`,
    altLabel: offerCoreAlt
      ? `Core ${distStr} Only (${formatBytesMb(corePlan.missingBytes)})`
      : null,
    browseLabel: 'Browse Worldwide / Change Radius…',
    cancelLabel: net.isCellular ? 'Wait for Wi-Fi' : 'Later',
    onConfirm: async () => {
      await packsPage.open('near');
      packsPage._runDownload({
        label: `${distStr} + Horizon View`,
        tileIds: plan.tileIds,
        leafPacks: plan.leafPacks,
      });
    },
    onAlt: offerCoreAlt
      ? async () => {
          await packsPage.open('near');
          packsPage._runDownload({
            label: `${distStr} Core Area`,
            tileIds: corePlan.tileIds,
            leafPacks: corePlan.leafPacks,
          });
        }
      : null,
    onBrowse: () => packsPage.open('browse'),
  });
}

async function maybeShowStartupSuggestion() {
  if (!awaitingStartupSuggestion || !datastoreReady || !datastore.catalog) return;
  if (isAboutOpen()) {
    deferredStartupSuggestion = true;
    return;
  }
  awaitingStartupSuggestion = false;
  if (startupSuggestionTimer) {
    clearTimeout(startupSuggestionTimer);
    startupSuggestionTimer = null;
  }
  await promptLocationMapsSuggestion('startup');
}

function maybePromptAreaDownload(isManual = false) {
  if (!datastoreReady || !datastore.catalog || awaitingStartupSuggestion || !hasLocation()) return;
  const tid = tileIdForLatLon(state.lat, state.lon);
  // Always prompt when the user explicitly enters a new manual location; throttle GPS auto-prompts per tile
  if (!isManual && lastAutoPromptTileId === tid) return;
  promptLocationMapsSuggestion(isManual ? 'manual' : 'travel');
}

function updateNetworkBadge() {
  const net = getNetworkInfo();
  netBadge.textContent = net.label;
  netBadge.className = `net-badge ${
    !net.online ? 'offline' : net.isWifi ? 'wifi' : net.isCellular ? 'cellular' : ''
  }`;
  packsPage.updateNetworkBadge();
}

async function refreshDatastoreUi() {
  updateNetworkBadge();
  try {
    const sum = await datastore.getCacheSummary();
    hasAnyCachedData = sum.hasAnyData;
    const cachedMb = formatBytesMb(sum.cachedBytes);
    storageBadge.textContent = sum.persisted ? `${cachedMb} · Persistent` : `${cachedMb} cached`;

    const statusText = sum.hasAnyData
      ? `${sum.cachedTiles} DEM tile${sum.cachedTiles === 1 ? '' : 's'} · ${sum.installedLeafCount} region pack${sum.installedLeafCount === 1 ? '' : 's'} offline`
      : 'No offline terrain downloaded yet';
    const updNote =
      sum.outdatedLeafCount > 0
        ? `<br><strong style="color:var(--pin)">${sum.outdatedLeafCount} pack update${sum.outdatedLeafCount === 1 ? '' : 's'} available (${formatBytesMb(sum.updateBytes)})</strong>`
        : '';
    datastoreInfo.innerHTML =
      `<strong>${statusText}</strong><br>Worldwide offline maps · Search any country, state, county, city, or peak.${updNote}`;

    if (sum.outdatedLeafCount > 0) {
      settingsUpdatesBadge.textContent = `${sum.outdatedLeafCount} Update${sum.outdatedLeafCount === 1 ? '' : 's'}`;
      settingsUpdatesBadge.classList.remove('hidden');
    } else {
      settingsUpdatesBadge.classList.add('hidden');
    }
  } catch (err) {
    datastoreInfo.textContent = 'Offline datastore unavailable: ' + err.message;
  }
}

window.addEventListener('online', updateNetworkBadge);
window.addEventListener('offline', updateNetworkBadge);
if (navigator.connection?.addEventListener) {
  navigator.connection.addEventListener('change', updateNetworkBadge);
}

// --- Distance, Settings & Gesture Controls ---

distBtn.addEventListener('click', () => {
  const isMi = state.distUnit === 'mi';
  const cycle = isMi ? DIST_CYCLE_MI : DIST_CYCLE_KM;
  const factor = isMi ? M_PER_MILE : 1000;
  const suffix = isMi ? 'mi' : 'km';

  const curVal = state.autoRange ? null : Math.round(state.maxDistM / factor);
  let idx = cycle.indexOf(curVal);
  idx = (idx + 1) % cycle.length;
  const next = cycle[idx];
  if (next === null) {
    state.autoRange = true;
    if (state.lastCompute) state.maxDistM = state.lastCompute.autoMaxDistM;
    showToast(`Auto range from ${state.lastCompute?.obsEle ?? 0}m height (${formatDistance(state.maxDistM, state.distUnit)})`);
  } else {
    state.autoRange = false;
    state.maxDistM = Math.min(MAX_RANGE_M, Math.round(next * factor));
    showToast(`Max distance: ${next} ${suffix}`);
  }
  saveSettings();
  updateDistanceUi();
  updateLocationHud();
});

minDistSlider.addEventListener('input', () => {
  const idx = Math.max(0, Math.min(MIN_DIST_STEPS_M.length - 1, Number(minDistSlider.value)));
  state.minDistM = MIN_DIST_STEPS_M[idx];
  if (state.maxDistM <= state.minDistM + 500) {
    state.autoRange = false;
    state.maxDistM = Math.min(MAX_RANGE_M, state.minDistM + 2000);
  }
  saveSettings();
  updateDistanceUi();
  updateLocationHud();
});

distSlider.addEventListener('input', () => {
  state.autoRange = false;
  const factor = state.distUnit === 'mi' ? M_PER_MILE : 1000;
  state.maxDistM = Math.max(state.minDistM + 500, Math.min(MAX_RANGE_M, Math.round(Number(distSlider.value) * factor)));
  saveSettings();
  updateDistanceUi();
  updateLocationHud();
});

distAutoBtn.addEventListener('click', () => {
  state.autoRange = true;
  if (state.lastCompute) state.maxDistM = state.lastCompute.autoMaxDistM;
  saveSettings();
  updateDistanceUi();
  updateLocationHud();
});

unitKmBtn.addEventListener('click', () => setDistanceUnit('km'));
unitMiBtn.addEventListener('click', () => setDistanceUnit('mi'));
losVisibleBtn.addEventListener('click', () => setShowHidden(false));
losHiddenBtn.addEventListener('click', () => setShowHidden(true));

selectedPinBtn.addEventListener('click', () => {
  if (state.selectedPeak) togglePinFeature(state.selectedPeak, true);
});
selectedPinLabelBtn.addEventListener('click', () => {
  if (state.selectedPeak) togglePinAlwaysLabel(featurePinId(state.selectedPeak));
});
selectedCoordsBtn.addEventListener('click', () => {
  selectedCoordsMenu.classList.toggle('hidden');
});
selectedCopyBtn.addEventListener('click', () => {
  if (state.selectedPeak && typeof state.selectedPeak.lat === 'number') {
    copyCoordsToClipboard(state.selectedPeak.lat, state.selectedPeak.lon);
    selectedCoordsMenu.classList.add('hidden');
  }
});
sheetCoordsBtn.addEventListener('click', () => {
  sheetCoordsMenu.classList.toggle('hidden');
});
sheetCopyBtn.addEventListener('click', () => {
  if (!hasLocation()) return;
  copyCoordsToClipboard(state.lat, state.lon);
  sheetCoordsMenu.classList.add('hidden');
});

// Touch & mouse gestures (Horizon pan/FOV vs Top-Down Map pan/pinch-zoom)
let activePointers = new Map();
let dragStart = null;
let pinchStart = null;
let movedDuringPointer = false;

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  movedDuringPointer = false;

  if (activePointers.size === 1) {
    dragStart = {
      x: e.clientX,
      y: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      heading: state.headingDeg,
      pitch: state.pitchDeg,
      calOffset: compass.calibrationOffsetDeg,
    };
  } else if (activePointers.size === 2) {
    const pts = [...activePointers.values()];
    pinchStart = {
      dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
      lastDist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
      lastMidX: (pts[0].x + pts[1].x) * 0.5,
      lastMidY: (pts[0].y + pts[1].y) * 0.5,
      fov: state.fovDeg,
    };
    dragStart = null;
  }
});

canvas.addEventListener('pointermove', (e) => {
  if (!activePointers.has(e.pointerId)) return;
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (activePointers.size === 2 && pinchStart) {
    const pts = [...activePointers.values()];
    const curDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    const midX = (pts[0].x + pts[1].x) * 0.5;
    const midY = (pts[0].y + pts[1].y) * 0.5;
    if (curDist > 10) {
      if (state.viewMode === 'map') {
        const stepRatio = pinchStart.lastDist / curDist;
        mapRenderer.zoomByFactor(stepRatio, midX, midY, state.headingDeg);
        mapRenderer.panByScreenDelta(midX - pinchStart.lastMidX, midY - pinchStart.lastMidY, state.headingDeg);
        pinchStart.lastDist = curDist;
        pinchStart.lastMidX = midX;
        pinchStart.lastMidY = midY;
        scheduleMapReliefRefresh(140);
      } else {
        const ratio = pinchStart.dist / curDist;
        state.fovDeg = Math.max(28, Math.min(110, pinchStart.fov * ratio));
        fovSlider.value = String(Math.round(state.fovDeg));
        fovVal.textContent = `${Math.round(state.fovDeg)}°`;
      }
      movedDuringPointer = true;
    }
    return;
  }

  if (activePointers.size === 1 && dragStart) {
    const dx = e.clientX - dragStart.x;
    const dy = e.clientY - dragStart.y;
    const threshold = state.viewMode === 'map' ? 8 : 14;
    if (!movedDuringPointer && Math.hypot(dx, dy) <= threshold) return;
    movedDuringPointer = true;

    if (state.viewMode === 'map') {
      mapRenderer.panByScreenDelta(e.clientX - dragStart.lastX, e.clientY - dragStart.lastY, state.headingDeg);
      dragStart.lastX = e.clientX;
      dragStart.lastY = e.clientY;
      scheduleMapReliefRefresh(140);
      return;
    }

    const degPerPx = state.fovDeg / Math.max(200, canvas.clientWidth);
    if (state.compassActive) {
      const newCal = dragStart.calOffset - dx * degPerPx;
      compass.setCalibrationOffset(newCal);
      calSlider.value = String(Math.round(compass.calibrationOffsetDeg));
      calVal.textContent = `${compass.calibrationOffsetDeg >= 0 ? '+' : ''}${Math.round(compass.calibrationOffsetDeg)}°`;
    } else {
      state.headingDeg = (dragStart.heading - dx * degPerPx + 360) % 360;
      state.pitchDeg = 0;
    }
  }
});

canvas.addEventListener('pointerup', (e) => {
  activePointers.delete(e.pointerId);
  if (activePointers.size === 0) {
    if (!movedDuringPointer) {
      const hit =
        state.viewMode === 'map'
          ? mapRenderer.hitTest(e.clientX, e.clientY)
          : renderer.hitTest(e.clientX, e.clientY);
      selectPeak(hit);
    } else if (state.viewMode === 'map') {
      scheduleMapReliefRefresh(80);
    } else if (state.compassActive || pinchStart) {
      saveSettings();
    }
    dragStart = null;
    pinchStart = null;
  }
});

canvas.addEventListener('pointercancel', (e) => {
  activePointers.delete(e.pointerId);
  dragStart = null;
  pinchStart = null;
});

canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    if (state.viewMode === 'map') {
      mapRenderer.zoomByFactor(e.deltaY > 0 ? 1.15 : 0.87, e.clientX, e.clientY, state.headingDeg);
      scheduleMapReliefRefresh(140);
      return;
    }
    state.fovDeg = Math.max(28, Math.min(110, state.fovDeg + Math.sign(e.deltaY) * 4));
    fovSlider.value = String(Math.round(state.fovDeg));
    fovVal.textContent = `${Math.round(state.fovDeg)}°`;
    saveSettings();
  },
  { passive: false }
);

// --- Search & Favourites Sheet ---

function openSearchSheet() {
  searchBackdrop.classList.remove('hidden');
  renderSearchList();
  setTimeout(() => searchInput.focus(), 60);
}

function closeSearchSheet() {
  searchBackdrop.classList.add('hidden');
}

function jumpToFeature(peak) {
  closeSearchSheet();
  if (state.viewMode === 'map' && hasLocation()) {
    mapRenderer.focusOnPair(state.lat, state.lon, peak.lat, peak.lon);
    scheduleMapReliefRefresh(60);
  } else if (!state.compassActive) {
    state.headingDeg = peak.azDeg;
    state.pitchDeg = 0;
  } else {
    const brg = Math.round(peak.azDeg) % 360;
    showToast(`${peak.name} is at ${String(brg).padStart(3, '0')}° ${formatCardinal(brg)}`);
  }
  selectPeak(peak);
}

function renderSearchList() {
  const q = searchInput.value.trim().toLowerCase();
  searchClear.classList.toggle('hidden', q.length === 0);
  searchList.innerHTML = '';

  const allPeaks = state.lastCompute?.peaks || [];
  const peakById = new Map();
  for (let i = 0; i < allPeaks.length; i++) {
    peakById.set(featurePinId(allPeaks[i]), allPeaks[i]);
  }

  let items = [];
  if (!q) {
    searchStatus.textContent = `Pinned Favourites (${pinnedMap.size})`;
    for (const pin of pinnedMap.values()) {
      items.push({ pin, live: peakById.get(pin.id) });
    }
    items.sort((a, b) => (a.live?.distM ?? 1e9) - (b.live?.distM ?? 1e9));
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'search-empty';
      empty.textContent =
        'No favourites pinned yet. Type above to search peaks, tors, headlands, lighthouses, islands, or forts — or tap any dot on the horizon and tap ☆ Pin.';
      searchList.appendChild(empty);
      return;
    }
  } else {
    const matches = [];
    for (let i = 0; i < allPeaks.length; i++) {
      const p = allPeaks[i];
      const m = p.meta || {};
      const typeStr = m.s || CATEGORY_NAMES[p.cat ?? 0] || '';
      const altStr = m.a || '';
      if (
        p.name.toLowerCase().includes(q) ||
        typeStr.toLowerCase().includes(q) ||
        altStr.toLowerCase().includes(q)
      ) {
        matches.push(p);
      }
    }
    matches.sort((a, b) => {
      const aPin = pinnedMap.has(featurePinId(a)) ? 1 : 0;
      const bPin = pinnedMap.has(featurePinId(b)) ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      const aVis = !a.occluded && a.distM <= state.maxDistM ? 1 : 0;
      const bVis = !b.occluded && b.distM <= state.maxDistM ? 1 : 0;
      if (aVis !== bVis) return bVis - aVis;
      return a.distM - b.distM;
    });
    const shown = matches.slice(0, 40);
    const maxLbl = state.distUnit === 'mi' ? '186 mi' : '300 km';
    searchStatus.textContent =
      matches.length > 40
        ? `Showing 40 of ${matches.length} matches (within ${maxLbl})`
        : `${matches.length} match${matches.length === 1 ? '' : 'es'} within ${maxLbl}`;
    items = shown.map((live) => ({ pin: pinnedMap.get(featurePinId(live)) || null, live }));
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'search-empty';
      empty.textContent = `No features matching "${searchInput.value.trim()}" within ${maxLbl} of this location.`;
      searchList.appendChild(empty);
      return;
    }
  }

  for (const entry of items) {
    const { pin, live } = entry;
    const target = live || pin;
    const id = pin ? pin.id : featurePinId(live);
    const isPinned = Boolean(pin);

    const row = document.createElement('div');
    row.className = `search-row${isPinned ? ' is-pinned' : ''}`;

    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'search-row-main';

    const title = document.createElement('div');
    title.className = 'search-row-title';
    title.textContent = isPinned ? `★ ${target.name}` : target.name;
    mainBtn.appendChild(title);

    const meta = document.createElement('div');
    meta.className = 'search-row-meta';
    if (live) {
      const typeLabel = live.meta?.s || CATEGORY_NAMES[live.cat ?? 0] || 'peak';
      const brg = Math.round(live.azDeg) % 360;
      const distStr = formatDistance(live.distM, state.distUnit);
      const elePart = (live.cat ?? 0) <= 4 && live.ele > 4 ? `${live.ele}m · ` : '';
      const tag = live.occluded ? ' · behind ridge' : live.distM > state.maxDistM ? ' · beyond range' : '';
      meta.textContent = `${typeLabel} · ${elePart}${distStr} · ${String(brg).padStart(3, '0')}° ${formatCardinal(brg)}${tag}`;
      mainBtn.addEventListener('click', () => jumpToFeature(live));
    } else {
      const maxLbl = state.distUnit === 'mi' ? '186 mi' : '300 km';
      meta.textContent = `${target.lat?.toFixed(4)}, ${target.lon?.toFixed(4)} · >${maxLbl} from current spot`;
      mainBtn.addEventListener('click', () => showToast(`${target.name} is outside ${maxLbl} of current location`));
    }
    mainBtn.appendChild(meta);
    row.appendChild(mainBtn);

    if (isPinned) {
      const lblBtn = document.createElement('button');
      lblBtn.type = 'button';
      lblBtn.className = `row-chip${pin.alwaysShowName ? ' on' : ''}`;
      lblBtn.title = 'Toggle how this pinned item is shown on the horizon';
      lblBtn.textContent = pin.alwaysShowName ? 'Show: Always' : 'Show: Dot';
      lblBtn.addEventListener('click', () => {
        togglePinAlwaysLabel(id);
        renderSearchList();
      });
      row.appendChild(lblBtn);
    }

    const starBtn = document.createElement('button');
    starBtn.type = 'button';
    starBtn.className = `row-star${isPinned ? ' pinned' : ''}`;
    starBtn.title = isPinned ? 'Remove favourite' : 'Pin favourite';
    starBtn.textContent = isPinned ? '★' : '☆';
    starBtn.addEventListener('click', () => {
      togglePinFeature(live || pin, true);
      renderSearchList();
    });
    row.appendChild(starBtn);

    searchList.appendChild(row);
  }
}

searchBtn.addEventListener('click', openSearchSheet);
searchClose.addEventListener('click', closeSearchSheet);
searchBackdrop.addEventListener('click', (e) => {
  if (e.target === searchBackdrop) closeSearchSheet();
});
searchInput.addEventListener('input', renderSearchList);
searchClear.addEventListener('click', () => {
  searchInput.value = '';
  renderSearchList();
  searchInput.focus();
});

// --- Main Settings & Data Sheet ---

function openSheet() {
  sheetCoordsMenu.classList.add('hidden');
  sheetBackdrop.classList.remove('hidden');
  updateLocationAccuracyFlags();
  updateDistanceUi();
  refreshDatastoreUi();
}
function closeSheet() {
  sheetBackdrop.classList.add('hidden');
}

locSummary.addEventListener('click', openSheet);
sheetClose.addEventListener('click', closeSheet);
sheetBackdrop.addEventListener('click', (e) => {
  if (e.target === sheetBackdrop) closeSheet();
});

compassBtn.addEventListener('click', toggleCompass);
gpsBtn.addEventListener('click', () => requestGpsLocation(false));
sheetGpsBtn.addEventListener('click', () => requestGpsLocation(false));
selectedClose.addEventListener('click', () => selectPeak(null));

reliefBtn.addEventListener('click', () => {
  state.reliefMode = state.reliefMode === 'relative' ? 'true' : 'relative';
  reliefBtn.textContent = state.reliefMode === 'relative' ? 'Rel' : '1×';
  reliefBtn.classList.toggle('active', state.reliefMode === 'relative');
  saveSettings();
  showToast(state.reliefMode === 'relative' ? 'Relative horizon scale (≥25% height)' : 'True 1:1 optical scale');
});

themeBtn.addEventListener('click', () => {
  state.theme = state.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = state.theme;
  renderer.setTheme(state.theme);
  mapRenderer.setTheme(state.theme);
  themeBtn.textContent = state.theme === 'dark' ? '☀' : '◐';
  saveSettings();
  if (state.viewMode === 'map') requestMapReliefRefresh(true);
});

viewModeBtn.addEventListener('click', () => {
  setViewMode(state.viewMode === 'map' ? 'horizon' : 'map');
});

mapOrientBtn.addEventListener('click', () => {
  mapRenderer.rotationMode = mapRenderer.rotationMode === 'north' ? 'heading' : 'north';
  const isHeading = mapRenderer.rotationMode === 'heading';
  mapOrientBtn.textContent = isHeading ? '⇧ Head' : 'N↑';
  mapOrientBtn.classList.toggle('active', isHeading);
  showToast(isHeading ? 'Map rotated to phone heading' : 'Map locked North-up');
});

mapRecenterBtn.addEventListener('click', () => {
  if (!hasLocation()) return;
  mapRenderer.centerOn(state.lat, state.lon, state.maxDistM);
  mapRecenterBtn.classList.add('hidden');
  requestMapReliefRefresh(false);
});

// Allow pasting "15.0069900, 74.0286060" directly into the Latitude box (auto-splits lat & lon!)
latInput.addEventListener('input', () => {
  const val = latInput.value.trim();
  if (val.includes(',')) {
    const parts = val.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2 && !Number.isNaN(parseFloat(parts[0])) && !Number.isNaN(parseFloat(parts[1]))) {
      latInput.value = parts[0];
      lonInput.value = parts[1];
    }
  }
});

coordGoBtn.addEventListener('click', () => {
  // Also handle combined "lat, lon" left in latInput
  let laStr = latInput.value.trim();
  let loStr = lonInput.value.trim();
  if (laStr.includes(',') && !loStr) {
    const parts = laStr.split(',').map((s) => s.trim());
    laStr = parts[0] || '';
    loStr = parts[1] || '';
    latInput.value = laStr;
    lonInput.value = loStr;
  }
  const la = parseFloat(laStr);
  const lo = parseFloat(loStr);
  if (Number.isNaN(la) || Number.isNaN(lo) || la < -85 || la > 85 || lo < -180 || lo > 180) {
    showToast('Enter valid decimal lat / lon');
    return;
  }
  stopGpsWatch();
  lastAutoPromptTileId = null; // allow fresh download prompt if this manual area isn't cached yet
  logInfo('UI', `Manual point set: ${la.toFixed(5)}, ${lo.toFixed(5)}`);
  closeSheet();
  setLocation(la, lo, 'Manual Point', 'custom', null);
});

fovSlider.addEventListener('input', () => {
  state.fovDeg = Number(fovSlider.value);
  fovVal.textContent = `${state.fovDeg}°`;
  saveSettings();
});

calSlider.addEventListener('input', () => {
  const v = Number(calSlider.value);
  compass.setCalibrationOffset(v);
  calVal.textContent = `${v >= 0 ? '+' : ''}${v}°`;
  saveSettings();
});

eyeSlider.addEventListener('input', () => {
  state.eyeHeightM = Number(eyeSlider.value);
  eyeVal.textContent = `+${state.eyeHeightM}m`;
  saveSettings();
});
eyeSlider.addEventListener('change', () => recomputeHorizon());
resetSettingsBtn.addEventListener('click', resetAllSettings);

// Copy diagnostic logs to clipboard (with manual-copy modal fallback if browser blocks clipboard)
async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '0';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    ta.remove();
  }
  return ok;
}

function closeLogsModal() {
  logsModal.classList.add('hidden');
}

async function handleCopyLogs(triggerBtn = null) {
  const prevLabel = triggerBtn ? triggerBtn.textContent : '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = 'Copying…';
  }
  try {
    const report = await buildDiagnosticReport({
      state,
      compass,
      datastore,
      netInfo: getNetworkInfo(),
      pinnedCount: pinnedMap.size,
      rangeCounts: getRangeCounts(),
    });
    const copied = await copyTextToClipboard(report);
    if (copied) {
      showToast(`Copied diagnostic logs (${getLogCount()} events) — paste to share`);
    } else {
      logsTextarea.value = report;
      logsModal.classList.remove('hidden');
      setTimeout(() => {
        logsTextarea.focus();
        logsTextarea.select();
      }, 40);
    }
  } catch (err) {
    logError('UI', 'Copy logs failed', err, false);
    showToast('Could not build logs: ' + err.message);
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = prevLabel || 'Copy Logs';
    }
  }
}

copyLogsBtn.addEventListener('click', () => handleCopyLogs(copyLogsBtn));
errorCopyLogsBtn.addEventListener('click', () => handleCopyLogs(errorCopyLogsBtn));
errorRetryBtn.addEventListener('click', () => {
  hideErrorBanner();
  retryStartupOrHorizon();
});

logsCopyRetryBtn.addEventListener('click', async () => {
  const ok = await copyTextToClipboard(logsTextarea.value);
  if (ok) {
    closeLogsModal();
    showToast('Copied diagnostic logs to clipboard');
  } else {
    logsTextarea.focus();
    logsTextarea.select();
    showToast('Long-press the highlighted text to copy');
  }
});
logsCloseBtn.addEventListener('click', closeLogsModal);
logsModal.addEventListener('click', (e) => {
  if (e.target === logsModal) closeLogsModal();
});

// Chrome / Android native "Install app" prompt
let deferredInstallPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  installAppBtn.classList.remove('hidden');
});
window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  installAppBtn.classList.add('hidden');
  showToast('PeakMatcher installed for offline use');
});
installAppBtn.addEventListener('click', async () => {
  if (!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  try { await deferredInstallPrompt.userChoice; } catch { /* ignore */ }
  deferredInstallPrompt = null;
  installAppBtn.classList.add('hidden');
});

// Live offline celestial positions (Sun & Moon)
let lastCelestialUpdate = 0;
let cachedCelestial = null;
function getLiveCelestial() {
  if (!hasLocation()) return null;
  const now = Date.now();
  if (
    !cachedCelestial ||
    now - lastCelestialUpdate > 15000 ||
    cachedCelestial._lat !== state.lat ||
    cachedCelestial._lon !== state.lon
  ) {
    cachedCelestial = getCelestialPositions(new Date(now), state.lat, state.lon);
    cachedCelestial._lat = state.lat;
    cachedCelestial._lon = state.lon;
    lastCelestialUpdate = now;
  }
  return cachedCelestial;
}

function renderLoop() {
  updateHudReadouts();
  if (state.viewMode === 'map') {
    mapRecenterBtn.classList.toggle('hidden', mapRenderer.isFollowingUser || !hasLocation());
    mapRenderer.render({
      obsLat: state.lat,
      obsLon: state.lon,
      gpsAccuracyM: state.gpsAccuracyM,
      headingDeg: state.headingDeg,
      fovDeg: state.fovDeg,
      minDistM: state.minDistM,
      maxDistM: state.maxDistM,
      distUnit: state.distUnit,
      showHidden: state.showHidden,
      pinnedMap,
      celestial: getLiveCelestial(),
    });
  } else {
    renderer.render({
      headingDeg: state.headingDeg,
      pitchDeg: state.pitchDeg,
      fovDeg: state.fovDeg,
      reliefMode: state.reliefMode,
      minDistM: state.minDistM,
      maxDistM: state.maxDistM,
      distUnit: state.distUnit,
      showHidden: state.showHidden,
      pinnedMap,
      celestial: getLiveCelestial(),
    });
  }
  requestAnimationFrame(renderLoop);
}

window.addEventListener('resize', () => {
  renderer.resize();
  mapRenderer.resize();
  if (state.viewMode === 'map') scheduleMapReliefRefresh(120);
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker
    .register('./sw.js')
    .then((reg) => logInfo('SW', `Registered (scope=${reg.scope})`))
    .catch((err) => {
      console.warn('SW registration skipped:', err);
    });
}

async function initDatastoreAndRun() {
  startupFailed = false;
  updateEmptyState();
  try {
    await datastore.init();
    datastoreReady = true;
    const sum = await datastore.getCacheSummary();
    hasAnyCachedData = sum.hasAnyData;
    logInfo('INIT', `Datastore ready: tiles=${sum.cachedTiles}, packs=${sum.installedLeafCount}, outdated=${sum.outdatedLeafCount}, persisted=${sum.persisted}`);

    if (!sum.hasAnyData) {
      // Fresh startup with no offline terrain yet: wait briefly for GPS lock, then suggest packs for a 50-mile travel radius
      awaitingStartupSuggestion = true;
      showToast('Finding your location to suggest nearby offline maps…', true);
      if (hasLocation() && state.locationSource === 'gps') {
        // Already have a GPS fix — suggest immediately
        await maybeShowStartupSuggestion();
      } else {
        startupSuggestionTimer = setTimeout(() => {
          if (awaitingStartupSuggestion) maybeShowStartupSuggestion();
        }, 5500);
      }
    } else {
      if (hasLocation()) {
        await syncWorkerPeaksForCurrentLocation(true);
        await recomputeHorizon();
      }
      if (sum.outdatedLeafCount > 0) {
        showToast(
          `${sum.outdatedLeafCount} offline map update${sum.outdatedLeafCount === 1 ? '' : 's'} available — open Location → Manage Offline Maps`
        );
      }
    }

    await refreshDatastoreUi();
    updateEmptyState();
  } catch (err) {
    startupFailed = true;
    logError('INIT', 'Startup failed', err);
    console.error(err);
    showToast('Startup error: ' + err.message, true);
    updateEmptyState();
  }
}

function retryStartupOrHorizon() {
  if (!datastoreReady) {
    initDatastoreAndRun();
  } else if (hasLocation()) {
    recomputeHorizon();
  } else {
    requestGpsLocation(false);
  }
}

async function init() {
  logInfo('INIT', `PeakMatcher ${APP_VERSION} starting (savedGps=${Boolean(savedGps)}, net=${getNetworkInfo().label})`);
  if (typeof DecompressionStream !== 'function') {
    logError('INIT', 'Browser lacks gzip DecompressionStream — update iOS/Safari (16.4+) or Chrome, or open outside in-app browser');
  }
  compass.setCalibrationOffset(initialSettings.calibrationOffsetDeg);
  syncSettingsControls();
  latInput.value = hasLocation() ? state.lat.toFixed(5) : '';
  lonInput.value = hasLocation() ? state.lon.toFixed(5) : '';
  updateLocationHud();
  requestAnimationFrame(renderLoop);

  // Auto-show the quick About intro once on a visitor's first visit
  if (!hasSeenAbout()) {
    openAboutModal();
  }

  // Default ON at startup: start Compass & GPS location immediately
  startCompass(true);
  requestGpsLocation(true);

  await initDatastoreAndRun();
}

init();
