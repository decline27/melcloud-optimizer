import {
  classifyPriceWindow,
  decideCoast,
  parseCoastState,
  CoastInput,
  CoastState,
  PriceShiftSettings,
  PriceWindow,
  INITIAL_COAST_STATE
} from '../../src/services/price-shift';

const HOUR = 3600000;
// Delivered prices (markup included) from 2026-11-23 18:00 to 2026-11-24 22:00 UTC, live.
const START = Date.UTC(2026, 10, 23, 18, 0, 0);
const LIVE = [
  4.26, 4.04, 3.63, 3.41, 2.84, 2.68, // 18-23 UTC
  2.78, 2.70, 2.67, 2.77, 2.85, 3.64, 4.21, 4.35, 3.97, 3.60, 3.31, 3.26, // 00-11
  3.38, 3.85, 4.31, 4.96, 5.06, 4.65, 4.27, 3.95, 3.44, 3.20, 3.00 // 12-22
].map((price, i) => ({ time: new Date(START + i * HOUR).toISOString(), price }));
const at = (utcHour: number, day = 24) => Date.UTC(2026, 10, day, utcHour, 10, 0);
const opts = { horizonHours: 12, cheapShare: 0.3, gridFee: 0, preheatMinRatio: 1.25 };

const settings: PriceShiftSettings = {
  coastEnabled: true,
  preheatEnabled: true,
  cheapShare: 0.3,
  horizonHours: 12,
  coastStepC: 3,
  coastRecoveryHours: 2,
  // Off here; the minimum-gain tests below turn it on.
  coastMinGain: 0,
  coastDropC: 0.5,
  preheatLiftC: 1,
  preheatMinRatio: 1.25,
  preheatMaxHours: 4
};

describe('classifyPriceWindow', () => {
  it('calls the 16 UTC evening peak expensive and the 02 UTC night cheap with a peak ahead', () => {
    const peak = classifyPriceWindow(LIVE, at(16), opts);
    expect(peak.isExpensive).toBe(true);
    expect(peak.coastWorth).toBe(true);
    expect(peak.isCheap).toBe(false);

    const night = classifyPriceWindow(LIVE, at(2), opts);
    expect(night.isCheap).toBe(true);
    expect(night.upcomingPeakPrice).toBeCloseTo(4.35, 2);
    expect(night.peakRatio!).toBeGreaterThan(1.6);
    expect(night.preheatWorth).toBe(true);
  });

  it('includes a fixed adder that is not in the prices, which shrinks the ratio', () => {
    const night = classifyPriceWindow(LIVE, at(2), { ...opts, gridFee: 10 });
    expect(night.isCheap).toBe(true);
    expect(night.peakRatio!).toBeLessThan(1.25);
    expect(night.preheatWorth).toBe(false);
  });

  it('is neither cheap nor expensive midday, nor with too few hours, nor on a flat day', () => {
    const midday = classifyPriceWindow(LIVE, at(10), opts);
    expect(midday.isCheap || midday.isExpensive).toBe(false);
    expect(classifyPriceWindow(LIVE.slice(0, 5), at(20, 23), opts).reason).toContain('only');
    const flat = LIVE.map(p => ({ ...p, price: 3 }));
    expect(classifyPriceWindow(flat, at(10), opts).reason).toContain('flat');
  });

  it('preheats the midday dip before the evening peak, ranking only the hours left before it', () => {
    // 10-11 UTC (3.31, 3.26) is "normal" against the whole day, because the night was cheaper,
    // but it is the cheapest time left before the 5.06 peak at 16 UTC (live 2026-11-24).
    for (const h of [10, 11]) {
      const w = classifyPriceWindow(LIVE, at(h), opts);
      expect(w.isCheap).toBe(false);
      expect(w.upcomingPeakPrice).toBeCloseTo(5.06, 2);
      expect(w.preheatWorth).toBe(true);
      expect(w.reason).toContain('before the peak');
    }
    // 09 UTC (3.60): cheaper hours still to come before the peak - wait, but a running preheat may go on.
    const early = classifyPriceWindow(LIVE, at(9), opts);
    expect(early.preheatWorth).toBe(false);
    expect(early.preheatHold).toBe(true);
    // 14 UTC (4.31): expensive itself; neither start nor keep.
    const late = classifyPriceWindow(LIVE, at(14), opts);
    expect(late.preheatWorth).toBe(false);
    expect(late.preheatHold).toBe(false);
  });

  it('keeps a night preheat going through an hour that is not among the cheapest, while the ratio pays', () => {
    // 00 UTC (2.78) sits between cheaper hours before the 07 UTC peak: no start, but no stop either.
    const mid = classifyPriceWindow(LIVE, at(0), opts);
    expect(mid.preheatHold).toBe(true);
    expect(mid.preheatWorth).toBe(false);
    // Once the ratio (4.35 / 2.78 = 1.56) no longer reaches the threshold, a running preheat ends.
    expect(classifyPriceWindow(LIVE, at(0), { ...opts, preheatMinRatio: 1.6 }).preheatHold).toBe(false);
  });
});

