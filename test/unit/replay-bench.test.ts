import { knownPricesAt } from '../../tools/replay/prices';
import { configFromSettings, recordedStateBefore, replayFree, replayRecordedHours, ReplayConfig } from '../../tools/replay/decision-replay';
import { leastSquares, runHarness } from '../../tools/replay/house-model';
import { solarElevationDeg, sunProxy } from '../../tools/replay/sun';
import { weatherFromThermalPoints } from '../../tools/replay/snapshot';
import { classifyPriceWindow, CoastState, decideCoast } from '../../src/services/price-shift';
import { PRICE_SHIFT_CONSTANTS } from '../../src/constants';
import type { ArchiveHour } from '../../src/util/heating-archive';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const cal = { tzOffsetHours: 1, useDst: false };
/** Local midnight 2026-12-03 (UTC+1). */
const D1 = Date.UTC(2026, 11, 2, 23);

function row(startMs: number, over: Partial<ArchiveHour> = {}): ArchiveHour {
  return {
    startMs, price: 2, priceFilled: false, comfortMinC: 20.5, comfortMaxC: 22, mode: 'none', polls: 12, runPolls: 6,
    starts: 1, roomC: 21.5, outdoorC: 2, kWh: 1, hotWaterKWh: 0, heatPolls: 6, hotWaterPolls: 0, flowC: 38,
    runFlowC: 39, returnC: 34, curveTargetC: 38, zoneTargetC: 21, zoneMode: 2, flowTargetC: null, tankC: 46,
    tankTargetC: 50, runRoomC: null, runTargetC: null, cheapAtOrBelow: null, expensiveAtOrAbove: null, coastCode: null,
    ...over
  };
}

const localHour = (ms: number) => new Date(ms + HOUR).getUTCHours();

describe('knownPricesAt', () => {
  const hours = Array.from({ length: 72 }, (_, i) => row(D1 - DAY + i * HOUR, { price: i }));
  it('holds today only before the publication hour, and today plus tomorrow from it, never yesterday', () => {
    const morning = knownPricesAt(hours, D1 + 9 * HOUR + 300000, cal, 14);
    expect(morning.prices).toHaveLength(24);
    expect(morning.prices[0].time).toBe(new Date(D1).toISOString());
    const afternoon = knownPricesAt(hours, D1 + 14 * HOUR + 300000, cal, 14);
    expect(afternoon.prices).toHaveLength(48);
    expect(afternoon.toMs).toBe(D1 + 2 * DAY);
    expect(knownPricesAt(hours, D1 + 13 * HOUR + 300000, cal, 13).prices).toHaveLength(48);
  });
});

describe('leastSquares', () => {
  it('recovers exact coefficients and refuses a singular system', () => {
    const X = [[1, 0], [1, 1], [1, 2], [1, 3]];
    const coef = leastSquares(X, X.map(([a, b]) => 2 * a + 0.5 * b))!;
    expect(coef[0]).toBeCloseTo(2, 9);
    expect(coef[1]).toBeCloseTo(0.5, 9);
    expect(leastSquares([[1, 2], [2, 4], [3, 6]], [1, 2, 3])).toBeNull();
  });
});

