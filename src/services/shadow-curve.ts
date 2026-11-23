/**
 * Shadow curve: what an app-side heating curve would do, learned and logged, never written.
 *
 * Question it answers: if the app ran zone 1 in Flow mode on its own curve all the time, would
 * the water be cooler (cheaper) than the unit's curve while still holding the room? The answer
 * decides whether full Flow mode is worth its risks. Until then, nothing here touches the unit.
 *
 * Model. Heat into the house is taken as proportional to how long water circulates through the
 * zone times how far it is above the room; heat out as proportional to room minus outdoor. Per hour:
 *
 *     duty × (flow − room) = k × (room − outdoor) + m × dRoom/dt
 *
 * `duty` is the share of polls with zone 1 heating, compressor on or off (the pump circulates
 * between runs: live 2026-11-22 the water stayed 11-15 °C above the room for 25 min after a
 * stop); hot water runs and defrost are excluded. `flow` is the mean water temperature on those polls, `dRoom/dt` the centred change of the hourly
 * room mean. k (emitter vs. house) and m (house heat storage) come from a least-squares fit over
 * decay-weighted sums, so storage stays fixed in size. Hours with no heating (duty 0) count too:
 * they show how fast the house cools. Flow-boost hours count: the physics is the same, and their
 * higher water temperatures spread the data.
 *
 * Two numbers are reported per hour:
 *  - same-heat flow: room + duty × (flow − room), the water temperature that would have delivered
 *    the same heat circulating continuously. Model-free. Its gap to the curve's flow *while the
 *    compressor runs* (which sets COP) is the "cooler water, longer runs" headroom.
 *  - shadow target: the flow the app would set now, at continuous running, to hold the reference
 *    and close any deficit over RECOVERY_HOURS. Needs the fit.
 *
 * Limits, stated plainly: sun and cooking are unmodelled gains (they pull k down on sunny days);
 * the room sensor reads in 0.5 °C steps, so dRoom/dt is noisy and m is the weakest number; the
 * fit's residual is reported so its quality can be judged. Sample weight is not accuracy.
 */

import { SHADOW_CURVE_CONSTANTS, FLOW_BOOST_CONSTANTS } from '../constants';
import { LedgerHour, RunPriceLedger } from '../util/run-price-ledger';

const HOUR_MS = 3600000;

export interface ShadowDaySummary {
  date: string;
  /** Heating hours with a flow reading that were compared. */
  hours: number;
  meanOutdoorC: number | null;
  meanRoomC: number | null;
  /** Mean water temperature while the compressor heated the zone (curve or boost): sets COP. */
  meanCurveFlowC: number | null;
  meanDuty: number | null;
  /** Mean water temperature that would have delivered the same heat running continuously. */
  meanSameHeatFlowC: number | null;
  /** Mean of what the shadow curve said it would set, one value per optimizer run. */
  meanShadowTargetC: number | null;
  shadowRuns: number;
}

interface DayAccumulator {
  date: string;
  hours: number;
  outdoorSum: number;
  roomSum: number;
  flowSum: number;
  dutySum: number;
  sameHeatSum: number;
  shadowSum: number;
  shadowRuns: number;
}

export interface ShadowCurveModel {
  /** Decay-weighted regression sums: x = room − outdoor, d = dRoom/dt, y = duty × (flow − room). */
  sxx: number;
  sxd: number;
  sdd: number;
  sxy: number;
  sdy: number;
  syy: number;
  /** Decay-weighted count of hours in the sums. */
  weight: number;
  /** Hours ever used (not decayed). */
  samples: number;
  /** Start of the last ledger hour taken in, ms. */
  lastHourMs: number | null;
  day: DayAccumulator | null;
  days: ShadowDaySummary[];
}

export const INITIAL_SHADOW_CURVE_MODEL: ShadowCurveModel = {
  sxx: 0, sxd: 0, sdd: 0, sxy: 0, sdy: 0, syy: 0, weight: 0, samples: 0, lastHourMs: null, day: null, days: []
};

