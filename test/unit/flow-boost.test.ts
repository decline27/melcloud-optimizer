import {
  decideFlowBoost,
  parseFlowBoostState,
  FlowBoostInput,
  FlowBoostSettings,
  FlowBoostState,
  INITIAL_FLOW_BOOST_STATE
} from '../../src/services/flow-boost';

const HOUR = 3600000;
const T0 = Date.UTC(2026, 10, 22, 18, 0, 0);

const settings: FlowBoostSettings = {
  enabled: true,
  entryDeficitC: 1.5,
  entryHours: 2,
  stepC: 2,
  maxFlowC: 45,
  exitMarginC: 0.5,
  raiseHours: 2,
  stallHours: 4,
  stallRestHours: 12
};

// The 2026-11-22 evening: target 22, room 19, curve at 36 °C water, 2 °C outdoor.
function input(over: Partial<FlowBoostInput> = {}): FlowBoostInput {
  return {
    nowMs: T0,
    zoneMode: 2,
    zoneHeating: true,
    roomC: 19,
    zoneTargetC: 22,
    comfortMinC: 20.5,
    comfortMaxC: 24,
    measuredFlowC: 36,
    priceExpensive: false,
    minWriteGapMinutes: 30,
    ...over
  };
}

const active = (over: Partial<FlowBoostState> = {}): FlowBoostState => ({
  active: true,
  deficitSinceMs: null,
  startedAtMs: T0 - 2 * HOUR,
  lastWriteAtMs: T0 - 3 * HOUR,
  flowTargetC: 38,
  bestRoomC: 19,
  lastProgressAtMs: T0 - 3 * HOUR,
  ...over
});

