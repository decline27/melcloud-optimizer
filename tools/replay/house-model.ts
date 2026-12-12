/**
 * House model harness: fits a first-order room model and a heating-energy model on archived
 * hours, and measures them on held-out whole days against naive baselines. It reports no fitted
 * numbers until there is enough data, and says plainly when the model does not beat the
 * baseline. No money what-ifs should be built on it until it does.
 *
 *  Room:   room(t+1) - room(t) = a * heatKWh(t) - b * (room(t) - outdoor(t)) + c
 *          judged by simulating 1, 3 and 6 hours ahead from the actual room, with the actual heat
 *          and outdoor temperature, against "the room stays where it is".
 *  Energy: heatKWh = p + q * max(0, base - outdoor), over normal (mode 'none') hours, against
 *          the training mean.
 *
 * Sun: when hourly sun values are given (sun.ts), the room model is refitted with a fourth term,
 *          + d * sun(t), and both are scored on the same held-out hours, so the report shows
 *          whether sun explains room changes the heat does not.
 *
 * Only hours with the hot-water split (archived from 3 Dec 2026) are used: house heat is the
 * hour's kWh minus its hot-water part. The room sensor steps 0.5 °C; hourly means soften that,
 * but expect a floor on the error.
 */

import type { ArchiveHour } from '../../src/util/heating-archive';
import { SCORECARD_CONSTANTS } from '../../src/constants';
import { Calendar } from './prices';
import { localDayStartMs } from '../../src/util/run-price-ledger';

const HOUR_MS = 3600000;
export const HORIZONS = [1, 3, 6] as const;

export interface HarnessOptions {
  /** Days with enough usable hours needed in total; every third such day is held out. */
  minDays: number;
  /** Usable hours a day needs to count. */
  minHoursPerDay: number;
  /** Polls an hour needs (12 at the 5-minute poll). */
  minPolls: number;
}

export const DEFAULT_HARNESS: HarnessOptions = { minDays: 12, minHoursPerDay: 20, minPolls: 10 };

interface Usable {
  startMs: number;
  roomC: number;
  outdoorC: number;
  heatKWh: number;
  mode: ArchiveHour['mode'];
  day: number;
  /** Sun proxy for the hour; null when unknown (sun up, cloud cover missing). */
  sun: number | null;
}

export interface SunScore { n: number; sunMae: number; baseMae: number; naiveMae: number }

export interface SunResult {
  d: number;
  /** Training rows with a known sun value. */
  trainRows: number;
  horizons: Record<string, SunScore>;
  /** True when adding sun lowers the error at every horizon. */
  improves: boolean;
}

export interface HorizonScore { n: number; modelMae: number; naiveMae: number }

export type HarnessResult =
  | { status: 'not_enough_data'; usableDays: number; needDays: number; usableHours: number }
  | {
    status: 'ok';
    trainDays: number;
    testDays: number;
    room: { a: number; b: number; c: number; horizons: Record<string, HorizonScore>; beatsNaive: boolean };
    /** Null when no sun values were given or they were too few to fit. */
    sun: SunResult | null;
    energy: { p: number; q: number; n: number; modelMae: number; meanMae: number; beatsMean: boolean } | null;
  };

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Least squares via the normal equations; null when singular. */
export function leastSquares(X: number[][], y: number[]): number[] | null {
  const k = X[0]?.length ?? 0;
  if (k === 0 || X.length < k) return null;
  const A = Array.from({ length: k }, () => new Array(k + 1).fill(0));
  for (let r = 0; r < X.length; r++) {
    for (let i = 0; i < k; i++) {
      for (let j = 0; j < k; j++) A[i][j] += X[r][i] * X[r][j];
      A[i][k] += X[r][i] * y[r];
    }
  }
  for (let col = 0; col < k; col++) {
    let pivot = col;
    for (let r = col + 1; r < k; r++) if (Math.abs(A[r][col]) > Math.abs(A[pivot][col])) pivot = r;
    if (Math.abs(A[pivot][col]) < 1e-12) return null;
    [A[col], A[pivot]] = [A[pivot], A[col]];
    for (let r = 0; r < k; r++) {
      if (r === col) continue;
      const f = A[r][col] / A[col][col];
      for (let c = col; c <= k; c++) A[r][c] -= f * A[col][c];
    }
  }
  return A.map((row, i) => row[k] / row[i]);
}

function usableHours(hours: ArchiveHour[], cal: Calendar, opts: HarnessOptions, sun?: Map<number, number | null>): Usable[] {
  return hours
    .filter(h => h.polls >= opts.minPolls && isNum(h.roomC) && isNum(h.outdoorC) && isNum(h.kWh) && isNum(h.hotWaterKWh))
    .map(h => ({
      startMs: h.startMs,
      roomC: h.roomC as number,
      outdoorC: h.outdoorC as number,
      heatKWh: Math.max(0, (h.kWh as number) - (h.hotWaterKWh as number)),
      mode: h.mode,
      day: localDayStartMs(h.startMs, cal.tzOffsetHours, cal.useDst),
      sun: sun?.get(h.startMs) ?? null
    }))
    .sort((a, b) => a.startMs - b.startMs);
}

const mae = (errs: number[]) => (errs.length ? errs.reduce((s, e) => s + Math.abs(e), 0) / errs.length : NaN);

