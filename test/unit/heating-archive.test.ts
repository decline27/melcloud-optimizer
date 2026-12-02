import {
  archiveFinishedHours,
  ARCHIVE_COLUMNS,
  HEATING_ARCHIVE_KEY,
  ledgerHourToArchive,
  readArchiveHours
} from '../../src/util/heating-archive';
import { HEATING_ARCHIVE_CONSTANTS } from '../../src/constants';
import { LedgerHour, RunPriceLedger } from '../../src/util/run-price-ledger';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const DAY0 = Date.UTC(2026, 11, 1, 23, 0, 0); // local midnight 2026-12-02 at UTC+1

function store() {
  const data: Record<string, any> = {};
  return { data, get: (k: string) => data[k], set: (k: string, v: any) => { data[k] = v; } };
}

function hour(over: Partial<LedgerHour> = {}): LedgerHour {
  // 12 polls, 6 running, 900 W mean, room 21, outdoor 2, one hot-water poll at 1800 W.
  return {
    run: 6, total: 12, price: 2.34567, comfortMinC: 20.5, comfortMaxC: 22, mode: 'coast', starts: 2,
    indoorSum: 21 * 12, outdoorSum: 2 * 12, tempSamples: 12, powerWSum: 900 * 12, powerSamples: 12,
    heatPolls: 10, trackedPolls: 12, flowSum: 38 * 10, flowSamples: 10, runFlowSum: 40 * 5, runFlowSamples: 5,
    returnSum: 33 * 10, returnSamples: 10, curveTargetSum: 39 * 12, curveTargetSamples: 12,
    zoneTargetC: 19, zoneMode: 2, tankSum: 46 * 12, tankSamples: 12, tankTargetC: 50,
    hotWaterPolls: 1, hotWaterPowerWSum: 1800,
    runRoomC: 21, runTargetC: 21, cheapAtOrBelow: 2.034567, expensiveAtOrAbove: 2.68, coastCode: 'better_later',
    ...over
  };
}

function ledgerOf(starts: number[], over: Partial<LedgerHour> = {}): RunPriceLedger {
  const ledger: RunPriceLedger = { hours: {} };
  for (const s of starts) ledger.hours[String(s)] = hour(over);
  return ledger;
}

describe('ledgerHourToArchive', () => {
  it('turns sums into means and splits the hot-water energy', () => {
    const a = ledgerHourToArchive(DAY0, hour());
    expect(a).toMatchObject({
      startMs: DAY0, price: 2.3457, priceFilled: false, comfortMinC: 20.5, comfortMaxC: 22, mode: 'coast',
      polls: 12, runPolls: 6, starts: 2, roomC: 21, outdoorC: 2, kWh: 0.9, hotWaterKWh: 0.15,
      heatPolls: 10, hotWaterPolls: 1, flowC: 38, runFlowC: 40, returnC: 33, curveTargetC: 39,
      zoneTargetC: 19, zoneMode: 2, flowTargetC: null, tankC: 46, tankTargetC: 50,
      runRoomC: 21, runTargetC: 21, cheapAtOrBelow: 2.0346, expensiveAtOrAbove: 2.68, coastCode: 'better_later'
    });
  });

  it('leaves what an older ledger hour did not track as null', () => {
    const a = ledgerHourToArchive(DAY0, { run: 3, total: 12, price: 3 });
    expect(a.mode).toBeNull();
    expect(a.kWh).toBeNull();
    expect(a.hotWaterKWh).toBeNull();
    expect(a.heatPolls).toBeNull();
    expect(a.roomC).toBeNull();
    expect(a.starts).toBeNull();
    expect(a.coastCode).toBeNull();
    expect(a.runRoomC).toBeNull();
  });
});

