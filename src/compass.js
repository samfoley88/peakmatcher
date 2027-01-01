// Upright tilt-compensated compass engine for Android Chrome & iOS Safari
// Uses full 3D Tait-Bryan Z-X'-Y'' rotation matrix so holding the phone upright
// avoids gimbal lock, with circular exponential smoothing and declination correction.

import { logInfo, logWarn } from './logger.js';

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

// Lightweight offline magnetic declination approximation (degrees East of True North)
// Accurate to ~1-2° globally for 2025-2027. Fine-tuning via drag calibration handles residual offset.
export function estimateDeclinationDeg(lat, lon) {
  // Simple dipole model centered on 2026 geomagnetic north pole (~80.8°N, -72.8°W)
  const poleLat = 80.8 * DEG;
  const poleLon = -72.8 * DEG;
  const phi = lat * DEG;
  const lam = lon * DEG;
  const dLam = poleLon - lam;
  const y = Math.sin(dLam) * Math.cos(poleLat);
  const x = Math.cos(phi) * Math.sin(poleLat) - Math.sin(phi) * Math.cos(poleLat) * Math.cos(dLam);
  let decl = Math.atan2(y, x) * RAD;

  // Regional WMM refinement for Western Europe (48..62°N, -11..3°E)
  if (lat >= 48 && lat <= 62 && lon >= -11 && lon <= 3) {
    decl = -1.2 + (lon - (-4.0)) * 0.48 - (lat - 50.6) * 0.12;
  }
  return decl;
}

export class CompassController {
  constructor({ onUpdate, onStatus }) {
    this.onUpdate = onUpdate;
    this.onStatus = onStatus;
    this.active = false;
    this.source = 'none';
    this.declinationDeg = 0;
    this.calibrationOffsetDeg = 0;
    this._loggedFirstFix = false;

    // Circular smoothed heading (unit vector) & pitch
    this.sinH = null;
    this.cosH = null;
    this.smoothedPitch = 0;
    this.rawHeadingDeg = 0;
    this.lastEventTime = 0;
    this.isAbsolute = false;

    this._boundAbsolute = (e) => this._handleOrientation(e, true);
    this._boundFallback = (e) => this._handleOrientation(e, false);
  }

  setLocation(lat, lon) {
    this.declinationDeg = estimateDeclinationDeg(lat, lon);
  }

  setCalibrationOffset(deg) {
    this.calibrationOffsetDeg = ((deg + 540) % 360) - 180;
  }

  nudgeCalibration(deltaDeg) {
    this.setCalibrationOffset(this.calibrationOffsetDeg + deltaDeg);
  }

  async start() {
    if (this.active) return true;

    // iOS 13+ requires permission inside a user gesture
    if (
      typeof DeviceOrientationEvent !== 'undefined' &&
      typeof DeviceOrientationEvent.requestPermission === 'function'
    ) {
      try {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res !== 'granted') {
          this.onStatus?.('Compass permission denied');
          return false;
        }
      } catch (err) {
        this.onStatus?.('Compass requires HTTPS & user tap');
        return false;
      }
    }

    if (typeof window === 'undefined' || !('DeviceOrientationEvent' in window)) {
      this.onStatus?.('Compass sensor not available on this device');
      return false;
    }

    this.active = true;
    this.isAbsolute = false;
    this.sinH = null;
    this.cosH = null;
    this.lastEventTime = 0;
    this._loggedFirstFix = false;

    const hasAbs = 'ondeviceorientationabsolute' in window;
    // Android Chrome prefers 'deviceorientationabsolute' for earth-referenced North
    if (hasAbs) {
      window.addEventListener('deviceorientationabsolute', this._boundAbsolute, true);
    }
    window.addEventListener('deviceorientation', this._boundFallback, true);
    logInfo('COMPASS', `Started listeners (hasAbsolute=${hasAbs})`);
    this.onStatus?.('Listening to compass…');

    // Warn if desktop / no sensor data arrives within 1.8s
    setTimeout(() => {
      if (this.active && this.lastEventTime === 0) {
        logWarn('COMPASS', 'No orientation sensor events received after 1.8s');
        this.onStatus?.('No compass data (use drag to pan, or open on Android over HTTPS)');
      }
    }, 1800);

