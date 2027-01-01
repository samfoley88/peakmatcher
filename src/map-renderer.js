// Minimalist high-DPI 2D Offline Top-Down Relief & Water Map Renderer
// - Renders worker-generated shaded-relief + sea + coastline + contour raster
// - Overlays offline global + local OSM lakes/reservoirs & named rivers
// - Draws live rotating compass FOV cone, range rings, GPS accuracy ring, Sun/Moon bearings,
//   visible vs hidden peaks, pinned ★ favourites, selected sightline ray, and scale bar.

import { formatDistance, formatCardinal, featurePinId } from './renderer.js';

const DEG = Math.PI / 180;
const M_PER_MILE = 1609.344;

const MAP_THEMES = {
  light: {
    bg: '#f0efe9',
    gridLine: 'rgba(42, 132, 184, 0.17)',
    waterFill: 'rgba(194, 228, 245, 0.92)',
    waterStroke: 'rgba(42, 132, 184, 0.85)',
    riverGlobal: 'rgba(42, 132, 184, 0.58)',
    riverLocal: 'rgba(30, 122, 178, 0.92)',
    riverLabel: '#1a6899',
    ringStroke: 'rgba(22, 29, 38, 0.11)',
    ringActive: 'rgba(201, 74, 43, 0.34)',
    ringText: '#626f7e',
    fovStart: 'rgba(201, 74, 43, 0.20)',
    fovEnd: 'rgba(201, 74, 43, 0.02)',
    fovEdge: 'rgba(201, 74, 43, 0.44)',
    userDot: '#1f6feb',
    userRing: 'rgba(31, 111, 235, 0.16)',
    userHalo: '#ffffff',
    dotPrimary: '#1a1f24',
    dotSecondary: '#4b5563',
    dotHidden: 'rgba(26, 31, 36, 0.34)',
    labelText: '#1a1f24',
    labelSub: '#5a6675',
    labelHalo: 'rgba(248, 247, 240, 0.88)',
    accent: '#c94a2b',
    accentSoft: 'rgba(201, 74, 43, 0.22)',
    pin: '#b56800',
    pinSoft: 'rgba(181, 104, 0, 0.22)',
    sun: '#d4820a',
    moon: '#516072',
    scaleBg: 'rgba(248, 247, 240, 0.88)',
    scaleInk: '#1a1f24',
  },
  dark: {
    bg: '#0e1319',
    gridLine: 'rgba(84, 160, 212, 0.14)',
    waterFill: 'rgba(19, 41, 61, 0.92)',
    waterStroke: 'rgba(76, 148, 196, 0.78)',
    riverGlobal: 'rgba(76, 148, 196, 0.54)',
    riverLocal: 'rgba(92, 168, 218, 0.88)',
    riverLabel: '#78bde8',
    ringStroke: 'rgba(238, 241, 245, 0.11)',
    ringActive: 'rgba(239, 111, 78, 0.38)',
    ringText: '#8c99a8',
    fovStart: 'rgba(239, 111, 78, 0.24)',
    fovEnd: 'rgba(239, 111, 78, 0.03)',
    fovEdge: 'rgba(239, 111, 78, 0.48)',
    userDot: '#58a6ff',
    userRing: 'rgba(88, 166, 255, 0.20)',
    userHalo: '#11161d',
    dotPrimary: '#eef1f5',
    dotSecondary: '#a0b0c4',
    dotHidden: 'rgba(238, 241, 245, 0.32)',
    labelText: '#eef1f5',
    labelSub: '#95a3b4',
    labelHalo: 'rgba(18, 23, 30, 0.88)',
    accent: '#ef6f4e',
    accentSoft: 'rgba(239, 111, 78, 0.26)',
    pin: '#f2b63d',
    pinSoft: 'rgba(242, 182, 61, 0.25)',
    sun: '#f5b942',
    moon: '#c8d4e3',
    scaleBg: 'rgba(18, 23, 30, 0.85)',
    scaleInk: '#eef1f5',
  },
};

function niceStepMeters(targetM, unit) {
  if (unit === 'mi') {
    const targetMi = targetM / M_PER_MILE;
    const stepsMi = [0.25, 0.5, 1, 2, 5, 10, 20, 50, 100, 150];
    let best = stepsMi[stepsMi.length - 1];
    for (const s of stepsMi) {
      if (s >= targetMi * 0.72) {
        best = s;
        break;
      }
    }
    return best * M_PER_MILE;
  }
  const stepsKm = [0.5, 1, 2, 5, 10, 20, 50, 100, 200];
  let best = stepsKm[stepsKm.length - 1];
  for (const s of stepsKm) {
    if (s * 1000 >= targetM * 0.72) {
      best = s;
      break;
    }
  }
  return best * 1000;
}

