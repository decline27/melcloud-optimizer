import { Optimizer } from '../../src/services/optimizer';
import { createMockLogger } from '../mocks';

// Coasting through the optimizer: one write across the room at the start of an expensive stretch,
// one write back when it ends, and the coast state persisted only after each write.
const HOUR = 3600000;
const NOW0 = Date.UTC(2026, 10, 24, 16, 5, 0); // evening peak

// 25 hours around NOW0: cheap night, the peak in the current hour.
function prices(peakHourMs: number) {
  const base = Math.floor(NOW0 / HOUR) * HOUR;
  const list = [];
  for (let i = -12; i <= 12; i++) {
    const t = base + i * HOUR;
    // Rising into the peak, cheap after it.
    const price = t === peakHourMs ? 5.06 : i < 0 ? 2.7 + 0.15 * (12 + i) : 2.6 + 0.01 * i;
    list.push({ time: new Date(t).toISOString(), price });
  }
  const current = list.find(p => Date.parse(p.time) === Math.floor(Date.now() / HOUR) * HOUR) ?? list[12];
  return { current, prices: list, priceLevel: 'NORMAL' };
}

describe('Optimizer: coasting in Curve mode', () => {
  const store: Record<string, unknown> = {};
  const homey: any = {
    settings: {
      get: jest.fn((k: string) => store[k]),
      set: jest.fn((k: string, v: unknown) => { store[k] = v; }),
      unset: jest.fn((k: string) => { delete store[k]; })
    },
    notifications: { createNotification: jest.fn() }
  };
  const mockMel: any = {
    getEnhancedCOPData: jest.fn().mockResolvedValue({
      current: { heating: 2.8, hotWater: 2, outdoor: 0 },
      daily: { TotalHeatingConsumed: 18, TotalHotWaterConsumed: 1, CoP: [], AverageHeatingCOP: 2.8, AverageHotWaterCOP: 2 },
      trends: { heatingTrend: 'stable', hotWaterTrend: 'stable' },
      historical: { heating: 2.8, hotWater: 2 }
    }),
    getDailyEnergyTotals: jest.fn().mockResolvedValue({}),
    getDeviceState: jest.fn(),
    setDeviceTemperature: jest.fn().mockResolvedValue(true),
    setZoneTemperature: jest.fn().mockResolvedValue(true),
    setTankTemperature: jest.fn().mockResolvedValue(true),
    setOperationMode: jest.fn().mockResolvedValue(true),
    setHeatFlowTemperature: jest.fn().mockResolvedValue(true)
  };
  const mockTibber: any = { getPrices: jest.fn() };
  const device = (roomC: number, targetC: number, idle = false, zoneMode = 2) => ({
    RoomTemperature: roomC, RoomTemperatureZone1: roomC,
    SetTemperature: targetC, SetTemperatureZone1: targetC,
    OutdoorTemperature: 0, OperationModeZone1: zoneMode, IdleZone1: idle, FlowTemperature: 43,
    OperationMode: idle ? 0 : 2 // unit space heating while the zone is not idle
  });

  let now = NOW0;
  beforeEach(() => {
    for (const k of Object.keys(store)) delete store[k];
    Object.assign(store, {
      price_shift_coast_enabled: true,
      comfort_lower_occupied: 19,
      comfort_upper_occupied: 23,
      enable_consumer_markup: true
    });
    jest.clearAllMocks();
    now = NOW0;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  function makeOptimizer() {
    const optimizer = new Optimizer(mockMel, mockTibber, 'device-1', 1, createMockLogger() as any, undefined, homey);
    optimizer.setTemperatureConstraints(19, 23, 1);
    return optimizer;
  }

  test('starts in an expensive hour with one write below the room, and restores when it ends', async () => {
    const peak = Math.floor(NOW0 / HOUR) * HOUR;
    mockTibber.getPrices.mockResolvedValue(prices(peak));
    mockMel.getDeviceState.mockResolvedValue(device(21.5, 23));
    const optimizer = makeOptimizer();

    await optimizer.runOptimization();
    expect(mockMel.setDeviceTemperature).toHaveBeenCalledWith('device-1', 1, 20);
    expect(store.price_coast_state).toMatchObject({ active: true, startRoomC: 21.5, restoreTargetC: 23, coastTargetC: 20 });
    // The decision inputs are kept for the hourly archive.
    expect(optimizer.getLastRunRecord()).toMatchObject({ roomC: 21.5, targetC: 23, coastCode: 'start' });
    expect(optimizer.getLastRunRecord()?.expensiveAtOrAbove).toEqual(expect.any(Number));

    // An hour later the peak is over; the unit went idle and the room fell a little.
    now = NOW0 + HOUR;
    mockTibber.getPrices.mockResolvedValue(prices(peak));
    mockMel.getDeviceState.mockResolvedValue(device(21.2, 20, true));
    mockMel.setDeviceTemperature.mockClear();

    await optimizer.runOptimization();
    // Back to 22, not the 23 it replaced: in Curve mode a 23 target would heat the room to 24,
    // the stop margin past the band maximum.
    expect(mockMel.setDeviceTemperature).toHaveBeenCalledWith('device-1', 1, 22);
    expect(store.price_coast_state).toEqual({ active: false });
    expect(optimizer.getLastRunRecord()).toMatchObject({ roomC: 21.2, targetC: 20, coastCode: 'end_not_expensive' });

    // The app keeps its own record of both, with the room and the window's duration.
    const events = store.heating_journal_events as any[];
    expect(events.map(e => e.type)).toEqual(['coast_start', 'coast_end']);
    expect(events[1]).toMatchObject({ startRoomC: 21.5, roomC: 21.2, hours: 1 });
    expect(optimizer.getHourMode()).toBe('none');
  });

  test('a coast that did not stop the unit is recorded and posted once as a timeline notice', async () => {
    const peak = Math.floor(NOW0 / HOUR) * HOUR;
    const twoHourPeak = () => {
      const p = prices(peak);
      p.prices = p.prices.map(x => (Date.parse(x.time) === peak + HOUR ? { ...x, price: 5.0 } : x));
      return p;
    };
    mockTibber.getPrices.mockResolvedValue(twoHourPeak());
    mockMel.getDeviceState.mockResolvedValue(device(21.5, 23));
    const optimizer = makeOptimizer();
    await optimizer.runOptimization();
    expect(optimizer.getHourMode()).toBe('coast');

    // Still expensive an hour later, and the zone is still heating with the room above the target.
    now = NOW0 + HOUR;
    mockTibber.getPrices.mockResolvedValue(twoHourPeak());
    mockMel.getDeviceState.mockResolvedValue(device(21.5, 20, false));
    await optimizer.runOptimization();
    expect((store.heating_journal_events as any[]).map(e => e.type)).toEqual(['coast_start', 'coast_failed']);
    const notices = homey.notifications.createNotification.mock.calls.map((c: any[]) => c[0].excerpt);
    expect(notices.filter((t: string) => t.startsWith('Pause heating'))).toHaveLength(1);
    expect(store.price_coast_state).toEqual({ active: false, blockedUntilNotExpensive: true });
  });

  test('books no modelled zone saving for a coast write, and ends a coast whose restore clamps to the current target', async () => {
    const peak = Math.floor(NOW0 / HOUR) * HOUR;
    mockTibber.getPrices.mockResolvedValue(prices(peak));
    mockMel.getDeviceState.mockResolvedValue(device(21.5, 23));
    const optimizer = makeOptimizer();
    const calc = jest.spyOn((optimizer as any).savingsService, 'calculateRealHourlySavings');

    await optimizer.runOptimization();
    expect(mockMel.setDeviceTemperature).toHaveBeenCalledWith('device-1', 1, 20);
    expect(calc.mock.calls.filter(c => c[4] === 'zone1')).toHaveLength(0);

    // The user narrows the band to 19-20 mid-coast: the restore target 23 clamps to 20, where the
    // target already is, so there is nothing to write and the coast must still end.
    now = NOW0 + HOUR;
    store.comfort_upper_occupied = 20;
    optimizer.setTemperatureConstraints(19, 20, 1);
    mockMel.getDeviceState.mockResolvedValue(device(21.2, 20, true));
    await optimizer.runOptimization();
    expect(store.price_coast_state).toEqual({ active: false });
  });

  test('a preheat still running when the expensive hours begin ends, and the coast starts the same hour below the band middle', async () => {
    store.price_shift_preheat_enabled = true;
    store.flow_boost_state = {
      active: true, deficitSinceMs: null, startedAtMs: NOW0 - 3 * HOUR, lastWriteAtMs: NOW0 - 3 * HOUR,
      flowTargetC: 43, bestRoomC: 20, lastProgressAtMs: NOW0 - 3 * HOUR, kind: 'preheat'
    };
    const peak = Math.floor(NOW0 / HOUR) * HOUR;
    mockTibber.getPrices.mockResolvedValue(prices(peak));
    // Room 20.5 after the preheat: under the 21 °C middle, so only the after-preheat rule coasts it.
    mockMel.getDeviceState.mockResolvedValue(device(20.5, 21, false, 1));
    const optimizer = makeOptimizer();

    await optimizer.runOptimization();
    expect(mockMel.setDeviceTemperature).toHaveBeenCalledWith('device-1', 1, 19);
    expect(mockMel.setOperationMode).toHaveBeenCalledWith('device-1', 1, 2, 1);
    expect(store.price_coast_state).toMatchObject({ active: true, coastTargetC: 19, restoreTargetC: 21 });
    expect((store.flow_boost_state as any).active).toBe(false);
    expect((store.heating_journal_events as any[]).map(e => e.type).sort()).toEqual(['boost_end', 'coast_start']);
  });

  test('a comfort boost that carries on as a preheat is journaled as two boosts, and the preheat clock restarts', async () => {
    store.price_shift_preheat_enabled = true;
    store.flow_boost_enabled = true;
    store.comfort_lower_occupied = 20;
    store.comfort_upper_occupied = 22;
    store.flow_boost_state = {
      active: true, deficitSinceMs: null, startedAtMs: NOW0 - 6 * HOUR, lastWriteAtMs: NOW0 - 2 * HOUR,
      flowTargetC: 45, bestRoomC: 20.5, lastProgressAtMs: NOW0 - 2 * HOUR, kind: 'comfort'
    };
    // Cheap now, a peak three hours ahead.
    mockTibber.getPrices.mockResolvedValue(prices(Math.floor(NOW0 / HOUR) * HOUR + 3 * HOUR));
    // Room 20.5 has recovered to within 0.5 °C of the 21 °C band middle.
    mockMel.getDeviceState.mockResolvedValue(device(20.5, 22, false, 1));
    const optimizer = new Optimizer(mockMel, mockTibber, 'device-1', 1, createMockLogger() as any, undefined, homey);
    optimizer.setTemperatureConstraints(20, 22, 1);

    await optimizer.runOptimization();
    expect(mockMel.setOperationMode).not.toHaveBeenCalled();
    expect(store.flow_boost_state).toMatchObject({ active: true, kind: 'preheat', startedAtMs: NOW0 });
    const events = (store.heating_journal_events as any[]).filter(e => e.type.startsWith('boost'));
    expect(events.map(e => `${e.type}:${e.kind}`)).toEqual(['boost_end:comfort', 'boost_start:preheat']);
    expect(events[0]).toMatchObject({ startedAtMs: NOW0 - 6 * HOUR, hours: 6 });
  });

  test('band 20-22: coasts a 20.5 °C room with the target under the minimum, holds it there, and ends at 20.0', async () => {
    store.comfort_lower_occupied = 20;
    store.comfort_upper_occupied = 22;
    const peak = Math.floor(NOW0 / HOUR) * HOUR;
    const twoHourPeak = () => {
      const p = prices(peak);
      p.prices = p.prices.map(x => (Date.parse(x.time) === peak + HOUR ? { ...x, price: 5.0 } : x));
      return p;
    };
    mockTibber.getPrices.mockResolvedValue(twoHourPeak());
    mockMel.getDeviceState.mockResolvedValue(device(20.5, 22));
    const optimizer = new Optimizer(mockMel, mockTibber, 'device-1', 1, createMockLogger() as any, undefined, homey);
    optimizer.setTemperatureConstraints(20, 22, 1);

    await optimizer.runOptimization();
    expect(mockMel.setDeviceTemperature).toHaveBeenCalledWith('device-1', 1, 19);
    expect(store.price_coast_state).toMatchObject({ active: true, coastTargetC: 19, restoreTargetC: 22 });

    // Still expensive, unit idle, room unchanged: the coast holds at 19 and nothing clamps it to 20.
    now = NOW0 + HOUR;
    mockMel.setDeviceTemperature.mockClear();
    mockTibber.getPrices.mockResolvedValue(twoHourPeak());
    mockMel.getDeviceState.mockResolvedValue(device(20.5, 19, true));
    await optimizer.runOptimization();
    expect(mockMel.setDeviceTemperature).not.toHaveBeenCalled();
    expect(store.price_coast_state).toMatchObject({ active: true });

    // The room reaches the 20 °C minimum: the coast ends and the target goes back.
    now = NOW0 + HOUR + 20 * 60000;
    mockTibber.getPrices.mockResolvedValue(twoHourPeak());
    mockMel.getDeviceState.mockResolvedValue(device(20, 19, true));
    await optimizer.runOptimization();
    // Restored to the gate ceiling (band maximum less the stop margin), where the unit stops at 22.
    expect(mockMel.setDeviceTemperature).toHaveBeenCalledWith('device-1', 1, 21);
    expect(store.price_coast_state).toEqual({ active: false });
  });

  describe('gate ceiling: the unit stops at the band maximum', () => {
    // Flat prices: no coast, no preheat, nothing but the normal target.
    const flat = () => {
      const base = Math.floor(NOW0 / HOUR) * HOUR;
      const list = [];
      for (let i = -12; i <= 12; i++) list.push({ time: new Date(base + i * HOUR).toISOString(), price: 3 });
      return { current: list[12], prices: list, priceLevel: 'NORMAL' };
    };
    const run = async (roomC: number, targetC: number, zoneMode: number) => {
      store.comfort_lower_occupied = 20.5;
      store.comfort_upper_occupied = 22;
      mockTibber.getPrices.mockResolvedValue(flat());
      mockMel.getDeviceState.mockResolvedValue(device(roomC, targetC, false, zoneMode));
      const optimizer = new Optimizer(mockMel, mockTibber, 'device-1', 1, createMockLogger() as any, undefined, homey);
      optimizer.setTemperatureConstraints(20.5, 22, 1);
      await optimizer.runOptimization();
    };

    test('Curve mode: a 22 target with the room at 21.5 comes down to 21 (live 2026-12-05: room 22.5 and still heating)', async () => {
      await run(21.5, 22, 2);
      expect(mockMel.setDeviceTemperature).toHaveBeenCalledWith('device-1', 1, 21);
    });

    test('Curve mode: no target above 21 is written, whatever the room', async () => {
      await run(20.5, 21, 2);
      for (const call of mockMel.setDeviceTemperature.mock.calls) expect(call[2]).toBeLessThanOrEqual(21);
    });
  });

  test('a run that stops early ends a coast whose target is under the comfort minimum', async () => {
    store.comfort_lower_occupied = 20;
    store.comfort_upper_occupied = 22;
    const peak = Math.floor(NOW0 / HOUR) * HOUR;
    mockTibber.getPrices.mockResolvedValue(prices(peak));
    mockMel.getDeviceState.mockResolvedValue(device(20.5, 22));
    const optimizer = new Optimizer(mockMel, mockTibber, 'device-1', 1, createMockLogger() as any, undefined, homey);
    optimizer.setTemperatureConstraints(20, 22, 1);
    await optimizer.runOptimization();
    expect(store.price_coast_state).toMatchObject({ active: true, coastTargetC: 19 });

    // An hour later the prices are stale (still the old hour's): the run aborts, the coast ends.
    now = NOW0 + HOUR + 10 * 60000;
    mockMel.setDeviceTemperature.mockClear();
    mockMel.getDeviceState.mockResolvedValue(device(20.5, 19, true));
    const result = await optimizer.runOptimization();
    expect(result.reason).toContain('Stale price data');
    expect(mockMel.setDeviceTemperature).toHaveBeenCalledWith('device-1', 1, 22);
    expect(store.price_coast_state).toEqual({ active: false });
    const last = (store.heating_journal_events as any[]).slice(-1)[0];
    expect(last).toMatchObject({ type: 'coast_end', targetC: 22 });
    expect(last.reason).toContain('stopped early');
  });

  test('does not coast a room whose coast drop would end under the comfort minimum', async () => {
    const peak = Math.floor(NOW0 / HOUR) * HOUR;
    mockTibber.getPrices.mockResolvedValue(prices(peak));
    mockMel.getDeviceState.mockResolvedValue(device(19.4, 23));

    await makeOptimizer().runOptimization();
    const writes = mockMel.setDeviceTemperature.mock.calls.map((c: unknown[]) => c[2]);
    expect(writes.every((t: number) => t >= 19)).toBe(true);
    expect(store.price_coast_state).toBeUndefined();
  });

  test('does not start when one write cannot reach below the room (coast step too small)', async () => {
    store.price_shift_coast_step_c = 1;
    const peak = Math.floor(NOW0 / HOUR) * HOUR;
    mockTibber.getPrices.mockResolvedValue(prices(peak));
    mockMel.getDeviceState.mockResolvedValue(device(21.5, 23));

    await makeOptimizer().runOptimization();
    expect(mockMel.setDeviceTemperature).not.toHaveBeenCalledWith('device-1', 1, 20);
    expect(store.price_coast_state).toBeUndefined();
  });
  describe('flow boost water target', () => {
    const farPeak = () => prices(Math.floor(NOW0 / HOUR) * HOUR + 10 * HOUR);
    beforeEach(() => {
      Object.assign(store, { flow_boost_enabled: true, comfort_lower_occupied: 20.5, comfort_upper_occupied: 22 });
      mockMel.getUnitReadings = jest.fn().mockResolvedValue({ flowC: 35.5 });
    });
    const boostOptimizer = () => {
      const optimizer = new Optimizer(mockMel, mockTibber, 'device-1', 1, createMockLogger() as any, undefined, homey);
      optimizer.setTemperatureConstraints(20.5, 22, 1);
      return optimizer;
    };

    test('a boost start writes the water target again once the zone is in Flow mode', async () => {
      store.flow_boost_state = { active: false, deficitSinceMs: NOW0 - 3 * HOUR };
      mockTibber.getPrices.mockResolvedValue(farPeak());
      mockMel.getDeviceState.mockResolvedValue(device(20, 21));
      await boostOptimizer().runOptimization();

      const order = [...mockMel.setHeatFlowTemperature.mock.invocationCallOrder, ...mockMel.setOperationMode.mock.invocationCallOrder].sort((a, b) => a - b);
      const kinds = order.map(n => (mockMel.setOperationMode.mock.invocationCallOrder.includes(n) ? 'mode' : 'flow'));
      expect(kinds).toEqual(['flow', 'mode', 'flow']);
      expect(mockMel.setHeatFlowTemperature).toHaveBeenNthCalledWith(1, 'device-1', 1, 38);
      expect(mockMel.setHeatFlowTemperature).toHaveBeenNthCalledWith(2, 'device-1', 1, 38);
      expect(store.flow_boost_state).toMatchObject({ active: true, flowTargetC: 38 });
    });

    test('a failed second write still saves the boost, so a later run can end it', async () => {
      store.flow_boost_state = { active: false, deficitSinceMs: NOW0 - 3 * HOUR };
      mockTibber.getPrices.mockResolvedValue(farPeak());
      mockMel.getDeviceState.mockResolvedValue(device(20, 21));
      mockMel.setHeatFlowTemperature.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('MELCloud down'));
      await boostOptimizer().runOptimization();
      expect(mockMel.setOperationMode).toHaveBeenCalledWith('device-1', 1, 1, 1);
      expect(store.flow_boost_state).toMatchObject({ active: true, flowTargetC: 38 });
    });

    test('a running boost rewrites the water target when the unit reports another, and leaves a matching one alone', async () => {
      const running = {
        active: true, deficitSinceMs: null, startedAtMs: NOW0 - HOUR, lastWriteAtMs: NOW0 - HOUR,
        flowTargetC: 38, bestRoomC: 20, lastProgressAtMs: NOW0 - HOUR, kind: 'comfort'
      };
      store.flow_boost_state = { ...running };
      mockTibber.getPrices.mockResolvedValue(farPeak());
      mockMel.getDeviceState.mockResolvedValue({ ...device(20, 21, false, 1), SetHeatFlowTemperatureZone1: 45 });
      await boostOptimizer().runOptimization();
      expect(mockMel.setHeatFlowTemperature).toHaveBeenCalledTimes(1);
      expect(mockMel.setHeatFlowTemperature).toHaveBeenCalledWith('device-1', 1, 38);
      expect(mockMel.setOperationMode).not.toHaveBeenCalled();
      expect(store.flow_boost_state).toMatchObject({ active: true, flowTargetC: 38 });

      mockMel.setHeatFlowTemperature.mockClear();
      store.flow_boost_state = { ...running };
      mockMel.getDeviceState.mockResolvedValue({ ...device(20, 21, false, 1), SetHeatFlowTemperatureZone1: 38 });
      await boostOptimizer().runOptimization();
      expect(mockMel.setHeatFlowTemperature).not.toHaveBeenCalled();
    });
  });
});