describe('house model harness', () => {
  /** A house that follows the model exactly, with a varying heat input and outdoor temperature. */
  function synthetic(days: number, a = 0.3, b = 0.05, c = 0.02): ArchiveHour[] {
    const out: ArchiveHour[] = [];
    let room = 21;
    for (let i = 0; i < days * 24; i++) {
      const outdoor = 2 + 4 * Math.sin(i / 7);
      const heat = 0.4 + 0.8 * ((i * 7919) % 13) / 13;
      out.push(row(D1 + i * HOUR, { roomC: room, outdoorC: outdoor, kWh: heat + 0.1, hotWaterKWh: 0.1 }));
      room += a * heat - b * (room - outdoor) + c;
    }
    return out;
  }

  it('reports nothing until there are enough days', () => {
    const r = runHarness(synthetic(5), cal);
    expect(r).toEqual({ status: 'not_enough_data', usableDays: 5, needDays: 12, usableHours: 120 });
  });

  it('ignores hours without the hot-water split', () => {
    const hours = synthetic(14).map(h => ({ ...h, hotWaterKWh: null }));
    expect(runHarness(hours, cal).status).toBe('not_enough_data');
  });

  it('recovers a house that follows the model and beats the naive baseline on held-out days', () => {
    const r = runHarness(synthetic(15), cal);
    if (r.status !== 'ok') throw new Error('expected a fit');
    expect(r.room.a).toBeCloseTo(0.3, 3);
    expect(r.room.b).toBeCloseTo(0.05, 3);
    expect(r.room.c).toBeCloseTo(0.02, 3);
    expect(r.testDays).toBe(5);
    expect(r.room.beatsNaive).toBe(true);
    expect(r.room.horizons['6h'].modelMae).toBeLessThan(1e-6);
    expect(r.sun).toBeNull();
  });

  it('finds the sun term when the room also warms with sun, and it lowers the error', () => {
    const d = 1.5;
    const sunAt = (i: number) => (i % 24 >= 9 && i % 24 <= 14 ? 0.1 + 0.05 * ((i * 31) % 5) : 0);
    const out: ArchiveHour[] = [];
    let room = 21;
    for (let i = 0; i < 15 * 24; i++) {
      const outdoor = 2 + 4 * Math.sin(i / 7);
      const heat = 0.4 + 0.8 * ((i * 7919) % 13) / 13;
      out.push(row(D1 + i * HOUR, { roomC: room, outdoorC: outdoor, kWh: heat + 0.1, hotWaterKWh: 0.1 }));
      room += 0.3 * heat - 0.05 * (room - outdoor) + 0.02 + d * sunAt(i);
    }
    const sun = new Map(out.map((h, i) => [h.startMs, sunAt(i)]));
    const r = runHarness(out, cal, undefined, sun);
    if (r.status !== 'ok' || !r.sun) throw new Error('expected a sun fit');
    expect(r.sun.d).toBeCloseTo(d, 3);
    expect(r.sun.improves).toBe(true);
  });
});

describe('sun proxy', () => {
  const LAT = 55.6;
  const LON = 13.0;

  it('puts the December noon sun near 11 degrees in southern Sweden', () => {
    const elev = solarElevationDeg(Date.UTC(2026, 11, 12, 11, 8), LAT, LON); // about solar noon
    expect(elev).toBeGreaterThan(10);
    expect(elev).toBeLessThan(12.5);
  });

  it('is 0 at night whatever the cloud, and unknown by day without cloud cover', () => {
    expect(sunProxy(Date.UTC(2026, 11, 12, 22), LAT, LON, null)).toBe(0);
    expect(sunProxy(Date.UTC(2026, 11, 12, 10), LAT, LON, null)).toBeNull();
  });

  it('drops with cloud cover', () => {
    const clear = sunProxy(Date.UTC(2026, 11, 12, 10), LAT, LON, 0)!;
    const overcast = sunProxy(Date.UTC(2026, 11, 12, 10), LAT, LON, 100)!;
    expect(clear).toBeGreaterThan(0.15);
    expect(overcast).toBeCloseTo(clear * 0.25, 6);
  });
});

describe('weatherFromThermalPoints', () => {
  it('reads cloud cover per hour and treats failed fetches as unknown', () => {
    const w = weatherFromThermalPoints([
      { timestamp: '2026-12-12T13:00:07Z', weatherConditions: { windSpeed: 6, humidity: 70, cloudCover: 12 } },
      { timestamp: '2026-12-12T14:00:05Z', weatherConditions: { windSpeed: 0, humidity: 0, cloudCover: 0 } },
      { timestamp: '2026-12-12T15:00:05Z', weatherMissing: true, weatherConditions: { windSpeed: 0, humidity: 0, cloudCover: 0 } },
      { timestamp: '2026-12-12T16:00:05Z', weatherConditions: { windSpeed: 3, humidity: 80, cloudCover: 0 } }
    ]);
    expect(w).toEqual([
      { startMs: Date.UTC(2026, 11, 12, 13), cloudPct: 12 },
      { startMs: Date.UTC(2026, 11, 12, 14), cloudPct: null },
      { startMs: Date.UTC(2026, 11, 12, 15), cloudPct: null },
      { startMs: Date.UTC(2026, 11, 12, 16), cloudPct: 0 }
    ]);
  });
});

