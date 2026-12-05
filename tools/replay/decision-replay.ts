/**
 * Decision replay: runs the app's own price window and coast decision (price-shift.ts) over the
 * archived hours, and checks the result against what each hourly run recorded (room, target,
 * price thresholds and coast code, archived since 2 Dec 2026).
 *
 * Scoring is teacher-forced: each hour starts from the coast state the recorded codes imply, so
 * one early miss does not cascade. `replayFree` keeps its own state instead, for what-ifs; it
 * still takes the room as recorded, so it counts decisions, not money (that needs the house model).
 *
 * Limits, by design: the comfort and flow boosts are not replayed (a boost hour is read as
 * "boost running"); `write_limit` (a start the setpoint constraints stopped) is scored as a start.
 */

import {
  classifyPriceWindow,
  CoastState,
  decideCoast,
  PriceShiftSettings,
  PriceWindow
} from '../../src/services/price-shift';
import { gridFeeOnTopOfPrices, SettingsLoader } from '../../src/services/settings-loader';
import { learnedCoastHours, JournalEvent } from '../../src/util/heating-journal';
import { PRICE_SHIFT_CONSTANTS } from '../../src/constants';
import type { ArchiveHour } from '../../src/util/heating-archive';
import { Calendar, knownPricesAt } from './prices';

const HOUR_MS = 3600000;
/** The hourly run starts a few minutes past the hour. */
const RUN_OFFSET_MS = 5 * 60000;
const EPS = 1e-3;

export interface ReplayConfig {
  shift: PriceShiftSettings;
  gridFee: number;
  gateOffsetC: number;
  gridStepC: number;
  reactMinutes: number;
  calendar: Calendar;
  tomorrowFromLocalHour: number;
}

type Scalar = string | number | boolean | null;

/** Replay settings through the app's own loader, so defaults and limits match the app. */
export function configFromSettings(values: Record<string, Scalar>, tomorrowFromLocalHour: number): ReplayConfig {
  const store = { get: (k: string) => values[k] ?? undefined, set: () => undefined };
  const quiet = { log: () => undefined, error: () => undefined, warn: () => undefined, info: () => undefined, debug: () => undefined };
  const loader = new SettingsLoader({ settings: store } as never, quiet as never);
  const constraints = loader.loadConstraintSettings();
  const tz = Number(values.time_zone_offset);
  return {
    shift: loader.loadPriceShiftSettings(),
    gridFee: gridFeeOnTopOfPrices(store),
    gateOffsetC: constraints.curveGateOffset,
    gridStepC: constraints.tempStepMax,
    reactMinutes: constraints.minSetpointChangeMinutes,
    calendar: { tzOffsetHours: Number.isFinite(tz) ? tz : 1, useDst: values.use_dst === true },
    tomorrowFromLocalHour
  };
}

export interface HourVerdict {
  startMs: number;
  recordedCode: string | null;
  replayCode: string | null;
  replayReason: string;
  recordedThresholds: [number | null, number | null];
  replayThresholds: [number | null, number | null];
  thresholdsMatch: boolean | null;
  codeMatch: boolean;
}

