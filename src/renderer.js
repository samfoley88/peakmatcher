// Minimalist high-DPI 2D topographic panorama renderer
// Renders 8 fine aerial-depth silhouette bands, dynamic max-distance clipping, and proximity-aware feature labels.

const RAD_TO_DEG = 180 / Math.PI;
const CARDINALS = [
  [0, 'N'], [45, 'NE'], [90, 'E'], [135, 'SE'],
  [180, 'S'], [225, 'SW'], [270, 'W'], [315, 'NW'],
];

export const CATEGORY_NAMES = [
  'peak',
  'hill',
  'headland',
  'island',
  'landmark',
  'bay',
  'village',
];

const THEMES = {
  light: {
    sky: '#f7f6f2',
    horizonRule: 'rgba(22, 29, 38, 0.16)',
    gridTick: 'rgba(22, 29, 38, 0.25)',
    tapeBg: 'rgba(247, 246, 242, 0.76)',
    tapeText: '#161d26',
    tapeSub: '#6a7685',
    // 8 bands: index 0 = nearest foreground (darker ink), index 7 = farthest horizon (pale aerial mist)
    bandFills:   ['#bac3ce', '#c4ccd6', '#ced5de', '#d7dde5', '#e0e5eb', '#e7ebf0', '#eef0f4', '#f3f4f7'],
    bandStrokes: ['#18202a', '#2b3746', '#415062', '#59687b', '#738294', '#8e9cad', '#a7b3c1', '#bec8d3'],
    skylineStroke: '#1a232e',
    leaderLine: 'rgba(22, 29, 38, 0.30)',
    leaderLineSkyline: 'rgba(22, 29, 38, 0.50)',
    labelText: '#161d26',
    labelSub: '#5f6c7b',
    hiddenLine: 'rgba(22, 29, 38, 0.22)',
    hiddenText: '#6d7a89',
    hiddenSub: '#8b97a6',
    labelHalo: 'rgba(247, 246, 242, 0.88)',
    accent: '#c94a2b',
  },
  dark: {
    sky: '#11161d',
    horizonRule: 'rgba(238, 241, 245, 0.14)',
    gridTick: 'rgba(238, 241, 245, 0.25)',
    tapeBg: 'rgba(17, 22, 29, 0.76)',
    tapeText: '#eef1f5',
    tapeSub: '#8492a3',
    bandFills:   ['#151c24', '#1a232e', '#202b38', '#263343', '#2d3d4f', '#35475c', '#3d5169', '#455b75'],
    bandStrokes: ['#eef1f5', '#cfd9e5', '#b0bfd0', '#92a5bb', '#778ca4', '#5f748d', '#4c5f77', '#3c4e64'],
    skylineStroke: '#eef1f5',
    leaderLine: 'rgba(238, 241, 245, 0.26)',
    leaderLineSkyline: 'rgba(238, 241, 245, 0.46)',
    labelText: '#eef1f5',
    labelSub: '#95a3b4',
    hiddenLine: 'rgba(238, 241, 245, 0.22)',
    hiddenText: '#8c9bae',
    hiddenSub: '#6b7a8d',
    labelHalo: 'rgba(17, 22, 29, 0.86)',
    accent: '#ef6f4e',
  },
};

function wrapDeltaDeg(targetDeg, centerDeg) {
  return ((targetDeg - centerDeg + 540) % 360) - 180;
}

export function formatCardinal(deg) {
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const idx = Math.round(((deg % 360 + 360) % 360) / 22.5) % 16;
  return dirs[idx];
}

const M_PER_MILE = 1609.344;

export function formatDistance(distM, unit = 'km') {
  if (unit === 'mi') {
    const miles = distM / M_PER_MILE;
    if (miles < 0.25) return `${Math.round((distM * 1.09361) / 10) * 10}yd`;
    if (miles < 10) return `${miles.toFixed(1)}mi`;
    return `${Math.round(miles)}mi`;
  }
  if (distM < 1000) return `${Math.round(distM / 10) * 10}m`;
  if (distM < 10000) return `${(distM / 1000).toFixed(1)}km`;
  return `${Math.round(distM / 1000)}km`;
}

