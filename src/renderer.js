// Minimalist high-DPI 2D topographic panorama renderer
// - 9 fine aerial-depth silhouette bands with contour-style distance numbers directly on visible ridge lines
// - Default view: labels only top horizon points, rendering other visible landmarks as clean clickable dots
// - Focus mode: tapping any label or dot highlights it and minimizes all surrounding labels to quiet dots

const RAD_TO_DEG = 180 / Math.PI;
const M_PER_MILE = 1609.344;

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
    tapeBg: 'rgba(247, 246, 242, 0.78)',
    tapeText: '#161d26',
    tapeSub: '#6a7685',
    // 11 bands: index 0 = ultra-close foreground (darker), index 10 = farthest 300 km mountain mist
    bandFills:   ['#b3bdc9', '#bac3ce', '#c2cad4', '#cad1da', '#d2d8e0', '#dadee5', '#e1e5eb', '#e7ebf0', '#edf0f4', '#f1f3f6', '#f4f5f8'],
    bandStrokes: ['#161e28', '#232e3b', '#313f50', '#415063', '#536376', '#67778a', '#7c8c9e', '#92a0b1', '#a7b3c2', '#bac4d0', '#cbd3dd'],
    skylineStroke: '#1a232e',
    leaderLine: 'rgba(22, 29, 38, 0.32)',
    leaderLineSkyline: 'rgba(22, 29, 38, 0.52)',
    labelText: '#161d26',
    labelSub: '#5f6c7b',
    hiddenLine: 'rgba(22, 29, 38, 0.22)',
    hiddenText: '#6d7a89',
    hiddenSub: '#8b97a6',
    dotMuted: 'rgba(22, 29, 38, 0.26)',
    dotSecondary: '#475567',
    ridgeTagText: '#334152',
    labelHalo: 'rgba(247, 246, 242, 0.90)',
    accent: '#c94a2b',
    accentSoft: 'rgba(201, 74, 43, 0.22)',
    pin: '#b56800',
    pinSoft: 'rgba(181, 104, 0, 0.22)',
    sun: '#d4820a',
    sunSoft: 'rgba(212, 130, 10, 0.18)',
    moon: '#516072',
    moonSoft: 'rgba(81, 96, 114, 0.16)',
  },
  dark: {
    sky: '#11161d',
    horizonRule: 'rgba(238, 241, 245, 0.14)',
    gridTick: 'rgba(238, 241, 245, 0.25)',
    tapeBg: 'rgba(17, 22, 29, 0.78)',
    tapeText: '#eef1f5',
    tapeSub: '#8492a3',
    bandFills:   ['#131921', '#171f29', '#1b2430', '#202b38', '#253242', '#2b394c', '#314257', '#384b63', '#3f546f', '#465d7b', '#4d6687'],
    bandStrokes: ['#eef1f5', '#d7e0ec', '#c0cddc', '#a9bad0', '#92a6be', '#7c92ac', '#687f9a', '#576d88', '#485d76', '#3d5168', '#33465c'],
    skylineStroke: '#eef1f5',
    leaderLine: 'rgba(238, 241, 245, 0.28)',
    leaderLineSkyline: 'rgba(238, 241, 245, 0.48)',
    labelText: '#eef1f5',
    labelSub: '#95a3b4',
    hiddenLine: 'rgba(238, 241, 245, 0.22)',
    hiddenText: '#8c9bae',
    hiddenSub: '#6b7a8d',
    dotMuted: 'rgba(238, 241, 245, 0.25)',
    dotSecondary: '#a7b7ca',
    ridgeTagText: '#c7d3e0',
    labelHalo: 'rgba(17, 22, 29, 0.88)',
    accent: '#ef6f4e',
    accentSoft: 'rgba(239, 111, 78, 0.26)',
    pin: '#f2b63d',
    pinSoft: 'rgba(242, 182, 61, 0.25)',
    sun: '#f5b942',
    sunSoft: 'rgba(245, 185, 66, 0.22)',
    moon: '#c8d4e3',
    moonSoft: 'rgba(200, 212, 227, 0.18)',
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

export function formatDistance(distM, unit = 'km') {
  if (unit === 'mi') {
    const miles = distM / M_PER_MILE;
    if (miles < 0.25) return `${Math.max(10, Math.round((distM * 1.09361) / 10) * 10)}yd`;
    if (miles < 10) return `${miles.toFixed(1)}mi`;
    return `${Math.round(miles)}mi`;
  }
  if (distM < 1000) return `${Math.max(10, Math.round(distM / 10) * 10)}m`;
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

export function featurePinId(p) {
  if (!p) return '';
  const la = typeof p.lat === 'number' ? p.lat.toFixed(4) : '0';
  const lo = typeof p.lon === 'number' ? p.lon.toFixed(4) : '0';
  return `${p.name}|${la}|${lo}`;
}

export class PanoramaRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.themeName = 'light';
    this.data = null;
    this.renderedTargets = []; // All clickable labels and dots from latest frame
    this.selectedPeakKey = null;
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

  static peakKey(p) {
    if (!p) return null;
    return `${p.name}|${Math.round(p.azDeg * 10)}|${p.distM}`;
  }

  setSelectedPeak(peak) {
    this.selectedPeakKey = PanoramaRenderer.peakKey(peak);
  }

  resize() {
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const rect = this.canvas.getBoundingClientRect();
    this.width = Math.max(1, rect.width);
    this.height = Math.max(1, rect.height);
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
  }

  // Pick the closest label box or clickable dot to the user's tap
  hitTest(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;

    // 1. Direct hit inside a visible text label box or leader line
    let bestLabel = null;
    let bestLabelDist = Infinity;
    for (const item of this.renderedTargets) {
      if (!item.hasLabel) continue;
      const inBox =
        x >= item.boxX - 12 &&
        x <= item.boxX + item.boxW + 12 &&
        y >= item.boxY - 12 &&
        y <= item.boxY + item.boxH + 12;
      const onLeader = Math.abs(x - item.dotX) <= 12 && y >= item.boxY && y <= item.dotY + 10;
      if (inBox || onLeader) {
        const cx = item.boxX + item.boxW * 0.5;
        const cy = item.boxY + item.boxH * 0.5;
        const d = Math.hypot(x - cx, y - cy);
        if (d < bestLabelDist) {
          bestLabelDist = d;
          bestLabel = item.peak;
        }
      }
    }
    if (bestLabel) return bestLabel;

    // 2. Otherwise pick the strictly closest clickable dot within generous touch radius
    let bestDot = null;
    let bestDotDist = 38;
    for (const item of this.renderedTargets) {
      const d = Math.hypot(x - item.dotX, y - item.dotY);
      if (d < bestDotDist) {
        bestDotDist = d;
        bestDot = item.peak;
      }
    }
    return bestDot;
  }

  _getActiveHorizonStats(data, minBandIdx, maxBandIdx) {
    const key = `${minBandIdx}:${maxBandIdx}`;
    if (this._statsCacheKey === key && this._statsCache) return this._statsCache;

    const numRays = data.numRays;
    const skyDeg = new Float32Array(numRays);
    let validCount = 0;

    for (let r = 0; r < numRays; r++) {
      let best = -1.5;
      for (let b = minBandIdx; b <= maxBandIdx; b++) {
        const a = data.bands[b][r];
        if (a > best) best = a;
      }
      if (best > -1.35) {
        skyDeg[validCount++] = best * RAD_TO_DEG;
      }
    }

    if (validCount < 10) {
      this._statsCacheKey = key;
      this._statsCache = { minDeg: -1, maxDeg: 1, spanDeg: 2 };
      return this._statsCache;
    }

    const sorted = skyDeg.subarray(0, validCount).slice().sort();
    const minDeg = sorted[Math.floor(validCount * 0.03)];
    const topDeg = sorted[Math.min(validCount - 1, Math.floor(validCount * 0.995))];
    const spanDeg = Math.max(0.55, topDeg - minDeg);

    this._statsCacheKey = key;
    this._statsCache = { minDeg, maxDeg: topDeg, spanDeg };
    return this._statsCache;
  }

  render({
    headingDeg,
    pitchDeg,
    fovDeg,
    reliefMode,
    minDistM = 0,
    maxDistM = 95000,
    distUnit = 'km',
    showHidden = false,
    pinnedMap = null,
    celestial = null,
  }) {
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
    this.renderedTargets = [];

    // Determine active band range [minBandIdx .. maxBandIdx] for [minDistM .. maxDistM]
    let minBandIdx = 0;
    let maxBandIdx = 0;
    const activeMinDistM = Math.max(0, minDistM ?? 0);
    const activeMaxDistM = Math.max(activeMinDistM + 200, maxDistM ?? 95000);

    if (data && data.bands) {
      const limits = data.bandLimitsM || [];
      minBandIdx = data.bands.length - 1;
      for (let b = 0; b < data.bands.length; b++) {
        if ((limits[b] || 95000) > activeMinDistM) {
          minBandIdx = b;
          break;
        }
      }
      maxBandIdx = minBandIdx;
      for (let b = minBandIdx; b < data.bands.length; b++) {
        const prevLimit = b === 0 ? 0 : (limits[b - 1] || 0);
        if (prevLimit < activeMaxDistM) maxBandIdx = b;
      }
    }

    // Relative vertical scaling (>= 25% canvas height) + compressed foreground floor
    let pxPerDegY = pxPerDegX;
    let horizonY = H * 0.60 + pitchDeg * pxPerDegX * 0.85;
    let verticalBoost = 1.0;
    let floorDeg = null;
    let floorY = null;
    let pxPerDegBelow = pxPerDegX;

    if (data && data.bands && reliefMode !== 'true') {
      const stats = this._getActiveHorizonStats(data, minBandIdx, maxBandIdx);
      const minTargetPx = H * 0.27;
      const maxAllowedPx = H * 0.35;
      const naturalPx = stats.spanDeg * pxPerDegX;

      if (naturalPx < minTargetPx) {
        pxPerDegY = Math.min(pxPerDegX * 22, minTargetPx / stats.spanDeg);
      } else if (naturalPx > maxAllowedPx) {
        pxPerDegY = maxAllowedPx / stats.spanDeg;
      } else {
        pxPerDegY = pxPerDegX;
      }
      verticalBoost = pxPerDegY / pxPerDegX;

      floorDeg = stats.minDeg;
      floorY = H * 0.70 + pitchDeg * pxPerDegX * 0.75;
      horizonY = floorY + floorDeg * pxPerDegY;
      pxPerDegBelow = Math.min(pxPerDegY, Math.max(pxPerDegX * 3.5, (H * 0.14) / 3.0));
    }

    // 2. Subtle eye-level (0°) reference rule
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

      const sampleNearest = (arr, azDeg) => {
        if (!arr) return 0;
        const idx = Math.round((((azDeg % 360) + 360) % 360) / degPerRay) % numRays;
        return arr[idx];
      };

      const angleToY = (rad) => {
        const deg = rad * RAD_TO_DEG;
        if (floorDeg !== null && deg < floorDeg) {
          return floorY + (floorDeg - deg) * pxPerDegBelow;
        }
        return horizonY - deg * pxPerDegY;
      };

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

      // Precompute smoothed Y curves for active bands so we can paint AND place distance numbers cleanly
      const bandYs = new Map();
      const clippedSkyAngle = new Float32Array(cols);
      clippedSkyAngle.fill(-1.5);
      const ptsX = new Float32Array(cols);
      const colAz = new Float32Array(cols);

      for (let c = 0; c < cols; c++) {
        const x = Math.min(W, c * stepPx);
        ptsX[c] = x;
        colAz[c] = headingDeg + ((x - W * 0.5) / pxPerDegX);
      }

      for (let b = maxBandIdx; b >= minBandIdx; b--) {
        const arr = data.bands[b];
        let anyVisible = false;
        const rawY = new Float32Array(cols);
        for (let c = 0; c < cols; c++) {
          const ang = sampleProfile(arr, colAz[c]);
          if (ang > clippedSkyAngle[c]) clippedSkyAngle[c] = ang;
          if (ang > -1.35) {
            anyVisible = true;
            rawY[c] = Math.min(H + 40, angleToY(ang));
          } else {
            rawY[c] = H + 40;
          }
        }
        if (anyVisible) {
          bandYs.set(b, smoothY(rawY));
        }
      }

      // 3. Paint bands back-to-front
      for (let b = maxBandIdx; b >= minBandIdx; b--) {
        const ptsY = bandYs.get(b);
        if (!ptsY) continue;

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
        ctx.lineWidth = b <= minBandIdx + 1 ? 1.4 : 1.05;
        ctx.lineJoin = 'round';
        ctx.stroke();
      }

      // 4. Crisp outer skyline stroke for active [minDistM..maxDistM]
      const rawSkyY = new Float32Array(cols);
      for (let c = 0; c < cols; c++) {
        rawSkyY[c] = clippedSkyAngle[c] > -1.35 ? angleToY(clippedSkyAngle[c]) : H + 40;
      }
      const skyY = smoothY(rawSkyY);
      ctx.beginPath();
      let skyDown = false;
      for (let c = 0; c < cols; c++) {
        if (skyY[c] < H + 30) {
          if (!skyDown) {
            ctx.moveTo(ptsX[c], skyY[c]);
            skyDown = true;
          } else {
            ctx.lineTo(ptsX[c], skyY[c]);
          }
        } else {
          skyDown = false;
        }
      }
      ctx.strokeStyle = theme.skylineStroke;
      ctx.lineWidth = 1.65;
      ctx.lineJoin = 'round';
      ctx.stroke();

      // 4b. Print subtle topo-style distance numbers directly along visible horizon/ridge lines
      this._renderRidgeDistances(ctx, {
        W,
        H,
        cols,
        ptsX,
        colAz,
        bandYs,
        minBandIdx,
        maxBandIdx,
        bandDists: data.bandDists,
        bandLimitsM: data.bandLimitsM,
        sampleNearest,
        distUnit,
        theme,
        dimmed: Boolean(this.selectedPeakKey),
      });

      // 5. Render top-horizon labels + clickable dots + pinned favourites (or focused selection spotlight!)
      this._renderPeakLabels(ctx, data.peaks, {
        W,
        H,
        cols,
        stepPx,
        skyY,
        headingDeg,
        fovDeg,
        pxPerDegX,
        angleToY,
        theme,
        minDistM: activeMinDistM,
        maxDistM: activeMaxDistM,
        distUnit,
        showHidden,
        pinnedMap,
      });
    }

    // 5b. Draw Sun & Moon sky markers (for effortless manual compass calibration!)
    if (celestial) {
      this._renderCelestialBodies(ctx, celestial, {
        W, H, headingDeg, fovDeg, pxPerDegX, horizonY, theme,
      });
    }

    // 6. Minimalist compass tape (including Sun/Moon alignment markers)
    this._renderCompassTape(ctx, W, headingDeg, fovDeg, pxPerDegX, theme, celestial);

    // 7. Center upright sightline tick
    const cx = Math.round(W * 0.5) + 0.5;
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(cx, 58);
    ctx.lineTo(cx, 70);
    ctx.stroke();

    ctx.restore();
  }

  // Stamp small contour-style distance numbers directly on each clearly visible ridge line
  _renderRidgeDistances(ctx, {
    W, H, cols, ptsX, colAz, bandYs, minBandIdx, maxBandIdx,
    bandDists, bandLimitsM, sampleNearest, distUnit, theme, dimmed,
  }) {
    const minFrontY = new Float32Array(cols);
    minFrontY.fill(H + 100);

    const placedTags = [];
    const marginCols = Math.max(12, Math.floor(cols * 0.09));
    const maxYAllowed = H - 86;
    const minYAllowed = 104;

    ctx.save();
    if (dimmed) ctx.globalAlpha = 0.42;
    ctx.font = '600 9.5px ui-monospace, "SF Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // Walk front-to-back so we know exactly which parts of each ridge aren't occluded by a closer ridge
    for (let b = minBandIdx; b <= maxBandIdx; b++) {
      const ys = bandYs.get(b);
      if (!ys) continue;

      // Find longest contiguous unoccluded run of ridge b clearly separated above closer ridges
      let bestLen = 0;
      let bestStart = -1;
      let curLen = 0;
      let curStart = -1;

      for (let c = marginCols; c < cols - marginCols; c++) {
        const y = ys[c];
        const visibleHere = y >= minYAllowed && y <= maxYAllowed && y < minFrontY[c] - 9;
        if (visibleHere) {
          if (curLen === 0) curStart = c;
          curLen++;
          if (curLen > bestLen) {
            bestLen = curLen;
            bestStart = curStart;
          }
        } else {
          curLen = 0;
        }
      }

      // Update frontmost silhouette envelope with band b
      for (let c = 0; c < cols; c++) {
        if (ys[c] < minFrontY[c]) minFrontY[c] = ys[c];
      }

      // Need at least ~52px of clean visible ridge to stamp a readable distance number
      if (bestLen < 26 || bestStart < 0) continue;

      const cMid = bestStart + Math.floor(bestLen * 0.5);
      const tx = ptsX[cMid];
      const ty = ys[cMid];

      // Avoid colliding with another ridge's distance tag
      let collides = false;
      for (const pt of placedTags) {
        if (Math.abs(tx - pt.x) < 52 && Math.abs(ty - pt.y) < 18) {
          collides = true;
          break;
        }
      }
      if (collides) continue;

      // Measure actual terrain distance on this ridge at cMid (fallback to band midpoint)
      let distM = bandDists && bandDists[b] ? sampleNearest(bandDists[b], colAz[cMid]) : 0;
      if (!distM || distM <= 0) {
        const lo = b === 0 ? 50 : (bandLimitsM[b - 1] || 0);
        const hi = bandLimitsM[b] || lo;
        distM = (lo + hi) * 0.5;
      }

      const label = formatDistance(distM, distUnit);
      const tw = ctx.measureText(label).width;

      // Local line tangent angle (clamped so digits stay comfortably readable)
      const cL = Math.max(0, cMid - 5);
      const cR = Math.min(cols - 1, cMid + 5);
      let angle = Math.atan2(ys[cR] - ys[cL], Math.max(1, ptsX[cR] - ptsX[cL]));
      angle = Math.max(-0.42, Math.min(0.42, angle));

      placedTags.push({ x: tx, y: ty });

      ctx.save();
      ctx.translate(tx, ty);
      ctx.rotate(angle);
      // Tiny clean knockout pill matching the fill right beneath the line so the stroke breaks crisply
      ctx.fillStyle = theme.sky;
      ctx.globalAlpha = dimmed ? 0.35 : 0.82;
      ctx.fillRect(-tw * 0.5 - 3, -6, tw + 6, 12);
      ctx.globalAlpha = dimmed ? 0.42 : 0.88;
      ctx.fillStyle = theme.ridgeTagText;
      ctx.fillText(label, 0, 0.5);
      ctx.restore();
    }

    ctx.restore();
  }

  _renderPeakLabels(ctx, peaks, {
    W, H, cols, stepPx, skyY, headingDeg, fovDeg, pxPerDegX, angleToY, theme,
    minDistM, maxDistM, distUnit = 'km', showHidden = false, pinnedMap = null,
  }) {
    if (!peaks || peaks.length === 0) return;

    const halfFov = fovDeg * 0.52;
    const minTopY = 96;
    const maxBottomY = H - 74;
    const hasSelection = Boolean(this.selectedPeakKey);
    const rangeScaleKm = Math.max(3, (maxDistM / 1000) * 0.35);

    const candidates = [];
    for (let i = 0; i < peaks.length; i++) {
      const p = peaks[i];
      const pinInfo = pinnedMap ? pinnedMap.get(featurePinId(p)) : null;
      const isPinned = Boolean(pinInfo);
      const pinAlwaysLabel = Boolean(pinInfo && pinInfo.alwaysShowName);

      // Pinned items remain discoverable even if currently hidden behind a ridge or outside range filters
      if (!isPinned) {
        if (p.occluded && !showHidden) continue;
        if (p.distM < minDistM || p.distM > maxDistM) continue;
        // In Auto-range tall-mountain views (>60 km), don't clutter with low non-skyline lowland villages beyond their own clear-air horizon
        if (p.clearHorizonM && p.distM > p.clearHorizonM && !p.onSkyline && (p.cat ?? 0) >= 5) continue;
      }

      const dAz = wrapDeltaDeg(p.azDeg, headingDeg);
      if (Math.abs(dAz) > halfFov) continue;

      const dotX = W * 0.5 + dAz * pxPerDegX;
      const rawDotY = angleToY(p.angleRad);
      if (rawDotY < minTopY + 24) continue;
      const dotY = Math.min(maxBottomY, rawDotY);

      const pKey = PanoramaRenderer.peakKey(p);
      const isSelected = Boolean(this.selectedPeakKey && pKey === this.selectedPeakKey);

      // Check whether this feature sits on the currently drawn outer horizon line
      const cIdx = Math.max(0, Math.min(cols - 1, Math.round(dotX / stepPx)));
      const localSkyY = skyY[cIdx];
      const onActiveHorizon = !p.occluded && (p.onSkyline || dotY <= localSkyY + 8);

      const distKm = p.distM / 1000.0;
      const cat = p.cat ?? 0;
      const proxBoost = 320.0 / (1.0 + distKm / rangeScaleKm);
      const skylineBoost = onActiveHorizon ? 220.0 : 0.0;
      const hiddenPenalty = p.occluded ? -125.0 : 0.0;
      const catBias =
        cat === 4 && p.meta && p.meta.s === 'lighthouse'
          ? 70
          : cat <= 3
            ? 65
            : cat === 4
              ? 45
              : cat === 6
                ? -15
                : -35;
      const dynamicScore = isSelected
        ? 1e9
        : isPinned
          ? 5e8 + (pinAlwaysLabel ? 1e7 : 0) + (p.imp || 0)
          : (p.imp || 0) * 0.72 + proxBoost + skylineBoost + catBias + hiddenPenalty;

      candidates.push({ peak: p, dotX, dotY, isSelected, isPinned, pinAlwaysLabel, onActiveHorizon, dynamicScore });
    }

    candidates.sort((a, b) => b.dynamicScore - a.dynamicScore);

    // Same-spot alias deduplication (never suppress selected or pinned items!)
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

    const placedBoxes = [];
    const labeledItems = [];
    const dotOnlyItems = [];
    const acceptedPeaks = [];
    const maxHorizonLabels = W < 440 ? 9 : 13;
    const maxDots = 120;
    let nonPinnedLabels = 0;

    // Pass 1: Decide labels vs clickable dots
    // - Focus mode (hasSelection): selected item + any pinned item with alwaysShowName=true; all others minimized
    // - Default mode (!hasSelection): pinned items with alwaysShowName=true + top-horizon points; others as clickable dots
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      const { peak: p, dotX, dotY, isSelected, isPinned, pinAlwaysLabel, onActiveHorizon } = cand;

      if (!isSelected && !isPinned && acceptedPeaks.some((ex) => isDuplicateSpot(p, ex))) continue;
      acceptedPeaks.push(p);

      const wantsLabel = isSelected
        ? true
        : pinAlwaysLabel
          ? true
          : !hasSelection && onActiveHorizon && nonPinnedLabels < maxHorizonLabels;

      if (wantsLabel) {
        const displayName = isPinned ? `★ ${p.name}` : p.name;
        const subText = formatFeatureSubtitle(p, distUnit);
        ctx.font = isSelected || isPinned
          ? `${p.occluded ? 'italic ' : ''}700 12px -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif`
          : '600 11.5px -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif';
        const titleW = ctx.measureText(displayName).width;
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
              boxX < b.x + b.w + 8 &&
              boxX + boxW + 8 > b.x &&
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

        if (chosenY === null && (isSelected || pinAlwaysLabel)) {
          chosenY = Math.max(minTopY, dotY - 62);
        }

        if (chosenY !== null) {
          placedBoxes.push({ x: boxX, y: chosenY, w: boxW, h: boxH });
          if (!isSelected && !isPinned) nonPinnedLabels++;
          const item = {
            peak: p,
            displayName,
            dotX,
            dotY,
            boxX,
            boxY: chosenY,
            boxW,
            boxH,
            subText,
            isSelected,
            isPinned,
            hasLabel: true,
          };
          labeledItems.push(item);
          this.renderedTargets.push(item);
          continue;
        }
      }

      if (dotOnlyItems.length < maxDots || isPinned) {
        const dotItem = { peak: p, dotX, dotY, hasLabel: false, isSelected: false, isPinned };
        dotOnlyItems.push(dotItem);
        this.renderedTargets.push(dotItem);
      }
    }

    // Pass 2: Draw clickable non-labelled dots (pinned dots stay vividly highlighted in gold!)
    for (let i = 0; i < dotOnlyItems.length; i++) {
      const it = dotOnlyItems[i];
      const isHidden = Boolean(it.peak.occluded);
      const isSecondary = (it.peak.cat ?? 0) >= 4;

      ctx.save();
      if (hasSelection && !it.isPinned) ctx.globalAlpha = 0.30;

      if (it.isPinned) {
        // Highlighted gold pin marker (even when "Always label" is turned off!)
        ctx.fillStyle = theme.pinSoft;
        ctx.beginPath();
        ctx.arc(it.dotX, it.dotY, 7.5, 0, Math.PI * 2);
        ctx.fill();
        if (isHidden) {
          const r = 3.8;
          ctx.fillStyle = theme.sky;
          ctx.strokeStyle = theme.pin;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(it.dotX, it.dotY - r);
          ctx.lineTo(it.dotX + r, it.dotY);
          ctx.lineTo(it.dotX, it.dotY + r);
          ctx.lineTo(it.dotX - r, it.dotY);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        } else {
          ctx.fillStyle = theme.pin;
          ctx.beginPath();
          ctx.arc(it.dotX, it.dotY, 3.6, 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (isHidden) {
        const r = hasSelection ? 2.2 : 2.8;
        ctx.fillStyle = theme.sky;
        ctx.strokeStyle = theme.hiddenText;
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(it.dotX, it.dotY - r);
        ctx.lineTo(it.dotX + r, it.dotY);
        ctx.lineTo(it.dotX, it.dotY + r);
        ctx.lineTo(it.dotX - r, it.dotY);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (isSecondary) {
        const r = hasSelection ? 2.0 : 2.6;
        ctx.fillStyle = theme.sky;
        ctx.strokeStyle = theme.dotSecondary;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.arc(it.dotX, it.dotY, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else {
        const r = hasSelection ? 2.0 : 2.7;
        ctx.fillStyle = theme.sky;
        ctx.beginPath();
        ctx.arc(it.dotX, it.dotY, r + 1.0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = theme.skylineStroke;
        ctx.beginPath();
        ctx.arc(it.dotX, it.dotY, r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // Pass 3: Draw vertical leader lines & markers for labelled items UNDERNEATH text
    for (let i = 0; i < labeledItems.length; i++) {
      const it = labeledItems[i];
      const isHidden = Boolean(it.peak.occluded);
      const isSecondary = (it.peak.cat ?? 0) >= 4;

      ctx.strokeStyle = it.isSelected
        ? theme.accent
        : it.isPinned
          ? theme.pin
          : isHidden
            ? theme.hiddenLine
            : theme.leaderLineSkyline;
      ctx.lineWidth = it.isSelected ? 1.6 : it.isPinned ? 1.35 : 1;
      if (isHidden && !it.isSelected) ctx.setLineDash([1.5, 4]);
      else if (isSecondary && !it.isSelected && !it.isPinned) ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(Math.round(it.dotX) + 0.5, it.dotY - 4);
      ctx.lineTo(Math.round(it.dotX) + 0.5, it.boxY + it.boxH + 2);
      ctx.stroke();
      if ((isHidden || isSecondary) && !it.isSelected) ctx.setLineDash([]);

      if (it.isSelected) {
        ctx.fillStyle = theme.accentSoft;
        ctx.beginPath();
        ctx.arc(it.dotX, it.dotY, 8.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = theme.accent;
        ctx.beginPath();
        ctx.arc(it.dotX, it.dotY, 3.8, 0, Math.PI * 2);
        ctx.fill();
      } else if (it.isPinned) {
        ctx.fillStyle = theme.pinSoft;
        ctx.beginPath();
        ctx.arc(it.dotX, it.dotY, 7.5, 0, Math.PI * 2);
        ctx.fill();
        if (isHidden) {
          const r = 3.6;
          ctx.fillStyle = theme.sky;
          ctx.strokeStyle = theme.pin;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(it.dotX, it.dotY - r);
          ctx.lineTo(it.dotX + r, it.dotY);
          ctx.lineTo(it.dotX, it.dotY + r);
          ctx.lineTo(it.dotX - r, it.dotY);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        } else {
          ctx.fillStyle = theme.pin;
          ctx.beginPath();
          ctx.arc(it.dotX, it.dotY, 3.5, 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (isSecondary) {
        ctx.fillStyle = theme.sky;
        ctx.strokeStyle = theme.skylineStroke;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.arc(it.dotX, it.dotY, 2.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.fillStyle = theme.skylineStroke;
        ctx.beginPath();
        ctx.arc(it.dotX, it.dotY, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Pass 4: Draw label halos & crisp text ON TOP
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let i = 0; i < labeledItems.length; i++) {
      const it = labeledItems[i];
      const isHidden = Boolean(it.peak.occluded);
      ctx.fillStyle = theme.labelHalo;
      ctx.fillRect(it.boxX - 2, it.boxY - 1, it.boxW + 4, it.boxH + 2);

      ctx.fillStyle = it.isSelected
        ? theme.accent
        : it.isPinned
          ? theme.pin
          : isHidden
            ? theme.hiddenText
            : theme.labelText;
      ctx.font = it.isSelected
        ? `${isHidden ? 'italic ' : ''}700 12.5px -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif`
        : it.isPinned
          ? `${isHidden ? 'italic ' : ''}700 12px -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif`
          : '600 11.5px -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif';
      ctx.fillText(it.displayName, it.boxX + it.boxW * 0.5, it.boxY + 1);

      ctx.fillStyle = isHidden ? theme.hiddenSub : theme.labelSub;
      ctx.font = `${isHidden ? 'italic ' : ''}500 9.8px ui-monospace, "SF Mono", Consolas, monospace`;
      ctx.fillText(it.subText, it.boxX + it.boxW * 0.5, it.boxY + 15);
    }
  }

  _renderCelestialBodies(ctx, celestial, { W, H, headingDeg, fovDeg, pxPerDegX, horizonY, theme }) {
    const halfFov = fovDeg * 0.54;
    const minSkyY = 108;
    const maxSkyY = Math.max(minSkyY + 24, Math.min(horizonY - 26, H * 0.44));

    const drawBody = (body, kind) => {
      if (!body || !body.visible) return;
      const dAz = wrapDeltaDeg(body.azDeg, headingDeg);
      if (Math.abs(dAz) > halfFov) return;

      const x = W * 0.5 + dAz * pxPerDegX;
      // Map solar/lunar elevation (0°..65°) gently into upper sky so high sun stays visible at its exact compass azimuth
      const frac = Math.max(0, Math.min(1, body.altDeg / 55));
      const y = maxSkyY - frac * (maxSkyY - minSkyY);

      ctx.save();
      // Subtle vertical compass-alignment guide hairline up to the compass tape
      ctx.strokeStyle = kind === 'sun' ? theme.sunSoft : theme.moonSoft;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 4]);
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, 85);
      ctx.lineTo(Math.round(x) + 0.5, y - 13);
      ctx.stroke();
      ctx.setLineDash([]);

      if (kind === 'sun') {
        // Minimalist geometric sun with crisp rays
        ctx.fillStyle = theme.sunSoft;
        ctx.beginPath();
        ctx.arc(x, y, 13, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = theme.sun;
        ctx.lineWidth = 1.3;
        for (let r = 0; r < 8; r++) {
          const ang = (r * Math.PI) / 4;
          ctx.beginPath();
          ctx.moveTo(x + Math.cos(ang) * 8.5, y + Math.sin(ang) * 8.5);
          ctx.lineTo(x + Math.cos(ang) * 11.5, y + Math.sin(ang) * 11.5);
          ctx.stroke();
        }
        ctx.fillStyle = theme.sun;
        ctx.beginPath();
        ctx.arc(x, y, 6.2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Minimalist moon showing real illuminated phase
        const r = 7;
        ctx.fillStyle = theme.moonSoft;
        ctx.beginPath();
        ctx.arc(x, y, 12, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = theme.sky;
        ctx.strokeStyle = theme.moon;
        ctx.lineWidth = 1.35;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        // Draw illuminated portion based on phase (0=new, 0.25=first quarter, 0.5=full, 0.75=last quarter)
        const p = body.phase ?? 0.5;
        if (p > 0.04 && p < 0.96) {
          ctx.save();
          ctx.beginPath();
          ctx.arc(x, y, r - 0.6, 0, Math.PI * 2);
          ctx.clip();
          ctx.fillStyle = theme.moon;
          const waxing = p <= 0.5;
          const k = Math.cos(p * 2 * Math.PI); // +1 at new, -1 at full
          ctx.beginPath();
          ctx.arc(x, y, r, waxing ? -Math.PI / 2 : Math.PI / 2, waxing ? Math.PI / 2 : -Math.PI / 2);
          ctx.ellipse(x, y, Math.abs(k) * r, r, 0, waxing ? Math.PI / 2 : -Math.PI / 2, waxing ? -Math.PI / 2 : Math.PI / 2, k > 0);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
      }

      // Clean compact azimuth & elevation tag directly beneath the Sun / Moon
      const brg = Math.round(body.azDeg) % 360;
      const altStr = `${body.altDeg >= 0 ? '+' : ''}${Math.round(body.altDeg)}°`;
      const tag = `${kind === 'sun' ? 'Sun' : 'Moon'} ${String(brg).padStart(3, '0')}° · ${altStr}`;
      ctx.font = '600 9.5px ui-monospace, "SF Mono", Consolas, monospace';
      const tw = ctx.measureText(tag).width;
      ctx.fillStyle = theme.labelHalo;
      ctx.fillRect(x - tw * 0.5 - 3, y + 14, tw + 6, 13);
      ctx.fillStyle = kind === 'sun' ? theme.sun : theme.moon;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(tag, x, y + 15.5);
      ctx.restore();
    };

    drawBody(celestial.moon, 'moon');
    drawBody(celestial.sun, 'sun');
  }

  _renderCompassTape(ctx, W, headingDeg, fovDeg, pxPerDegX, theme, celestial = null) {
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

    // Draw crisp Sun & Moon compass-tape alignment ticks whenever visible above horizon
    if (celestial) {
      const drawTapeMarker = (body, glyph, color) => {
        if (!body || !body.visible) return;
        const dAz = wrapDeltaDeg(body.azDeg, headingDeg);
        if (Math.abs(dAz) > fovDeg * 0.52) return;
        const x = W * 0.5 + dAz * pxPerDegX;
        ctx.fillStyle = color;
        ctx.font = '700 11px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
        ctx.fillText(glyph, x, tapeTop + 13);
      };
      drawTapeMarker(celestial.moon, '☾', theme.moon);
      drawTapeMarker(celestial.sun, '☀', theme.sun);
    }
  }
}