function window(over: Partial<PriceWindow> = {}): PriceWindow {
  return {
    hours: 25, currentPrice: 5.06, cheapAtOrBelow: 2.85, expensiveAtOrAbove: 4.26,
    isCheap: false, isExpensive: true, upcomingPeakPrice: null, peakRatio: null, hoursToExpensive: null,
    coastWorth: true, preheatWorth: false, preheatHold: false, reason: 'expensive hour (5.06 >= 4.26)', ...over
  };
}

const T0 = at(16);
function coastInput(over: Partial<CoastInput> = {}): CoastInput {
  return {
    nowMs: T0, zoneMode: 2, zoneHeating: true, roomC: 21.5, currentTargetC: 23,
    comfortMinC: 19, comfortMaxC: 23, gateOffsetC: 1, gridStepC: 1, boostActive: false,
    reactMinutes: 10, window: window(), ...over
  };
}
const coasting = (over: Partial<CoastState> = {}): CoastState => ({
  active: true, startedAtMs: T0 - HOUR, startRoomC: 21.5, restoreTargetC: 23, coastTargetC: 20, ...over
});

describe('classifyPriceWindow: preheat lead time', () => {
  const capped = { ...opts, preheatMaxHours: 4 };
  it('does not start a night preheat 6 h before the morning peak, only within the cap', () => {
    // 23 UTC (2.68): cheap, ratio pays, but the first expensive hour (05 UTC, 3.64 in this window) is 6 h away.
    const early = classifyPriceWindow(LIVE, at(23, 23), capped);
    expect(early.hoursToExpensive).toBe(6);
    expect(early.preheatWorth).toBe(false);
    expect(early.reason).toContain('6 h away');
    expect(classifyPriceWindow(LIVE, at(23, 23), opts).preheatWorth).toBe(true); // uncapped it would
    // 02 UTC (2.70), 4 h before: starts.
    const close = classifyPriceWindow(LIVE, at(2), capped);
    expect(close.hoursToExpensive).toBe(4);
    expect(close.preheatWorth).toBe(true);
  });

  it('still starts the midday preheat 4 h before the afternoon expensive hours', () => {
    const w = classifyPriceWindow(LIVE, at(10), capped);
    expect(w.hoursToExpensive).toBe(4);
    expect(w.preheatWorth).toBe(true);
  });
});

