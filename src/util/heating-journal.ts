/**
 * The app's own record of how price shifting performs, kept in settings so nothing outside the
 * app (no Claude session, no external script) is needed to judge it later.
 *
 *  - `heating_journal_days`: one record per finished local day, built from the run-price ledger
 *    (which itself keeps only 48 h). What the pump paid per kWh against the day's average, energy
 *    and cost split by what the app was doing each hour (normal, coast, preheat, comfort boost),
 *    room and outdoor temperatures, and hours below the comfort minimum. Written once per date,
 *    never overwritten.
 *  - `heating_journal_events`: each coast and boost start/end with the room, price and the energy
 *    measured over its window. A coast whose window still drew full power did not stop the unit.
 *
 * Both lists are capped by count and age (HEATING_JOURNAL_CONSTANTS).
 */

import { COMPRESSOR_WATCH_CONSTANTS, HEATING_JOURNAL_CONSTANTS } from '../constants';
import { HourMode, LedgerHour, RunPriceLedger, RunPriceSavings } from './run-price-ledger';

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;

interface SettingsLike {
  get(key: string): any;
  set(key: string, value: any): void;
}

export const HEATING_JOURNAL_DAYS_KEY = 'heating_journal_days';
export const HEATING_JOURNAL_EVENTS_KEY = 'heating_journal_events';

export interface ModeTotals {
  hours: number;
  energyKWh: number;
  cost: number;
}

export interface DailyRecord {
  /** Local date, YYYY-MM-DD. */
  date: string;
  /** Hours in the ledger for this day (24 for a full day). */
  hours: number;
  /** Hours whose app mode was recorded; fewer than `hours` on the day of an update. */
  hoursWithMode: number;
  /** Heat pump energy from the polled power, kWh, and its cost at the recorded prices. */
  energyKWh: number;
  cost: number;
  /** cost / priced energy: what the pump actually paid per kWh. Null without priced energy. */
  paidPrice: number | null;
  /** Plain mean of the day's hourly prices: what an evenly-running pump would pay. */
  averagePrice: number | null;
  /** By app mode; hours without a recorded mode are under 'unknown'. */
  byMode: Record<HourMode | 'unknown', ModeTotals>;
  roomMeanC: number | null;
  roomMinC: number | null;
  outdoorMeanC: number | null;
  /** Hours whose mean room temperature was below that hour's comfort minimum. */
  hoursBelowComfortMin: number;
  /**
   * Compressor starts counted from the polls, and in which app mode they fell; null on a day
   * before starts were tracked. `startsTrackedHours` says how much of the day was covered.
   */
  compressorStarts?: number | null;
  startsByMode?: Record<HourMode | 'unknown', number> | null;
  startsTrackedHours?: number;
  /** The measured-savings comparison against a normal pump, when it could be computed. */
  savings: {
    paidPrice: number;
    normalPumpHeatingPrice: number;
    energyRatio: number;
    timingSavings: number;
    energySavings: number;
    savings: number;
  } | null;
  /**
   * The control-settings fingerprint and app version when the record was written (just after the
   * day ended). Absent on days before change markers existed. See src/util/control-fingerprint.ts.
   */
  configHash?: string | null;
  appVersion?: string | null;
}

const MODES: Array<HourMode | 'unknown'> = ['none', 'coast', 'preheat', 'boost', 'unknown'];

const round = (v: number, digits = 2) => Math.round(v * 10 ** digits) / 10 ** digits;

