/**
 * Scorecard v1: a fixed set of measures, defined once, so weeks can be compared honestly and a
 * change is judged by numbers decided before it was made. Changing any definition here means
 * bumping SCORECARD_VERSION, so old and new figures are never mixed silently.
 *
 * Inputs are what the app stores itself: the daily records (`heating_journal_days`), the hourly
 * archive (`heating_archive`) and the journal events. Nothing is modelled.
 *
 * Definitions (v1):
 *  - Weather degree-hours: Σ max(0, WEATHER_BASE_C − outdoor) over the day's hours, from the
 *    hourly archive; before the archive, 24 × max(0, base − daily mean outdoor). The base is
 *    fixed, not the comfort band, which the user moves.
 *  - Energy per 100 weather degree-hours: total heat pump kWh (house and tank) / weather
 *    degree-hours × 100. The headline efficiency figure; lower is better at equal comfort.
 *  - Heating energy per 100 indoor degree-hours (archive days only): house heating kWh (total
 *    minus the hot-water share) / Σ max(0, room − outdoor) × 100. How much heat the house took
 *    for the temperature it actually held; coasting lowers the room and does not flatter it.
 *  - Paid price: the day's cost / energy from the polled power, plus the grid fee (delivered).
 *    Average price: plain mean of the hours' prices, plus the grid fee. Their difference is the
 *    timing advantage per kWh.
 *  - Savings: the sum of the daily measured savings against a normal pump (run-price-ledger.ts).
 *  - Comfort: hours whose mean room was below that hour's comfort minimum; degree-hours below it
 *    (archive days); the lowest hourly room temperature.
 *  - Wear: compressor starts per tracked day.
 *  - Price shifting: hours, kWh and cost per app mode; coast and boost events.
 *
 * Which days count: a day needs a full record (24 hours, every hour with a recorded mode). A day
 * on which the settings, the app version or a noted manual change happened is a change day; it
 * and the SETTLE_DAYS after it are left out. Periods between change days are reported as
 * separate segments, each with its own totals; only days within one segment compare cleanly.
 */

import { SCORECARD_CONSTANTS } from '../constants';
import { ArchiveHour } from './heating-archive';
import { DailyRecord, JournalEvent } from './heating-journal';

export const SCORECARD_VERSION = 1;

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;

export interface ScorecardCalendar {
  /** Local date (YYYY-MM-DD) of a time. */
  dateOf(ms: number): string;
  /** Start of a local date, ms. */
  startOf(date: string): number;
}

export interface ScorecardInput {
  /** Local dates, inclusive. */
  from: string;
  to: string;
  days: DailyRecord[];
  hours: ArchiveHour[];
  events: JournalEvent[];
  /** Per-kWh grid fee on top of the recorded prices (today's value, applied to every day). */
  gridFeePerKWh: number;
  calendar: ScorecardCalendar;
}

export interface ModeSum { hours: number; energyKWh: number; cost: number }

export interface DayScore {
  date: string;
  included: boolean;
  excludedReason: string | null;
  /** The day's weather and heating figures come from the hourly archive. */
  hourly: boolean;
  changeDay: boolean;
  changes: string[];
  configHash: string | null;
  appVersion: string | null;
  outdoorMeanC: number | null;
  roomMeanC: number | null;
  roomMinC: number | null;
  weatherDegreeHours: number | null;
  indoorDegreeHours: number | null;
  energyKWh: number | null;
  hotWaterKWh: number | null;
  heatingKWh: number | null;
  costDelivered: number | null;
  paidPriceDelivered: number | null;
  averagePriceDelivered: number | null;
  kWhPer100WeatherDh: number | null;
  heatingKWhPer100IndoorDh: number | null;
  hoursBelowComfortMin: number | null;
  degreeHoursBelowComfortMin: number | null;
  compressorStarts: number | null;
  savings: { total: number; timing: number; energy: number } | null;
  byMode: Record<string, ModeSum> | null;
}