describe('decideFlowBoost: entering', () => {
  it('does nothing while switched off', () => {
    const d = decideFlowBoost(input(), INITIAL_FLOW_BOOST_STATE, { ...settings, enabled: false });
    expect(d.action).toBe('none');
    expect(d.state).toEqual({ active: false, deficitSinceMs: null });
  });

  it('starts the deficit clock on the first cold run and waits for the entry hours', () => {
    const first = decideFlowBoost(input(), INITIAL_FLOW_BOOST_STATE, settings);
    expect(first.action).toBe('none');
    expect(first.state.deficitSinceMs).toBe(T0);

    const oneHourLater = decideFlowBoost(input({ nowMs: T0 + HOUR }), first.state, settings);
    expect(oneHourLater.action).toBe('none');
    expect(oneHourLater.state.deficitSinceMs).toBe(T0);
  });

  it('also boosts a room below the comfort minimum when the deficit to the target is small', () => {
    // Live 2026-11-28: band 20.5-22 (middle 21.25), target 22, room 20.0 for hours, curve 42 °C.
    const band = { comfortMinC: 20.5, comfortMaxC: 22, zoneTargetC: 22, roomC: 20, measuredFlowC: 42 };
    const first = decideFlowBoost(input(band), INITIAL_FLOW_BOOST_STATE, settings);
    expect(first.action).toBe('none');
    expect(first.state.deficitSinceMs).toBe(T0);
    expect(first.reason).toContain('below the 20.5°C comfort minimum for 0.0 h');
    const d = decideFlowBoost(input({ ...band, nowMs: T0 + 2 * HOUR }), first.state, settings);
    expect(d.action).toBe('enter');
    expect(d.flowTargetC).toBe(44);
    expect(d.reason).toContain('below the 20.5°C comfort minimum for 2.0 h');
    // At the minimum, the small deficit alone does nothing.
    const atMin = decideFlowBoost(input({ ...band, roomC: 20.5, nowMs: T0 + 2 * HOUR }), first.state, settings);
    expect(atMin.action).toBe('none');
    expect(atMin.state.deficitSinceMs).toBeNull();
  });

  it('enters Flow mode one step above the curve once the deficit has lasted', () => {
    const d = decideFlowBoost(input({ nowMs: T0 + 2 * HOUR }), { active: false, deficitSinceMs: T0 }, settings);
    expect(d.action).toBe('enter');
    expect(d.flowTargetC).toBe(38);
    expect(d.state).toMatchObject({ active: true, flowTargetC: 38, bestRoomC: 19, lastWriteAtMs: T0 + 2 * HOUR, lastProgressAtMs: T0 + 2 * HOUR });
  });

  it('resets the clock when the room comes back within the deficit', () => {
    const d = decideFlowBoost(input({ roomC: 21 }), { active: false, deficitSinceMs: T0 - 5 * HOUR }, settings);
    expect(d.action).toBe('none');
    expect(d.state.deficitSinceMs).toBeNull();
  });

  it('only acts from Curve mode', () => {
    for (const zoneMode of [0, 1, undefined]) {
      const d = decideFlowBoost(input({ zoneMode, nowMs: T0 + 3 * HOUR }), { active: false, deficitSinceMs: T0 }, settings);
      expect(d.action).toBe('none');
    }
  });

  it('waits while the zone is not space heating (hot water run gives a misleading flow reading)', () => {
    const d = decideFlowBoost(input({ zoneHeating: false, measuredFlowC: 53, nowMs: T0 + 3 * HOUR }), { active: false, deficitSinceMs: T0 }, settings);
    expect(d.action).toBe('none');
    expect(d.state.deficitSinceMs).toBe(T0);
  });

  it('waits without a flow reading', () => {
    const d = decideFlowBoost(input({ measuredFlowC: null, nowMs: T0 + 3 * HOUR }), { active: false, deficitSinceMs: T0 }, settings);
    expect(d.action).toBe('none');
  });

  it('waits out an expensive hour when the room is above the comfort minimum', () => {
    const d = decideFlowBoost(input({ priceExpensive: true, roomC: 20.5, nowMs: T0 + 3 * HOUR }), { active: false, deficitSinceMs: T0 }, settings);
    expect(d.action).toBe('none');
    expect(d.state.deficitSinceMs).toBe(T0);
  });

  it('enters even in an expensive hour when the room is below the comfort minimum', () => {
    const d = decideFlowBoost(input({ priceExpensive: true, roomC: 17.5, nowMs: T0 + 3 * HOUR }), { active: false, deficitSinceMs: T0 }, settings);
    expect(d.action).toBe('enter');
  });

  it('never sets the water above the cap, and skips the boost when the curve is already there', () => {
    const capped = decideFlowBoost(input({ measuredFlowC: 44, nowMs: T0 + 3 * HOUR }), { active: false, deficitSinceMs: T0 }, settings);
    expect(capped.action).toBe('enter');
    expect(capped.flowTargetC).toBe(45);

    const atCap = decideFlowBoost(input({ measuredFlowC: 45.5, nowMs: T0 + 3 * HOUR }), { active: false, deficitSinceMs: T0 }, settings);
    expect(atCap.action).toBe('none');
  });

  it('caps the reference at the middle of the comfort band when the target is above it', () => {
    // Band 20.5-24 -> midpoint 22.25. Target 24: room 21 is only 1.25 below the reference.
    const d = decideFlowBoost(input({ zoneTargetC: 24, roomC: 21 }), INITIAL_FLOW_BOOST_STATE, settings);
    expect(d.action).toBe('none');
    expect(d.state.deficitSinceMs).toBeNull();
  });
});