function formatFeatureSubtitle(p, unit = 'km') {
  const dStr = formatDistance(p.distM, unit);
  const cat = p.cat ?? 0;
  const sub = p.meta?.s;
  if (cat === 0 || cat === 1) {
    return `${p.ele}m · ${dStr}`;
  }
  if (cat === 2) {
    if (p.ele >= 35) return `${p.ele}m · ${dStr}`;
    return `${sub || 'pt'} · ${dStr}`;
  }
  const tag = sub || CATEGORY_NAMES[cat] || '';
  return `${tag} · ${dStr}`;
}

export class PanoramaRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.themeName = 'light';
    this.data = null;
    this.renderedLabels = [];
    this.selectedPeakName = null;
    this.width = 1;
    this.height = 1;
    this.dpr = 1;
    this._statsCacheKey = null;
    this._statsCache = null;
    this.resize();
  }

  setTheme(name) {
    this.themeName = name === 'dark' ? 'dark' : 'light';
  }

  setHorizonData(data) {
    this.data = data;
    this._statsCacheKey = null;
    this._statsCache = null;
  }

  // Compute 360° angular envelope for the active distance range (cached per maxBandIdx)
  // Using the full 360° range keeps vertical scale rock-steady while panning around the compass.
  _getActiveHorizonStats(data, maxBandIdx) {
    const key = `${maxBandIdx}`;
    if (this._statsCacheKey === key && this._statsCache) return this._statsCache;

    const numRays = data.numRays;
    const skyDeg = new Float32Array(numRays);
    let validCount = 0;
    let maxDeg = -90;

    for (let r = 0; r < numRays; r++) {
      let best = -1.5;
      for (let b = 0; b <= maxBandIdx; b++) {
        const a = data.bands[b][r];
        if (a > best) best = a;
      }
      if (best > -1.35) {
        const d = best * RAD_TO_DEG;
        skyDeg[validCount++] = d;
        if (d > maxDeg) maxDeg = d;
      }
    }

    if (validCount < 10) {
      this._statsCacheKey = key;
      this._statsCache = { minDeg: -1, maxDeg: 1, spanDeg: 2 };
      return this._statsCache;
    }

    const sorted = skyDeg.subarray(0, validCount).slice().sort();
    // 3rd percentile floor ignores isolated drop-offs directly under feet; 99.5th percentile tracks highest summits
    const minDeg = sorted[Math.floor(validCount * 0.03)];
    const topDeg = sorted[Math.min(validCount - 1, Math.floor(validCount * 0.995))];
    // Keep a sensible minimum angular floor (0.55°) so pure flat sea doesn't amplify 1m DEM quantization
    const spanDeg = Math.max(0.55, topDeg - minDeg);

    this._statsCacheKey = key;
    this._statsCache = { minDeg, maxDeg: topDeg, spanDeg };
    return this._statsCache;
  }

  setSelectedPeak(peakName) {
    this.selectedPeakName = peakName;
  }

  resize() {
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const rect = this.canvas.getBoundingClientRect();
    this.width = Math.max(1, rect.width);
    this.height = Math.max(1, rect.height);
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
  }

  hitTest(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    let best = null;
    let bestDist = 42;
    for (const item of this.renderedLabels) {
      // Generous touch target on label box (±16px)
      const inBox =
        x >= item.boxX - 16 &&
        x <= item.boxX + item.boxW + 16 &&
        y >= item.boxY - 16 &&
        y <= item.boxY + item.boxH + 16;
      if (inBox) return item.peak;

      // Also match taps along the vertical leader line
      if (Math.abs(x - item.dotX) <= 16 && y >= item.boxY && y <= item.dotY + 12) {
        return item.peak;
      }

      const d = Math.hypot(x - item.dotX, y - item.dotY);
      if (d < bestDist) {
        bestDist = d;
        best = item.peak;
      }
    }
    return best;
  }

  render({ headingDeg, pitchDeg, fovDeg, reliefMode, maxDistM, distUnit = 'km', showHidden = false }) {
    const ctx = this.ctx;
    const W = this.width;
    const H = this.height;
    const theme = THEMES[this.themeName];

    ctx.save();
    ctx.scale(this.dpr, this.dpr);

    // 1. Minimalist background
    ctx.fillStyle = theme.sky;
    ctx.fillRect(0, 0, W, H);

    const pxPerDegX = W / fovDeg;
    const data = this.data;
    this.renderedLabels = [];

    // Determine active bands for maxDistM first so relative vertical scaling knows exact relief span
    let maxBandIdx = 0;
    const activeMaxDistM = maxDistM ?? 95000;
    if (data && data.bands) {
      const limits = data.bandLimitsM || [];
      for (let b = 0; b < data.bands.length; b++) {
        const prevLimit = b === 0 ? 0 : (limits[b - 1] || 0);
        if (prevLimit < activeMaxDistM) maxBandIdx = b;
      }
    }

    // Compute vertical projection:
    // - 'relative' (default): guarantees active horizon relief spans at least ~28% of canvas height
    // - 'true': natural 1:1 optical scale
    let pxPerDegY = pxPerDegX;
    let horizonY = H * 0.60 + pitchDeg * pxPerDegX * 0.85;
    let verticalBoost = 1.0;
    let floorDeg = null;
    let floorY = null;
    let pxPerDegBelow = pxPerDegX;

    if (data && data.bands && reliefMode !== 'true') {
      const stats = this._getActiveHorizonStats(data, maxBandIdx);
      const minTargetPx = H * 0.27; // >= 25% of canvas height for visible relief
      const maxAllowedPx = H * 0.35; // Keep generous sky headroom for peak labels
      const naturalPx = stats.spanDeg * pxPerDegX;

      if (naturalPx < minTargetPx) {
        pxPerDegY = Math.min(pxPerDegX * 22, minTargetPx / stats.spanDeg);
      } else if (naturalPx > maxAllowedPx) {
        pxPerDegY = maxAllowedPx / stats.spanDeg;
      } else {
        pxPerDegY = pxPerDegX;
      }
      verticalBoost = pxPerDegY / pxPerDegX;

      // Anchor lowest skyline contour (e.g. sea horizon) around 70% down so:
      // - Hills rise boldly from ~70% up to ~42% (>= 25% of canvas height)
      // - Foreground below-horizon features (breakwater, islands, nearby points) sit cleanly in 70%..84%
      floorDeg = stats.minDeg;
      floorY = H * 0.70 + pitchDeg * pxPerDegX * 0.75;
      horizonY = floorY + floorDeg * pxPerDegY;
      // Gently compress downward foreground angles below the sea/valley floor so close low features
      // (e.g. Plymouth Breakwater or Mount Batten seen from an elevated hill) never shoot off the bottom!
      pxPerDegBelow = Math.min(pxPerDegY, Math.max(pxPerDegX * 3.5, (H * 0.14) / 3.0));
    }

    // 2. Eye-level (0°) reference rule
    if (horizonY > 88 && horizonY < H - 40) {
      ctx.strokeStyle = theme.horizonRule;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 6]);
      ctx.beginPath();
      ctx.moveTo(0, Math.round(horizonY) + 0.5);
      ctx.lineTo(W, Math.round(horizonY) + 0.5);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (data && data.bands) {
      const numRays = data.numRays;
      const degPerRay = 360.0 / numRays;

      const stepPx = 2;
      const cols = Math.ceil(W / stepPx) + 1;

      const sampleProfile = (arr, azDeg) => {
        const fIdx = (((azDeg % 360) + 360) % 360) / degPerRay;
        const i0 = Math.floor(fIdx) % numRays;
        const i1 = (i0 + 1) % numRays;
        const frac = fIdx - Math.floor(fIdx);
        const a0 = arr[i0];
        const a1 = arr[i1];
        if (a0 <= -1.4 || a1 <= -1.4) return Math.max(a0, a1);
        return a0 + (a1 - a0) * frac;
      };

      const angleToY = (rad) => {
        const deg = rad * RAD_TO_DEG;
        if (floorDeg !== null && deg < floorDeg) {
          // Smoothly compress angles below the sea/valley skyline floor so foreground landmarks stay in view
          return floorY + (floorDeg - deg) * pxPerDegBelow;
        }
        return horizonY - deg * pxPerDegY;
      };

      // Gentle smoothing helper when vertical scale is strongly exaggerated so 1m DEM steps look fluid & crisp
      const smoothPasses = verticalBoost > 6 ? 2 : verticalBoost > 2.5 ? 1 : 0;
      const smoothY = (arr) => {
        if (smoothPasses === 0) return arr;
        let cur = arr;
        for (let pass = 0; pass < smoothPasses; pass++) {
          const next = new Float32Array(cur.length);
          next[0] = cur[0];
          next[cur.length - 1] = cur[cur.length - 1];
          for (let c = 1; c < cur.length - 1; c++) {
            const a = cur[c - 1], m = cur[c], b = cur[c + 1];
            if (a < H + 25 && m < H + 25 && b < H + 25) {
              next[c] = a * 0.25 + m * 0.5 + b * 0.25;
            } else {
              next[c] = m;
            }
          }
          cur = next;
        }
        return cur;
      };

      // Track clipped skyline across only bands within maxDistM
      const clippedSkyAngle = new Float32Array(cols);
      clippedSkyAngle.fill(-1.5);

      // 3. Paint bands back-to-front within maxDistM
      for (let b = maxBandIdx; b >= 0; b--) {
        const arr = data.bands[b];
        let anyVisible = false;
        const ptsX = new Float32Array(cols);
        const rawY = new Float32Array(cols);

        for (let c = 0; c < cols; c++) {
          const x = Math.min(W, c * stepPx);
          const az = headingDeg + ((x - W * 0.5) / pxPerDegX);
          const ang = sampleProfile(arr, az);
          ptsX[c] = x;
          if (ang > clippedSkyAngle[c]) clippedSkyAngle[c] = ang;
          if (ang > -1.35) {
            anyVisible = true;
            rawY[c] = Math.min(H + 40, angleToY(ang));
          } else {
            rawY[c] = H + 40;
          }
        }

        if (!anyVisible) continue;
        const ptsY = smoothY(rawY);

        ctx.beginPath();
        ctx.moveTo(0, H + 2);
        for (let c = 0; c < cols; c++) {
          ctx.lineTo(ptsX[c], ptsY[c]);
        }
        ctx.lineTo(W, H + 2);
        ctx.closePath();
        ctx.fillStyle = theme.bandFills[b] || theme.bandFills[theme.bandFills.length - 1];
        ctx.fill();

        ctx.beginPath();
        let penDown = false;
        for (let c = 0; c < cols; c++) {
          if (ptsY[c] < H + 30) {
            if (!penDown) {
              ctx.moveTo(ptsX[c], ptsY[c]);
              penDown = true;
            } else {
              ctx.lineTo(ptsX[c], ptsY[c]);
            }
          } else {
            penDown = false;
          }
        }
        ctx.strokeStyle = theme.bandStrokes[b] || theme.skylineStroke;
        ctx.lineWidth = b <= 1 ? 1.4 : 1.05;
        ctx.lineJoin = 'round';
        ctx.stroke();
      }

      // 4. Crisp outer skyline stroke for active distance range
      const rawSkyY = new Float32Array(cols);
      for (let c = 0; c < cols; c++) {
        rawSkyY[c] = clippedSkyAngle[c] > -1.35 ? angleToY(clippedSkyAngle[c]) : H + 40;
      }
      const skyY = smoothY(rawSkyY);
      ctx.beginPath();
      let skyDown = false;
      for (let c = 0; c < cols; c++) {
        if (skyY[c] < H + 30) {
          const x = Math.min(W, c * stepPx);
          if (!skyDown) {
            ctx.moveTo(x, skyY[c]);
            skyDown = true;
          } else {
            ctx.lineTo(x, skyY[c]);
          }
        } else {
          skyDown = false;
        }
      }
      ctx.strokeStyle = theme.skylineStroke;
      ctx.lineWidth = 1.65;
      ctx.lineJoin = 'round';
      ctx.stroke();

      // 5. Render proximity-ranked visible (and optional hidden/occluded) features within maxDistM
      this._renderPeakLabels(ctx, data.peaks, {
        W, H, headingDeg, fovDeg, pxPerDegX, angleToY, theme, maxDistM: activeMaxDistM, distUnit, showHidden,
      });
    }

    // 6. Minimalist compass tape
    this._renderCompassTape(ctx, W, headingDeg, fovDeg, pxPerDegX, theme);

    // 7. Center upright viewfinder sightline tick
    const cx = Math.round(W * 0.5) + 0.5;
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(cx, 58);
    ctx.lineTo(cx, 70);
    ctx.stroke();

    ctx.restore();
  }

  _renderPeakLabels(ctx, peaks, { W, H, headingDeg, fovDeg, pxPerDegX, angleToY, theme, maxDistM, distUnit = 'km', showHidden = false }) {
    if (!peaks || peaks.length === 0) return;

    const halfFov = fovDeg * 0.52;
    const minTopY = 96;
    const maxBottomY = H - 74;
    const placedBoxes = [];
    const drawItems = [];
    const maxLabels = W < 440 ? 13 : 18;
    const rangeScaleKm = Math.max(3, (maxDistM / 1000) * 0.35);

    // Gather in-view & in-range candidates and compute proximity-aware score
    const candidates = [];
    for (let i = 0; i < peaks.length; i++) {
      const p = peaks[i];
      if (p.occluded && !showHidden) continue;
      if (p.distM > maxDistM) continue;
      const dAz = wrapDeltaDeg(p.azDeg, headingDeg);
      if (Math.abs(dAz) > halfFov) continue;

      const dotX = W * 0.5 + dAz * pxPerDegX;
      const rawDotY = angleToY(p.angleRad);
      if (rawDotY < minTopY + 24) continue;
      // Soft-clamp steep foreground features just above the bottom HUD rather than silently dropping them
      const dotY = Math.min(maxBottomY, rawDotY);

      const distKm = p.distM / 1000.0;
      const isSelected = p.name === this.selectedPeakName;
      const cat = p.cat ?? 0;

      // Strong proximity boost so nearby headlands, islands & hills shine when looking across coastal views
      const proxBoost = 320.0 / (1.0 + distKm / rangeScaleKm);
      const skylineBoost = p.onSkyline ? 175.0 : 0.0;
      // Gently prioritize visible landforms over hidden/occluded ones so visible peaks always win first
      const hiddenPenalty = p.occluded ? -125.0 : 0.0;
      const catBias = cat <= 3 ? 65 : cat === 4 ? 45 : cat === 6 ? -15 : -35;
      const dynamicScore = isSelected
        ? 1e9
        : (p.imp || 0) * 0.72 + proxBoost + skylineBoost + catBias + hiddenPenalty;

      candidates.push({ peak: p, dotX, dotY, isSelected, dynamicScore });
    }

    candidates.sort((a, b) => b.dynamicScore - a.dynamicScore);

    // Helper to suppress OSM/GeoNames double-labels at the exact same spot (e.g. "Breakwater Lighthouse" vs "Plymouth Breakwater Lighthouse")
    const normTokens = (s) =>
      s.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter((w) => w.length >= 3);
    const isDuplicateSpot = (p, existing) => {
      const dAz = Math.abs(wrapDeltaDeg(p.azDeg, existing.azDeg));
      const dDist = Math.abs(p.distM - existing.distM);
      if (dAz > 1.8 || dDist > 380) return false;
      const a = normTokens(p.name);
      const b = normTokens(existing.name);
      const aFlat = p.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      const bFlat = existing.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (aFlat.includes(bFlat) || bFlat.includes(aFlat)) return true;
      for (const w of a) {
        if (w !== 'point' && w !== 'fort' && w !== 'hill' && w !== 'bay' && w !== 'tor' && w !== 'rock' && b.includes(w)) {
          return true;
        }
      }
      return false;
    };

    // Pass 1: Non-overlapping label placement
    for (let i = 0; i < candidates.length; i++) {
      const { peak: p, dotX, dotY, isSelected } = candidates[i];
      if (!isSelected && drawItems.some((it) => isDuplicateSpot(p, it.peak))) continue;
      const subText = formatFeatureSubtitle(p, distUnit);

      if (placedBoxes.length < maxLabels || isSelected) {
        ctx.font = isSelected
          ? '700 12.5px -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif'
          : '600 11.5px -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif';
        const titleW = ctx.measureText(p.name).width;
        ctx.font = '500 10px ui-monospace, "SF Mono", Consolas, monospace';
        const subW = ctx.measureText(subText).width;
        const boxW = Math.max(titleW, subW) + 10;
        const boxH = 29;

        let chosenY = null;
        const boxX = Math.max(8, Math.min(W - boxW - 8, dotX - boxW * 0.5));
        const tiers = [30, 64, 98, 132, 166, 200];

        for (let t = 0; t < tiers.length; t++) {
          const candY = dotY - tiers[t] - boxH;
          if (candY < minTopY) break;
          let collides = false;
          for (let j = 0; j < placedBoxes.length; j++) {
            const b = placedBoxes[j];
            if (
              boxX < b.x + b.w + 7 &&
              boxX + boxW + 7 > b.x &&
              candY < b.y + b.h + 5 &&
              candY + boxH + 5 > b.y
            ) {
              collides = true;
              break;
            }
          }
          if (!collides) {
            chosenY = candY;
            break;
          }
        }

        if (chosenY !== null) {
          placedBoxes.push({ x: boxX, y: chosenY, w: boxW, h: boxH });
          const item = { peak: p, dotX, dotY, boxX, boxY: chosenY, boxW, boxH, subText, isSelected };
          drawItems.push(item);
          this.renderedLabels.push(item);
          continue;
        }
      }

      // Subtle tappable dot for overflow top visible features
      if (i < 40 && !p.occluded && (p.onSkyline || (p.cat ?? 0) <= 3)) {
        ctx.fillStyle = theme.leaderLine;
        ctx.beginPath();
        ctx.arc(dotX, dotY, 1.5, 0, Math.PI * 2);
        ctx.fill();
        this.renderedLabels.push({
          peak: p,
          dotX,
          dotY,
          boxX: dotX - 10,
          boxY: dotY - 10,
          boxW: 20,
          boxH: 20,
        });
      }
    }

    // Pass 2: Draw vertical leader lines & markers UNDERNEATH text
    for (let i = 0; i < drawItems.length; i++) {
      const it = drawItems[i];
      const isHidden = !!it.peak.occluded;
      const isSecondary = (it.peak.cat ?? 0) >= 4;

      ctx.strokeStyle = it.isSelected
        ? theme.accent
        : isHidden
          ? theme.hiddenLine
          : (it.peak.onSkyline ? theme.leaderLineSkyline : theme.leaderLine);
      ctx.lineWidth = it.isSelected ? 1.5 : 1;
      if (isHidden && !it.isSelected) ctx.setLineDash([1.5, 4]);
      else if (isSecondary && !it.isSelected) ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(Math.round(it.dotX) + 0.5, it.dotY - 4);
      ctx.lineTo(Math.round(it.dotX) + 0.5, it.boxY + it.boxH + 2);
      ctx.stroke();
      if ((isHidden || isSecondary) && !it.isSelected) ctx.setLineDash([]);

      // Distinct minimalist markers:
      // - Hidden/occluded: hollow diamond ◇
      // - Visible secondary (landmark/bay/village): open ring ○
      // - Visible landform (peak/hill/headland/island): solid dot ●
      if (isHidden && !it.isSelected) {
        const r = 3.2;
        ctx.fillStyle = theme.sky;
        ctx.strokeStyle = theme.hiddenText;
        ctx.lineWidth = 1.15;
        ctx.beginPath();
        ctx.moveTo(it.dotX, it.dotY - r);
        ctx.lineTo(it.dotX + r, it.dotY);
        ctx.lineTo(it.dotX, it.dotY + r);
        ctx.lineTo(it.dotX - r, it.dotY);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (isSecondary && !it.isSelected) {
        ctx.fillStyle = theme.sky;
        ctx.strokeStyle = theme.skylineStroke;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.arc(it.dotX, it.dotY, 2.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.fillStyle = it.isSelected ? theme.accent : theme.skylineStroke;
        ctx.beginPath();
        ctx.arc(it.dotX, it.dotY, it.isSelected ? 3.5 : 2.3, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Pass 3: Draw label halos & crisp text ON TOP
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let i = 0; i < drawItems.length; i++) {
      const it = drawItems[i];
      const isHidden = !!it.peak.occluded;
      ctx.fillStyle = theme.labelHalo;
      ctx.fillRect(it.boxX - 2, it.boxY - 1, it.boxW + 4, it.boxH + 2);

      ctx.fillStyle = it.isSelected ? theme.accent : isHidden ? theme.hiddenText : theme.labelText;
      ctx.font = it.isSelected
        ? `${isHidden ? 'italic ' : ''}700 12.5px -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif`
        : isHidden
          ? 'italic 500 11px -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif'
          : '600 11.5px -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif';
      ctx.fillText(it.peak.name, it.boxX + it.boxW * 0.5, it.boxY + 1);

      ctx.fillStyle = isHidden ? theme.hiddenSub : theme.labelSub;
      ctx.font = `${isHidden ? 'italic ' : ''}500 9.8px ui-monospace, "SF Mono", Consolas, monospace`;
      ctx.fillText(it.subText, it.boxX + it.boxW * 0.5, it.boxY + 15);
    }
  }

  _renderCompassTape(ctx, W, headingDeg, fovDeg, pxPerDegX, theme) {
    const tapeTop = 58;
    const tapeH = 26;

    ctx.fillStyle = theme.tapeBg;
    ctx.fillRect(0, tapeTop, W, tapeH);

    ctx.strokeStyle = theme.horizonRule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, tapeTop + tapeH + 0.5);
    ctx.lineTo(W, tapeTop + tapeH + 0.5);
    ctx.stroke();

    const startDeg = Math.floor((headingDeg - fovDeg * 0.55) / 5) * 5;
    const endDeg = Math.ceil((headingDeg + fovDeg * 0.55) / 5) * 5;

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    for (let d = startDeg; d <= endDeg; d += 5) {
      const norm = ((d % 360) + 360) % 360;
      const x = W * 0.5 + (d - headingDeg) * pxPerDegX;
      if (x < -20 || x > W + 20) continue;

      const isCardinal = norm % 45 === 0;
      const isMajor = norm % 15 === 0;

      ctx.strokeStyle = theme.gridTick;
      ctx.lineWidth = isCardinal ? 1.4 : 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, tapeTop + tapeH);
      ctx.lineTo(Math.round(x) + 0.5, tapeTop + tapeH - (isCardinal ? 8 : isMajor ? 5 : 3));
      ctx.stroke();

      if (isCardinal) {
        const card = CARDINALS.find(([deg]) => deg === norm)?.[1] || '';
        ctx.fillStyle = norm === 0 ? theme.accent : theme.tapeText;
        ctx.font = '700 11px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
        ctx.fillText(card, x, tapeTop + 3);
      } else if (isMajor && fovDeg <= 85) {
        ctx.fillStyle = theme.tapeSub;
        ctx.font = '500 9.5px ui-monospace, "SF Mono", Consolas, monospace';
        ctx.fillText(String(norm), x, tapeTop + 5);
      }
    }
  }
}
