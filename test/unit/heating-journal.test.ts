import {
  appendDailyRecord,
  appendJournalEvent,
  buildDailyRecord,
  learnedCoastHours,
  readDailyRecords,
  readJournalEvents,
  DailyRecord
} from '../../src/util/heating-journal';
import { HEATING_JOURNAL_CONSTANTS } from '../../src/constants';
import { readRunPriceLedger, recordHourPrice, recordRunSample, RunPriceLedger, LedgerHour } from '../../src/util/run-price-ledger';

const HOUR = 3600000;
const DAY0 = Date.UTC(2026, 10, 23, 23, 0, 0); // local midnight 2026-11-24 at UTC+1

function store() {
  const data: Record<string, any> = {};
  return { data, get: (k: string) => data[k], set: (k: string, v: any) => { data[k] = v; } };
}

function hour(over: Partial<LedgerHour> = {}): LedgerHour {
  // 12 polls at 1 kW, room 20.5, outdoor 0, price 3.
  return {
    run: 12, total: 12, price: 3, comfortMinC: 19, indoorSum: 20.5 * 12, outdoorSum: 0, tempSamples: 12,
    powerWSum: 1000 * 12, powerSamples: 12, mode: 'none', ...over
  };
}

describe('buildDailyRecord', () => {
  it('splits energy and cost by what the app was doing, and reports paid against average price', () => {
    const ledger: RunPriceLedger = { hours: {} };
    for (let h = 0; h < 24; h++) {
      const mode = h < 4 ? 'preheat' : h >= 16 && h < 19 ? 'coast' : 'none';
      ledger.hours[String(DAY0 + h * HOUR)] = hour({
        mode,
        price: h < 4 ? 2.5 : h >= 16 && h < 19 ? 5 : 3.5,
        powerWSum: (mode === 'preheat' ? 1500 : mode === 'coast' ? 100 : 1000) * 12
      });
    }
    // Something outside the day is ignored.
    ledger.hours[String(DAY0 + 24 * HOUR)] = hour({ mode: 'coast' });

    const r = buildDailyRecord(ledger, DAY0, '2026-11-24', null)!;
    expect(r.hours).toBe(24);
    expect(r.hoursWithMode).toBe(24);
    expect(r.byMode.preheat).toEqual({ hours: 4, energyKWh: 6, cost: 15 });
    expect(r.byMode.coast).toEqual({ hours: 3, energyKWh: 0.3, cost: 1.5 });
    expect(r.byMode.none.hours).toBe(17);
    expect(r.energyKWh).toBeCloseTo(23.3, 5);
    // Paid less per kWh than the plain average: energy moved out of the peak.
    expect(r.paidPrice!).toBeLessThan(r.averagePrice!);
    expect(r.savings).toBeNull();
  });

  it('marks hours without a recorded mode as unknown, counts hours below the comfort minimum, and handles a partial day', () => {
    const ledger: RunPriceLedger = { hours: {} };
    ledger.hours[String(DAY0 + 10 * HOUR)] = hour({ mode: undefined });
    ledger.hours[String(DAY0 + 11 * HOUR)] = hour({ indoorSum: 18.5 * 12 });
    const r = buildDailyRecord(ledger, DAY0, '2026-11-24', null)!;
    expect(r.hours).toBe(2);
    expect(r.hoursWithMode).toBe(1);
    expect(r.byMode.unknown.hours).toBe(1);
    expect(r.hoursBelowComfortMin).toBe(1);
    expect(r.roomMinC).toBe(18.5);
  });

  it('returns null for a day the ledger has nothing of', () => {
    expect(buildDailyRecord({ hours: {} }, DAY0, '2026-11-24', null)).toBeNull();
  });
});

describe('appendDailyRecord', () => {
  const rec = (date: string) => ({ ...buildDailyRecord({ hours: { [String(DAY0)]: hour() } }, DAY0, date, null)! });

  it('writes a date once and never overwrites it', () => {
    const s = store();
    expect(appendDailyRecord(s, rec('2026-11-24'))).toBe(true);
    const changed: DailyRecord = { ...rec('2026-11-24'), cost: 999 };
    expect(appendDailyRecord(s, changed)).toBe(false);
    expect(readDailyRecords(s)).toHaveLength(1);
    expect(readDailyRecords(s)[0].cost).not.toBe(999);
  });

  it('keeps the newest days only', () => {
    const s = store();
    const cap = HEATING_JOURNAL_CONSTANTS.DAILY_HISTORY_DAYS;
    for (let i = 0; i < cap + 5; i++) {
      appendDailyRecord(s, rec(new Date(Date.UTC(2026, 0, 1) + i * 24 * HOUR).toISOString().slice(0, 10)));
    }
    const days = readDailyRecords(s);
    expect(days).toHaveLength(cap);
    expect(days[0].date).toBe('2026-01-06');
  });
});

describe('appendJournalEvent', () => {
  it('drops events past the age and count caps', () => {
    const s = store();
    const c = HEATING_JOURNAL_CONSTANTS;
    const now = DAY0 + 100 * 24 * HOUR;
    appendJournalEvent(s, { atMs: now - (c.EVENT_HISTORY_DAYS + 1) * 24 * HOUR, type: 'coast_start', reason: 'old' });
    appendJournalEvent(s, { atMs: now, type: 'coast_end', reason: 'new' });
    expect(readJournalEvents(s).map(e => e.reason)).toEqual(['new']);
    for (let i = 0; i < c.MAX_EVENTS + 10; i++) appendJournalEvent(s, { atMs: now + i, type: 'boost_start', reason: String(i) });
    expect(readJournalEvents(s)).toHaveLength(c.MAX_EVENTS);
  });
});

describe('learnedCoastHours', () => {
  const end = (hours: number, reason = 'Room fell 20.5 -> 20.0°C while coasting') =>
    ({ atMs: DAY0, type: 'coast_end' as const, hours, reason });
  it('is the median of recent coasts that ended on the room drop, and the fallback without one', () => {
    expect(learnedCoastHours([], 3, 10)).toBe(3);
    // Price- or mode-ended coasts say nothing about how long the room lasts.
    expect(learnedCoastHours([end(1, 'Expensive hours over (normal hour)')], 3, 10)).toBe(3);
    expect(learnedCoastHours([end(3.3), end(2.5), end(4.1)], 3, 10)).toBe(3.3);
    expect(learnedCoastHours([end(2), end(4)], 3, 10)).toBe(3);
    // Only the newest samples, and clamped to 1-8 h.
    expect(learnedCoastHours([end(8), end(2), end(2)], 3, 2)).toBe(2);
    expect(learnedCoastHours([end(12)], 3, 10)).toBe(8);
  });
});

describe('ledger hour mode', () => {
  it('survives later poll samples and is kept until the hour is pruned', () => {
    const s = store();
    recordHourPrice(s, DAY0 + 5 * 60000, 3, 21, 19, 'coast');
    recordRunSample(s, DAY0 + 10 * 60000, false, 21, 0, 50);
    expect(readRunPriceLedger(s).hours[String(DAY0)].mode).toBe('coast');
    recordHourPrice(s, DAY0 + 47 * HOUR, 3, 21, 19, 'none');
    expect(readRunPriceLedger(s).hours[String(DAY0)].mode).toBe('coast');
    recordHourPrice(s, DAY0 + 48 * HOUR, 3, 21, 19, 'none');
    expect(readRunPriceLedger(s).hours[String(DAY0)]).toBeUndefined();
  });
});