describe('decideFlowBoost: while boosting', () => {
  it('raises one step after raiseHours without a new room high', () => {
    const d = decideFlowBoost(input({ zoneMode: 1 }), active(), settings);
    expect(d.action).toBe('raise');
    expect(d.flowTargetC).toBe(40);
    expect(d.state).toMatchObject({ active: true, flowTargetC: 40, lastWriteAtMs: T0, bestRoomC: 19, lastProgressAtMs: T0 });
  });

  it('does not raise one hour after a write (slow house, 0.5 °C sensor)', () => {
    const d = decideFlowBoost(input({ zoneMode: 1 }), active({ lastWriteAtMs: T0 - HOUR, lastProgressAtMs: T0 - HOUR }), settings);
    expect(d.action).toBe('hold');
  });

  it('holds and records a new room high, restarting the raise clock', () => {
    const d = decideFlowBoost(input({ zoneMode: 1, roomC: 19.5 }), active(), settings);
    expect(d.action).toBe('hold');
    expect(d.state).toMatchObject({ bestRoomC: 19.5, lastProgressAtMs: T0, flowTargetC: 38 });

    const later = decideFlowBoost(input({ zoneMode: 1, roomC: 19.5, nowMs: T0 + HOUR }), d.state, settings);
    expect(later.action).toBe('hold');
    const stalled = decideFlowBoost(input({ zoneMode: 1, roomC: 19.5, nowMs: T0 + 2 * HOUR }), d.state, settings);
    expect(stalled.action).toBe('raise');
  });

  it('raises after a stall even though the room is above where the boost started', () => {
    // Live 2026-11-23: 18.5 at entry, 19 later. A stall at 19 must still lead to a raise.
    const d = decideFlowBoost(input({ zoneMode: 1, roomC: 19 }), active({ bestRoomC: 19, lastProgressAtMs: T0 - 2 * HOUR }), settings);
    expect(d.action).toBe('raise');
  });

  it('holds inside the minimum write gap', () => {
    const d = decideFlowBoost(input({ zoneMode: 1 }), active({ lastWriteAtMs: T0 - 10 * 60000 }), settings);
    expect(d.action).toBe('hold');
  });

  it('holds at the cap', () => {
    const d = decideFlowBoost(input({ zoneMode: 1 }), active({ flowTargetC: 45 }), settings);
    expect(d.action).toBe('hold');
  });

  it('ends a boost stalled at the cap and rests before boosting again, unless the room is below the minimum', () => {
    // Live 2026-11-26: 45 °C since 03:00, room flat at 20.5 °C, band 20-24 (minimum 20).
    const atCap = active({ flowTargetC: 45, bestRoomC: 20.5, lastWriteAtMs: T0 - 4 * HOUR, lastProgressAtMs: T0 - 4 * HOUR });
    const warm = { zoneMode: 1, roomC: 20.5, comfortMinC: 20 };
    const d = decideFlowBoost(input(warm), atCap, settings);
    expect(d.action).toBe('exit');
    expect(d.reason).toMatch(/stalled/);
    expect(d.state).toEqual({ active: false, deficitSinceMs: null, stalledUntilMs: T0 + 12 * HOUR });

    // Not yet 4 h, or not at the cap, or the room just rose: keeps going.
    const young = active({ flowTargetC: 45, bestRoomC: 20.5, lastWriteAtMs: T0 - 3 * HOUR, lastProgressAtMs: T0 - 3 * HOUR });
    expect(decideFlowBoost(input(warm), young, settings).action).toBe('hold');
    expect(decideFlowBoost(input(warm), { ...atCap, flowTargetC: 43 }, settings).action).toBe('raise');
    expect(decideFlowBoost(input({ ...warm, roomC: 21 }), atCap, settings).action).toBe('hold');
    // Below the comfort minimum the boost is what holds the room: it never stalls out.
    expect(decideFlowBoost(input({ zoneMode: 1, roomC: 19.5, comfortMinC: 20 }), atCap, settings).action).toBe('hold');

    // Resting: the deficit does not start a new boost, and the rest survives a restart.
    const rested = parseFlowBoostState(JSON.parse(JSON.stringify(d.state)));
    expect(rested.stalledUntilMs).toBe(T0 + 12 * HOUR);
    const curve = { roomC: 20.5, comfortMinC: 20 };
    const waiting = decideFlowBoost(input({ ...curve, nowMs: T0 + 6 * HOUR }), { ...rested, deficitSinceMs: T0 }, settings);
    expect(waiting.action).toBe('none');
    expect(waiting.state.stalledUntilMs).toBe(T0 + 12 * HOUR);
    // ...unless the room has fallen below the comfort minimum.
    const cold = decideFlowBoost(input({ roomC: 19.5, comfortMinC: 20, nowMs: T0 + 6 * HOUR }), { ...rested, deficitSinceMs: T0 + 3 * HOUR }, settings);
    expect(cold.action).toBe('enter');
    // After the rest, the deficit has to last the entry hours again.
    const after = decideFlowBoost(input({ ...curve, nowMs: T0 + 13 * HOUR }), rested, settings);
    expect(after.action).toBe('none');
    expect(after.state.deficitSinceMs).toBe(T0 + 13 * HOUR);
  });

  it('does not raise in an expensive hour above the comfort minimum, and does not exit for price', () => {
    const d = decideFlowBoost(input({ zoneMode: 1, priceExpensive: true, roomC: 20.5 }), active({ bestRoomC: 20.5 }), settings);
    expect(d.action).toBe('hold');
  });

  it('returns to Curve mode once the room is within the exit margin', () => {
    const d = decideFlowBoost(input({ zoneMode: 1, roomC: 21.5 }), active(), settings);
    expect(d.action).toBe('exit');
    expect(d.state).toEqual({ active: false, deficitSinceMs: null });
  });

  it('exits at the band midpoint even when the optimizer has pushed the target to 24', () => {
    // Live 2026-11-23: target 22 -> 24 while boosting. Midpoint 22.25, margin 0.5 -> exit at 21.75.
    expect(decideFlowBoost(input({ zoneMode: 1, zoneTargetC: 24, roomC: 21.5 }), active(), settings).action).not.toBe('exit');
    expect(decideFlowBoost(input({ zoneMode: 1, zoneTargetC: 24, roomC: 22 }), active(), settings).action).toBe('exit');
  });

  it('exits when the optimizer lowers the target to coast', () => {
    const d = decideFlowBoost(input({ zoneMode: 1, roomC: 19, zoneTargetC: 18.5 }), active(), settings);
    expect(d.action).toBe('exit');
  });

  it('returns to Curve mode when the user turns the boost off', () => {
    const d = decideFlowBoost(input({ zoneMode: 1 }), active(), { ...settings, enabled: false });
    expect(d.action).toBe('exit');
  });

  it('releases without writing when the zone left Flow mode outside the app', () => {
    for (const zoneMode of [0, 2]) {
      const d = decideFlowBoost(input({ zoneMode }), active(), settings);
      expect(d.action).toBe('release');
      expect(d.flowTargetC).toBeUndefined();
      expect(d.state.active).toBe(false);
    }
  });
});

