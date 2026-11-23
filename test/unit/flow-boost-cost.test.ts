import {
  recordRunSample,
  recordHourPrice,
  readRunPriceLedger,
  summarizeEnergyWindow,
  hourStartMs
} from '../../src/util/run-price-ledger';
import { flowBoostCost } from '../../src/services/flow-boost';

const HOUR = 3600000;

function memorySettings() {
  const store: Record<string, any> = {};
  return { get: (k: string) => store[k], set: (k: string, v: any) => { store[k] = v; } };
}

// 2026-11-23 12:00 UTC (13:00 local), an hour start.
const H0 = hourStartMs(Date.UTC(2026, 10, 23, 12, 0, 0));

describe('ledger power and summarizeEnergyWindow', () => {
  it('averages the polled power per hour and prices it', () => {
    const settings = memorySettings();
    for (let i = 0; i < 12; i++) recordRunSample(settings, H0 + i * 300000, true, 19, 2, i < 6 ? 1500 : 1700);
    recordHourPrice(settings, H0, 3.5);
    const w = summarizeEnergyWindow(readRunPriceLedger(settings), H0, H0 + HOUR);
    expect(w.energyKWh).toBeCloseTo(1.6, 5);
    expect(w.cost).toBeCloseTo(1.6 * 3.5, 5);
    expect(w.coveredHours).toBeCloseTo(1, 5);
    expect(w.meanPowerW).toBeCloseTo(1600, 3);
  });

  it('counts partial hours in proportion and keeps unpriced energy out of the cost', () => {
    const settings = memorySettings();
    recordRunSample(settings, H0, true, null, null, 2000);
    recordRunSample(settings, H0 + HOUR, true, null, null, 1000);
    recordHourPrice(settings, H0, 4);
    // 30 min of the first hour + 30 min of the second.
    const w = summarizeEnergyWindow(readRunPriceLedger(settings), H0 + HOUR / 2, H0 + HOUR * 1.5);
    expect(w.energyKWh).toBeCloseTo(1.0 + 0.5, 5);
    expect(w.cost).toBeCloseTo(1.0 * 4, 5);
    expect(w.unpricedKWh).toBeCloseTo(0.5, 5);
    expect(w.coveredHours).toBeCloseTo(1, 5);
  });

  it('skips hours without power samples (older ledger entries)', () => {
    const settings = memorySettings();
    recordRunSample(settings, H0, true, 19, 2);
    const w = summarizeEnergyWindow(readRunPriceLedger(settings), H0, H0 + HOUR);
    expect(w).toMatchObject({ energyKWh: 0, coveredHours: 0, meanPowerW: null });
  });

  it('ignores missing or negative power readings', () => {
    const settings = memorySettings();
    recordRunSample(settings, H0, true, 19, 2, null);
    recordRunSample(settings, H0 + 1, true, 19, 2, -5);
    const hour = readRunPriceLedger(settings).hours[String(H0)];
    expect(hour.powerSamples).toBeUndefined();
    expect(hour.total).toBe(2);
  });
});

describe('flowBoostCost', () => {
  const window = { energyKWh: 4.5, cost: 14.85, coveredHours: 2.5, unpricedKWh: 0 };

  it('reports the extra over the pre-boost power at the boost mean price', () => {
    // 2026-11-23: about 1.8 kW boosting vs 1.28 kW on the curve before.
    const c = flowBoostCost(window, 1280);
    expect(c.extraKWh).toBeCloseTo(4.5 - 1.28 * 2.5, 5);
    expect(c.extraCost).toBeCloseTo((4.5 - 3.2) * (14.85 / 4.5), 5);
  });

  it('reports only totals without a baseline', () => {
    expect(flowBoostCost(window, undefined)).toMatchObject({ energyKWh: 4.5, cost: 14.85, extraKWh: null, extraCost: null });
  });
});