export interface ReplayResult {
  fromMs: number;
  scored: number;
  skipped: Record<string, number>;
  thresholdsCompared: number;
  thresholdsMatched: number;
  codesMatched: number;
  /** recorded code -> replay code -> count */
  confusion: Record<string, Record<string, number>>;
  mismatches: HourVerdict[];
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function windowAt(hours: ArchiveHour[], nowMs: number, events: JournalEvent[], cfg: ReplayConfig): { window: PriceWindow; coveredToMs: number } {
  const known = knownPricesAt(hours, nowMs, cfg.calendar, cfg.tomorrowFromLocalHour);
  const coastHours = learnedCoastHours(
    events.filter(e => e.atMs < nowMs),
    PRICE_SHIFT_CONSTANTS.DEFAULT_COAST_HOURS,
    PRICE_SHIFT_CONSTANTS.COAST_HOURS_SAMPLES
  );
  const window = classifyPriceWindow(known.prices, nowMs, {
    horizonHours: cfg.shift.horizonHours,
    cheapShare: cfg.shift.cheapShare,
    gridFee: cfg.gridFee,
    preheatMinRatio: cfg.shift.preheatMinRatio,
    preheatMaxHours: cfg.shift.preheatMaxHours,
    coastHours,
    coastRecoveryHours: cfg.shift.coastRecoveryHours
  });
  return { window, coveredToMs: known.toMs };
}

/** The coast state the recorded codes imply at the start of hour `i`. */
export function recordedStateBefore(hours: ArchiveHour[], i: number, cfg: ReplayConfig): CoastState {
  const prev = hours[i - 1];
  if (!prev || prev.startMs !== hours[i].startMs - HOUR_MS) return { active: false };
  if (prev.coastCode === 'end_failed' || prev.coastCode === 'blocked') return { active: false, blockedUntilNotExpensive: true };
  if (prev.coastCode !== 'start' && prev.coastCode !== 'hold') return { active: false };
  // Walk back to the hour the coast started.
  let s = i - 1;
  while (s > 0 && hours[s].coastCode === 'hold' && hours[s - 1].startMs === hours[s].startMs - HOUR_MS) s -= 1;
  const start = hours[s];
  if (start.coastCode !== 'start' || !isNum(start.runRoomC) || !isNum(start.runTargetC)) return { active: false };
  const step = cfg.gridStepC > 0 ? cfg.gridStepC : 0.5;
  return {
    active: true,
    startedAtMs: start.startMs + RUN_OFFSET_MS,
    startRoomC: start.runRoomC,
    restoreTargetC: start.runTargetC,
    coastTargetC: Math.floor((start.runRoomC - cfg.gateOffsetC) / step + 1e-6) * step
  };
}

function decide(hours: ArchiveHour[], i: number, previous: CoastState, window: PriceWindow, cfg: ReplayConfig, roomC: number, targetC: number) {
  const h = hours[i];
  const prev = hours[i - 1] && hours[i - 1].startMs === h.startMs - HOUR_MS ? hours[i - 1] : null;
  // The run reads the device as it was at the end of the previous hour.
  const zoneMode = prev?.zoneMode ?? h.zoneMode ?? undefined;
  // The hour a coast started holds the polls from before the start too (and the minutes the unit
  // takes to stop), so it says nothing about whether the coast stopped the unit: use this hour's
  // own polls then (4 Dec 2026 09:00: 3 heating polls before the 08:05 start read as a failure).
  const heatSource = prev && prev.coastCode !== 'start' ? prev : h;
  const zoneHeating = (heatSource.heatPolls ?? 0) > 0;
  const boostActive = prev?.mode === 'boost' || prev?.mode === 'preheat';
  if (!cfg.shift.coastEnabled && !previous.active && !previous.blockedUntilNotExpensive) return null;
  return decideCoast({
    nowMs: h.startMs + RUN_OFFSET_MS,
    zoneMode,
    zoneHeating,
    roomC,
    currentTargetC: targetC,
    comfortMinC: h.comfortMinC ?? NaN,
    comfortMaxC: h.comfortMaxC ?? NaN,
    gateOffsetC: cfg.gateOffsetC,
    gridStepC: cfg.gridStepC,
    boostActive,
    reactMinutes: cfg.reactMinutes,
    window
  }, previous, cfg.shift);
}

/**
 * Scores every hour from `fromMs` that has a run record, prices covering what the app knew, and
 * a comfort band. `fromMs` should be the last settings or build change: the snapshot holds only
 * the current settings.
 */
export function replayRecordedHours(hoursIn: ArchiveHour[], events: JournalEvent[], cfg: ReplayConfig, fromMs: number): ReplayResult {
  const hours = [...hoursIn].sort((a, b) => a.startMs - b.startMs);
  const lastPricedEnd = hours.filter(h => h.price !== null).reduce((m, h) => Math.max(m, h.startMs + HOUR_MS), -Infinity);
  const result: ReplayResult = {
    fromMs, scored: 0, skipped: {}, thresholdsCompared: 0, thresholdsMatched: 0, codesMatched: 0, confusion: {}, mismatches: []
  };
  const skip = (why: string) => { result.skipped[why] = (result.skipped[why] ?? 0) + 1; };

  for (let i = 0; i < hours.length; i++) {
    const h = hours[i];
    if (h.startMs < fromMs) continue;
    if (!isNum(h.runRoomC) || !isNum(h.runTargetC)) { skip('no run record'); continue; }
    if (!isNum(h.comfortMinC) || !isNum(h.comfortMaxC)) { skip('no comfort band'); continue; }
    const nowMs = h.startMs + RUN_OFFSET_MS;
    const { window, coveredToMs } = windowAt(hours, nowMs, events, cfg);
    if (coveredToMs > lastPricedEnd) { skip('prices the app knew run past the archive'); continue; }

    const previous = recordedStateBefore(hours, i, cfg);
    const decision = decide(hours, i, previous, window, cfg, h.runRoomC, h.runTargetC);
    const replayCode = decision?.code ?? null;
    const recordedCode = h.coastCode;
    const codeMatch = replayCode === recordedCode || (recordedCode === 'write_limit' && replayCode === 'start');

    const hasRecordedThresholds = isNum(h.cheapAtOrBelow) || isNum(h.expensiveAtOrAbove);
    const same = (a: number | null, b: number | null) => (a === null && b === null) || (isNum(a) && isNum(b) && Math.abs(a - b) < EPS);
    const thresholdsMatch = hasRecordedThresholds
      ? same(h.cheapAtOrBelow, window.cheapAtOrBelow) && same(h.expensiveAtOrAbove, window.expensiveAtOrAbove)
      : null;

    result.scored += 1;
    if (thresholdsMatch !== null) {
      result.thresholdsCompared += 1;
      if (thresholdsMatch) result.thresholdsMatched += 1;
    }
    if (codeMatch) result.codesMatched += 1;
    const rk = recordedCode ?? '(none)';
    const pk = replayCode ?? '(none)';
    result.confusion[rk] = result.confusion[rk] ?? {};
    result.confusion[rk][pk] = (result.confusion[rk][pk] ?? 0) + 1;
    if (!codeMatch || thresholdsMatch === false) {
      result.mismatches.push({
        startMs: h.startMs,
        recordedCode,
        replayCode,
        replayReason: decision?.reason ?? window.reason,
        recordedThresholds: [h.cheapAtOrBelow, h.expensiveAtOrAbove],
        replayThresholds: [window.cheapAtOrBelow, window.expensiveAtOrAbove],
        thresholdsMatch,
        codeMatch
      });
    }
  }
  return result;
}

export interface FreeRunResult {
  hours: number;
  coastStarts: number;
  coastHours: number;
  recordedCoastStarts: number;
  recordedCoastHours: number;
  starts: Array<{ startMs: number; reason: string }>;
}

/**
 * What-if: the coast decision with its own state, under `cfg` (e.g. with overridden settings).
 * Room and target are taken as recorded, so this counts decisions only.
 */
export function replayFree(hoursIn: ArchiveHour[], events: JournalEvent[], cfg: ReplayConfig, fromMs: number): FreeRunResult {
  const hours = [...hoursIn].sort((a, b) => a.startMs - b.startMs);
  const lastPricedEnd = hours.filter(h => h.price !== null).reduce((m, h) => Math.max(m, h.startMs + HOUR_MS), -Infinity);
  let state: CoastState = { active: false };
  const out: FreeRunResult = { hours: 0, coastStarts: 0, coastHours: 0, recordedCoastStarts: 0, recordedCoastHours: 0, starts: [] };
  for (let i = 0; i < hours.length; i++) {
    const h = hours[i];
    if (h.startMs < fromMs || !isNum(h.runRoomC) || !isNum(h.runTargetC) || !isNum(h.comfortMinC)) continue;
    const { window, coveredToMs } = windowAt(hours, h.startMs + RUN_OFFSET_MS, events, cfg);
    if (coveredToMs > lastPricedEnd) continue;
    const target = state.active ? (state.coastTargetC as number) : h.runTargetC;
    const d = decide(hours, i, state, window, cfg, h.runRoomC, target);
    out.hours += 1;
    if (h.coastCode === 'start') out.recordedCoastStarts += 1;
    if (h.coastCode === 'start' || h.coastCode === 'hold') out.recordedCoastHours += 1;
    if (!d) { state = { active: false }; continue; }
    if (d.action === 'start') { out.coastStarts += 1; out.starts.push({ startMs: h.startMs, reason: d.reason }); }
    if (d.action === 'start' || d.action === 'hold') out.coastHours += 1;
    state = d.state;
  }
  return out;
}