describe('decision replay', () => {
  const settings = {
    price_shift_coast_enabled: true, preheat_cheap_percentile: 0.3, preheat_horizon_hours: 12,
    grid_fee_per_kwh: 1.04, price_data_source: 'tibber', temp_step_max: 1, curve_gate_off_offset_c: 0.5,
    min_setpoint_change_minutes: 10, time_zone_offset: 1, use_dst: false, price_shift_coast_min_gain: 0.5
  };
  const cfg: ReplayConfig = configFromSettings(settings, 14);

  it('loads the replay settings through the app loader', () => {
    expect(cfg.shift.coastEnabled).toBe(true);
    expect(cfg.shift.cheapShare).toBe(0.3);
    expect(cfg.gridFee).toBe(1.04);
    expect(cfg.gateOffsetC).toBe(0.5);
    expect(cfg.gridStepC).toBe(1);
    expect(cfg.reactMinutes).toBe(10);
  });

  /** Prices with an evening peak each day; the second day's peak is higher. */
  const priceAt = (ms: number) => {
    const h = localHour(ms);
    const day = Math.floor((ms - D1) / DAY);
    return h >= 17 && h <= 19 ? 4 + day * 0.5 : 1.5 + 0.04 * h;
  };

  /**
   * The app, emulated independently: its own price filter (today, plus tomorrow from 14:00 local)
   * and its own carried coast state, recording what each run saw and decided.
   */
  function recordedArchive(): ArchiveHour[] {
    const hours = Array.from({ length: 4 * 24 }, (_, i) => row(D1 - DAY + i * HOUR, { price: priceAt(D1 - DAY + i * HOUR) }));
    let state: CoastState = { active: false };
    for (let i = 24; i < hours.length; i++) {
      const h = hours[i];
      const now = h.startMs + 300000;
      const dayStart = D1 + Math.floor((h.startMs - D1) / DAY) * DAY;
      const end = dayStart + (localHour(h.startMs) >= 14 ? 2 : 1) * DAY;
      const prices = hours.filter(x => x.startMs >= dayStart && x.startMs < end).map(x => ({ time: new Date(x.startMs).toISOString(), price: x.price as number }));
      const window = classifyPriceWindow(prices, now, {
        horizonHours: 12, cheapShare: 0.3, gridFee: 1.04, preheatMinRatio: cfg.shift.preheatMinRatio,
        preheatMaxHours: cfg.shift.preheatMaxHours, coastHours: PRICE_SHIFT_CONSTANTS.DEFAULT_COAST_HOURS,
        coastRecoveryHours: cfg.shift.coastRecoveryHours
      });
      const target = state.active ? (state.coastTargetC as number) : 22;
      const room = state.active ? 21.5 - 0.1 * ((h.startMs - (state.startedAtMs as number)) / HOUR + 1) : 21.5;
      const d = decideCoast({
        nowMs: now, zoneMode: 2, zoneHeating: (hours[i - 1].heatPolls ?? 0) > 0, roomC: room, currentTargetC: target,
        comfortMinC: 20.5, comfortMaxC: 22, gateOffsetC: 0.5, gridStepC: 1, boostActive: false, reactMinutes: 10, window
      }, state, cfg.shift);
      const coasting = d.action === 'start' || d.action === 'hold';
      hours[i] = {
        ...h, runRoomC: room, runTargetC: target, cheapAtOrBelow: window.cheapAtOrBelow, expensiveAtOrAbove: window.expensiveAtOrAbove,
        coastCode: d.code ?? null, mode: coasting ? 'coast' : 'none', heatPolls: coasting ? 0 : 6
      };
      state = d.state;
    }
    return hours;
  }

  it('reproduces every recorded decision and threshold, and skips hours whose prices run past the archive', () => {
    const hours = recordedArchive();
    const r = replayRecordedHours(hours, [], cfg, D1);
    expect(r.codesMatched).toBe(r.scored);
    expect(r.thresholdsMatched).toBe(r.thresholdsCompared);
    expect(r.mismatches).toEqual([]);
    expect(r.confusion.start?.start).toBeGreaterThanOrEqual(2);
    // The last day's hours from 14:00 would need the day after it: skipped.
    expect(r.skipped['prices the app knew run past the archive']).toBe(10);
    expect(r.scored).toBe(2 * 24 + 14);
  });

  it('rebuilds the coast state from the recorded codes', () => {
    const hours = recordedArchive();
    const i = hours.findIndex(h => h.coastCode === 'start');
    const st = recordedStateBefore(hours, i + 1, cfg);
    expect(st).toMatchObject({ active: true, startRoomC: 21.5, restoreTargetC: 22, coastTargetC: 21 });
    expect(st.startedAtMs).toBe(hours[i].startMs + 300000);
    expect(recordedStateBefore(hours, i, cfg)).toEqual({ active: false });
  });

  it('flags a changed code and changed thresholds, and accepts a start stopped by the write limit', () => {
    const hours = recordedArchive();
    const start = hours.findIndex(h => h.coastCode === 'start');
    const quiet = hours.findIndex((h, i) => i > 30 && h.coastCode === 'not_expensive');
    hours[quiet] = { ...hours[quiet], coastCode: 'gain_low' };
    hours[quiet + 1] = { ...hours[quiet + 1], expensiveAtOrAbove: (hours[quiet + 1].expensiveAtOrAbove as number) + 0.5 };
    const r = replayRecordedHours(hours, [], cfg, D1);
    expect(r.mismatches.map(m => [m.startMs, m.codeMatch, m.thresholdsMatch])).toEqual([
      [hours[quiet].startMs, false, true],
      [hours[quiet + 1].startMs, true, false]
    ]);
    // A start the setpoint constraints stopped: the app stays idle and the next hour starts fresh.
    const limited = recordedArchive();
    limited[start] = { ...limited[start], coastCode: 'write_limit' };
    const r2 = replayRecordedHours(limited, [], cfg, D1);
    expect(r2.mismatches.find(m => m.startMs === limited[start].startMs)).toBeUndefined();
  });

  it('judges the hour after a start by its own polls, not the heating before the start', () => {
    const hours = recordedArchive();
    const start = hours.findIndex(h => h.coastCode === 'start');
    expect(hours[start + 1].coastCode).toBe('hold');
    // The unit heated until the coast began and took a few minutes to stop.
    hours[start] = { ...hours[start], heatPolls: 3 };
    expect(replayRecordedHours(hours, [], cfg, D1).mismatches).toEqual([]);
    // A coast that really did not stop the unit still reads as a failure.
    hours[start + 1] = { ...hours[start + 1], heatPolls: 6 };
    const failed = replayRecordedHours(hours, [], cfg, D1).mismatches;
    expect(failed[0]).toMatchObject({ startMs: hours[start + 1].startMs, recordedCode: 'hold', replayCode: 'end_failed' });
  });

  it('shows threshold mismatches only at 13:00 when the publication hour is assumed one hour early', () => {
    const r = replayRecordedHours(recordedArchive(), [], configFromSettings(settings, 13), D1);
    const wrong = r.mismatches.filter(m => m.thresholdsMatch === false).map(m => localHour(m.startMs));
    expect(wrong.length).toBeGreaterThan(0);
    expect(new Set(wrong)).toEqual(new Set([13]));
  });

  it('what-if: a stricter minimum gain coasts no more than the recorded run', () => {
    const hours = recordedArchive();
    const same = replayFree(hours, [], cfg, D1);
    expect(same.coastStarts).toBe(same.recordedCoastStarts);
    expect(same.coastHours).toBe(same.recordedCoastHours);
    const strict = replayFree(hours, [], configFromSettings({ ...settings, price_shift_coast_min_gain: 5 }, 14), D1);
    expect(strict.coastStarts).toBe(0);
  });
});
