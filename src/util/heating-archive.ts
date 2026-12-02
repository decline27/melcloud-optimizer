/**
 * The app's hourly heating archive: one compact row per finished hour (about 115 bytes), kept for
 * HEATING_ARCHIVE_CONSTANTS.HISTORY_DAYS, so a week can later be replayed hour by hour against
 * what the house actually did. The run-price ledger it is built from keeps only 48 h.
 *
 * Stored in settings as `{ v, cols, rows }`: `cols` names each position in a row, so a later
 * version can add columns and still read old rows by name.
 *
 * Rows are written once a day, by the hourly run, for every finished ledger hour before the
 * current local day that is not archived yet. A missed day is caught up the next day, as long as
 * its hours are still in the 48 h ledger. Nothing here is modelled: every value is a mean of
 * what the polls saw, or the last value seen in the hour for targets and modes.
 */

import { HEATING_ARCHIVE_CONSTANTS } from '../constants';
import { HourMode, LedgerHour, RunPriceLedger } from './run-price-ledger';

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;

export const HEATING_ARCHIVE_KEY = 'heating_archive';
const ARCHIVE_VERSION = 1;

/** Column order of a stored row. Append new columns at the end. */
export const ARCHIVE_COLUMNS = [
  /** Hour start as hours since the epoch (UTC). */
  'hour',
  /** Price recorded for the hour (as the provider gives it, without the grid fee). */
  'price',
  /** 1 when the price was filled in after the hour's run failed. */
  'priceFilled',
  'comfortMinC',
  'comfortMaxC',
  /** What the app was doing: none, coast, preheat, boost; null when unknown. */
  'mode',
  /** Polls in the hour, and how many saw the compressor running. */
  'polls',
  'runPolls',
  'starts',
  'roomC',
  'outdoorC',
  /** Energy from the polled power, kWh, and the part spent while making hot water. */
  'kWh',
  'hotWaterKWh',
  /** Polls with zone 1 heating (compressor on or off), and with the unit making hot water. */
  'heatPolls',
  'hotWaterPolls',
  /** Mean flow on zone-heating polls, on those with the compressor running, and mean return. */
  'flowC',
  'runFlowC',
  'returnC',
  /** The curve's own water target, mean. */
  'curveTargetC',
  /** Last zone target, zone mode (0 Room, 1 Flow, 2 Curve) and Flow-mode water target seen. */
  'zoneTargetC',
  'zoneMode',
  'flowTargetC',
  'tankC',
  'tankTargetC',
  /** What the hourly run decided on: room and target at that moment, price thresholds, coast code. */
  'runRoomC',
  'runTargetC',
  'cheapAtOrBelow',
  'expensiveAtOrAbove',
  'coastCode'
] as const;

export type ArchiveColumn = typeof ARCHIVE_COLUMNS[number];
type Cell = number | string | null;

export interface ArchiveHour {
  startMs: number;
  price: number | null;
  priceFilled: boolean;
  comfortMinC: number | null;
  comfortMaxC: number | null;
  mode: HourMode | null;
  polls: number;
  runPolls: number;
  starts: number | null;
  roomC: number | null;
  outdoorC: number | null;
  kWh: number | null;
  hotWaterKWh: number | null;
  heatPolls: number | null;
  hotWaterPolls: number | null;
  flowC: number | null;
  runFlowC: number | null;
  returnC: number | null;
  curveTargetC: number | null;
  zoneTargetC: number | null;
  zoneMode: number | null;
  flowTargetC: number | null;
  tankC: number | null;
  tankTargetC: number | null;
  runRoomC: number | null;
  runTargetC: number | null;
  cheapAtOrBelow: number | null;
  expensiveAtOrAbove: number | null;
  coastCode: string | null;
}

interface ArchiveStore {
  v: number;
  cols: string[];
  rows: Cell[][];
}

