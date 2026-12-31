import { OfflineDatastore } from './datastore.js';
import { CompassController } from './compass.js';
import { PanoramaRenderer, formatCardinal, formatDistance, CATEGORY_NAMES, featurePinId } from './renderer.js';
import { getCelestialPositions } from './celestial.js';
import { DEVON_PRESETS } from './presets.js';

const M_PER_MILE = 1609.344;
const DIST_CYCLE_KM = [null, 5, 10, 20, 40, 95]; // null = Auto from observer height
const DIST_CYCLE_MI = [null, 3, 6, 12, 25, 59];
// Configurable Min Distance slider stops (meters): allows showing items right next to you (0m = ~25m+) or filtering foreground out
const MIN_DIST_STEPS_M = [0, 50, 100, 250, 500, 1000, 2000, 5000, 10000];

const SETTINGS_KEY = 'peakmatcher-settings-v2';
const LEGACY_SETTINGS_KEY = 'peakmatcher-settings-v1';
const PINS_KEY = 'peakmatcher-pins-v1';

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
const DEFAULT_SETTINGS = {
  distUnit: 'km',
  showHidden: false,
  autoRange: true,
  minDistM: 0,
  maxDistM: 22000,
  fovDeg: 48, // Portrait smartphone camera horizontal FOV (~45–50°)
  calibrationOffsetDeg: 0,
  eyeHeightM: 2,
  reliefMode: 'relative', // 'relative' (auto >=25% canvas height) | 'true' (1:1 optical)
  theme: 'light',
};