describe('decideCoast: starting', () => {
  it('coasts from any room whose coast drop still ends at or above the comfort minimum (room guard)', () => {
    // Live 2026-11-26: band 20-22, room 20.5, target 22. The target may go to 19.5, under the
    // minimum, because the coast ends once the room reaches 20.0.
    const band = { comfortMinC: 20, comfortMaxC: 22, gridStepC: 0.5, currentTargetC: 22 };
    const d = decideCoast(coastInput({ ...band, roomC: 20.5 }), INITIAL_COAST_STATE, settings);
    expect(d.action).toBe('start');
    expect(d.targetC).toBe(19.5);
    // 20.4 - 0.5 drop would end under 20: no coast.
    const close = decideCoast(coastInput({ ...band, roomC: 20.4 }), INITIAL_COAST_STATE, settings);
    expect(close.action).toBe('none');
    expect(close.reason).toContain('coast drop');
    // The room it ends at is the guard: 20.5 -> 20.0 ends the coast and restores the target.
    const ended = decideCoast(coastInput({ ...band, roomC: 20, zoneHeating: false }),
      coasting({ startRoomC: 20.5, restoreTargetC: 22, coastTargetC: 19.5 }), settings);
    expect(ended.action).toBe('end');
    expect(ended.targetC).toBe(22);
  });

  it('never targets more than the stop margin below the comfort minimum', () => {
    // 20.6 - 1 = 19.6, rounded down to 19 on a 1 °C grid: more than 1 °C under the 20.1 minimum.
    const d = decideCoast(coastInput({ roomC: 20.6, comfortMinC: 20.1, comfortMaxC: 22 }), INITIAL_COAST_STATE, settings);
    expect(d.action).toBe('none');
    expect(d.reason).toContain('stop margin below the comfort minimum');
  });

  it('drops the target below the room by the stop margin, rounded down to the grid', () => {
    const d = decideCoast(coastInput(), INITIAL_COAST_STATE, settings);
    expect(d.action).toBe('start');
    expect(d.targetC).toBe(20); // 21.5 - 1 = 20.5, down to 20 on a 1 °C grid
    expect(d.state).toMatchObject({ active: true, startRoomC: 21.5, restoreTargetC: 23, coastTargetC: 20 });
  });

  it('does nothing when off, outside Curve mode, while boosting, or outside expensive hours', () => {
    expect(decideCoast(coastInput(), INITIAL_COAST_STATE, { ...settings, coastEnabled: false }).action).toBe('none');
    expect(decideCoast(coastInput({ zoneMode: 1 }), INITIAL_COAST_STATE, settings).action).toBe('none');
    expect(decideCoast(coastInput({ boostActive: true }), INITIAL_COAST_STATE, settings).action).toBe('none');
    expect(decideCoast(coastInput({ window: window({ isExpensive: false, coastWorth: false }) }), INITIAL_COAST_STATE, settings).action).toBe('none');
    expect(decideCoast(coastInput({ window: window({ coastWorth: false }) }), INITIAL_COAST_STATE, settings).action).toBe('none');
  });
});

describe('classifyPriceWindow: coast peak aiming', () => {
  // Live 2026-11-26 (local UTC+1, hours 00-21): morning 4.9, the afternoon peak 16-18 at 5.4-5.6.
  const local = [3.007, 3.022, 2.963, 2.916, 2.964, 3.068, 3.544, 4.489, 4.86, 4.884, 4.771, 4.706, 4.74, 4.87,
    4.949, 5.31, 5.5, 5.584, 5.404, 5.26, 4.64, 4.3];
  const day = local.map((price, i) => ({ time: new Date(Date.UTC(2026, 10, 25, 23 + i)).toISOString(), price }));
  const atLocal = (h: number) => Date.UTC(2026, 10, 25, 23 + h, 1);
  const aim = { ...opts, gridFee: 1.04, coastHours: 3, coastRecoveryHours: 2 };

  it('waits through the morning and the start of the afternoon for the dearest three hours', () => {
    const morning = classifyPriceWindow(day, atLocal(9), aim);
    expect(morning.isExpensive).toBe(true);
    expect(morning.coastBetterLaterMs).toBe(Date.UTC(2026, 10, 26, 13)); // 14 local: 14-17 beats 09-12
    const early = classifyPriceWindow(day, atLocal(14), aim);
    expect(early.coastBetterLaterMs).toBe(Date.UTC(2026, 10, 26, 15)); // 16 local: 16-19
    // 15 local: 15-18 is within 0.05 of 16-19, so this is the coast.
    const go = classifyPriceWindow(day, atLocal(15), aim);
    expect(go.isExpensive).toBe(true);
    expect(go.coastBetterLaterMs).toBeNull();
    expect(decideCoast(coastInput({ window: go }), INITIAL_COAST_STATE, settings).action).toBe('start');
    const wait = decideCoast(coastInput({ window: early }), INITIAL_COAST_STATE, settings);
    expect(wait.action).toBe('none');
    expect(wait.reason).toContain('waiting for it');
  });

  it('only compares windows that start before the room could recover, and needs a coast length', () => {
    // No recovery time: only windows starting within 3 h compete. 12-15 (4.85) beats 09-12 (4.79)
    // by more than 0.05; the dearer afternoon is out of reach.
    const shortReach = classifyPriceWindow(day, atLocal(9), { ...aim, coastRecoveryHours: 0 });
    expect(shortReach.coastBetterLaterMs).toBe(Date.UTC(2026, 10, 26, 11));
    expect(classifyPriceWindow(day, atLocal(9), opts).coastBetterLaterMs).toBeNull();
  });
});