describe('parseFlowBoostState', () => {
  it('falls back to idle for missing or malformed state', () => {
    expect(parseFlowBoostState(undefined)).toEqual({ active: false, deficitSinceMs: null });
    expect(parseFlowBoostState('x')).toEqual({ active: false, deficitSinceMs: null });
    expect(parseFlowBoostState({ active: true })).toEqual({ active: false, deficitSinceMs: null });
  });

  it('round-trips an active state, reading a state without a kind as a comfort boost', () => {
    expect(parseFlowBoostState(JSON.parse(JSON.stringify(active())))).toEqual({ ...active(), kind: 'comfort' });
    const preheat = active({ kind: 'preheat' });
    expect(parseFlowBoostState(JSON.parse(JSON.stringify(preheat)))).toEqual(preheat);
  });

  it('carries over a state saved before bestRoomC existed', () => {
    const old = { active: true, deficitSinceMs: null, startedAtMs: 1, lastWriteAtMs: 5, flowTargetC: 44, roomAtLastWriteC: 18.5 };
    expect(parseFlowBoostState(old)).toMatchObject({ active: true, flowTargetC: 44, bestRoomC: 18.5, lastProgressAtMs: 5 });
  });
});

describe('decideFlowBoost: preheat', () => {
  // Band 19-23 (middle 21, preheat target 22), curve at 40 °C water, cheap night hour before a peak.
  const open = { enabled: true, window: true, liftC: 1, windowReason: 'cheap hour (2.67), peak 5.06 ahead, delivered ratio 1.90' };
  const shut = { ...open, window: false, windowReason: 'normal hour (3.60)' };
  const pre = (over: Partial<FlowBoostInput> = {}) =>
    input({ comfortMinC: 19, comfortMaxC: 23, zoneTargetC: 23, roomC: 20.5, measuredFlowC: 40, preheat: open, ...over });

  it('enters at once in a cheap hour before a peak, from a room at or below the middle of the band', () => {
    const d = decideFlowBoost(pre(), INITIAL_FLOW_BOOST_STATE, settings);
    expect(d.action).toBe('enter');
    expect(d.flowTargetC).toBe(42);
    expect(d.state.kind).toBe('preheat');
    expect(d.reason).toContain('Preheat');
  });

  it('works with the comfort boost switched off', () => {
    expect(decideFlowBoost(pre(), INITIAL_FLOW_BOOST_STATE, { ...settings, enabled: false }).action).toBe('enter');
  });

  it('does not enter when the window is shut, preheat is off, the room is above the middle, or not in Curve mode', () => {
    expect(decideFlowBoost(pre({ preheat: shut }), INITIAL_FLOW_BOOST_STATE, settings).action).toBe('none');
    expect(decideFlowBoost(pre({ preheat: { ...open, enabled: false } }), INITIAL_FLOW_BOOST_STATE, settings).action).toBe('none');
    expect(decideFlowBoost(pre({ preheat: null }), INITIAL_FLOW_BOOST_STATE, settings).action).toBe('none');
    const warm = decideFlowBoost(pre({ roomC: 21.5 }), INITIAL_FLOW_BOOST_STATE, settings);
    expect(warm.action).toBe('none');
    expect(warm.reason).toContain('no preheat');
    expect(decideFlowBoost(pre({ zoneMode: 0 }), INITIAL_FLOW_BOOST_STATE, settings).action).toBe('none');
  });

  it('exits when the cheap hours end, and when the room reaches the preheat target', () => {
    const running = active({ kind: 'preheat', flowTargetC: 42 });
    const over = decideFlowBoost(pre({ zoneMode: 1, preheat: shut }), running, settings);
    expect(over.action).toBe('exit');
    expect(over.reason).toContain('no longer pays');
    const done = decideFlowBoost(pre({ zoneMode: 1, roomC: 21.5 }), running, settings);
    expect(done.action).toBe('exit');
    expect(done.reason).toContain('Preheat done');
  });

  it('ends a preheat at its hour limit even while heating ahead still pays', () => {
    const hold = { ...shut, hold: true, maxHours: 4 };
    const young = active({ kind: 'preheat', flowTargetC: 42, startedAtMs: T0 - 3 * HOUR });
    expect(decideFlowBoost(pre({ zoneMode: 1, preheat: hold }), young, settings).action).not.toBe('exit');
    // Runs are hourly and a little late or early: 4 h less a few seconds counts as 4 h.
    const old = active({ kind: 'preheat', flowTargetC: 42, startedAtMs: T0 - 4 * HOUR + 20000 });
    const d = decideFlowBoost(pre({ zoneMode: 1, preheat: { ...hold, window: true } }), old, settings);
    expect(d.action).toBe('exit');
    expect(d.reason).toContain('4 h limit');
  });

  it('keeps a running preheat going while heating now still pays (hold), but never starts on hold alone', () => {
    const running = active({ kind: 'preheat', flowTargetC: 42 });
    const hold = { ...shut, hold: true };
    const kept = decideFlowBoost(pre({ zoneMode: 1, preheat: hold }), running, settings);
    expect(kept.action).not.toBe('exit');
    expect(kept.state.active).toBe(true);
    expect(decideFlowBoost(pre({ preheat: hold }), INITIAL_FLOW_BOOST_STATE, settings).action).toBe('none');
    // Turned off still ends it, hold or not.
    expect(decideFlowBoost(pre({ zoneMode: 1, preheat: { ...hold, enabled: false } }), running, settings).action).toBe('exit');
  });

  it('keeps going as a comfort boost when the window shuts with the room still well below target', () => {
    const running = active({ kind: 'preheat', flowTargetC: 42 });
    const d = decideFlowBoost(pre({ zoneMode: 1, roomC: 19, preheat: shut }), running, settings);
    expect(d.action).toBe('hold');
    expect(d.state.kind).toBe('comfort');
    expect(d.state.startedAtMs).toBe(T0);
  });

  it('turns a comfort boost that has recovered into a preheat inside the window, and exits it otherwise', () => {
    const comfort = active({ kind: 'comfort', flowTargetC: 44 });
    const into = decideFlowBoost(pre({ zoneMode: 1, roomC: 20.5 }), comfort, settings);
    expect(into.action).toBe('hold');
    expect(into.state.kind).toBe('preheat');
    // The preheat's hour limit counts from the switch, not from the comfort boost's start.
    expect(into.state.startedAtMs).toBe(T0);
    const out = decideFlowBoost(pre({ zoneMode: 1, roomC: 20.5, preheat: shut }), comfort, settings);
    expect(out.action).toBe('exit');
  });

  it('raises a stalled preheat even in what the price tiers call an expensive hour', () => {
    const running = active({ kind: 'preheat', flowTargetC: 42, bestRoomC: 20.5 });
    const d = decideFlowBoost(pre({ zoneMode: 1, priceExpensive: true }), running, settings);
    expect(d.action).toBe('raise');
    expect(d.flowTargetC).toBe(44);
  });
});