function loadSettings() {
  try {
    let raw = localStorage.getItem(SETTINGS_KEY);
    let migratedFromV1 = false;
    if (!raw) {
      raw = localStorage.getItem(LEGACY_SETTINGS_KEY);
      migratedFromV1 = Boolean(raw);
    }
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    // When migrating from v1, adopt new 48° camera default if user hadn't customized away from old 62° default
    const rawFov = typeof parsed.fovDeg === 'number' ? parsed.fovDeg : DEFAULT_SETTINGS.fovDeg;
    const fovDeg = migratedFromV1 && rawFov === 62
      ? DEFAULT_SETTINGS.fovDeg
      : Math.max(28, Math.min(110, rawFov));

    return {
      distUnit: parsed.distUnit === 'mi' ? 'mi' : 'km',
      showHidden: Boolean(parsed.showHidden),
      autoRange: typeof parsed.autoRange === 'boolean' ? parsed.autoRange : true,
      minDistM: typeof parsed.minDistM === 'number' ? Math.max(0, Math.min(10000, parsed.minDistM)) : 0,
      maxDistM: typeof parsed.maxDistM === 'number' ? Math.max(1000, Math.min(95000, parsed.maxDistM)) : 22000,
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
  } catch {
    // Ignore storage errors (private mode, etc.)
  }
}

const initialSettings = loadSettings();

const state = {
  lat: DEVON_PRESETS[0].lat,
  lon: DEVON_PRESETS[0].lon,
  locationName: DEVON_PRESETS[0].name,
  locationSource: 'preset',
  eyeHeightM: initialSettings.eyeHeightM,
  headingDeg: DEVON_PRESETS[0].initialBearing,
  pitchDeg: 0,
  fovDeg: initialSettings.fovDeg,
  reliefMode: initialSettings.reliefMode,
  distUnit: initialSettings.distUnit,
  showHidden: initialSettings.showHidden,
  autoRange: initialSettings.autoRange,
  minDistM: initialSettings.minDistM,
  maxDistM: initialSettings.maxDistM,
  compassActive: false,
  theme: initialSettings.theme,
  selectedPeak: null,
  lastCompute: null,
};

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
const locSummary = document.getElementById('location-summary');
const locTitle = document.getElementById('loc-title');
const locSub = document.getElementById('loc-sub');
const statusToast = document.getElementById('status-toast');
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

// Search & Favourites sheet controls
const searchBackdrop = document.getElementById('search-backdrop');
const searchClose = document.getElementById('search-close');
const searchInput = document.getElementById('search-input');
const searchClear = document.getElementById('search-clear');
const searchStatus = document.getElementById('search-status');
const searchList = document.getElementById('search-list');

// Sheet controls
const sheetBackdrop = document.getElementById('sheet-backdrop');
const sheetClose = document.getElementById('sheet-close');
const presetGrid = document.getElementById('preset-grid');
const sheetGpsBtn = document.getElementById('sheet-gps-btn');
const sheetCoordsBtn = document.getElementById('sheet-coords-btn');
const sheetCoordsMenu = document.getElementById('sheet-coords-menu');
const sheetMapsLink = document.getElementById('sheet-maps-link');
const sheetCopyBtn = document.getElementById('sheet-copy-btn');
const unitKmBtn = document.getElementById('unit-km-btn');
const unitMiBtn = document.getElementById('unit-mi-btn');
const losVisibleBtn = document.getElementById('los-visible-btn');
const losHiddenBtn = document.getElementById('los-hidden-btn');
const latInput = document.getElementById('lat-input');
const lonInput = document.getElementById('lon-input');
const coordGoBtn = document.getElementById('coord-go-btn');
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
const installAppBtn = document.getElementById('install-app-btn');
const datastoreInfo = document.getElementById('datastore-info');
const datastoreProgress = document.getElementById('datastore-progress');
const syncBtn = document.getElementById('sync-btn');

const datastore = new OfflineDatastore();
const renderer = new PanoramaRenderer(canvas);
const worker = new Worker('./src/horizon-worker.js');

let workerReqId = 0;
const workerPending = new Map();
worker.onmessage = (e) => {
  const { id, ok, error, ...rest } = e.data;
  const entry = workerPending.get(id);
  if (!entry) return;
  workerPending.delete(id);
  if (ok) entry.resolve(rest);
  else entry.reject(new Error(error || 'Worker error'));
};

function callWorker(msg, transfers = []) {
  const id = ++workerReqId;
  return new Promise((resolve, reject) => {
    workerPending.set(id, { resolve, reject });
    worker.postMessage({ ...msg, id }, transfers);
  });
}

let toastTimer = null;
function showToast(text, persist = false) {
  statusToast.textContent = text;
  statusToast.classList.remove('hidden');
  clearTimeout(toastTimer);
  if (!persist) {
    toastTimer = setTimeout(() => statusToast.classList.add('hidden'), 2600);
  }
}

const compass = new CompassController({
  onUpdate: ({ headingDeg }) => {
    if (!state.compassActive) return;
    state.headingDeg = headingDeg;
    state.pitchDeg = 0;
  },
  onStatus: (text) => {
    if (text && text !== 'Manual pan') showToast(text);
  },
});

function updateHudReadouts() {
  const deg = Math.round(((state.headingDeg % 360) + 360) % 360) % 360;
  bearingText.textContent = `${String(deg).padStart(3, '0')}° ${formatCardinal(deg)}`;
}

function getVisibleCountInRange() {
  if (!state.lastCompute?.peaks) return 0;
  let n = 0;
  const arr = state.lastCompute.peaks;
  for (let i = 0; i < arr.length; i++) {
    const p = arr[i];
    if (p.occluded && !state.showHidden) continue;
    if (p.distM >= state.minDistM && p.distM <= state.maxDistM) n++;
  }
  return n;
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
  const maxUnitVal = isMi ? 59 : 95;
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
    const autoVal = (state.lastCompute.autoMaxDistM / unitFactor).toFixed(1);
    distHint.textContent = `Clear-air horizon from ${state.lastCompute.obsEle}m ASL ≈ ${autoVal} ${suffix}`;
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
    // Fallback for older mobile WebViews / non-clipboard contexts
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
  if (!state.showHidden && state.selectedPeak?.occluded) {
    selectPeak(null);
  }
  updateLocationHud();
  showToast(state.showHidden ? 'Showing hidden items (italic / ◇ behind ridges)' : 'Line-of-sight only (visible items)');
}

function syncSettingsControls() {
  document.documentElement.dataset.theme = state.theme;
  renderer.setTheme(state.theme);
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
    localStorage.removeItem(LEGACY_SETTINGS_KEY);
  } catch { /* ignore */ }
  syncSettingsControls();
  updateLocationHud();
  if (state.selectedPeak) {
    if (state.selectedPeak.occluded && !state.showHidden) selectPeak(null);
    else selectPeak(state.selectedPeak);
  }
  if (eyeChanged) recomputeHorizon();
  showToast('Settings reset to defaults');
}

// Build native map link: Android uses geo: URI to open the system app chooser (Google Maps, OsmAnd, Organic Maps, etc.)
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