export interface ShadowFit {
  /** Water-above-room per degree of room-above-outdoor, at continuous running. */
  k: number;
  /** Heat storage term; null when the data could not separate it (then the deficit term is off). */
  m: number | null;
  /** Root-mean-square residual of duty × (flow − room), °C. */
  rmsC: number;
  weight: number;
  samples: number;
}

export interface HourObservation {
  startMs: number;
  roomC: number;
  outdoorC: number;
  dRoomPerHour: number;
  duty: number;
  /** Mean flow while the zone heated (compressor on or off); null when it did not heat. */
  flowC: number | null;
  /** Mean flow while the compressor ran for the zone; null when it did not run. */
  runFlowC: number | null;
  /** Room − outdoor and duty × (flow − room), weighted ¼ ½ ¼ over hours h−1, h, h+1. */
  lossX: number;
  heatInY: number;
}

export interface ShadowCurveReport {
  fit: ShadowFit | null;
  /** Flow that holds the reference at continuous running, °C. */
  holdFlowC: number | null;
  /** Flow the app would set now, °C (hold plus deficit recovery, clamped). */
  targetFlowC: number | null;
  /** Ledger hours taken in this run. */
  newHours: HourObservation[];
  today: ShadowDaySummary | null;
}

function finite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function parseShadowCurveModel(raw: unknown): ShadowCurveModel {
  if (!raw || typeof raw !== 'object') return { ...INITIAL_SHADOW_CURVE_MODEL, days: [] };
  const r = raw as Record<string, unknown>;
  const keys = ['sxx', 'sxd', 'sdd', 'sxy', 'sdy', 'syy', 'weight', 'samples'] as const;
  if (!keys.every(k => finite(r[k]))) return { ...INITIAL_SHADOW_CURVE_MODEL, days: [] };
  const day = r.day && typeof r.day === 'object' && typeof (r.day as any).date === 'string'
    ? { ...(r.day as DayAccumulator) }
    : null;
  return {
    sxx: r.sxx as number, sxd: r.sxd as number, sdd: r.sdd as number,
    sxy: r.sxy as number, sdy: r.sdy as number, syy: r.syy as number,
    weight: r.weight as number, samples: r.samples as number,
    lastHourMs: finite(r.lastHourMs) ? r.lastHourMs : null,
    day,
    days: Array.isArray(r.days) ? (r.days as ShadowDaySummary[]).slice(-SHADOW_CURVE_CONSTANTS.HISTORY_DAYS) : []
  };
}

interface HourData {
  roomC: number;
  outdoorC: number;
  duty: number;
  flowC: number | null;
  runFlowC: number | null;
  /** duty × (flow − room): heat in, in the model's units. */
  heatIn: number;
}

/** One ledger hour's means, or null when it lacks the polls, temperatures or heating data. */
function hourData(hour: LedgerHour | undefined): HourData | null {
  if (!hour || !(hour.tempSamples && hour.tempSamples > 0)) return null;
  if (hour.total < SHADOW_CURVE_CONSTANTS.MIN_POLLS_PER_HOUR) return null;
  // Every poll of the hour must have tracked zone heating: an hour spanning the update that
  // added it (live 2026-11-23: 4 untracked + 2 tracked polls) would read as a third of the duty.
  if (hour.heatPolls === undefined || hour.trackedPolls !== hour.total) return null;
  const roomC = (hour.indoorSum as number) / hour.tempSamples;
  const outdoorC = (hour.outdoorSum as number) / hour.tempSamples;
  const duty = hour.heatPolls / hour.total;
  const flowC = hour.flowSamples ? (hour.flowSum as number) / hour.flowSamples : null;
  if (duty > 0 && flowC === null) return null;
  const runFlowC = hour.runFlowSamples ? (hour.runFlowSum as number) / hour.runFlowSamples : null;
  return {
    roomC, outdoorC, duty,
    flowC: duty > 0 ? flowC : null,
    runFlowC: duty > 0 ? runFlowC : null,
    heatIn: flowC === null ? 0 : duty * (flowC - roomC)
  };
}

