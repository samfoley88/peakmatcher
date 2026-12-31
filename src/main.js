import { OfflineDatastore } from './datastore.js';
import { CompassController } from './compass.js';
import { PanoramaRenderer, formatCardinal, formatDistance, CATEGORY_NAMES } from './renderer.js';
import { DEVON_PRESETS } from './presets.js';

const DIST_CYCLE_KM = [null, 5, 10, 20, 40, 95]; // null = Auto from observer height

const state = {
  lat: DEVON_PRESETS[0].lat,
  lon: DEVON_PRESETS[0].lon,
  locationName: DEVON_PRESETS[0].name,
  locationSource: 'preset',
  eyeHeightM: 2,
  headingDeg: DEVON_PRESETS[0].initialBearing,
  pitchDeg: 0,
  fovDeg: 62,
  reliefMode: 'relative', // 'relative' (auto >=25% canvas height) | 'true' (1:1 optical)
  autoRange: true,
  maxDistM: 22000,
  compassActive: false,
  theme: 'light',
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
const selectedMapsLink = document.getElementById('selected-maps-link');
const selectedCoords = document.getElementById('selected-coords');
const selectedWikiLink = document.getElementById('selected-wiki-link');
const selectedClose = document.getElementById('selected-close');

// Sheet controls
const sheetBackdrop = document.getElementById('sheet-backdrop');
const sheetClose = document.getElementById('sheet-close');
const presetGrid = document.getElementById('preset-grid');
const sheetGpsBtn = document.getElementById('sheet-gps-btn');
const sheetMapsLink = document.getElementById('sheet-maps-link');
const latInput = document.getElementById('lat-input');
const lonInput = document.getElementById('lon-input');
const coordGoBtn = document.getElementById('coord-go-btn');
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
    if (arr[i].distM <= state.maxDistM) n++;
  }
  return n;
}