export interface ScoreTotals {
  days: number;
  outdoorMeanC: number | null;
  weatherDegreeHours: number;
  energyKWh: number;
  costDelivered: number;
  /** Energy-weighted across days. */
  paidPriceDelivered: number | null;
  /** Each day's plain average price, weighted across days by that day's energy. */
  averagePriceDelivered: number | null;
  /** averagePriceDelivered − paidPriceDelivered: what running in cheaper hours was worth per kWh. */
  timingAdvantagePerKWh: number | null;
  kWhPer100WeatherDh: number | null;
  /** Over the days with hourly data only; `hourlyDays` says how many. */
  heatingKWhPer100IndoorDh: number | null;
  hourlyDays: number;
  hoursBelowComfortMin: number;
  /** Null unless every day counted has hourly data. */
  degreeHoursBelowComfortMin: number | null;
  roomMinC: number | null;
  compressorStarts: number | null;
  startsPerDay: number | null;
  savings: { total: number; timing: number; energy: number; days: number };
  byMode: Record<string, ModeSum>;
}

export interface ScoreSegment {
  from: string;
  to: string;
  configHash: string | null;
  appVersion: string | null;
  /** What changed on the segment's first day (empty for the first segment without a marker). */
  changes: string[];
  totals: ScoreTotals;
}