/**
 * Usable observations for ledger hours after `afterMs` whose following hour is complete. Hours
 * missing data are skipped, not guessed.
 *
 * The room change is the centred difference of hourly means, (mean[h+1] − mean[h−1]) / 2. That
 * spans from the middle of hour h−1 to the middle of hour h+1, so it holds a quarter of each
 * neighbour's heat balance and half of hour h's. The regressors are weighted the same way
 * (¼, ½, ¼); without that, hour-to-hour swings in duty blur into the room change and the
 * storage term comes out about 50 % too large (seen in the simulated-house test).
 */
export function extractObservations(ledger: RunPriceLedger, afterMs: number | null, nowMs: number): HourObservation[] {
  const currentHour = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const starts = Object.keys(ledger.hours).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  const out: HourObservation[] = [];
  for (const start of starts) {
    if (afterMs !== null && start <= afterMs) continue;
    // Hour `start + 1h` must be finished: it ends at start + 2h.
    if (start + 2 * HOUR_MS > currentHour) continue;
    const here = hourData(ledger.hours[String(start)]);
    const prev = hourData(ledger.hours[String(start - HOUR_MS)]);
    const next = hourData(ledger.hours[String(start + HOUR_MS)]);
    if (!here || !prev || !next) continue;
    if (here.roomC - here.outdoorC < SHADOW_CURVE_CONSTANTS.MIN_GRADIENT_C) continue;
    const weighted = (f: (h: HourData) => number) => 0.25 * f(prev) + 0.5 * f(here) + 0.25 * f(next);
    out.push({
      startMs: start,
      roomC: here.roomC,
      outdoorC: here.outdoorC,
      dRoomPerHour: (next.roomC - prev.roomC) / 2,
      duty: here.duty,
      flowC: here.flowC,
      runFlowC: here.runFlowC,
      lossX: weighted(h => h.roomC - h.outdoorC),
      heatInY: weighted(h => h.heatIn)
    });
  }
  return out;
}

export function fitShadowCurve(model: ShadowCurveModel): ShadowFit | null {
  if (model.weight < SHADOW_CURVE_CONSTANTS.MIN_FIT_WEIGHT_HOURS || model.sxx <= 0) return null;
  const det = model.sxx * model.sdd - model.sxd * model.sxd;
  let k: number;
  let m: number | null = null;
  // Separate k and m only when the room changes carry independent information and m comes out
  // physical (a house that stores heat); otherwise fit k alone.
  if (model.sdd > 0 && det > 1e-6 * model.sxx * model.sdd) {
    const kk = (model.sxy * model.sdd - model.sxd * model.sdy) / det;
    const mm = (model.sxx * model.sdy - model.sxd * model.sxy) / det;
    if (mm > 0 && kk > 0) { k = kk; m = mm; } else { k = model.sxy / model.sxx; }
  } else {
    k = model.sxy / model.sxx;
  }
  if (!(k > 0)) return null;
  const mv = m ?? 0;
  const sse = model.syy - 2 * (k * model.sxy + mv * model.sdy)
    + k * k * model.sxx + 2 * k * mv * model.sxd + mv * mv * model.sdd;
  return { k, m, rmsC: Math.sqrt(Math.max(0, sse) / model.weight), weight: model.weight, samples: model.samples };
}

function summarizeDay(day: DayAccumulator): ShadowDaySummary {
  const mean = (sum: number, n: number) => (n > 0 ? Math.round((sum / n) * 100) / 100 : null);
  return {
    date: day.date,
    hours: day.hours,
    meanOutdoorC: mean(day.outdoorSum, day.hours),
    meanRoomC: mean(day.roomSum, day.hours),
    meanCurveFlowC: mean(day.flowSum, day.hours),
    meanDuty: mean(day.dutySum, day.hours),
    meanSameHeatFlowC: mean(day.sameHeatSum, day.hours),
    meanShadowTargetC: mean(day.shadowSum, day.shadowRuns),
    shadowRuns: day.shadowRuns
  };
}