interface SettingsLike {
  get(key: string): any;
  set(key: string, value: any): void;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;
const mean = (sum: number | undefined, count: number | undefined, digits = 2): number | null =>
  isNum(sum) && isNum(count) && count > 0 ? round(sum / count, digits) : null;
const orNull = (v: unknown): number | null => (isNum(v) ? v : null);
const MODES: ReadonlyArray<HourMode> = ['none', 'coast', 'preheat', 'boost'];

/** One ledger hour as an archive hour. */
export function ledgerHourToArchive(startMs: number, h: LedgerHour): ArchiveHour {
  const kWh = mean(h.powerWSum, h.powerSamples, 6);
  const hotWaterKWh = isNum(h.hotWaterPolls) && isNum(h.powerSamples) && h.powerSamples > 0
    ? round((h.hotWaterPowerWSum ?? 0) / h.powerSamples / 1000, 3)
    : null;
  return {
    startMs,
    price: orNull(h.price) === null ? null : round(h.price as number, 4),
    priceFilled: h.priceFilled === true,
    comfortMinC: orNull(h.comfortMinC),
    comfortMaxC: orNull(h.comfortMaxC),
    mode: h.mode && MODES.includes(h.mode) ? h.mode : null,
    polls: h.total,
    runPolls: h.run,
    starts: orNull(h.starts),
    roomC: mean(h.indoorSum, h.tempSamples),
    outdoorC: mean(h.outdoorSum, h.tempSamples),
    kWh: kWh === null ? null : round(kWh / 1000, 3),
    hotWaterKWh,
    heatPolls: isNum(h.trackedPolls) ? (h.heatPolls ?? 0) : null,
    hotWaterPolls: orNull(h.hotWaterPolls),
    flowC: mean(h.flowSum, h.flowSamples),
    runFlowC: mean(h.runFlowSum, h.runFlowSamples),
    returnC: mean(h.returnSum, h.returnSamples),
    curveTargetC: mean(h.curveTargetSum, h.curveTargetSamples),
    zoneTargetC: orNull(h.zoneTargetC),
    zoneMode: orNull(h.zoneMode),
    flowTargetC: orNull(h.flowTargetC),
    tankC: mean(h.tankSum, h.tankSamples),
    tankTargetC: orNull(h.tankTargetC),
    runRoomC: orNull(h.runRoomC),
    runTargetC: orNull(h.runTargetC),
    cheapAtOrBelow: orNull(h.cheapAtOrBelow) === null ? null : round(h.cheapAtOrBelow as number, 4),
    expensiveAtOrAbove: orNull(h.expensiveAtOrAbove) === null ? null : round(h.expensiveAtOrAbove as number, 4),
    coastCode: typeof h.coastCode === 'string' && h.coastCode ? h.coastCode : null
  };
}

function toRow(h: ArchiveHour): Cell[] {
  return ARCHIVE_COLUMNS.map((col): Cell => {
    switch (col) {
      case 'hour': return Math.round(h.startMs / HOUR_MS);
      case 'priceFilled': return h.priceFilled ? 1 : 0;
      default: return (h as unknown as Record<string, Cell>)[col] ?? null;
    }
  });
}

function fromRow(cols: string[], row: Cell[]): ArchiveHour | null {
  const get = (name: string): Cell => {
    const i = cols.indexOf(name);
    return i >= 0 && i < row.length ? row[i] : null;
  };
  const hour = get('hour');
  if (!isNum(hour)) return null;
  const num = (name: string) => orNull(get(name));
  const mode = get('mode');
  return {
    startMs: hour * HOUR_MS,
    price: num('price'),
    priceFilled: get('priceFilled') === 1,
    comfortMinC: num('comfortMinC'),
    comfortMaxC: num('comfortMaxC'),
    mode: typeof mode === 'string' && (MODES as string[]).includes(mode) ? mode as HourMode : null,
    polls: num('polls') ?? 0,
    runPolls: num('runPolls') ?? 0,
    starts: num('starts'),
    roomC: num('roomC'),
    outdoorC: num('outdoorC'),
    kWh: num('kWh'),
    hotWaterKWh: num('hotWaterKWh'),
    heatPolls: num('heatPolls'),
    hotWaterPolls: num('hotWaterPolls'),
    flowC: num('flowC'),
    runFlowC: num('runFlowC'),
    returnC: num('returnC'),
    curveTargetC: num('curveTargetC'),
    zoneTargetC: num('zoneTargetC'),
    zoneMode: num('zoneMode'),
    flowTargetC: num('flowTargetC'),
    tankC: num('tankC'),
    tankTargetC: num('tankTargetC'),
    runRoomC: num('runRoomC'),
    runTargetC: num('runTargetC'),
    cheapAtOrBelow: num('cheapAtOrBelow'),
    expensiveAtOrAbove: num('expensiveAtOrAbove'),
    coastCode: typeof get('coastCode') === 'string' ? get('coastCode') as string : null
  };
}

function readStore(settings: SettingsLike): ArchiveStore {
  const raw = settings.get(HEATING_ARCHIVE_KEY);
  if (raw && typeof raw === 'object' && Array.isArray(raw.cols) && Array.isArray(raw.rows)) {
    return { v: Number(raw.v) || ARCHIVE_VERSION, cols: raw.cols.map(String), rows: raw.rows.filter(Array.isArray) };
  }
  return { v: ARCHIVE_VERSION, cols: [...ARCHIVE_COLUMNS], rows: [] };
}

/** Archived hours in [fromMs, toMs), oldest first. */
export function readArchiveHours(settings: SettingsLike, fromMs = -Infinity, toMs = Infinity): ArchiveHour[] {
  const store = readStore(settings);
  return store.rows
    .map(row => fromRow(store.cols, row))
    .filter((h): h is ArchiveHour => h !== null && h.startMs >= fromMs && h.startMs < toMs)
    .sort((a, b) => a.startMs - b.startMs);
}

/**
 * Archives every ledger hour that started before `beforeMs` (normally the start of the current
 * local day), has polls, and is not archived yet. Drops hours older than the history limit.
 * Writes only when it added something. Returns the number of hours added.
 */
export function archiveFinishedHours(
  settings: SettingsLike,
  ledger: RunPriceLedger,
  beforeMs: number,
  nowMs: number
): number {
  const existing = readArchiveHours(settings);
  const archived = new Set(existing.map(h => h.startMs));

  const added: ArchiveHour[] = [];
  for (const [key, hour] of Object.entries(ledger.hours)) {
    const start = Number(key);
    if (!Number.isFinite(start) || start >= beforeMs || archived.has(start)) continue;
    if (!hour || !(hour.total > 0)) continue;
    added.push(ledgerHourToArchive(start, hour));
  }
  if (added.length === 0) return 0;

  // Rows are read by column name, so re-encoding with the current columns also upgrades old rows.
  const cutoff = nowMs - HEATING_ARCHIVE_CONSTANTS.HISTORY_DAYS * DAY_MS;
  const rows = [...existing, ...added]
    .filter(h => h.startMs >= cutoff)
    .sort((a, b) => a.startMs - b.startMs)
    .map(toRow);
  settings.set(HEATING_ARCHIVE_KEY, { v: ARCHIVE_VERSION, cols: [...ARCHIVE_COLUMNS], rows });
  return added.length;
}