describe('archiveFinishedHours', () => {
  it('archives finished hours before the cut-off once, and round-trips them', () => {
    const settings = store();
    const starts = Array.from({ length: 30 }, (_, i) => DAY0 - 24 * HOUR + i * HOUR); // yesterday + 6 h of today
    const ledger = ledgerOf(starts);
    expect(archiveFinishedHours(settings, ledger, DAY0, DAY0 + 6 * HOUR)).toBe(24);
    const stored = settings.data[HEATING_ARCHIVE_KEY];
    expect(stored.cols).toEqual([...ARCHIVE_COLUMNS]);
    expect(stored.rows[0]).toHaveLength(ARCHIVE_COLUMNS.length);
    // Second run the same day: nothing new, no write.
    settings.data[HEATING_ARCHIVE_KEY] = stored;
    expect(archiveFinishedHours(settings, ledger, DAY0, DAY0 + 7 * HOUR)).toBe(0);
    expect(settings.data[HEATING_ARCHIVE_KEY]).toBe(stored);

    const back = readArchiveHours(settings);
    expect(back).toHaveLength(24);
    expect(back[0]).toEqual(ledgerHourToArchive(DAY0 - 24 * HOUR, hour()));
    expect(readArchiveHours(settings, DAY0 - 2 * HOUR, DAY0)).toHaveLength(2);
  });

  it('catches up a missed day from the 48 h ledger', () => {
    const settings = store();
    const starts = Array.from({ length: 48 }, (_, i) => DAY0 - 48 * HOUR + i * HOUR);
    archiveFinishedHours(settings, ledgerOf(starts.slice(0, 10)), DAY0 - 24 * HOUR, DAY0 - 20 * HOUR);
    expect(archiveFinishedHours(settings, ledgerOf(starts), DAY0, DAY0 + HOUR)).toBe(38);
    const hours = readArchiveHours(settings).map(h => h.startMs);
    expect(hours).toEqual(starts);
  });

  it('skips hours without polls and drops hours past the history limit', () => {
    const settings = store();
    const old = DAY0 - (HEATING_ARCHIVE_CONSTANTS.HISTORY_DAYS + 1) * DAY;
    archiveFinishedHours(settings, ledgerOf([old]), old + HOUR, old + HOUR);
    expect(readArchiveHours(settings)).toHaveLength(1);
    const ledger = ledgerOf([DAY0 - 2 * HOUR]);
    ledger.hours[String(DAY0 - HOUR)] = { run: 0, total: 0 };
    expect(archiveFinishedHours(settings, ledger, DAY0, DAY0)).toBe(1);
    expect(readArchiveHours(settings).map(h => h.startMs)).toEqual([DAY0 - 2 * HOUR]);
  });

  it('reads rows by column name, so stored rows with other columns still load', () => {
    const settings = store();
    settings.data[HEATING_ARCHIVE_KEY] = { v: 0, cols: ['price', 'hour', 'roomC'], rows: [[3.1, DAY0 / HOUR - 5, 20.4]] };
    const [h] = readArchiveHours(settings);
    expect(h.startMs).toBe(DAY0 - 5 * HOUR);
    expect(h.price).toBe(3.1);
    expect(h.roomC).toBe(20.4);
    expect(h.kWh).toBeNull();
    archiveFinishedHours(settings, ledgerOf([DAY0 - HOUR]), DAY0, DAY0);
    expect(settings.data[HEATING_ARCHIVE_KEY].cols).toEqual([...ARCHIVE_COLUMNS]);
    expect(readArchiveHours(settings).map(x => x.price)).toEqual([3.1, 2.3457]);
  });

  it('keeps a row near 140 bytes', () => {
    const settings = store();
    const starts = Array.from({ length: 24 }, (_, i) => DAY0 - 24 * HOUR + i * HOUR);
    archiveFinishedHours(settings, ledgerOf(starts), DAY0, DAY0);
    const bytes = JSON.stringify(settings.data[HEATING_ARCHIVE_KEY].rows).length / 24;
    expect(bytes).toBeLessThan(170);
  });
});
