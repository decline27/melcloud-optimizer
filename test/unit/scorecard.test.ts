import { buildScorecard, datesBetween, formatWeeklyNote, ScorecardCalendar, SCORECARD_VERSION } from '../../src/util/scorecard';
import { DailyRecord, JournalEvent } from '../../src/util/heating-journal';
import { ArchiveHour } from '../../src/util/heating-archive';
import { SCORECARD_CONSTANTS } from '../../src/constants';

const HOUR = 3600000;
const DAY = 24 * HOUR;
// Local time is UTC+1.
const calendar: ScorecardCalendar = {
  dateOf: ms => new Date(ms + HOUR).toISOString().slice(0, 10),
  startOf: date => Date.parse(`${date}T00:00:00Z`) - HOUR
};

function record(date: string, over: Partial<DailyRecord> = {}): DailyRecord {
  const none = { hours: 24, energyKWh: 20, cost: 50 };
  return {
    date, hours: 24, hoursWithMode: 24, energyKWh: 20, cost: 50, paidPrice: 2.5, averagePrice: 2.6,
    byMode: { none, coast: { hours: 0, energyKWh: 0, cost: 0 }, preheat: { hours: 0, energyKWh: 0, cost: 0 }, boost: { hours: 0, energyKWh: 0, cost: 0 }, unknown: { hours: 0, energyKWh: 0, cost: 0 } },
    roomMeanC: 21, roomMinC: 20.5, outdoorMeanC: 2, hoursBelowComfortMin: 0,
    compressorStarts: 12, startsByMode: null, startsTrackedHours: 24,
    savings: { paidPrice: 2.5, normalPumpHeatingPrice: 2.6, energyRatio: 1, timingSavings: 2, energySavings: 1, savings: 3 },
    ...over
  };
}

function dayHours(date: string, over: Partial<ArchiveHour> = {}): ArchiveHour[] {
  const start = calendar.startOf(date);
  return Array.from({ length: 24 }, (_, i) => ({
    startMs: start + i * HOUR, price: 2.5, priceFilled: false, comfortMinC: 20.5, comfortMaxC: 22, mode: 'none',
    polls: 12, runPolls: 6, starts: 0, roomC: 21, outdoorC: 0, kWh: 1, hotWaterKWh: 0.25, heatPolls: 10,
    hotWaterPolls: 1, flowC: 38, runFlowC: 40, returnC: 33, curveTargetC: 39, zoneTargetC: 21, zoneMode: 2,
    flowTargetC: null, tankC: 46, tankTargetC: 50, runRoomC: null, runTargetC: null, cheapAtOrBelow: null,
    expensiveAtOrAbove: null, coastCode: null, ...over
  }));
}

const base = { hours: [] as ArchiveHour[], events: [] as JournalEvent[], gridFeePerKWh: 1, calendar };

describe('datesBetween', () => {
  it('lists dates inclusively, across a month end', () => {
    expect(datesBetween('2026-11-29', '2026-12-02')).toEqual(['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']);
    expect(datesBetween('2026-12-02', '2026-12-01')).toEqual([]);
  });
});