export interface Scorecard {
  version: number;
  from: string;
  to: string;
  definitions: { weatherBaseC: number; settleDays: number; gridFeePerKWh: number };
  totals: ScoreTotals;
  segments: ScoreSegment[];
  days: DayScore[];
  events: {
    coastsStarted: number;
    coastsEndedByRoomDrop: number;
    coastsEndedOther: number;
    coastsFailed: number;
    boostsStarted: Record<string, number>;
    changes: number;
  };
  dataQuality: { daysInRange: number; daysIncluded: number; excluded: Record<string, number>; settledSince: string | null };
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const round = (v: number, digits = 2) => Math.round(v * 10 ** digits) / 10 ** digits;
const roundOrNull = (v: number | null, digits = 2) => (v === null ? null : round(v, digits));

/** Every local date from `from` to `to`, inclusive. */
export function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  const start = Date.parse(`${from}T12:00:00Z`);
  const end = Date.parse(`${to}T12:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return out;
  for (let t = start; t <= end && out.length < 400; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

function scoreDay(
  date: string,
  record: DailyRecord | undefined,
  hours: ArchiveHour[],
  gridFee: number
): Omit<DayScore, 'included' | 'excludedReason' | 'changeDay' | 'changes'> {
  const base = SCORECARD_CONSTANTS.WEATHER_BASE_C;
  const withOutdoor = hours.filter(h => isNum(h.outdoorC));
  const hourly = withOutdoor.length >= SCORECARD_CONSTANTS.MIN_HOURLY_HOURS;

  let weatherDegreeHours: number | null = null;
  let indoorDegreeHours: number | null = null;
  let heatingKWh: number | null = null;
  let hotWaterKWh: number | null = null;
  let degreeHoursBelow: number | null = null;
  if (hourly) {
    weatherDegreeHours = withOutdoor.reduce((s, h) => s + Math.max(0, base - (h.outdoorC as number)), 0);
    const paired = hours.filter(h => isNum(h.outdoorC) && isNum(h.roomC));
    indoorDegreeHours = paired.reduce((s, h) => s + Math.max(0, (h.roomC as number) - (h.outdoorC as number)), 0);
    const withEnergy = hours.filter(h => isNum(h.kWh));
    if (withEnergy.length > 0 && withEnergy.every(h => isNum(h.hotWaterKWh))) {
      hotWaterKWh = withEnergy.reduce((s, h) => s + (h.hotWaterKWh as number), 0);
      heatingKWh = withEnergy.reduce((s, h) => s + (h.kWh as number) - (h.hotWaterKWh as number), 0);
    }
    const withMin = hours.filter(h => isNum(h.roomC) && isNum(h.comfortMinC));
    if (withMin.length > 0) {
      degreeHoursBelow = withMin.reduce((s, h) => s + Math.max(0, (h.comfortMinC as number) - (h.roomC as number)), 0);
    }
  } else if (record && isNum(record.outdoorMeanC)) {
    weatherDegreeHours = 24 * Math.max(0, base - record.outdoorMeanC);
  }

  const energy = record && isNum(record.energyKWh) ? record.energyKWh : null;
  const cost = record && isNum(record.cost) ? record.cost : null;
  const costDelivered = energy !== null && cost !== null ? cost + energy * gridFee : null;
  const paid = record && isNum(record.paidPrice) ? record.paidPrice + gridFee : null;
  const average = record && isNum(record.averagePrice) ? record.averagePrice + gridFee : null;
  const s = record?.savings;

  return {
    date,
    hourly,
    configHash: record?.configHash ?? null,
    appVersion: record?.appVersion ?? null,
    outdoorMeanC: record && isNum(record.outdoorMeanC) ? record.outdoorMeanC : null,
    roomMeanC: record && isNum(record.roomMeanC) ? record.roomMeanC : null,
    roomMinC: record && isNum(record.roomMinC) ? record.roomMinC : null,
    weatherDegreeHours: roundOrNull(weatherDegreeHours, 1),
    indoorDegreeHours: roundOrNull(indoorDegreeHours, 1),
    energyKWh: energy,
    hotWaterKWh: roundOrNull(hotWaterKWh, 2),
    heatingKWh: roundOrNull(heatingKWh, 2),
    costDelivered: roundOrNull(costDelivered, 2),
    paidPriceDelivered: roundOrNull(paid, 4),
    averagePriceDelivered: roundOrNull(average, 4),
    kWhPer100WeatherDh: energy !== null && weatherDegreeHours !== null && weatherDegreeHours > 0
      ? round((energy / weatherDegreeHours) * 100, 3) : null,
    heatingKWhPer100IndoorDh: heatingKWh !== null && indoorDegreeHours !== null && indoorDegreeHours > 0
      ? round((heatingKWh / indoorDegreeHours) * 100, 3) : null,
    hoursBelowComfortMin: record ? record.hoursBelowComfortMin : null,
    degreeHoursBelowComfortMin: roundOrNull(degreeHoursBelow, 2),
    compressorStarts: record && isNum(record.compressorStarts) && (record.startsTrackedHours ?? 0) >= SCORECARD_CONSTANTS.MIN_TRACKED_START_HOURS
      ? record.compressorStarts : null,
    savings: s ? { total: s.savings, timing: s.timingSavings, energy: s.energySavings } : null,
    byMode: record?.byMode ? { ...record.byMode } : null
  };
}

function totalsOf(days: DayScore[]): ScoreTotals {
  const sum = (f: (d: DayScore) => number | null) => days.reduce((s, d) => s + (f(d) ?? 0), 0);
  const energy = sum(d => d.energyKWh);
  const cost = sum(d => d.costDelivered);
  const priced = days.filter(d => d.paidPriceDelivered !== null && d.energyKWh !== null && d.costDelivered !== null);
  const pricedEnergy = priced.reduce((s, d) => s + (d.energyKWh as number), 0);
  const pricedCost = priced.reduce((s, d) => s + (d.costDelivered as number), 0);
  // Both prices weighted by each day's energy over the same days, so a cold, dear day does not
  // read as bad timing.
  const paid = pricedEnergy > 0 ? pricedCost / pricedEnergy : null;
  const withAverage = priced.filter(d => d.averagePriceDelivered !== null);
  const averageEnergy = withAverage.reduce((s, d) => s + (d.energyKWh as number), 0);
  const average = averageEnergy > 0
    ? withAverage.reduce((s, d) => s + (d.averagePriceDelivered as number) * (d.energyKWh as number), 0) / averageEnergy
    : null;

  const withWeather = days.filter(d => d.energyKWh !== null && isNum(d.weatherDegreeHours) && d.weatherDegreeHours > 0);
  const weatherDh = withWeather.reduce((s, d) => s + (d.weatherDegreeHours as number), 0);
  const weatherEnergy = withWeather.reduce((s, d) => s + (d.energyKWh as number), 0);

  const hourlyDays = days.filter(d => d.hourly && d.heatingKWh !== null && isNum(d.indoorDegreeHours) && d.indoorDegreeHours > 0);
  const indoorDh = hourlyDays.reduce((s, d) => s + (d.indoorDegreeHours as number), 0);
  const heating = hourlyDays.reduce((s, d) => s + (d.heatingKWh as number), 0);

  const startDays = days.filter(d => d.compressorStarts !== null);
  const starts = startDays.reduce((s, d) => s + (d.compressorStarts as number), 0);
  const savingDays = days.filter(d => d.savings !== null);
  const belowDays = days.filter(d => d.degreeHoursBelowComfortMin !== null);
  const outdoors = days.map(d => d.outdoorMeanC).filter(isNum);
  const roomMins = days.map(d => d.roomMinC).filter(isNum);

  const byMode: Record<string, ModeSum> = {};
  for (const d of days) {
    for (const [mode, m] of Object.entries(d.byMode ?? {})) {
      const t = byMode[mode] ?? { hours: 0, energyKWh: 0, cost: 0 };
      byMode[mode] = { hours: t.hours + m.hours, energyKWh: round(t.energyKWh + m.energyKWh), cost: round(t.cost + m.cost) };
    }
  }

  return {
    days: days.length,
    outdoorMeanC: outdoors.length > 0 ? round(outdoors.reduce((a, b) => a + b, 0) / outdoors.length) : null,
    weatherDegreeHours: round(weatherDh, 1),
    energyKWh: round(energy),
    costDelivered: round(cost),
    paidPriceDelivered: roundOrNull(paid, 4),
    averagePriceDelivered: roundOrNull(average, 4),
    timingAdvantagePerKWh: paid !== null && average !== null ? round(average - paid, 4) : null,
    kWhPer100WeatherDh: weatherDh > 0 ? round((weatherEnergy / weatherDh) * 100, 3) : null,
    heatingKWhPer100IndoorDh: indoorDh > 0 ? round((heating / indoorDh) * 100, 3) : null,
    hourlyDays: hourlyDays.length,
    hoursBelowComfortMin: sum(d => d.hoursBelowComfortMin),
    // A sum over only some of the days would read as a total: null unless every day has it.
    degreeHoursBelowComfortMin: belowDays.length > 0 && belowDays.length === days.length
      ? round(belowDays.reduce((s, d) => s + (d.degreeHoursBelowComfortMin as number), 0))
      : null,
    roomMinC: roomMins.length > 0 ? Math.min(...roomMins) : null,
    compressorStarts: startDays.length > 0 ? starts : null,
    startsPerDay: startDays.length > 0 ? round(starts / startDays.length, 1) : null,
    savings: {
      total: round(savingDays.reduce((s, d) => s + (d.savings as { total: number }).total, 0)),
      timing: round(savingDays.reduce((s, d) => s + (d.savings as { timing: number }).timing, 0)),
      energy: round(savingDays.reduce((s, d) => s + (d.savings as { energy: number }).energy, 0)),
      days: savingDays.length
    },
    byMode
  };
}

export function buildScorecard(input: ScorecardInput): Scorecard {
  const { calendar } = input;
  const gridFee = isNum(input.gridFeePerKWh) && input.gridFeePerKWh > 0 ? input.gridFeePerKWh : 0;
  const dates = datesBetween(input.from, input.to);
  const records = new Map(input.days.map(d => [d.date, d]));
  const sortedRecords = [...input.days].sort((a, b) => a.date.localeCompare(b.date));

  // Change days: a config or manual change event that day, or a fingerprint different from the
  // previous record's (when both have one).
  const changesByDate = new Map<string, string[]>();
  for (const e of input.events) {
    if (e.type !== 'config_change' && e.type !== 'manual_change') continue;
    const date = calendar.dateOf(e.atMs);
    changesByDate.set(date, [...(changesByDate.get(date) ?? []), e.reason]);
  }
  for (let i = 1; i < sortedRecords.length; i++) {
    const prev = sortedRecords[i - 1].configHash;
    const cur = sortedRecords[i].configHash;
    if (prev && cur && prev !== cur && !changesByDate.has(sortedRecords[i].date)) {
      changesByDate.set(sortedRecords[i].date, ['Settings fingerprint changed']);
    }
  }

  // A change day before the range still makes the first days of the range settle.
  const settle = SCORECARD_CONSTANTS.SETTLE_DAYS;
  const lastChangeBefore = (date: string): string | null => {
    let last: string | null = null;
    for (const d of changesByDate.keys()) if (d <= date && (last === null || d > last)) last = d;
    return last;
  };
  const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / DAY_MS);

  const days: DayScore[] = dates.map(date => {
    const record = records.get(date);
    const start = calendar.startOf(date);
    const hours = input.hours.filter(h => h.startMs >= start && h.startMs < start + DAY_MS);
    const scored = scoreDay(date, record, hours, gridFee);
    const changes = changesByDate.get(date) ?? [];
    const lastChange = lastChangeBefore(date);
    let excludedReason: string | null = null;
    if (!record) excludedReason = 'no record';
    else if (record.hours < 24 || record.hoursWithMode < record.hours) excludedReason = 'partial day';
    else if (changes.length > 0) excludedReason = 'change day';
    else if (lastChange !== null && daysBetween(lastChange, date) <= settle) excludedReason = 'settling after a change';
    return { ...scored, included: excludedReason === null, excludedReason, changeDay: changes.length > 0, changes };
  });

  // Segments start at each change day.
  const segments: ScoreSegment[] = [];
  let current: DayScore[] = [];
  const flush = () => {
    if (current.length === 0) return;
    const last = [...current].reverse().find(d => d.configHash !== null);
    segments.push({
      from: current[0].date,
      to: current[current.length - 1].date,
      configHash: last?.configHash ?? null,
      appVersion: last?.appVersion ?? null,
      changes: current[0].changes,
      totals: totalsOf(current.filter(d => d.included))
    });
    current = [];
  };
  for (const d of days) {
    if (d.changeDay) flush();
    current.push(d);
  }
  flush();

  const fromMs = calendar.startOf(input.from);
  const toMs = calendar.startOf(input.to) + DAY_MS;
  const inRange = input.events.filter(e => e.atMs >= fromMs && e.atMs < toMs);
  const boostsStarted: Record<string, number> = {};
  for (const e of inRange.filter(x => x.type === 'boost_start')) {
    const kind = e.kind ?? 'comfort';
    boostsStarted[kind] = (boostsStarted[kind] ?? 0) + 1;
  }
  const coastEnds = inRange.filter(e => e.type === 'coast_end');

  const excluded: Record<string, number> = {};
  for (const d of days) if (d.excludedReason) excluded[d.excludedReason] = (excluded[d.excludedReason] ?? 0) + 1;
  const lastChange = lastChangeBefore(input.to);
  // First day that counts after the last change: the change day and its settling days excluded.
  const settledSince = lastChange === null
    ? null
    : new Date(Date.parse(`${lastChange}T12:00:00Z`) + (settle + 1) * DAY_MS).toISOString().slice(0, 10);

  return {
    version: SCORECARD_VERSION,
    from: input.from,
    to: input.to,
    definitions: { weatherBaseC: SCORECARD_CONSTANTS.WEATHER_BASE_C, settleDays: settle, gridFeePerKWh: gridFee },
    totals: totalsOf(days.filter(d => d.included)),
    segments,
    days,
    events: {
      coastsStarted: inRange.filter(e => e.type === 'coast_start').length,
      coastsEndedByRoomDrop: coastEnds.filter(e => /^Room fell/.test(e.reason)).length,
      coastsEndedOther: coastEnds.filter(e => !/^Room fell/.test(e.reason)).length,
      coastsFailed: inRange.filter(e => e.type === 'coast_failed').length,
      boostsStarted,
      changes: inRange.filter(e => e.type === 'config_change' || e.type === 'manual_change').length
    },
    dataQuality: {
      daysInRange: days.length,
      daysIncluded: days.filter(d => d.included).length,
      excluded,
      settledSince
    }
  };
}

/** One short paragraph for the timeline. */
export function formatWeeklyNote(card: Scorecard, currency: string | null): string {
  const t = card.totals;
  const money = (v: number) => `${round(v, 0)}${currency ? ` ${currency}` : ''}`;
  const parts: string[] = [`Week ${card.from} to ${card.to}:`];
  if (t.days === 0) {
    parts.push('no day counted (changes or partial days).');
  } else {
    parts.push(`${round(t.energyKWh, 1)} kWh, ${money(t.costDelivered)} incl. grid fee.`);
    if (t.paidPriceDelivered !== null && t.averagePriceDelivered !== null) {
      parts.push(`Paid ${t.paidPriceDelivered.toFixed(2)}/kWh vs ${t.averagePriceDelivered.toFixed(2)} average.`);
    }
    if (t.kWhPer100WeatherDh !== null) {
      parts.push(`${t.kWhPer100WeatherDh.toFixed(2)} kWh per 100 degree-hours${t.outdoorMeanC !== null ? ` (outdoor ${t.outdoorMeanC.toFixed(1)} °C)` : ''}.`);
    }
    parts.push(`${t.hoursBelowComfortMin} h below comfort minimum.`);
    if (t.startsPerDay !== null) parts.push(`${t.startsPerDay} compressor starts a day.`);
    if (t.savings.days > 0) parts.push(`Measured savings ${money(t.savings.total)}.`);
  }
  const left = card.dataQuality.daysInRange - card.dataQuality.daysIncluded;
  if (left > 0) parts.push(`${left} of ${card.dataQuality.daysInRange} days left out (${Object.keys(card.dataQuality.excluded).join(', ')}).`);
  return parts.join(' ');
}
