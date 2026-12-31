// 100% offline Sun & Moon azimuth/elevation calculator (Jean Meeus / SunCalc precision)
// Used for live sky markers & compass-tape calibration ticks to manually orient phone compasses.

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;
const OBLIQUITY = 23.4397 * DEG;
const SIN_E = Math.sin(OBLIQUITY);
const COS_E = Math.cos(OBLIQUITY);

function toDaysSinceJ2000(date) {
  return date.getTime() / 86400000 - 10957.5;
}

function siderealTimeRad(d, lonDeg) {
  // Greenwich Mean Sidereal Time + East longitude (West is negative)
  return (280.16 + 360.9856235 * d + lonDeg) * DEG;
}

function eqToHorizontal(ra, dec, lst, latRad) {
  const H = lst - ra;
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const sinDec = Math.sin(dec);
  const cosDec = Math.cos(dec);
  const cosH = Math.cos(H);

  let alt = Math.asin(Math.max(-1, Math.min(1, sinLat * sinDec + cosLat * cosDec * cosH)));
  // Standard atmospheric refraction correction near horizon
  if (alt > -0.02) {
    alt += 0.0002967 / Math.tan(alt + 0.00312536 / (alt + 0.08901179));
  }

  // Azimuth measured clockwise from True North (0° = N, 90° = E, 180° = S, 270° = W)
  const azSouth = Math.atan2(Math.sin(H), cosH * sinLat - Math.tan(dec) * cosLat);
  const azDeg = ((azSouth * RAD) + 180 + 360) % 360;
  return { azDeg, altDeg: alt * RAD, altRad: alt };
}

function sunEclipticCoords(d) {
  const M = (357.5291 + 0.98560028 * d) * DEG;
  const C = (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M)) * DEG;
  const P = 102.9372 * DEG;
  const L = M + C + P + Math.PI;
  const ra = Math.atan2(Math.sin(L) * COS_E, Math.cos(L));
  const dec = Math.asin(Math.sin(L) * SIN_E);
  return { ra, dec, eclLon: L };
}

function moonEclipticCoords(d) {
  const L = (218.316 + 13.176396 * d) * DEG; // Mean ecliptic longitude
  const M = (134.963 + 13.064993 * d) * DEG; // Mean anomaly
  const F = (93.272 + 13.229350 * d) * DEG;  // Mean distance from ascending node

  const lon = L + 6.289 * DEG * Math.sin(M);
  const lat = 5.128 * DEG * Math.sin(F);

  const sinLon = Math.sin(lon), cosLon = Math.cos(lon);
  const sinLat = Math.sin(lat), cosLat = Math.cos(lat);

  const ra = Math.atan2(sinLon * COS_E - Math.tan(lat) * SIN_E, cosLon);
  const dec = Math.asin(sinLat * COS_E + cosLat * SIN_E * sinLon);
  return { ra, dec, eclLon: lon };
}

export function getCelestialPositions(date, latDeg, lonDeg) {
  const d = toDaysSinceJ2000(date);
  const latRad = latDeg * DEG;
  const lst = siderealTimeRad(d, lonDeg);

  const sunEq = sunEclipticCoords(d);
  const sunHor = eqToHorizontal(sunEq.ra, sunEq.dec, lst, latRad);

  const moonEq = moonEclipticCoords(d);
  const moonHor = eqToHorizontal(moonEq.ra, moonEq.dec, lst, latRad);

  // Lunar phase angle (0 = New, 0.5 = Full, 1 = New) and illuminated fraction
  const elong = ((moonEq.eclLon - sunEq.eclLon) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
  const phase = elong / (2 * Math.PI);
  const illumination = 0.5 * (1 - Math.cos(elong));

  return {
    sun: {
      ...sunHor,
      visible: sunHor.altDeg > -1.0,
    },
    moon: {
      ...moonHor,
      phase,
      illumination,
      visible: moonHor.altDeg > -1.0,
    },
  };
}