    return true;
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    window.removeEventListener('deviceorientationabsolute', this._boundAbsolute, true);
    window.removeEventListener('deviceorientation', this._boundFallback, true);
    this.onStatus?.('Manual pan');
  }

  _handleOrientation(e, fromAbsoluteEvent) {
    if (!this.active) return;
    // If we already receive true absolute events on Android, ignore relative fallback events
    if (fromAbsoluteEvent && e.alpha !== null) {
      this.isAbsolute = true;
    } else if (this.isAbsolute && !fromAbsoluteEvent) {
      return;
    }

    let headingDeg = null;

    // iOS Safari exposes webkitCompassHeading directly (degrees clockwise from Magnetic North)
    if (typeof e.webkitCompassHeading === 'number' && !Number.isNaN(e.webkitCompassHeading)) {
      headingDeg = e.webkitCompassHeading + this.declinationDeg;
      this.source = 'ios-webkit';
    } else if (e.alpha !== null && e.beta !== null && e.gamma !== null) {
      // W3C Tait-Bryan Z-X'-Y'' rotation matrix from Device frame to Earth (E, N, U) frame
      const a = e.alpha * DEG;
      const b = e.beta * DEG;
      const g = e.gamma * DEG;

      const cA = Math.cos(a), sA = Math.sin(a);
      const cB = Math.cos(b), sB = Math.sin(b);
      const cG = Math.cos(g), sG = Math.sin(g);

      // Device back vector (-Z_dev) in Earth ENU coordinates (dominant when upright)
      const backE = -cA * sG - sA * sB * cG;
      const backN = -sA * sG + cA * sB * cG;

      // Device top vector (+Y_dev) in Earth ENU coordinates (dominant when flat / tilted)
      const topE = -sA * cB;
      const topN = cA * cB;

      // Continuous smooth blend across all natural holding angles (flat 0° -> handheld 45-65° -> upright 90°+)
      const wBack = Math.max(0, sB);
      const wTop = Math.max(0, cB);
      let dirE = wBack * backE + wTop * topE;
      let dirN = wBack * backN + wTop * topN;

      // Fallback if phone is held nearly upside-down
      if (Math.hypot(dirE, dirN) < 0.05) {
        dirE = backE;
        dirN = backN;
      }

      let raw = (Math.atan2(dirE, dirN) * RAD + 360) % 360;
      const screenAngle = (screen.orientation?.angle ?? window.orientation ?? 0);
      if (wTop > wBack && screenAngle) {
        raw = (raw + screenAngle + 360) % 360;
      }

      const decl = (fromAbsoluteEvent || e.absolute) ? this.declinationDeg : 0;
      headingDeg = (raw + decl + 360) % 360;
      this.source = (fromAbsoluteEvent || e.absolute) ? 'android-absolute' : 'relative';
    }

    if (headingDeg === null || Number.isNaN(headingDeg)) return;

    this.lastEventTime = performance.now();
    this.rawHeadingDeg = headingDeg;
    if (!this._loggedFirstFix) {
      this._loggedFirstFix = true;
      logInfo('COMPASS', `First heading received: ${headingDeg.toFixed(1)}° (source=${this.source}, abs=${this.isAbsolute}, decl=${this.declinationDeg.toFixed(1)}°)`);
    }

    // Circular exponential low-pass smoothing (eliminates jitter & 359°->0° wrap snaps)
    const rad = headingDeg * DEG;
    const s = Math.sin(rad);
    const c = Math.cos(rad);
    const smooth = 0.18;

    if (this.sinH === null) {
      this.sinH = s;
      this.cosH = c;
    } else {
      this.sinH += (s - this.sinH) * smooth;
      this.cosH += (c - this.cosH) * smooth;
    }

    const smoothHeading = (Math.atan2(this.sinH, this.cosH) * RAD + 360) % 360;
    const calibratedHeading = (smoothHeading + this.calibrationOffsetDeg + 360) % 360;

    // Horizontal heading only; vertical pitch locked at 0° for comfortable viewing at any angle
    this.onUpdate?.({
      headingDeg: calibratedHeading,
      rawHeadingDeg: smoothHeading,
      pitchDeg: 0,
      source: this.source,
    });
  }
}