/** Builds the record for the local day starting at `dayStartMs`. Null when the ledger has no hour of it. */
export function buildDailyRecord(
  ledger: RunPriceLedger,
  dayStartMs: number,
  date: string,
  savings: RunPriceSavings | null,
  meta?: { configHash: string | null; appVersion: string | null } | null
): DailyRecord | null {
  const hours: LedgerHour[] = [];
  for (let start = dayStartMs; start < dayStartMs + DAY_MS; start += HOUR_MS) {
    const hour = ledger.hours[String(start)];
    if (hour) hours.push(hour);
  }
  if (hours.length === 0) return null;

  const byMode = Object.fromEntries(MODES.map(m => [m, { hours: 0, energyKWh: 0, cost: 0 }])) as DailyRecord['byMode'];
  let energyKWh = 0;
  let cost = 0;
  let pricedKWh = 0;
  let priceSum = 0;
  let priceCount = 0;
  let roomSum = 0;
  let roomCount = 0;
  let roomMin: number | null = null;
  let outdoorSum = 0;
  let outdoorCount = 0;
  let belowMin = 0;
  let withMode = 0;
  let starts = 0;
  let startsHours = 0;
  const startsByMode = Object.fromEntries(MODES.map(m => [m, 0])) as Record<HourMode | 'unknown', number>;

  for (const h of hours) {
    const mode: HourMode | 'unknown' = h.mode ?? 'unknown';
    if (h.mode) withMode += 1;
    const kWh = h.powerSamples ? (h.powerWSum as number) / h.powerSamples / 1000 : 0;
    const priced = Number.isFinite(h.price);
    const hourCost = priced ? kWh * (h.price as number) : 0;
    energyKWh += kWh;
    cost += hourCost;
    if (priced) {
      pricedKWh += kWh;
      priceSum += h.price as number;
      priceCount += 1;
    }
    if (typeof h.starts === 'number') {
      starts += h.starts;
      startsHours += 1;
      startsByMode[mode] += h.starts;
    }
    byMode[mode].hours += 1;
    byMode[mode].energyKWh += kWh;
    byMode[mode].cost += hourCost;
    if (h.tempSamples) {
      const room = (h.indoorSum as number) / h.tempSamples;
      const outdoor = (h.outdoorSum as number) / h.tempSamples;
      roomSum += room;
      roomCount += 1;
      roomMin = roomMin === null ? room : Math.min(roomMin, room);
      outdoorSum += outdoor;
      outdoorCount += 1;
      if (Number.isFinite(h.comfortMinC) && room < (h.comfortMinC as number) - 1e-9) belowMin += 1;
    }
  }
  for (const m of MODES) {
    byMode[m] = { hours: byMode[m].hours, energyKWh: round(byMode[m].energyKWh), cost: round(byMode[m].cost) };
  }

  return {
    date,
    hours: hours.length,
    hoursWithMode: withMode,
    energyKWh: round(energyKWh),
    cost: round(cost),
    paidPrice: pricedKWh > 0 ? round(cost / pricedKWh, 4) : null,
    averagePrice: priceCount > 0 ? round(priceSum / priceCount, 4) : null,
    byMode,
    roomMeanC: roomCount > 0 ? round(roomSum / roomCount) : null,
    roomMinC: roomMin === null ? null : round(roomMin),
    outdoorMeanC: outdoorCount > 0 ? round(outdoorSum / outdoorCount) : null,
    hoursBelowComfortMin: belowMin,
    compressorStarts: startsHours > 0 ? starts : null,
    startsByMode: startsHours > 0 ? startsByMode : null,
    startsTrackedHours: startsHours,
    savings: savings
      ? {
        paidPrice: round(savings.paidPrice, 4),
        normalPumpHeatingPrice: round(savings.normalPumpHeatingPrice, 4),
        energyRatio: round(savings.energyRatio, 3),
        timingSavings: round(savings.timingSavings),
        energySavings: round(savings.energySavings),
        savings: round(savings.savings)
      }
      : null,
    ...(meta ? { configHash: meta.configHash, appVersion: meta.appVersion } : {})
  };
}

export function readDailyRecords(settings: SettingsLike): DailyRecord[] {
  const raw = settings.get(HEATING_JOURNAL_DAYS_KEY);
  return Array.isArray(raw) ? raw.filter(r => r && typeof r.date === 'string') : [];
}