function updateLocationHud() {
  locTitle.textContent = state.locationName;
  const elevPart = state.lastCompute ? `${state.lastCompute.obsEle}m` : '…';
  const countInRange = getVisibleCountInRange();
  const peakPart = state.lastCompute ? `${countInRange} features` : 'computing…';
  const nearPart = state.lastCompute?.nearestPeak ? ` · near ${state.lastCompute.nearestPeak.name}` : '';
  locSub.textContent = `${state.lat.toFixed(4)}, ${state.lon.toFixed(4)} · ${elevPart} · ${peakPart}${nearPart}`;
  applyMapsLink(sheetMapsLink, state.lat, state.lon, state.locationName);
}

function updateSelectedPinControls(peak) {
  if (!peak) return;
  const id = featurePinId(peak);
  const pin = pinnedMap.get(id);
  if (pin) {
    selectedPinBtn.textContent = '★ Pinned';
    selectedPinBtn.classList.add('pinned');
    selectedPinLabelBtn.textContent = pin.alwaysShowName ? 'Name: Always' : 'Name: Dot only';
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
  showToast(pin.alwaysShowName ? `${pin.name}: always showing name` : `${pin.name}: highlighted dot only`);
}

function selectPeak(peak) {
  state.selectedPeak = peak;
  renderer.setSelectedPeak(peak || null);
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
  const elePart = (peak.cat ?? 0) <= 3 && peak.ele > 4 ? `${peak.ele}m${relStr} · ` : '';

  const losTag = peak.occluded ? ' · behind ridge' : peak.onSkyline ? ' · skyline' : '';
  selectedName.textContent = peak.name;
  selectedMeta.textContent = `${typeLabel} · ${elePart}${distStr} · ${String(brg).padStart(3, '0')}° ${formatCardinal(brg)}${losTag}`;

  // Extra structured facts (built year, structure height, population, operator, alt name, viewpoint)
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

  // Offline 1-sentence Wikipedia/Wikidata summary
  if (m.d) {
    selectedDesc.textContent = m.d;
    selectedDesc.classList.remove('hidden');
  } else {
    selectedDesc.textContent = '';
    selectedDesc.classList.add('hidden');
  }

  // Collapse coords action menu when selecting a new feature; click coords pill to pick Maps vs Copy
  selectedCoordsMenu.classList.add('hidden');
  if (typeof peak.lat === 'number' && typeof peak.lon === 'number') {
    applyMapsLink(selectedMapsLink, peak.lat, peak.lon, peak.name);
    selectedCoords.textContent = `${peak.lat.toFixed(4)}, ${peak.lon.toFixed(4)}`;
    selectedCoordsBtn.classList.remove('hidden');
  } else {
    selectedCoordsBtn.classList.add('hidden');
  }

  // Online Wikipedia article link if available
  if (m.w) {
    selectedWikiLink.href = `https://en.wikipedia.org/wiki/${encodeURIComponent(m.w.replace(/ /g, '_'))}`;
    selectedWikiLink.classList.remove('hidden');
  } else {
    selectedWikiLink.classList.add('hidden');
  }

  selectedCard.classList.remove('hidden');
}

let computeNonce = 0;
async function recomputeHorizon() {
  const myNonce = ++computeNonce;
  compass.setLocation(state.lat, state.lon);
  updateLocationHud();
  showToast('Computing 360° horizon…', true);

  try {
    const tiles = datastore.getRelevantTileInfos(state.lat, state.lon, 95);
    if (tiles.length === 0) {
      showToast('Outside downloaded terrain region (currently Devon / SW UK)');
    } else {
      const { missing } = await callWorker({
        type: 'hasTiles',
        tileIds: tiles.map((t) => t.id),
      });
      for (const tileId of missing) {
        const info = tiles.find((t) => t.id === tileId);
        if (!info) continue;
        showToast(`Loading DEM ${tileId}…`, true);
        const gzBuf = await datastore.getDemTileGzBuffer(info);
        const copy = gzBuf.slice(0);
        await callWorker({ type: 'loadTile', tileId, gzBuffer: copy }, [copy]);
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
    updateDistanceUi();
    updateLocationHud();

    if (!result.inCoverage) {
      showToast('Outside local Devon DEM tiles — pick a Devon viewpoint to preview');
    } else {
      const visibleInRange = getVisibleCountInRange();
      const rangeStr = formatDistance(state.maxDistM, state.distUnit);
      showToast(`${visibleInRange} landmarks within ${rangeStr} (${result.elapsedMs}ms)`);
    }
  } catch (err) {
    console.error(err);
    showToast('Horizon error: ' + err.message);
  }
}

function setLocation(lat, lon, name, source, optionalBearing = null) {
  state.lat = lat;
  state.lon = lon;
  state.locationName = name;
  state.locationSource = source;
  if (optionalBearing !== null && !state.compassActive) {
    state.headingDeg = optionalBearing;
    state.pitchDeg = 0;
  }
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

function requestGpsLocation() {
  if (!navigator.geolocation) {
    showToast('Geolocation not supported by this browser');
    return;
  }
  stopGpsWatch();
  showToast('Acquiring GPS satellites… (up to 45s offline)', true);

  let gotFix = false;
  let bestAcc = Infinity;

  gpsWatchStopTimer = setTimeout(() => {
    if (!gotFix) {
      showToast('GPS timed out — check clear sky or warm GPS in Maps');
    }
    stopGpsWatch();
  }, 45000);

  gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude, longitude, accuracy } = pos.coords;
      const acc = Math.round(accuracy || 0);
      const movedM = gotFix
        ? Math.hypot(
            (latitude - state.lat) * 111320,
            (longitude - state.lon) * 111320 * Math.cos((latitude * Math.PI) / 180)
          )
        : Infinity;

      if (!gotFix || (acc > 0 && acc < bestAcc * 0.7) || movedM > 25) {
        gotFix = true;
        if (acc > 0) bestAcc = Math.min(bestAcc, acc);
        const isApprox = acc >= 300;
        const label = isApprox ? `Approx GPS (±${acc}m)` : `My GPS (±${acc}m)`;
        setLocation(latitude, longitude, label, 'gps');
        closeSheet();
        if (isApprox) {
          showToast(
            `Approximate GPS (±${acc}m) — enable "Use precise location" in Android Settings → Apps → Chrome → Permissions → Location`,
            true
          );
        }
      }

      // Stop watching once we have a tight satellite lock to conserve battery
      if (acc > 0 && acc <= 25) {
        stopGpsWatch();
      }
    },
    (err) => {
      if (err.code === 1) {
        stopGpsWatch();
        showToast('Location blocked — check Chrome Site Settings → Location');
      } else if (err.code === 2) {
        if (!gotFix) {
          showToast('Waiting for GPS signal (check Android Location is on)…', true);
        }
      } else if (err.code === 3) {
        if (!gotFix) {
          navigator.geolocation.getCurrentPosition(
            (pos) => {
              const { latitude, longitude, accuracy } = pos.coords;
              setLocation(latitude, longitude, `My GPS (±${Math.round(accuracy)}m)`, 'gps');
              closeSheet();
            },
            () => {
              showToast('GPS timed out — step into clear sky or warm GPS in Maps');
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

async function toggleCompass() {
  if (state.compassActive) {
    compass.stop();
    state.compassActive = false;
    compassBtn.classList.remove('active');
    compassDot.className = 'dot';
    return;
  }
  const ok = await compass.start();
  if (ok) {
    state.compassActive = true;
    state.pitchDeg = 0;
    compassBtn.classList.add('active');
    compassDot.className = 'dot live';
    showToast('Compass active — drag left/right to fine-tune');
  }
}

// Distance cycle button (unit-aware): Auto -> 5/10/20/40/95 km or 3/6/12/25/59 mi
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
    state.maxDistM = Math.min(95000, Math.round(next * factor));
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
    state.maxDistM = Math.min(95000, state.minDistM + 2000);
  }
  saveSettings();
  updateDistanceUi();
  updateLocationHud();
});

distSlider.addEventListener('input', () => {
  state.autoRange = false;
  const factor = state.distUnit === 'mi' ? M_PER_MILE : 1000;
  state.maxDistM = Math.max(state.minDistM + 500, Math.min(95000, Math.round(Number(distSlider.value) * factor)));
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
  copyCoordsToClipboard(state.lat, state.lon);
  sheetCoordsMenu.classList.add('hidden');
});

distAutoBtn.addEventListener('click', () => {
  state.autoRange = true;
  if (state.lastCompute) state.maxDistM = state.lastCompute.autoMaxDistM;
  saveSettings();
  updateDistanceUi();
  updateLocationHud();
});

// Touch & mouse gestures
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
      heading: state.headingDeg,
      pitch: state.pitchDeg,
      calOffset: compass.calibrationOffsetDeg,
    };
  } else if (activePointers.size === 2) {
    const pts = [...activePointers.values()];
    pinchStart = {
      dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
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
    if (curDist > 10) {
      const ratio = pinchStart.dist / curDist;
      state.fovDeg = Math.max(28, Math.min(110, pinchStart.fov * ratio));
      fovSlider.value = Math.round(state.fovDeg);
      fovVal.textContent = `${Math.round(state.fovDeg)}°`;
      movedDuringPointer = true;
    }
    return;
  }

  if (activePointers.size === 1 && dragStart) {
    const dx = e.clientX - dragStart.x;
    const dy = e.clientY - dragStart.y;
    // Allow 14px Android touch slop so tapping a peak label isn't swallowed as a drag
    if (!movedDuringPointer && Math.hypot(dx, dy) <= 14) return;
    movedDuringPointer = true;

    const degPerPx = state.fovDeg / Math.max(200, canvas.clientWidth);
    if (state.compassActive) {
      const newCal = dragStart.calOffset - dx * degPerPx;
      compass.setCalibrationOffset(newCal);
      calSlider.value = Math.round(compass.calibrationOffsetDeg);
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
      const hit = renderer.hitTest(e.clientX, e.clientY);
      selectPeak(hit);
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
    state.fovDeg = Math.max(28, Math.min(110, state.fovDeg + Math.sign(e.deltaY) * 4));
    fovSlider.value = Math.round(state.fovDeg);
    fovVal.textContent = `${Math.round(state.fovDeg)}°`;
  },
  { passive: false }
);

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
  if (!state.compassActive) {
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
      const live = peakById.get(pin.id);
      items.push({ pin, live });
    }
    items.sort((a, b) => (a.live?.distM ?? 1e9) - (b.live?.distM ?? 1e9));
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'search-empty';
      empty.textContent =
        'No favourites pinned yet. Type above to search nearby peaks, tors, headlands, islands, forts, or villages — or tap any dot on the horizon and tap ☆ Pin.';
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
    searchStatus.textContent =
      matches.length > 40
        ? `Showing 40 of ${matches.length} matches (within 95 km)`
        : `${matches.length} match${matches.length === 1 ? '' : 'es'} within 95 km`;
    items = shown.map((live) => ({ pin: pinnedMap.get(featurePinId(live)) || null, live }));
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'search-empty';
      empty.textContent = `No features matching "${searchInput.value.trim()}" within 95 km of this viewpoint.`;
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
      const elePart = (live.cat ?? 0) <= 3 && live.ele > 4 ? `${live.ele}m · ` : '';
      const tag = live.occluded ? ' · behind ridge' : live.distM > state.maxDistM ? ' · beyond range' : '';
      meta.textContent = `${typeLabel} · ${elePart}${distStr} · ${String(brg).padStart(3, '0')}° ${formatCardinal(brg)}${tag}`;
      mainBtn.addEventListener('click', () => jumpToFeature(live));
    } else {
      meta.textContent = `${target.lat?.toFixed(4)}, ${target.lon?.toFixed(4)} · >95 km from current spot`;
      mainBtn.addEventListener('click', () => showToast(`${target.name} is outside 95 km of current viewpoint`));
    }
    mainBtn.appendChild(meta);
    row.appendChild(mainBtn);

    if (isPinned) {
      const lblBtn = document.createElement('button');
      lblBtn.type = 'button';
      lblBtn.className = `row-chip${pin.alwaysShowName ? ' on' : ''}`;
      lblBtn.title = 'Toggle always showing name on horizon';
      lblBtn.textContent = pin.alwaysShowName ? 'Name On' : 'Dot Only';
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

function openSheet() {
  sheetCoordsMenu.classList.add('hidden');
  sheetBackdrop.classList.remove('hidden');
  updateDistanceUi();
  refreshDatastoreInfo();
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
gpsBtn.addEventListener('click', requestGpsLocation);
sheetGpsBtn.addEventListener('click', requestGpsLocation);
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
  themeBtn.textContent = state.theme === 'dark' ? '☀' : '◐';
  saveSettings();
});

coordGoBtn.addEventListener('click', () => {
  const la = parseFloat(latInput.value);
  const lo = parseFloat(lonInput.value);
  if (Number.isNaN(la) || Number.isNaN(lo) || la < -85 || la > 85 || lo < -180 || lo > 180) {
    showToast('Enter valid decimal lat / lon');
    return;
  }
  setLocation(la, lo, 'Custom Point', 'custom');
  closeSheet();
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

// Chrome / Android native "Install app" prompt support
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
  try {
    await deferredInstallPrompt.userChoice;
  } catch { /* ignore */ }
  deferredInstallPrompt = null;
  installAppBtn.classList.add('hidden');
});

for (const preset of DEVON_PRESETS) {
  const btn = document.createElement('button');
  btn.className = 'preset-btn';
  btn.innerHTML = `<strong>${preset.name}</strong><span>${preset.area}</span>`;
  btn.addEventListener('click', () => {
    setLocation(preset.lat, preset.lon, preset.name, 'preset', preset.initialBearing);
    closeSheet();
  });
  presetGrid.appendChild(btn);
}

async function refreshDatastoreInfo() {
  try {
    const sum = await datastore.getCacheSummary();
    const m = datastore.manifest;
    const cachedMb = (sum.cachedBytes / (1024 * 1024)).toFixed(1);
    const totalMb = (sum.totalBytes / (1024 * 1024)).toFixed(1);
    const status = sum.ready ? 'Ready for 100% offline use' : 'Partially cached';
    const persistTag = sum.persisted ? ' · Persistent storage granted' : '';
    datastoreInfo.innerHTML =
      `<strong>${m?.region || 'Offline Pack'}</strong> — ${status}<br>` +
      `${sum.cachedTiles}/${sum.totalTiles} DEM tiles (30m Copernicus) · ${m?.peaks?.count ?? 0} features (OSM + GeoNames) · ` +
      `${cachedMb} / ${totalMb} MB in IndexedDB${persistTag}`;
    datastoreProgress.style.width = `${Math.round((sum.cachedTiles / Math.max(1, sum.totalTiles)) * 100)}%`;
  } catch (err) {
    datastoreInfo.textContent = 'Offline datastore unavailable: ' + err.message;
  }
}

syncBtn.addEventListener('click', async () => {
  syncBtn.disabled = true;
  try {
    await datastore.syncAllOffline(({ label, pct }) => {
      datastoreProgress.style.width = `${pct}%`;
      showToast(`${label} (${pct}%)`, true);
    });
    const peaksGz = await datastore.getPeaksGzBuffer();
    if (peaksGz) {
      const copy = peaksGz.slice(0);
      await callWorker({ type: 'loadPeaks', gzBuffer: copy }, [copy]);
    }
    await refreshDatastoreInfo();
    await recomputeHorizon();
    showToast('Offline datastore verified');
  } catch (err) {
    showToast('Sync failed: ' + err.message);
  } finally {
    syncBtn.disabled = false;
  }
});

let lastCelestialUpdate = 0;
let cachedCelestial = null;

function getLiveCelestial() {
  const now = Date.now();
  // Recompute every 15 seconds (or immediately when location changes)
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
  requestAnimationFrame(renderLoop);
}

window.addEventListener('resize', () => renderer.resize());

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch((err) => {
    console.warn('SW registration skipped:', err);
  });
}

async function init() {
  compass.setCalibrationOffset(initialSettings.calibrationOffsetDeg);
  syncSettingsControls();
  latInput.value = state.lat.toFixed(5);
  lonInput.value = state.lon.toFixed(5);
  requestAnimationFrame(renderLoop);

  try {
    showToast('Initializing offline datastore…', true);
    await datastore.init();

    await datastore.syncAllOffline(({ label, pct }) => {
      datastoreProgress.style.width = `${pct}%`;
      showToast(`${label} (${pct}%)`, true);
    });

    const peaksGz = await datastore.getPeaksGzBuffer();
    if (peaksGz) {
      const copy = peaksGz.slice(0);
      await callWorker({ type: 'loadPeaks', gzBuffer: copy }, [copy]);
    }

    await refreshDatastoreInfo();
    await recomputeHorizon();

    if (navigator.permissions?.query) {
      try {
        const perm = await navigator.permissions.query({ name: 'geolocation' });
        if (perm.state === 'granted') {
          requestGpsLocation();
        }
      } catch {
        // Ignore
      }
    }
  } catch (err) {
    console.error(err);
    showToast('Startup error: ' + err.message, true);
  }
}

init();