function updateDistanceUi() {
  const km = Math.round(state.maxDistM / 1000);
  distBtn.textContent = state.autoRange ? `Auto ${km}km` : `${km}km`;
  distBtn.classList.toggle('active', !state.autoRange);
  distSlider.value = km;
  distVal.textContent = state.autoRange ? `Auto (${km}km)` : `${km}km`;
  distAutoBtn.classList.toggle('active', state.autoRange);

  if (state.lastCompute) {
    const autoKm = (state.lastCompute.autoMaxDistM / 1000).toFixed(1);
    distHint.textContent = `Clear-air horizon from ${state.lastCompute.obsEle}m ASL ≈ ${autoKm} km`;
  }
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

function selectPeak(peak) {
  state.selectedPeak = peak;
  renderer.setSelectedPeak(peak ? peak.name : null);
  if (!peak) {
    selectedCard.classList.add('hidden');
    return;
  }

  const m = peak.meta || {};
  const distStr = formatDistance(peak.distM);
  const brg = Math.round(peak.azDeg) % 360;
  const typeLabel = m.s || CATEGORY_NAMES[peak.cat ?? 0] || 'peak';
  const obsEle = state.lastCompute?.obsEle;
  const relDiff = typeof obsEle === 'number' ? Math.round(peak.ele - obsEle) : null;
  const relStr =
    relDiff !== null && (peak.cat ?? 0) <= 3
      ? ` (${relDiff >= 0 ? '+' : '−'}${Math.abs(relDiff)}m)`
      : '';
  const elePart = (peak.cat ?? 0) <= 3 && peak.ele > 4 ? `${peak.ele}m${relStr} · ` : '';

  selectedName.textContent = peak.name;
  selectedMeta.textContent = `${typeLabel} · ${elePart}${distStr} · ${String(brg).padStart(3, '0')}° ${formatCardinal(brg)}${peak.onSkyline ? ' · skyline' : ''}`;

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

  // GPS Coordinates -> native Android geo: app chooser / Maps link
  if (typeof peak.lat === 'number' && typeof peak.lon === 'number') {
    applyMapsLink(selectedMapsLink, peak.lat, peak.lon, peak.name);
    selectedCoords.textContent = `${peak.lat.toFixed(4)}, ${peak.lon.toFixed(4)}`;
    selectedMapsLink.classList.remove('hidden');
  } else {
    selectedMapsLink.classList.add('hidden');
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
      const km = Math.round(state.maxDistM / 1000);
      showToast(`${visibleInRange} landmarks within ${km} km (${result.elapsedMs}ms)`);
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

function requestGpsLocation() {
  if (!navigator.geolocation) {
    showToast('Geolocation not supported by this browser');
    return;
  }
  showToast('Requesting GPS location…', true);
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude, longitude, accuracy } = pos.coords;
      setLocation(latitude, longitude, `My GPS (±${Math.round(accuracy)}m)`, 'gps');
      closeSheet();
    },
    (err) => {
      const msg =
        err.code === 1
          ? 'Location permission denied (using Devon preset)'
          : 'GPS unavailable (check HTTPS / location services)';
      showToast(msg);
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 }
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

// Distance cycle button: Auto -> 5 -> 10 -> 20 -> 40 -> 95 -> Auto
distBtn.addEventListener('click', () => {
  const curKm = state.autoRange ? null : Math.round(state.maxDistM / 1000);
  let idx = DIST_CYCLE_KM.indexOf(curKm);
  idx = (idx + 1) % DIST_CYCLE_KM.length;
  const next = DIST_CYCLE_KM[idx];
  if (next === null) {
    state.autoRange = true;
    if (state.lastCompute) state.maxDistM = state.lastCompute.autoMaxDistM;
    showToast(`Auto range from ${state.lastCompute?.obsEle ?? 0}m height (${Math.round(state.maxDistM / 1000)} km)`);
  } else {
    state.autoRange = false;
    state.maxDistM = next * 1000;
    showToast(`Max distance: ${next} km`);
  }
  updateDistanceUi();
  updateLocationHud();
});

distSlider.addEventListener('input', () => {
  state.autoRange = false;
  state.maxDistM = Number(distSlider.value) * 1000;
  updateDistanceUi();
  updateLocationHud();
});

distAutoBtn.addEventListener('click', () => {
  state.autoRange = true;
  if (state.lastCompute) state.maxDistM = state.lastCompute.autoMaxDistM;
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

function openSheet() {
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
  showToast(state.reliefMode === 'relative' ? 'Relative horizon scale (≥25% height)' : 'True 1:1 optical scale');
});

themeBtn.addEventListener('click', () => {
  state.theme = state.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = state.theme;
  renderer.setTheme(state.theme);
  themeBtn.textContent = state.theme === 'dark' ? '☀' : '◐';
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
});

calSlider.addEventListener('input', () => {
  const v = Number(calSlider.value);
  compass.setCalibrationOffset(v);
  calVal.textContent = `${v >= 0 ? '+' : ''}${v}°`;
});

eyeSlider.addEventListener('input', () => {
  state.eyeHeightM = Number(eyeSlider.value);
  eyeVal.textContent = `+${state.eyeHeightM}m`;
});
eyeSlider.addEventListener('change', () => recomputeHorizon());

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
    datastoreInfo.innerHTML =
      `<strong>${m?.region || 'Offline Pack'}</strong> — ${status}<br>` +
      `${sum.cachedTiles}/${sum.totalTiles} DEM tiles (30m Copernicus) · ${m?.peaks?.count ?? 0} features (OSM + GeoNames) · ` +
      `${cachedMb} / ${totalMb} MB in IndexedDB`;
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

function renderLoop() {
  updateHudReadouts();
  renderer.render({
    headingDeg: state.headingDeg,
    pitchDeg: state.pitchDeg,
    fovDeg: state.fovDeg,
    reliefMode: state.reliefMode,
    maxDistM: state.maxDistM,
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
  latInput.value = state.lat.toFixed(5);
  lonInput.value = state.lon.toFixed(5);
  updateDistanceUi();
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