/**
 * Adds a day's record unless that date is already there (a written day is never overwritten).
 * Keeps the newest DAILY_HISTORY_DAYS. Returns true when it wrote.
 */
export function appendDailyRecord(settings: SettingsLike, record: DailyRecord): boolean {
  const days = readDailyRecords(settings);
  if (days.some(d => d.date === record.date)) return false;
  const next = [...days, record]
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-HEATING_JOURNAL_CONSTANTS.DAILY_HISTORY_DAYS);
  settings.set(HEATING_JOURNAL_DAYS_KEY, next);
  return true;
}

export interface CompressorWatchSettings {
  enabled: boolean;
  /** Never warn below this many starts in a day. */
  minStarts: number;
  /** Warn at this many times the usual starts. */
  ratio: number;
}

export interface CompressorStartsAlert {
  date: string;
  starts: number;
  /** Median of the earlier days; null while there are too few of them. */
  usualStarts: number | null;
  outdoorMeanC: number | null;
  usualOutdoorC: number | null;
  /** Share of the day's starts in hours the app was coasting, preheating or boosting, 0-1. */
  appShiftShare: number;
  message: string;
}

const median = (values: number[]): number => {
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
};

const tracked = (d: DailyRecord): boolean =>
  typeof d.compressorStarts === 'number' && (d.startsTrackedHours ?? 0) >= COMPRESSOR_WATCH_CONSTANTS.MIN_TRACKED_HOURS;

/**
 * The daily compressor watch. Looks at the newest record in `days` (just written) and warns when
 * its starts reached both the minimum and, once enough earlier days exist, `ratio` times their
 * median. The message says whether the starts fell in hours the app was shifting heat (its own
 * doing) or in normal hours (weather or the curve), and how the outdoor temperature compared.
 */
export function checkCompressorStarts(days: DailyRecord[], settings: CompressorWatchSettings): CompressorStartsAlert | null {
  if (!settings.enabled || days.length === 0) return null;
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  const day = sorted[sorted.length - 1];
  if (!tracked(day)) return null;
  const starts = day.compressorStarts as number;
  if (starts < settings.minStarts) return null;

  const c = COMPRESSOR_WATCH_CONSTANTS;
  const earlier = sorted.slice(0, -1).filter(tracked).slice(-c.BASELINE_DAYS);
  const usualStarts = earlier.length >= c.MIN_BASELINE_DAYS ? median(earlier.map(d => d.compressorStarts as number)) : null;
  if (usualStarts !== null && starts < settings.ratio * usualStarts) return null;

  const outdoors = earlier.map(d => d.outdoorMeanC).filter((v): v is number => typeof v === 'number');
  const usualOutdoorC = usualStarts !== null && outdoors.length > 0 ? round(median(outdoors), 1) : null;
  const byMode = day.startsByMode ?? null;
  const shifted = byMode ? byMode.coast + byMode.preheat + byMode.boost : 0;
  const appShiftShare = starts > 0 ? shifted / starts : 0;

  const usualText = usualStarts !== null ? ` (usual ${round(usualStarts, 1)} a day)` : '';
  const outdoorText = day.outdoorMeanC === null || day.outdoorMeanC === undefined
    ? ''
    : ` Outdoor mean ${round(day.outdoorMeanC, 1)}°C${usualOutdoorC !== null ? ` (usual ${usualOutdoorC}°C)` : ''}.`;
  const causeText = appShiftShare > 0.5
    ? ` Most starts (${shifted}) fell in hours the app was pausing or boosting, so its price shifting is the likely cause.`
    : ` Most starts fell in normal hours (${shifted} while the app was pausing or boosting), so the weather or the heating curve is the likely cause, not the app's changes.`;
  return {
    date: day.date,
    starts,
    usualStarts,
    outdoorMeanC: day.outdoorMeanC ?? null,
    usualOutdoorC,
    appShiftShare: round(appShiftShare),
    message: `Compressor started ${starts} times on ${day.date}${usualText}.${outdoorText}${causeText}`
  };
}