describe('buildScorecard', () => {
  it('uses fixed-base degree-hours from the daily mean before the archive, and delivered prices', () => {
    const card = buildScorecard({ ...base, from: '2026-12-01', to: '2026-12-02', days: [record('2026-12-01'), record('2026-12-02')] });
    expect(card.version).toBe(SCORECARD_VERSION);
    expect(card.definitions.weatherBaseC).toBe(SCORECARD_CONSTANTS.WEATHER_BASE_C);
    const d = card.days[0];
    expect(d.included).toBe(true);
    expect(d.hourly).toBe(false);
    expect(d.weatherDegreeHours).toBe(24 * (20 - 2));
    expect(d.costDelivered).toBe(70); // 50 + 20 kWh x 1
    expect(d.paidPriceDelivered).toBe(3.5);
    expect(d.heatingKWhPer100IndoorDh).toBeNull();
    const t = card.totals;
    expect(t.days).toBe(2);
    expect(t.energyKWh).toBe(40);
    expect(t.paidPriceDelivered).toBe(3.5);
    expect(t.averagePriceDelivered).toBe(3.6);
    expect(t.timingAdvantagePerKWh).toBe(0.1);
    expect(t.kWhPer100WeatherDh).toBeCloseTo((40 / (2 * 24 * 18)) * 100, 3);
    expect(t.savings).toEqual({ total: 6, timing: 4, energy: 2, days: 2 });
    expect(t.startsPerDay).toBe(12);
  });

  it('uses the hourly archive when there is one, splitting off hot water', () => {
    const card = buildScorecard({
      ...base, from: '2026-12-01', to: '2026-12-01', days: [record('2026-12-01', { energyKWh: 24 })],
      hours: dayHours('2026-12-01', { roomC: 20 })
    });
    const d = card.days[0];
    expect(d.hourly).toBe(true);
    expect(d.weatherDegreeHours).toBe(480); // 24 h x (20 - 0)
    expect(d.indoorDegreeHours).toBe(480); // 24 h x (20 - 0)
    expect(d.hotWaterKWh).toBe(6);
    expect(d.heatingKWh).toBe(18);
    expect(d.heatingKWhPer100IndoorDh).toBe(3.75);
    expect(d.degreeHoursBelowComfortMin).toBe(12); // 24 h x 0.5
    expect(card.totals.hourlyDays).toBe(1);
  });

  it('weights both prices by energy, so a cold dear day is not read as bad timing', () => {
    // Day 1: cheap and mild, paid at average. Day 2: dear and cold, paid at average. No timing gain.
    const days = [
      record('2026-11-30', { energyKWh: 10, cost: 20, paidPrice: 2, averagePrice: 2 }),
      record('2026-12-01', { energyKWh: 30, cost: 150, paidPrice: 5, averagePrice: 5 })
    ];
    const t = buildScorecard({ ...base, from: '2026-11-30', to: '2026-12-01', days }).totals;
    expect(t.paidPriceDelivered).toBe(5.25); // (20 + 150 + 40 x 1) / 40
    expect(t.averagePriceDelivered).toBe(5.25);
    expect(t.timingAdvantagePerKWh).toBe(0);
  });

  it('has no heating split when an hour lacks the hot-water share', () => {
    const hours = dayHours('2026-12-01');
    hours[3] = { ...hours[3], hotWaterKWh: null };
    const card = buildScorecard({ ...base, from: '2026-12-01', to: '2026-12-01', days: [record('2026-12-01')], hours });
    expect(card.days[0].heatingKWh).toBeNull();
    expect(card.totals.heatingKWhPer100IndoorDh).toBeNull();
  });

  it('gives no degree-hours below the minimum unless every counted day has hourly data', () => {
    const days = [record('2026-11-30', { hoursBelowComfortMin: 5 }), record('2026-12-01')];
    const partial = buildScorecard({ ...base, from: '2026-11-30', to: '2026-12-01', days, hours: dayHours('2026-12-01') });
    expect(partial.totals.hoursBelowComfortMin).toBe(5);
    expect(partial.totals.degreeHoursBelowComfortMin).toBeNull();
    const full = buildScorecard({
      ...base, from: '2026-11-30', to: '2026-12-01', days,
      hours: [...dayHours('2026-11-30', { roomC: 20 }), ...dayHours('2026-12-01')]
    });
    expect(full.totals.degreeHoursBelowComfortMin).toBe(12);
  });

  it('leaves out partial days, change days and the settling day, and splits segments at changes', () => {
    const days = [
      record('2026-11-23', { hoursWithMode: 0 }),
      record('2026-11-24'),
      record('2026-11-25', { configHash: 'aaaa', appVersion: '1' }),
      record('2026-11-26', { configHash: 'aaaa', appVersion: '1' }),
      record('2026-11-27', { configHash: 'aaaa', appVersion: '1' }),
      record('2026-11-28', { configHash: 'bbbb', appVersion: '2' }),
      record('2026-11-29', { configHash: 'bbbb', appVersion: '2' }),
      record('2026-11-30', { configHash: 'bbbb', appVersion: '2' })
    ];
    const events: JournalEvent[] = [
      { atMs: calendar.startOf('2026-11-25') + 10 * HOUR, type: 'config_change', reason: 'Changed: comfort_lower_occupied 20 -> 20.5' },
      { atMs: calendar.startOf('2026-11-30') + 19 * HOUR, type: 'manual_change', reason: 'Curve shift +3 -> +5' }
    ];
    const card = buildScorecard({ ...base, from: '2026-11-22', to: '2026-12-01', days, events });
    const reasons = Object.fromEntries(card.days.map(d => [d.date, d.excludedReason]));
    expect(reasons).toEqual({
      '2026-11-22': 'no record',
      '2026-11-23': 'partial day',
      '2026-11-24': null,
      '2026-11-25': 'change day',
      '2026-11-26': 'settling after a change',
      '2026-11-27': null,
      '2026-11-28': 'change day', // fingerprint differs from the day before
      '2026-11-29': 'settling after a change',
      '2026-11-30': 'change day',
      '2026-12-01': 'no record'
    });
    expect(card.segments.map(s => [s.from, s.to, s.totals.days])).toEqual([
      ['2026-11-22', '2026-11-24', 1],
      ['2026-11-25', '2026-11-27', 1],
      ['2026-11-28', '2026-11-29', 0],
      ['2026-11-30', '2026-12-01', 0]
    ]);
    expect(card.segments[1].changes).toEqual(['Changed: comfort_lower_occupied 20 -> 20.5']);
    expect(card.segments[2].changes).toEqual(['Settings fingerprint changed']);
    expect(card.segments[3].changes).toEqual(['Curve shift +3 -> +5']);
    expect(card.totals.days).toBe(2);
    expect(card.dataQuality.settledSince).toBe('2026-12-02');
    expect(card.events.changes).toBe(2);
  });

  it('settles the first days of the range after a change just before it', () => {
    const events: JournalEvent[] = [{ atMs: calendar.startOf('2026-11-30') + HOUR, type: 'config_change', reason: 'x' }];
    const card = buildScorecard({ ...base, from: '2026-12-01', to: '2026-12-02', days: [record('2026-12-01'), record('2026-12-02')], events });
    expect(card.days.map(d => d.excludedReason)).toEqual(['settling after a change', null]);
  });

  it('counts coast and boost events in the range', () => {
    const at = calendar.startOf('2026-12-01');
    const events: JournalEvent[] = [
      { atMs: at + HOUR, type: 'coast_start', reason: 's' },
      { atMs: at + 4 * HOUR, type: 'coast_end', reason: 'Room fell 0.5' },
      { atMs: at + 6 * HOUR, type: 'coast_start', reason: 's' },
      { atMs: at + 7 * HOUR, type: 'coast_end', reason: 'Price no longer expensive' },
      { atMs: at + 8 * HOUR, type: 'coast_failed', reason: 'f' },
      { atMs: at + 9 * HOUR, type: 'boost_start', kind: 'preheat', reason: 'b' },
      { atMs: at + 10 * HOUR, type: 'boost_start', reason: 'b' },
      { atMs: at - HOUR, type: 'coast_start', reason: 'before the range' }
    ];
    const card = buildScorecard({ ...base, from: '2026-12-01', to: '2026-12-01', days: [record('2026-12-01')], events });
    expect(card.events).toEqual({
      coastsStarted: 2, coastsEndedByRoomDrop: 1, coastsEndedOther: 1, coastsFailed: 1,
      boostsStarted: { preheat: 1, comfort: 1 }, changes: 0
    });
  });

  it('ignores compressor starts on a day tracked for too few hours', () => {
    const card = buildScorecard({ ...base, from: '2026-12-01', to: '2026-12-01', days: [record('2026-12-01', { startsTrackedHours: 1, compressorStarts: 1 })] });
    expect(card.days[0].compressorStarts).toBeNull();
    expect(card.totals.startsPerDay).toBeNull();
  });
});

describe('formatWeeklyNote', () => {
  it('summarises the week and says how many days were left out', () => {
    const days = ['2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30'].map(d => record(d));
    days[0] = record('2026-11-24', { hoursWithMode: 15 });
    const card = buildScorecard({ ...base, from: '2026-11-24', to: '2026-11-30', days });
    const note = formatWeeklyNote(card, 'SEK');
    expect(note).toBe(
      'Week 2026-11-24 to 2026-11-30: 120 kWh, 420 SEK incl. grid fee. Paid 3.50/kWh vs 3.60 average. ' +
      '4.63 kWh per 100 degree-hours (outdoor 2.0 °C). 0 h below comfort minimum. 12 compressor starts a day. ' +
      'Measured savings 18 SEK. 1 of 7 days left out (partial day).'
    );
  });

  it('says so when no day counted', () => {
    const card = buildScorecard({ ...base, from: '2026-11-24', to: '2026-11-24', days: [] });
    expect(formatWeeklyNote(card, null)).toBe('Week 2026-11-24 to 2026-11-24: no day counted (changes or partial days). 1 of 1 days left out (no record).');
  });
});