export interface ShadowCurveNow {
  nowMs: number;
  /** Local date of this run (YYYY-MM-DD); a new date closes the previous day's comparison. */
  localDate: string;
  /** Room temperature the app would hold (the flow boost's reference), °C. */
  referenceC: number;
  roomC: number;
  outdoorC: number;
  /** Highest water temperature the app would ever set (the flow boost cap), °C. */
  maxFlowC: number;
}

/**
 * One hourly step: take in finished ledger hours, refit, and say what the app curve would set
 * now. Pure: returns the new model and a report; the caller persists and logs.
 */
export function stepShadowCurve(
  previous: ShadowCurveModel,
  ledger: RunPriceLedger,
  now: ShadowCurveNow
): { model: ShadowCurveModel; report: ShadowCurveReport } {
  const model: ShadowCurveModel = { ...previous, days: [...previous.days], day: previous.day ? { ...previous.day } : null };

  if (!model.day || model.day.date !== now.localDate) {
    if (model.day && (model.day.hours > 0 || model.day.shadowRuns > 0)) {
      model.days = [...model.days, summarizeDay(model.day)].slice(-SHADOW_CURVE_CONSTANTS.HISTORY_DAYS);
    }
    model.day = { date: now.localDate, hours: 0, outdoorSum: 0, roomSum: 0, flowSum: 0, dutySum: 0, sameHeatSum: 0, shadowSum: 0, shadowRuns: 0 };
  }
  const day = model.day as DayAccumulator;

  const observations = extractObservations(ledger, model.lastHourMs, now.nowMs);
  const lambdaPerHour = Math.log(2) / (SHADOW_CURVE_CONSTANTS.HALF_LIFE_DAYS * 24);
  for (const obs of observations) {
    const gapHours = model.lastHourMs === null ? 0 : Math.max(0, (obs.startMs - model.lastHourMs) / HOUR_MS);
    const decay = Math.exp(-lambdaPerHour * gapHours);
    const x = obs.lossX;
    const d = obs.dRoomPerHour;
    const y = obs.heatInY;
    model.sxx = model.sxx * decay + x * x;
    model.sxd = model.sxd * decay + x * d;
    model.sdd = model.sdd * decay + d * d;
    model.sxy = model.sxy * decay + x * y;
    model.sdy = model.sdy * decay + d * y;
    model.syy = model.syy * decay + y * y;
    model.weight = model.weight * decay + 1;
    model.samples += 1;
    model.lastHourMs = obs.startMs;

    // Compared hours: the compressor ran for the zone, so there is a curve water temperature.
    if (obs.flowC !== null && obs.runFlowC !== null) {
      day.hours += 1;
      day.outdoorSum += obs.outdoorC;
      day.roomSum += obs.roomC;
      day.flowSum += obs.runFlowC;
      day.dutySum += obs.duty;
      day.sameHeatSum += obs.roomC + obs.duty * (obs.flowC - obs.roomC);
    }
  }

  const fit = fitShadowCurve(model);
  let holdFlowC: number | null = null;
  let targetFlowC: number | null = null;
  if (fit && finite(now.referenceC) && finite(now.roomC) && finite(now.outdoorC)) {
    const clamp = (v: number) => Math.min(now.maxFlowC, Math.max(FLOW_BOOST_CONSTANTS.FLOW_SETPOINT_MIN_C, v));
    const round = (v: number) => Math.round(v * 10) / 10;
    holdFlowC = round(clamp(now.referenceC + fit.k * (now.referenceC - now.outdoorC)));
    const recovery = fit.m === null ? 0 : fit.m * (now.referenceC - now.roomC) / SHADOW_CURVE_CONSTANTS.RECOVERY_HOURS;
    targetFlowC = round(clamp(now.roomC + fit.k * (now.roomC - now.outdoorC) + recovery));
    day.shadowSum += targetFlowC;
    day.shadowRuns += 1;
  }

  return { model, report: { fit, holdFlowC, targetFlowC, newHours: observations, today: summarizeDay(day) } };
}