export type JournalEventType =
  | 'compressor_starts_high'
  | 'coast_start'
  | 'coast_end'
  | 'coast_failed'
  | 'boost_start'
  | 'boost_end'
  | 'boost_released'
  | 'boost_write_failed'
  /** The control settings or the app version changed (see control-fingerprint.ts). */
  | 'config_change'
  /** A change the app cannot see, noted by hand: e.g. the curve shift on the controller. */
  | 'manual_change';

export interface JournalEvent {
  atMs: number;
  type: JournalEventType;
  /** 'comfort' or 'preheat' for boost events. */
  kind?: string;
  roomC?: number | null;
  price?: number | null;
  /** Zone target (coast) or water target (boost), °C. */
  targetC?: number | null;
  /** For an end: when the coast or boost started, the room then, and what the window used. */
  startedAtMs?: number;
  startRoomC?: number;
  hours?: number;
  energyKWh?: number;
  cost?: number;
  reason: string;
}

/**
 * How long a coast lasts until the room has fallen its drop: the median of the most recent
 * coasts that ended that way (not for price, mode or a failure), clamped to 1-8 h. The fallback
 * until there is one. Learned, so it follows the house; outdoor temperature is not modelled.
 */
export function learnedCoastHours(events: JournalEvent[], fallbackHours: number, samples: number): number {
  const hours = events
    .filter(e => e.type === 'coast_end' && /^Room fell/.test(e.reason) && typeof e.hours === 'number' && e.hours > 0)
    .slice(-Math.max(1, samples))
    .map(e => e.hours as number)
    .sort((a, b) => a - b);
  if (hours.length === 0) return fallbackHours;
  const mid = Math.floor(hours.length / 2);
  const median = hours.length % 2 ? hours[mid] : (hours[mid - 1] + hours[mid]) / 2;
  return Math.min(8, Math.max(1, median));
}

export function readJournalEvents(settings: SettingsLike): JournalEvent[] {
  const raw = settings.get(HEATING_JOURNAL_EVENTS_KEY);
  return Array.isArray(raw) ? raw.filter(e => e && typeof e.atMs === 'number' && typeof e.type === 'string') : [];
}

/** Appends an event, dropping events older than EVENT_HISTORY_DAYS and beyond MAX_EVENTS. */
export function appendJournalEvent(settings: SettingsLike, event: JournalEvent): void {
  const c = HEATING_JOURNAL_CONSTANTS;
  const cutoff = event.atMs - c.EVENT_HISTORY_DAYS * DAY_MS;
  // Kept in time order: a backdated note lands where it belongs.
  const next = [...readJournalEvents(settings), event]
    .filter(e => e.atMs >= cutoff)
    .sort((a, b) => a.atMs - b.atMs)
    .slice(-c.MAX_EVENTS);
  settings.set(HEATING_JOURNAL_EVENTS_KEY, next);
}

/** Longest note kept, characters. */
const MAX_NOTE_LENGTH = 200;

/**
 * Validates a hand-written change note: non-empty text (trimmed, at most MAX_NOTE_LENGTH), and a
 * time no later than now and no older than the event history. Returns the event or an error.
 */
export function buildChangeNote(
  text: unknown,
  atMs: unknown,
  nowMs: number
): { event: JournalEvent } | { error: string } {
  const reason = typeof text === 'string' ? text.trim().slice(0, MAX_NOTE_LENGTH) : '';
  if (!reason) return { error: 'text is required' };
  const at = atMs === undefined || atMs === null || atMs === '' ? nowMs : Number(atMs);
  const oldest = nowMs - HEATING_JOURNAL_CONSTANTS.EVENT_HISTORY_DAYS * DAY_MS;
  if (!Number.isFinite(at) || at > nowMs || at < oldest) {
    return { error: `atMs must be a time between ${new Date(oldest).toISOString()} and now` };
  }
  return { event: { atMs: Math.round(at), type: 'manual_change', reason } };
}
