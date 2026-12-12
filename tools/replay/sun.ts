/**
 * Sun proxy for the replay bench: how much sun an hour had, from the sun's height (computed from
 * place and time, no data needed) and the cloud cover the app records with each hourly run.
 *
 *   sun = max(0, sin(elevation at mid-hour)) x (1 - 0.75 x (cloud/100)^3.4)
 *
 * The cloud factor is Kasten & Czeplak's (1980). 1.0 means a clear sky with the sun straight
 * overhead, so a clear Swedish December noon reads about 0.2. It is a proxy for the order of
 * the hours, not a measured irradiance, and windows facing away from the sun are not modelled.
 */

const RAD = Math.PI / 180;

/** Solar elevation in degrees (NOAA low-precision formulas, error well under 1 degree). */
export function solarElevationDeg(ms: number, latDeg: number, lonDeg: number): number {
  const d = ms / 86400000 + 2440587.5 - 2451545.0; // days since J2000.0
  const g = (357.529 + 0.98560028 * d) * RAD; // mean anomaly
  const q = 280.459 + 0.98564736 * d; // mean longitude, degrees
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD; // ecliptic longitude
  const e = (23.439 - 0.00000036 * d) * RAD; // obliquity
  const decl = Math.asin(Math.sin(e) * Math.sin(L));
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const gmstHours = (18.697374558 + 24.06570982441908 * d) % 24;
  const hourAngle = ((gmstHours * 15 + lonDeg) * RAD) - ra;
  const lat = latDeg * RAD;
  const sinAlt = Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(hourAngle);
  return Math.asin(Math.max(-1, Math.min(1, sinAlt))) / RAD;
}

/**
 * The hour's sun proxy, or null when it cannot be told: the sun was up and the cloud cover for
 * the hour is unknown. With the sun down it is 0 whatever the cloud.
 */
export function sunProxy(hourStartMs: number, latDeg: number, lonDeg: number, cloudPct: number | null): number | null {
  const elev = solarElevationDeg(hourStartMs + 1800000, latDeg, lonDeg);
  const s = Math.max(0, Math.sin(elev * RAD));
  if (s === 0) return 0;
  if (cloudPct === null || !Number.isFinite(cloudPct)) return null;
  const c = Math.max(0, Math.min(100, cloudPct)) / 100;
  return s * (1 - 0.75 * Math.pow(c, 3.4));
}