describe('decideCoast: minimum gain against the recovery hours', () => {
  const local = [3.007, 3.022, 2.963, 2.916, 2.964, 3.068, 3.544, 4.489, 4.86, 4.884, 4.771, 4.706, 4.74, 4.87,
    4.949, 5.31, 5.5, 5.584, 5.404, 5.26, 4.64, 4.3];
  const day = local.map((price, i) => ({ time: new Date(Date.UTC(2026, 10, 25, 23 + i)).toISOString(), price }));
  const atLocal = (h: number) => Date.UTC(2026, 10, 25, 23 + h, 1);
  const aim = { ...opts, gridFee: 1.04, coastHours: 3, coastRecoveryHours: 2 };
  const strict = { ...settings, coastMinGain: 0.5 };

  it('skips a coast whose heat is bought back nearly as dear, and takes the one an hour later', () => {
    // 26 Nov 15 local: 15-17 at 5.47 against 18-19 at 5.33.
    const at15 = classifyPriceWindow(day, atLocal(15), aim);
    expect(at15.coastGain!).toBeCloseTo(0.13, 2);
    const skip = decideCoast(coastInput({ window: at15 }), INITIAL_COAST_STATE, strict);
    expect(skip.action).toBe('none');
    expect(skip.reason).toContain('saves only 0.13/kWh');
    // 16 local: 16-18 at 5.50 against 19-20 at 4.95.
    const at16 = classifyPriceWindow(day, atLocal(16), aim);
    expect(at16.coastGain!).toBeCloseTo(0.55, 2);
    expect(decideCoast(coastInput({ window: at16 }), INITIAL_COAST_STATE, strict).action).toBe('start');
  });

  it('does not coast blind when the recovery hours are not priced, and the test can be turned off', () => {
    const at19 = classifyPriceWindow(day, atLocal(19), aim); // 22-23 local not in the prices
    expect(at19.coastGain).toBeNull();
    const w = window({ coastGain: null });
    expect(decideCoast(coastInput({ window: w }), INITIAL_COAST_STATE, strict).reason).toContain('not priced');
    expect(decideCoast(coastInput({ window: w }), INITIAL_COAST_STATE, settings).action).toBe('start');
  });
});

describe('decideCoast: running', () => {
  it('holds the coast target while the hour stays expensive and the room has not fallen far', () => {
    const d = decideCoast(coastInput({ roomC: 21.5, zoneHeating: false }), coasting(), settings);
    expect(d.action).toBe('hold');
    expect(d.targetC).toBe(20);
  });

  it('restores the replaced target when the expensive hours end or the room has fallen the drop', () => {
    const over = decideCoast(coastInput({ zoneHeating: false, window: window({ isExpensive: false, coastWorth: false }) }), coasting(), settings);
    expect(over.action).toBe('end');
    expect(over.targetC).toBe(23);
    expect(over.state).toEqual({ active: false });
    const fell = decideCoast(coastInput({ roomC: 21, zoneHeating: false }), coasting(), settings);
    expect(fell.action).toBe('end');
    expect(fell.targetC).toBe(23);
  });

  it('gives up and blocks retries for the rest of the expensive stretch when the unit kept heating', () => {
    const d = decideCoast(coastInput({ zoneHeating: true }), coasting(), settings);
    expect(d.action).toBe('end');
    expect(d.failed).toBe(true);
    expect(d.state).toEqual({ active: false, blockedUntilNotExpensive: true });
    expect(decideCoast(coastInput(), d.state, settings).action).toBe('none');
    const later = decideCoast(coastInput({ window: window({ isExpensive: false, coastWorth: false }) }), d.state, settings);
    expect(later.state).toEqual({ active: false });
  });

  it('gives the unit time to react before calling the coast failed', () => {
    const d = decideCoast(coastInput({ zoneHeating: true }), coasting({ startedAtMs: T0 - 5 * 60000 }), settings);
    expect(d.action).toBe('hold');
  });

  it('ends when turned off, when the mode changes, or when a boost starts', () => {
    expect(decideCoast(coastInput({ zoneHeating: false }), coasting(), { ...settings, coastEnabled: false }).action).toBe('end');
    expect(decideCoast(coastInput({ zoneMode: 0, zoneHeating: false }), coasting(), settings).action).toBe('end');
    expect(decideCoast(coastInput({ boostActive: true, zoneHeating: false }), coasting(), settings).action).toBe('end');
  });
});