export class TopDownMapRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.themeName = 'light';
    this.width = 1;
    this.height = 1;
    this.dpr = 1;

    // Camera state
    this.viewLat = null;
    this.viewLon = null;
    this.metersPerPx = 90;
    this.isFollowingUser = true;
    this.rotationMode = 'north'; // 'north' | 'heading'

    // Cached worker DEM relief bitmap
    this.reliefCanvas = null;
    this.reliefMeta = null;

    // Offline vector water layers
    this.waterData = { global: null, local: [] };

    // Shared peaks & selection
    this.horizonData = null;
    this.selectedPeakKey = null;
    this.renderedTargets = [];

    this.resize();
  }

  resize() {
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.width = this.canvas.clientWidth || window.innerWidth;
    this.height = this.canvas.clientHeight || window.innerHeight;
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
  }

  setTheme(name) {
    this.themeName = name === 'dark' ? 'dark' : 'light';
  }

  setHorizonData(data) {
    this.horizonData = data;
  }

  setWaterData(water) {
    this.waterData = water || { global: null, local: [] };
  }

  setSelectedPeak(peak) {
    this.selectedPeakKey = peak ? `${peak.name}|${Math.round(peak.azDeg * 10)}|${peak.distM}` : null;
  }

  static peakKey(p) {
    return p ? `${p.name}|${Math.round(p.azDeg * 10)}|${p.distM}` : null;
  }

  setReliefMap(mapObj) {
    if (!mapObj || !mapObj.rgbaBuffer) return;
    const S = mapObj.sizePx;
    if (!this.reliefCanvas) {
      this.reliefCanvas = document.createElement('canvas');
    }
    this.reliefCanvas.width = S;
    this.reliefCanvas.height = S;
    const rctx = this.reliefCanvas.getContext('2d');
    const img = new ImageData(new Uint8ClampedArray(mapObj.rgbaBuffer), S, S);
    rctx.putImageData(img, 0, 0);
    this.reliefMeta = {
      centerLat: mapObj.centerLat,
      centerLon: mapObj.centerLon,
      radiusM: mapObj.radiusM,
      contourStep: mapObj.contourStep,
      theme: mapObj.theme,
      sizePx: S,
    };
  }

  clearReliefMap() {
    this.reliefMeta = null;
  }

  centerOn(lat, lon, fitRadiusM = null) {
    if (typeof lat !== 'number' || typeof lon !== 'number') return;
    this.viewLat = lat;
    this.viewLon = lon;
    this.isFollowingUser = true;
    if (typeof fitRadiusM === 'number' && fitRadiusM > 0) {
      const minDim = Math.max(240, Math.min(this.width, this.height));
      // Show ~fitRadiusM cleanly inside the viewport
      const targetMpp = (fitRadiusM * 1.15) / (minDim * 0.44);
      this.metersPerPx = Math.max(5, Math.min(1200, targetMpp));
    }
  }

  focusOnPair(obsLat, obsLon, targetLat, targetLon) {
    if (typeof obsLat !== 'number' || typeof targetLat !== 'number') return;
    const midLat = (obsLat + targetLat) * 0.5;
    const midLon = (obsLon + targetLon) * 0.5;
    const mPerDegLon = 111320 * Math.max(0.15, Math.cos(midLat * DEG));
    const distM = Math.hypot((targetLat - obsLat) * 111320, (targetLon - obsLon) * mPerDegLon);
    this.viewLat = midLat;
    this.viewLon = midLon;
    this.isFollowingUser = false;
    const minDim = Math.max(240, Math.min(this.width, this.height));
    this.metersPerPx = Math.max(8, Math.min(1200, (Math.max(1500, distM) * 0.85) / (minDim * 0.4)));
  }

  panByScreenDelta(dxPx, dyPx, headingDeg = 0) {
    if (this.viewLat === null || this.viewLon === null) return;
    this.isFollowingUser = false;
    const rotRad = this.rotationMode === 'heading' ? -headingDeg * DEG : 0;
    const cosR = Math.cos(-rotRad);
    const sinR = Math.sin(-rotRad);
    // Dragging right moves camera west (-dxPx)
    const ux = -dxPx * cosR - -dyPx * sinR;
    const uy = -dxPx * sinR + -dyPx * cosR;
    const dEastM = ux * this.metersPerPx;
    const dNorthM = -uy * this.metersPerPx;
    const mPerDegLon = 111320 * Math.max(0.15, Math.cos(this.viewLat * DEG));
    this.viewLat = Math.max(-84, Math.min(84, this.viewLat + dNorthM / 111320));
    this.viewLon = ((this.viewLon + dEastM / mPerDegLon + 540) % 360) - 180;
  }

  zoomByFactor(factor, anchorX = null, anchorY = null, headingDeg = 0) {
    const oldMpp = this.metersPerPx;
    const newMpp = Math.max(4, Math.min(1400, oldMpp * factor));
    if (Math.abs(newMpp - oldMpp) < 0.001) return;

    // Keep pinch/wheel anchor point stationary if zoomed off-center
    if (anchorX !== null && anchorY !== null && !this.isFollowingUser && this.viewLat !== null) {
      const dx = anchorX - this.width * 0.5;
      const dy = anchorY - this.height * 0.5;
      const scaleDiff = oldMpp - newMpp;
      const rotRad = this.rotationMode === 'heading' ? -headingDeg * DEG : 0;
      const cosR = Math.cos(-rotRad);
      const sinR = Math.sin(-rotRad);
      const ux = dx * cosR - dy * sinR;
      const uy = dx * sinR + dy * cosR;
      const dEastM = ux * scaleDiff;
      const dNorthM = -uy * scaleDiff;
      const mPerDegLon = 111320 * Math.max(0.15, Math.cos(this.viewLat * DEG));
      this.viewLat = Math.max(-84, Math.min(84, this.viewLat + dNorthM / 111320));
      this.viewLon = ((this.viewLon + dEastM / mPerDegLon + 540) % 360) - 180;
    }
    this.metersPerPx = newMpp;
  }

  getRecommendedReliefParams() {
    if (this.viewLat === null || this.viewLon === null) return null;
    const diagPx = Math.hypot(this.width, this.height);
    // Cover full rotated diagonal + generous pan margin
    const radiusM = Math.max(1500, Math.min(310000, Math.round(diagPx * 0.72 * this.metersPerPx)));
    return {
      centerLat: this.viewLat,
      centerLon: this.viewLon,
      radiusM,
      sizePx: 768,
      theme: this.themeName,
    };
  }

  needsReliefRefresh() {
    const req = this.getRecommendedReliefParams();
    if (!req) return false;
    const m = this.reliefMeta;
    if (!m || m.theme !== req.theme) return true;
    const mPerDegLon = 111320 * Math.max(0.15, Math.cos(req.centerLat * DEG));
    const driftM = Math.hypot(
      (req.centerLat - m.centerLat) * 111320,
      (req.centerLon - m.centerLon) * mPerDegLon
    );
    if (driftM > m.radiusM * 0.28) return true;
    const ratio = req.radiusM / m.radiusM;
    if (ratio > 1.42 || ratio < 0.65) return true;
    return false;
  }

  hitTest(clientX, clientY) {
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < this.renderedTargets.length; i++) {
      const t = this.renderedTargets[i];
      if (t.box && clientX >= t.box.x - 6 && clientX <= t.box.x + t.box.w + 6 && clientY >= t.box.y - 6 && clientY <= t.box.y + t.box.h + 6) {
        return t.peak;
      }
      const d = Math.hypot(clientX - t.dotX, clientY - t.dotY);
      if (d < 24 && d < bestScore) {
        bestScore = d;
        best = t.peak;
      }
    }
    return best;
  }

  render({
    obsLat,
    obsLon,
    gpsAccuracyM = null,
    headingDeg = 0,
    fovDeg = 55,
    minDistM = 0,
    maxDistM = 22000,
    distUnit = 'km',
    showHidden = false,
    pinnedMap = null,
    celestial = null,
  }) {
    const ctx = this.ctx;
    const W = this.width;
    const H = this.height;
    const theme = MAP_THEMES[this.themeName] || MAP_THEMES.light;

    this.renderedTargets = [];

    // Keep camera locked on user if following
    if (this.isFollowingUser && typeof obsLat === 'number' && typeof obsLon === 'number') {
      if (this.viewLat === null) {
        this.centerOn(obsLat, obsLon, maxDistM);
      } else {
        this.viewLat = obsLat;
        this.viewLon = obsLon;
      }
    }

    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, W, H);

    if (this.viewLat === null || this.viewLon === null) {
      ctx.restore();
      return;
    }

    const vLat = this.viewLat;
    const vLon = this.viewLon;
    const mpp = this.metersPerPx;
    const mPerDegLat = 111320.0;
    const mPerDegLon = 111320.0 * Math.max(0.15, Math.cos(vLat * DEG));
    const rotRad = this.rotationMode === 'heading' ? -headingDeg * DEG : 0;
    const cosR = Math.cos(rotRad);
    const sinR = Math.sin(rotRad);
    const cx = W * 0.5;
    const cy = H * 0.5;

    const toScreen = (lat, lon) => {
      const ux = ((lon - vLon) * mPerDegLon) / mpp;
      const uy = -((lat - vLat) * mPerDegLat) / mpp;
      return {
        x: cx + ux * cosR - uy * sinR,
        y: cy + ux * sinR + uy * cosR,
      };
    };

    // 1. Offline Shaded-Relief + Sea + Coastline + Contour DEM raster
    if (this.reliefCanvas && this.reliefMeta) {
      const m = this.reliefMeta;
      const rc = toScreen(m.centerLat, m.centerLon);
      const drawHalfPx = m.radiusM / mpp;
      ctx.save();
      ctx.translate(rc.x, rc.y);
      ctx.rotate(rotRad);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(this.reliefCanvas, -drawHalfPx, -drawHalfPx, drawHalfPx * 2, drawHalfPx * 2);
      ctx.restore();
    }

    // Viewport geographic bounding box (with margin for rotation)
    const halfDiagM = Math.hypot(W, H) * 0.55 * mpp;
    const dLatView = halfDiagM / mPerDegLat;
    const dLonView = halfDiagM / mPerDegLon;
    const vMinLat = vLat - dLatView;
    const vMaxLat = vLat + dLatView;
    const vMinLon = vLon - dLonView;
    const vMaxLon = vLon + dLonView;

    // 2. Offline Vector Lakes & Rivers (Global Natural Earth + Auto-cached Local OSM)
    this._renderWaterLayer(ctx, toScreen, { vMinLat, vMaxLat, vMinLon, vMaxLon, mpp, W, H, theme });

    // 2b. Classic Ordnance Survey pale-blue metric/mile square grid lines
    this._renderOsGrid(ctx, toScreen, { vLat, vLon, mPerDegLat, mPerDegLon, halfDiagM, mpp, distUnit, theme });

    // Observer screen coordinates
    const hasObs = typeof obsLat === 'number' && typeof obsLon === 'number';
    const obsPt = hasObs ? toScreen(obsLat, obsLon) : null;

    // 3. Concentric Range Rings & Live Compass FOV Cone centered on Observer
    if (obsPt) {
      this._renderRingsAndFov(ctx, obsPt, {
        W, H, mpp, headingDeg, fovDeg, minDistM, maxDistM, distUnit, rotRad, theme,
      });
    }

    // 4. Selected Peak Sightline Ray + Peaks / Pins / Labels
    const peaks = this.horizonData?.peaks || [];
    this._renderPeaksAndSightline(ctx, peaks, obsPt, toScreen, {
      W, H, minDistM, maxDistM, distUnit, showHidden, pinnedMap, theme,
    });

    // 5. User Location Dot + GPS Accuracy Ring
    if (obsPt) {
      if (typeof gpsAccuracyM === 'number' && gpsAccuracyM > 15) {
        const accPx = gpsAccuracyM / mpp;
        if (accPx >= 6 && accPx < Math.max(W, H)) {
          ctx.fillStyle = theme.userRing;
          ctx.beginPath();
          ctx.arc(obsPt.x, obsPt.y, accPx, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.fillStyle = theme.userHalo;
      ctx.beginPath();
      ctx.arc(obsPt.x, obsPt.y, 7.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = theme.userDot;
      ctx.beginPath();
      ctx.arc(obsPt.x, obsPt.y, 5, 0, Math.PI * 2);
      ctx.fill();
    }

    // 6. Sun & Moon Bearing Edge Indicators
    if (celestial && obsPt) {
      this._renderCelestialBearings(ctx, celestial, obsPt, { W, H, rotRad, theme });
    }

    // 7. Crisp Scale Bar & Contour Key (bottom-left above controls)
    this._renderScaleBar(ctx, { W, H, mpp, distUnit, theme });

    ctx.restore();
  }

  _renderOsGrid(ctx, toScreen, { vLat, vLon, mPerDegLat, mPerDegLon, halfDiagM, mpp, distUnit, theme }) {
    const gridM = niceStepMeters(76 * mpp, distUnit);
    if (gridM / mpp < 36) return;
    const dLatStep = gridM / mPerDegLat;
    const dLonStep = gridM / mPerDegLon;

    const minLat = vLat - halfDiagM / mPerDegLat;
    const maxLat = vLat + halfDiagM / mPerDegLat;
    const minLon = vLon - halfDiagM / mPerDegLon;
    const maxLon = vLon + halfDiagM / mPerDegLon;

    const lat0 = Math.floor(minLat / dLatStep) * dLatStep;
    const lon0 = Math.floor(minLon / dLonStep) * dLonStep;

    ctx.save();
    ctx.strokeStyle = theme.gridLine;
    ctx.lineWidth = 1;
    ctx.beginPath();

    // East-West grid lines
    for (let la = lat0; la <= maxLat + dLatStep; la += dLatStep) {
      const a = toScreen(la, minLon - dLonStep);
      const b = toScreen(la, maxLon + dLonStep);
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    // North-South grid lines
    for (let lo = lon0; lo <= maxLon + dLonStep; lo += dLonStep) {
      const a = toScreen(minLat - dLatStep, lo);
      const b = toScreen(maxLat + dLatStep, lo);
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    ctx.stroke();
    ctx.restore();
  }

  _renderWaterLayer(ctx, toScreen, { vMinLat, vMaxLat, vMinLon, vMaxLon, mpp, W, H, theme }) {
    const layers = [];
    if (this.waterData?.global) layers.push({ src: this.waterData.global, isLocal: false });
    if (Array.isArray(this.waterData?.local)) {
      for (const loc of this.waterData.local) layers.push({ src: loc, isLocal: true });
    }
    if (layers.length === 0) return;

    const overlaps = (b) =>
      b && b[2] >= vMinLat && b[0] <= vMaxLat && b[3] >= vMinLon && b[1] <= vMaxLon;

    // 2a. Filled lakes & reservoirs with smooth quadratic curves
    ctx.fillStyle = theme.waterFill;
    ctx.strokeStyle = theme.waterStroke;
    ctx.lineWidth = 1;
    for (const { src } of layers) {
      const lakes = src.lakes;
      if (!Array.isArray(lakes)) continue;
      for (let i = 0; i < lakes.length; i++) {
        const [, bbox, coords] = lakes[i];
        if (!overlaps(bbox) || !coords || coords.length < 6) continue;
        const nPts = coords.length >> 1;
        const pts = new Array(nPts);
        for (let k = 0; k < nPts; k++) pts[k] = toScreen(coords[k * 2], coords[k * 2 + 1]);
        ctx.beginPath();
        const firstMidX = (pts[nPts - 1].x + pts[0].x) * 0.5;
        const firstMidY = (pts[nPts - 1].y + pts[0].y) * 0.5;
        ctx.moveTo(firstMidX, firstMidY);
        for (let k = 0; k < nPts; k++) {
          const cur = pts[k];
          const nxt = pts[(k + 1) % nPts];
          ctx.quadraticCurveTo(cur.x, cur.y, (cur.x + nxt.x) * 0.5, (cur.y + nxt.y) * 0.5);
        }
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
    }

    // 2b. Rivers (global major rivers, then crisp local OSM rivers) with smooth midpoint Bézier curves
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const labeledRivers = new Set();
    const labelCandidates = [];

    for (const { src, isLocal } of layers) {
      const rivers = src.rivers;
      if (!Array.isArray(rivers)) continue;
      ctx.strokeStyle = isLocal ? theme.riverLocal : theme.riverGlobal;
      ctx.lineWidth = isLocal ? (mpp < 35 ? 2.1 : 1.5) : (mpp < 80 ? 1.8 : 1.25);

      for (let i = 0; i < rivers.length; i++) {
        const [name, bbox, coords] = rivers[i];
        if (!overlaps(bbox) || !coords || coords.length < 4) continue;
        const nPts = coords.length >> 1;
        const pts = new Array(nPts);
        let pxLen = 0;
        for (let k = 0; k < nPts; k++) {
          pts[k] = toScreen(coords[k * 2], coords[k * 2 + 1]);
          if (k > 0) pxLen += Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y);
        }
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        if (nPts === 2) {
          ctx.lineTo(pts[1].x, pts[1].y);
        } else {
          for (let k = 1; k < nPts - 1; k++) {
            const mx = (pts[k].x + pts[k + 1].x) * 0.5;
            const my = (pts[k].y + pts[k + 1].y) * 0.5;
            ctx.quadraticCurveTo(pts[k].x, pts[k].y, mx, my);
          }
          ctx.lineTo(pts[nPts - 1].x, pts[nPts - 1].y);
        }
        ctx.stroke();

        if (name && pxLen > 65 && !labeledRivers.has(name) && labelCandidates.length < 10) {
          const pm = pts[nPts >> 1];
          if (pm.x > 40 && pm.x < W - 40 && pm.y > 95 && pm.y < H - 120) {
            labeledRivers.add(name);
            labelCandidates.push({ name, x: pm.x, y: pm.y, len: pxLen });
          }
        }
      }
    }

    // Subtle italic river names
    if (labelCandidates.length > 0 && mpp < 140) {
      ctx.save();
      ctx.font = 'italic 600 10px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const rl of labelCandidates) {
        const tw = ctx.measureText(rl.name).width;
        ctx.fillStyle = theme.labelHalo;
        ctx.fillRect(rl.x - tw * 0.5 - 3, rl.y - 6, tw + 6, 12);
        ctx.fillStyle = theme.riverLabel;
        ctx.fillText(rl.name, rl.x, rl.y);
      }
      ctx.restore();
    }
  }

  _renderRingsAndFov(ctx, obsPt, { W, H, mpp, headingDeg, fovDeg, minDistM, maxDistM, distUnit, rotRad, theme }) {
    // 3a. Live Rotating Phone Compass FOV Cone
    const coneDistM = Math.min(maxDistM, Math.max(W, H) * mpp * 0.9);
    const coneR = Math.max(50, Math.min(Math.max(W, H) * 1.2, coneDistM / mpp));
    // Canvas angle: 0 rad = East (+x), -PI/2 = North (-y). Azimuth deg clockwise from North -> (-PI/2 + az*DEG + rotRad)
    const centerAng = -Math.PI * 0.5 + headingDeg * DEG + rotRad;
    const halfFovRad = (fovDeg * 0.5) * DEG;

    ctx.save();
    const grad = ctx.createRadialGradient(obsPt.x, obsPt.y, 4, obsPt.x, obsPt.y, coneR);
    grad.addColorStop(0, theme.fovStart);
    grad.addColorStop(1, theme.fovEnd);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(obsPt.x, obsPt.y);
    ctx.arc(obsPt.x, obsPt.y, coneR, centerAng - halfFovRad, centerAng + halfFovRad);
    ctx.closePath();
    ctx.fill();

    // Subtle FOV edges & dashed center bearing line
    ctx.strokeStyle = theme.fovEdge;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(obsPt.x, obsPt.y);
    ctx.lineTo(obsPt.x + Math.cos(centerAng - halfFovRad) * coneR, obsPt.y + Math.sin(centerAng - halfFovRad) * coneR);
    ctx.moveTo(obsPt.x, obsPt.y);
    ctx.lineTo(obsPt.x + Math.cos(centerAng + halfFovRad) * coneR, obsPt.y + Math.sin(centerAng + halfFovRad) * coneR);
    ctx.stroke();

    ctx.setLineDash([4, 5]);
    ctx.beginPath();
    ctx.moveTo(obsPt.x, obsPt.y);
    ctx.lineTo(obsPt.x + Math.cos(centerAng) * coneR, obsPt.y + Math.sin(centerAng) * coneR);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    // 3b. Clean Distance Rings (2–3 round-number rings + active maxDistM ring)
    const ringStepM = niceStepMeters(Math.min(W, H) * 0.22 * mpp, distUnit);
    ctx.save();
    ctx.font = '600 9.5px ui-monospace, "SF Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (let k = 1; k <= 3; k++) {
      const dm = ringStepM * k;
      const rPx = dm / mpp;
      if (rPx < 36 || rPx > Math.max(W, H) * 1.1) continue;
      ctx.strokeStyle = theme.ringStroke;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(obsPt.x, obsPt.y, rPx, 0, Math.PI * 2);
      ctx.stroke();

      const lbl = formatDistance(dm, distUnit);
      const lx = obsPt.x;
      const ly = obsPt.y - rPx;
      if (ly > 70 && ly < H - 100 && lx > 30 && lx < W - 30) {
        const tw = ctx.measureText(lbl).width;
        ctx.fillStyle = theme.labelHalo;
        ctx.fillRect(lx - tw * 0.5 - 3, ly - 6, tw + 6, 12);
        ctx.fillStyle = theme.ringText;
        ctx.fillText(lbl, lx, ly);
      }
    }

    // Active Max Range ring (subtle accent dash)
    const maxRPx = maxDistM / mpp;
    if (maxRPx >= 24 && maxRPx < Math.max(W, H) * 1.2) {
      ctx.strokeStyle = theme.ringActive;
      ctx.lineWidth = 1.15;
      ctx.setLineDash([5, 5]);
      ctx.beginPath();
      ctx.arc(obsPt.x, obsPt.y, maxRPx, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (minDistM > 0) {
      const minRPx = minDistM / mpp;
      if (minRPx >= 10 && minRPx < Math.max(W, H)) {
        ctx.strokeStyle = theme.ringStroke;
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 4]);
        ctx.beginPath();
        ctx.arc(obsPt.x, obsPt.y, minRPx, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    ctx.restore();
  }

  _renderPeaksAndSightline(ctx, peaks, obsPt, toScreen, { W, H, minDistM, maxDistM, distUnit, showHidden, pinnedMap, theme }) {
    const candidates = [];
    let selectedEntry = null;

    for (let i = 0; i < peaks.length; i++) {
      const p = peaks[i];
      const key = TopDownMapRenderer.peakKey(p);
      const isSelected = Boolean(this.selectedPeakKey && key === this.selectedPeakKey);
      const pin = pinnedMap ? pinnedMap.get(featurePinId(p)) : null;
      const isPinned = Boolean(pin);

      if (!isSelected && !isPinned) {
        if (p.distM < minDistM || p.distM > maxDistM) continue;
        if (p.occluded && !showHidden) continue;
      }

      const pt = toScreen(p.lat, p.lon);
      if (!isSelected && (pt.x < -30 || pt.x > W + 30 || pt.y < 52 || pt.y > H - 70)) continue;

      const entry = { p, pt, isSelected, isPinned, pin };
      if (isSelected) selectedEntry = entry;
      candidates.push(entry);
    }

    // Draw crisp Sightline Ray from Observer -> Selected Peak!
    if (selectedEntry && obsPt) {
      const { p, pt } = selectedEntry;
      ctx.save();
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = 1.8;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(obsPt.x, obsPt.y);
      ctx.lineTo(pt.x, pt.y);
      ctx.stroke();
      ctx.setLineDash([]);

      // Distance & bearing pill at midpoint of sightline
      const mx = (obsPt.x + pt.x) * 0.5;
      const my = (obsPt.y + pt.y) * 0.5;
      if (Math.hypot(pt.x - obsPt.x, pt.y - obsPt.y) > 75 && mx > 35 && mx < W - 35 && my > 75 && my < H - 105) {
        const brg = Math.round(p.azDeg) % 360;
        const tag = `${formatDistance(p.distM, distUnit)} · ${String(brg).padStart(3, '0')}° ${formatCardinal(brg)}`;
        ctx.font = '600 10px ui-monospace, "SF Mono", Consolas, monospace';
        const tw = ctx.measureText(tag).width;
        ctx.fillStyle = theme.labelHalo;
        ctx.fillRect(mx - tw * 0.5 - 5, my - 8, tw + 10, 16);
        ctx.strokeStyle = theme.accent;
        ctx.lineWidth = 1;
        ctx.strokeRect(mx - tw * 0.5 - 5, my - 8, tw + 10, 16);
        ctx.fillStyle = theme.accent;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(tag, mx, my);
      }
      ctx.restore();
    }

    // Sort by priority: selected -> pinned -> skyline -> visible -> importance
    candidates.sort((a, b) => {
      if (a.isSelected !== b.isSelected) return a.isSelected ? -1 : 1;
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      if (a.p.occluded !== b.p.occluded) return a.p.occluded ? 1 : -1;
      if (a.p.onSkyline !== b.p.onSkyline) return a.p.onSkyline ? -1 : 1;
      return (b.p.imp || 0) - (a.p.imp || 0);
    });

    const hasSel = Boolean(selectedEntry);
    const placedBoxes = [];
    const placedDots = [];
    const maxLabels = hasSel ? 3 : Math.max(8, Math.min(20, Math.floor((W * H) / 16000)));
    let nonPinnedLabels = 0;

    const labelDrawList = [];

    for (let i = 0; i < candidates.length; i++) {
      const { p, pt, isSelected, isPinned, pin } = candidates[i];
      if (!isSelected && !isPinned) {
        // Thin ultra-dense dots so clusters stay crisp and readable
        let tooClose = false;
        for (let j = 0; j < placedDots.length; j++) {
          if (Math.hypot(pt.x - placedDots[j].x, pt.y - placedDots[j].y) < 11) {
            tooClose = true;
            break;
          }
        }
        if (tooClose) continue;
        if (placedDots.length >= 160) continue;
      }
      placedDots.push(pt);

      // Draw marker dot / diamond
      ctx.save();
      if (isSelected) {
        ctx.fillStyle = theme.accentSoft;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 12, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = theme.accent;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 5, 0, Math.PI * 2);
        ctx.fill();
      } else if (isPinned) {
        ctx.fillStyle = theme.pinSoft;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 9.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = theme.pin;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 4.2, 0, Math.PI * 2);
        ctx.fill();
      } else if (p.occluded) {
        ctx.globalAlpha = hasSel ? 0.35 : 0.72;
        ctx.strokeStyle = theme.dotHidden;
        ctx.lineWidth = 1.15;
        ctx.beginPath();
        ctx.moveTo(pt.x, pt.y - 3.2);
        ctx.lineTo(pt.x + 3.2, pt.y);
        ctx.lineTo(pt.x, pt.y + 3.2);
        ctx.lineTo(pt.x - 3.2, pt.y);
        ctx.closePath();
        ctx.stroke();
      } else {
        ctx.globalAlpha = hasSel ? 0.38 : 0.94;
        ctx.fillStyle = p.onSkyline ? theme.dotPrimary : theme.dotSecondary;
        if ((p.cat ?? 0) === 0) {
          // Traditional OS-style small summit triangle
          const r = p.onSkyline ? 4.3 : 3.4;
          ctx.beginPath();
          ctx.moveTo(pt.x, pt.y - r);
          ctx.lineTo(pt.x + r * 0.92, pt.y + r * 0.72);
          ctx.lineTo(pt.x - r * 0.92, pt.y + r * 0.72);
          ctx.closePath();
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, p.onSkyline ? 3.2 : 2.3, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();

      const pinAlways = isPinned && pin?.alwaysShowName !== false;
      const wantsLabel =
        isSelected ||
        pinAlways ||
        (!hasSel && !p.occluded && nonPinnedLabels < maxLabels && pt.y > 76 && pt.y < H - 108);

      let box = null;
      if (wantsLabel) {
        const eleTag = (p.cat ?? 0) <= 1 && p.ele > 10 ? ` ${p.ele}m` : '';
        const displayName = `${isPinned ? '★ ' : ''}${p.name}${eleTag}`;
        ctx.font = isSelected || isPinned
          ? '700 11.5px -apple-system, BlinkMacSystemFont, "Inter", sans-serif'
          : '600 10.5px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
        const tw = ctx.measureText(displayName).width;
        const bw = tw + 10;
        const bh = 17;
        const bx = Math.max(8, Math.min(W - bw - 8, pt.x - bw * 0.5));
        const by = pt.y - 10 - bh;

        let collides = by < 64 || by + bh > H - 96;
        if (!collides) {
          for (let j = 0; j < placedBoxes.length; j++) {
            const b = placedBoxes[j];
            if (bx < b.x + b.w + 5 && bx + bw + 5 > b.x && by < b.y + b.h + 4 && by + bh + 4 > b.y) {
              collides = true;
              break;
            }
          }
        }
        if (!collides || isSelected) {
          box = { x: bx, y: by, w: bw, h: bh };
          placedBoxes.push(box);
          if (!isSelected && !isPinned) nonPinnedLabels++;
          labelDrawList.push({ displayName, box, isSelected, isPinned, occluded: p.occluded });
        }
      }

      this.renderedTargets.push({ peak: p, dotX: pt.x, dotY: pt.y, box });
    }

    // Paint labels cleanly on top of all dots
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = labelDrawList.length - 1; i >= 0; i--) {
      const it = labelDrawList[i];
      ctx.fillStyle = theme.labelHalo;
      ctx.fillRect(it.box.x, it.box.y, it.box.w, it.box.h);
      if (it.isSelected || it.isPinned) {
        ctx.strokeStyle = it.isSelected ? theme.accent : theme.pin;
        ctx.lineWidth = 1;
        ctx.strokeRect(it.box.x + 0.5, it.box.y + 0.5, it.box.w - 1, it.box.h - 1);
      }
      ctx.font = it.isSelected || it.isPinned
        ? `${it.occluded ? 'italic ' : ''}700 11.5px -apple-system, BlinkMacSystemFont, "Inter", sans-serif`
        : '600 10.5px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
      ctx.fillStyle = it.isSelected ? theme.accent : it.isPinned ? theme.pin : theme.labelText;
      ctx.fillText(it.displayName, it.box.x + it.box.w * 0.5, it.box.y + it.box.h * 0.5 + 0.5);
    }
  }

  _renderCelestialBearings(ctx, celestial, obsPt, { W, H, rotRad, theme }) {
    const drawEdgeBody = (body, glyph, color) => {
      if (!body || !body.visible) return;
      const ang = -Math.PI * 0.5 + body.azDeg * DEG + rotRad;
      const dx = Math.cos(ang);
      const dy = Math.sin(ang);
      // Place badge neatly along a circle inset from screen edges
      const r = Math.min(W * 0.44, H * 0.34);
      const bx = Math.max(22, Math.min(W - 22, obsPt.x + dx * r));
      const by = Math.max(76, Math.min(H - 122, obsPt.y + dy * r));
      ctx.save();
      ctx.fillStyle = theme.labelHalo;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(bx, by, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.font = '700 12px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(glyph, bx, by + 0.5);
      ctx.restore();
    };
    drawEdgeBody(celestial.moon, '☾', theme.moon);
    drawEdgeBody(celestial.sun, '☀', theme.sun);
  }

  _renderScaleBar(ctx, { H, mpp, distUnit, theme }) {
    const stepM = niceStepMeters(78 * mpp, distUnit);
    const barPx = Math.max(36, Math.min(115, stepM / mpp));
    const x = 14;
    const y = H - 84;
    const label = formatDistance(stepM, distUnit);
    const contourLbl = this.reliefMeta?.contourStep ? ` · ${this.reliefMeta.contourStep}m contours` : '';
    const fullText = `${label}${contourLbl}`;

    ctx.save();
    ctx.font = '600 10px ui-monospace, "SF Mono", Consolas, monospace';
    const tw = ctx.measureText(fullText).width;
    const boxW = Math.max(barPx, tw) + 14;

    ctx.fillStyle = theme.scaleBg;
    ctx.fillRect(x, y - 22, boxW, 28);

    ctx.strokeStyle = theme.scaleInk;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(x + 7, y - 3);
    ctx.lineTo(x + 7, y + 1);
    ctx.lineTo(x + 7 + barPx, y + 1);
    ctx.lineTo(x + 7 + barPx, y - 3);
    ctx.stroke();

    ctx.fillStyle = theme.scaleInk;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(fullText, x + 7, y - 7);
    ctx.restore();
  }
}