export function runHarness(
  hours: ArchiveHour[],
  cal: Calendar,
  opts: HarnessOptions = DEFAULT_HARNESS,
  sun?: Map<number, number | null>
): HarnessResult {
  const usable = usableHours(hours, cal, opts, sun);
  const perDay = new Map<number, number>();
  for (const u of usable) perDay.set(u.day, (perDay.get(u.day) ?? 0) + 1);
  const days = [...perDay.entries()].filter(([, n]) => n >= opts.minHoursPerDay).map(([d]) => d).sort((a, b) => a - b);
  if (days.length < opts.minDays) {
    return { status: 'not_enough_data', usableDays: days.length, needDays: opts.minDays, usableHours: usable.length };
  }
  const testDays = new Set(days.filter((_, i) => i % 3 === 2));
  const trainDays = new Set(days.filter(d => !testDays.has(d)));
  const byStart = new Map(usable.map(u => [u.startMs, u]));
  const next = (u: Usable) => byStart.get(u.startMs + HOUR_MS);

  // Room model, fitted on one-step changes within training days.
  const X: number[][] = [];
  const y: number[] = [];
  for (const u of usable) {
    const n = next(u);
    if (!n || !trainDays.has(u.day)) continue;
    X.push([u.heatKWh, -(u.roomC - u.outdoorC), 1]);
    y.push(n.roomC - u.roomC);
  }
  const fit = leastSquares(X, y);
  if (!fit) return { status: 'not_enough_data', usableDays: days.length, needDays: opts.minDays, usableHours: usable.length };
  const [a, b, c] = fit;

  const horizons: Record<string, HorizonScore> = {};
  for (const k of HORIZONS) {
    const modelErr: number[] = [];
    const naiveErr: number[] = [];
    for (const u of usable) {
      if (!testDays.has(u.day)) continue;
      let room = u.roomC;
      let cur: Usable | undefined = u;
      for (let j = 0; j < k && cur; j++) {
        room += a * cur.heatKWh - b * (room - cur.outdoorC) + c;
        cur = next(cur);
      }
      if (!cur) continue;
      modelErr.push(room - cur.roomC);
      naiveErr.push(u.roomC - cur.roomC);
    }
    horizons[`${k}h`] = { n: modelErr.length, modelMae: mae(modelErr), naiveMae: mae(naiveErr) };
  }
  const beatsNaive = Object.values(horizons).every(s => s.n > 0 && s.modelMae < s.naiveMae);
  const sunResult = sun ? fitSun(usable, next, trainDays, testDays, [a, b, c]) : null;

  // Energy model over normal hours.
  const base = SCORECARD_CONSTANTS.WEATHER_BASE_C;
  const normal = usable.filter(u => u.mode === 'none');
  const train = normal.filter(u => trainDays.has(u.day));
  const test = normal.filter(u => testDays.has(u.day));
  const eFit = leastSquares(train.map(u => [1, Math.max(0, base - u.outdoorC)]), train.map(u => u.heatKWh));
  let energy: Extract<HarnessResult, { status: 'ok' }>['energy'] = null;
  if (eFit && test.length > 0) {
    const [p, q] = eFit;
    const mean = train.reduce((s, u) => s + u.heatKWh, 0) / train.length;
    const modelMae = mae(test.map(u => p + q * Math.max(0, base - u.outdoorC) - u.heatKWh));
    const meanMae = mae(test.map(u => mean - u.heatKWh));
    energy = { p, q, n: test.length, modelMae, meanMae, beatsMean: modelMae < meanMae };
  }

  return { status: 'ok', trainDays: trainDays.size, testDays: testDays.size, room: { a, b, c, horizons, beatsNaive }, sun: sunResult, energy };
}

/** Minimum training rows with a known sun value before the sun term is fitted. */
const MIN_SUN_ROWS = 48;

/**
 * Refits the room model with a sun term on the training rows whose sun is known, then simulates
 * both models over held-out starts whose every step has a known sun value.
 */
function fitSun(
  usable: Usable[],
  next: (u: Usable) => Usable | undefined,
  trainDays: Set<number>,
  testDays: Set<number>,
  base: [number, number, number]
): SunResult | null {
  const X: number[][] = [];
  const y: number[] = [];
  for (const u of usable) {
    const n = next(u);
    if (!n || !trainDays.has(u.day) || u.sun === null) continue;
    X.push([u.heatKWh, -(u.roomC - u.outdoorC), 1, u.sun]);
    y.push(n.roomC - u.roomC);
  }
  if (X.length < MIN_SUN_ROWS) return null;
  const fit = leastSquares(X, y);
  if (!fit) return null;
  const [a, b, c, d] = fit;
  const [a0, b0, c0] = base;

  const horizons: Record<string, SunScore> = {};
  for (const k of HORIZONS) {
    const sunErr: number[] = [];
    const baseErr: number[] = [];
    const naiveErr: number[] = [];
    for (const u of usable) {
      if (!testDays.has(u.day)) continue;
      let roomSun = u.roomC;
      let roomBase = u.roomC;
      let cur: Usable | undefined = u;
      let known = true;
      for (let j = 0; j < k && cur; j++) {
        if (cur.sun === null) { known = false; break; }
        roomSun += a * cur.heatKWh - b * (roomSun - cur.outdoorC) + c + d * cur.sun;
        roomBase += a0 * cur.heatKWh - b0 * (roomBase - cur.outdoorC) + c0;
        cur = next(cur);
      }
      if (!known || !cur) continue;
      sunErr.push(roomSun - cur.roomC);
      baseErr.push(roomBase - cur.roomC);
      naiveErr.push(u.roomC - cur.roomC);
    }
    horizons[`${k}h`] = { n: sunErr.length, sunMae: mae(sunErr), baseMae: mae(baseErr), naiveMae: mae(naiveErr) };
  }
  const improves = Object.values(horizons).every(s => s.n > 0 && s.sunMae < s.baseMae);
  return { d, trainRows: X.length, horizons, improves };
}