describe('parseCoastState', () => {
  it('falls back to idle for missing or malformed state and round-trips an active one', () => {
    expect(parseCoastState(undefined)).toEqual({ active: false });
    expect(parseCoastState({ active: true, startRoomC: 'x' })).toEqual({ active: false });
    expect(parseCoastState(JSON.parse(JSON.stringify(coasting())))).toEqual(coasting());
    expect(parseCoastState({ active: false, blockedUntilNotExpensive: true })).toEqual({ active: false, blockedUntilNotExpensive: true });
  });
});

describe('decideCoast: stable codes for the hourly archive', () => {
  const cases: Array<[string, CoastInput, CoastState, PriceShiftSettings, string]> = [
    ['start', coastInput(), INITIAL_COAST_STATE, settings, 'start'],
    ['off', coastInput(), INITIAL_COAST_STATE, { ...settings, coastEnabled: false }, 'off'],
    ['not curve', coastInput({ zoneMode: 0 }), INITIAL_COAST_STATE, settings, 'not_curve'],
    ['boost', coastInput({ boostActive: true }), INITIAL_COAST_STATE, settings, 'boost'],
    ['not expensive', coastInput({ window: window({ isExpensive: false }) }), INITIAL_COAST_STATE, settings, 'not_expensive'],
    ['spread', coastInput({ window: window({ coastWorth: false }) }), INITIAL_COAST_STATE, settings, 'spread_small'],
    ['later', coastInput({ window: window({ coastBetterLaterMs: T0 + HOUR }) }), INITIAL_COAST_STATE, settings, 'better_later'],
    ['gain low', coastInput({ window: window({ coastGain: 0.1 }) }), INITIAL_COAST_STATE, { ...settings, coastMinGain: 0.5 }, 'gain_low'],
    ['gain unpriced', coastInput({ window: window({ coastGain: null }) }), INITIAL_COAST_STATE, { ...settings, coastMinGain: 0.5 }, 'gain_unpriced'],
    ['room guard', coastInput({ roomC: 19.2 }), INITIAL_COAST_STATE, settings, 'room_guard'],
    ['target low', coastInput({ currentTargetC: 20 }), INITIAL_COAST_STATE, settings, 'target_low'],
    ['blocked', coastInput(), { active: false, blockedUntilNotExpensive: true }, settings, 'blocked'],
    ['no room', coastInput({ roomC: NaN }), INITIAL_COAST_STATE, settings, 'no_room'],
    ['hold', coastInput({ zoneHeating: false }), coasting(), settings, 'hold'],
    ['end: price', coastInput({ window: window({ isExpensive: false }) }), coasting(), settings, 'end_not_expensive'],
    ['end: drop', coastInput({ roomC: 20.9, zoneHeating: false }), coasting(), settings, 'end_room_drop'],
    ['end: failed', coastInput({ zoneHeating: true }), coasting(), settings, 'end_failed'],
    ['end: mode', coastInput({ zoneMode: 1 }), coasting(), settings, 'end_mode'],
  ];
  it.each(cases)('%s', (_name, input, state, s, code) => {
    expect(decideCoast(input, state, s).code).toBe(code);
  });
});
