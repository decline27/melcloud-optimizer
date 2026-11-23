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
  exitMarginC: 0.5
};

// The 2026-11-22 evening: target 22, room 19, curve at 36 °C water, 2 °C outdoor.
function input(over: Partial<FlowBoostInput> = {}): FlowBoostInput {
  return {
    nowMs: T0,
    zoneMode: 2,
    zoneHeating: true,
    roomC: 19,
    zoneTargetC: 22,
    comfortMinC: 18,
    comfortMaxC: 23,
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
  lastWriteAtMs: T0 - HOUR,
  flowTargetC: 38,
  roomAtLastWriteC: 19,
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

  it('enters Flow mode one step above the curve once the deficit has lasted', () => {
    const d = decideFlowBoost(input({ nowMs: T0 + 2 * HOUR }), { active: false, deficitSinceMs: T0 }, settings);
    expect(d.action).toBe('enter');
    expect(d.flowTargetC).toBe(38);
    expect(d.state).toMatchObject({ active: true, flowTargetC: 38, roomAtLastWriteC: 19, lastWriteAtMs: T0 + 2 * HOUR });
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
    const d = decideFlowBoost(input({ priceExpensive: true, nowMs: T0 + 3 * HOUR }), { active: false, deficitSinceMs: T0 }, settings);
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

  it('measures the deficit against the comfort maximum when the target is above it', () => {
    const d = decideFlowBoost(input({ zoneTargetC: 26, roomC: 22 }), INITIAL_FLOW_BOOST_STATE, settings);
    expect(d.action).toBe('none');
    expect(d.state.deficitSinceMs).toBeNull();
  });
});

describe('decideFlowBoost: while boosting', () => {
  it('raises one step when the room has not risen since the last write', () => {
    const d = decideFlowBoost(input({ zoneMode: 1 }), active(), settings);
    expect(d.action).toBe('raise');
    expect(d.flowTargetC).toBe(40);
    expect(d.state).toMatchObject({ active: true, flowTargetC: 40, lastWriteAtMs: T0, roomAtLastWriteC: 19 });
  });

  it('holds while the room is rising', () => {
    const d = decideFlowBoost(input({ zoneMode: 1, roomC: 19.5 }), active(), settings);
    expect(d.action).toBe('hold');
    expect(d.state).toEqual(active());
  });

  it('holds inside the minimum write gap', () => {
    const d = decideFlowBoost(input({ zoneMode: 1 }), active({ lastWriteAtMs: T0 - 10 * 60000 }), settings);
    expect(d.action).toBe('hold');
  });

  it('holds at the cap', () => {
    const d = decideFlowBoost(input({ zoneMode: 1 }), active({ flowTargetC: 45 }), settings);
    expect(d.action).toBe('hold');
  });

  it('does not raise in an expensive hour above the comfort minimum, and does not exit for price', () => {
    const d = decideFlowBoost(input({ zoneMode: 1, priceExpensive: true }), active(), settings);
    expect(d.action).toBe('hold');
  });

  it('returns to Curve mode once the room is within the exit margin', () => {
    const d = decideFlowBoost(input({ zoneMode: 1, roomC: 21.5 }), active(), settings);
    expect(d.action).toBe('exit');
    expect(d.state).toEqual({ active: false, deficitSinceMs: null });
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

  it('round-trips an active state', () => {
    expect(parseFlowBoostState(JSON.parse(JSON.stringify(active())))).toEqual(active());
  });
});
