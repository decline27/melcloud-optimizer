import {
  extractObservations,
  fitShadowCurve,
  parseShadowCurveModel,
  stepShadowCurve,
  INITIAL_SHADOW_CURVE_MODEL,
  ShadowCurveModel
} from '../../src/services/shadow-curve';
import { LedgerHour, RunPriceLedger, recordRunSample, readRunPriceLedger, hourStartMs } from '../../src/util/run-price-ledger';

const HOUR = 3600000;
const T0 = hourStartMs(Date.UTC(2026, 10, 20, 0, 0, 0));

/**
 * A house that obeys the model exactly: duty × (flow − room) = k (room − outdoor) + m dRoom/dt.
 * Simulated in 5-minute steps; each hour stores the means a 5-minute poll would record.
 */
function simulateHouse(hours: number, k: number, m: number, plan: (h: number) => { duty: number; flowC: number; outdoorC: number }) {
  const ledger: RunPriceLedger = { hours: {} };
  let room = 20;
  for (let h = 0; h < hours; h++) {
    const { duty, flowC, outdoorC } = plan(h);
    let roomSum = 0;
    for (let i = 0; i < 12; i++) {
      roomSum += room;
      room += ((duty * (flowC - room) - k * (room - outdoorC)) / m) / 12;
    }
    const polls = 12;
    const heatPolls = Math.round(duty * polls);
    const hour: LedgerHour = {
      run: heatPolls,
      total: polls,
      indoorSum: roomSum,
      outdoorSum: outdoorC * polls,
      tempSamples: polls,
      heatPolls,
      trackedPolls: polls,
      // Compressor-on water runs 2 °C above the circulating mean (it cools between runs).
      ...(heatPolls > 0 ? { flowSum: flowC * heatPolls, flowSamples: heatPolls, runFlowSum: (flowC + 2) * heatPolls, runFlowSamples: heatPolls } : {})
    };
    ledger.hours[String(T0 + h * HOUR)] = hour;
  }
  return ledger;
}

// Duty in twelfths so the poll count matches the simulated duty exactly.
const varied = (h: number) => ({
  duty: [12, 9, 6, 0, 12, 10, 4, 12][h % 8] / 12,
  flowC: 32 + (h % 5) * 3,
  outdoorC: 2 + 4 * Math.sin(h / 7)
});

const now = (over: Partial<Parameters<typeof stepShadowCurve>[2]> = {}) => ({
  nowMs: T0 + 100 * HOUR,
  localDate: '2026-11-24',
  referenceC: 22,
  roomC: 21,
  outdoorC: 2,
  maxFlowC: 45,
  ...over
});

describe('ledger space-heating fields', () => {
  it('counts zone-heating polls (compressor on or off) and their flow, and marks the rest', () => {
    const store: Record<string, any> = {};
    const settings = { get: (k: string) => store[k], set: (k: string, v: any) => { store[k] = v; } };
    recordRunSample(settings, T0, true, 19, 2, 1500, { flowC: 36, compressorOn: true });
    recordRunSample(settings, T0 + 1, true, 19, 2, 1500, { flowC: 38, compressorOn: true });
    recordRunSample(settings, T0 + 2, false, 19, 2, 0, { flowC: 31, compressorOn: false }); // pump circulating
    recordRunSample(settings, T0 + 3, true, 19, 2, 1500, null); // hot water run
    recordRunSample(settings, T0 + 4, false, 19, 2, 0, null);
    const hour = readRunPriceLedger(settings).hours[String(T0)];
    expect(hour).toMatchObject({ run: 3, total: 5, heatPolls: 3, trackedPolls: 5, flowSum: 105, flowSamples: 3, runFlowSum: 74, runFlowSamples: 2 });
  });

  it('leaves the fields out for callers that do not track space heating', () => {
    const store: Record<string, any> = {};
    const settings = { get: (k: string) => store[k], set: (k: string, v: any) => { store[k] = v; } };
    recordRunSample(settings, T0, true, 19, 2);
    expect(readRunPriceLedger(settings).hours[String(T0)].heatPolls).toBeUndefined();
  });
});

describe('extractObservations', () => {
  it('needs the following hour finished, and skips hours without heating data (and their neighbours)', () => {
    const ledger = simulateHouse(8, 0.8, 20, varied);
    delete ledger.hours[String(T0 + 2 * HOUR)].heatPolls;
    // Now in hour 8: hours 1..6 have both neighbours finished; 1-3 touch the hour without data.
    const obs = extractObservations(ledger, null, T0 + 8 * HOUR + 10);
    expect(obs.map(o => (o.startMs - T0) / HOUR)).toEqual([4, 5, 6]);
  });

  it('skips an hour where some polls predate zone-heating tracking (app update mid-hour)', () => {
    const ledger = simulateHouse(8, 0.8, 20, varied);
    ledger.hours[String(T0 + 5 * HOUR)].trackedPolls = 8;
    const obs = extractObservations(ledger, null, T0 + 8 * HOUR + 10);
    expect(obs.map(o => (o.startMs - T0) / HOUR)).toEqual([1, 2, 3]);
  });

  it('skips mild hours where heat loss is too small to learn from', () => {
    const ledger = simulateHouse(6, 0.8, 20, () => ({ duty: 0, flowC: 30, outdoorC: 18.5 }));
    expect(extractObservations(ledger, null, T0 + 6 * HOUR)).toEqual([]);
  });
});

describe('stepShadowCurve', () => {
  it('learns k and m of a simulated house and says what it would set', () => {
    const k = 0.8;
    const m = 20;
    const ledger = simulateHouse(100, k, m, varied);
    const { report } = stepShadowCurve(INITIAL_SHADOW_CURVE_MODEL, ledger, now());
    expect(report.fit).not.toBeNull();
    expect(report.fit!.k).toBeGreaterThan(k * 0.9);
    expect(report.fit!.k).toBeLessThan(k * 1.1);
    expect(report.fit!.m).not.toBeNull();
    expect(report.fit!.m!).toBeGreaterThan(m * 0.7);
    expect(report.fit!.m!).toBeLessThan(m * 1.3);
    // Hold 22 °C at 2 °C outdoor: 22 + k × 20.
    expect(report.holdFlowC!).toBeCloseTo(22 + report.fit!.k * 20, 0);
    // One degree behind: the target sits above the hold-at-21 flow by the recovery term.
    expect(report.targetFlowC!).toBeGreaterThan(21 + report.fit!.k * 19);
  });

  it('reports nothing until enough hours are in, and only takes each hour once', () => {
    const ledger = simulateHouse(100, 0.8, 20, varied);
    const early = stepShadowCurve(INITIAL_SHADOW_CURVE_MODEL, ledger, now({ nowMs: T0 + 12 * HOUR }));
    expect(early.report.fit).toBeNull();
    expect(early.report.targetFlowC).toBeNull();

    const full = stepShadowCurve(early.model, ledger, now());
    const again = stepShadowCurve(full.model, ledger, now({ nowMs: T0 + 100 * HOUR + 600000 }));
    expect(again.report.newHours).toEqual([]);
    expect(again.model.samples).toBe(full.model.samples);
  });

  it('clamps the target to the boost cap', () => {
    const ledger = simulateHouse(100, 0.8, 20, varied);
    const { report } = stepShadowCurve(INITIAL_SHADOW_CURVE_MODEL, ledger, now({ outdoorC: -25, maxFlowC: 40 }));
    expect(report.holdFlowC).toBe(40);
    expect(report.targetFlowC).toBe(40);
  });

  it('compares the compressor-on flow with the same-heat flow per day and rolls the day over', () => {
    const ledger = simulateHouse(30, 0.8, 20, () => ({ duty: 9 / 12, flowC: 36, outdoorC: 2 }));
    const day1 = stepShadowCurve(INITIAL_SHADOW_CURVE_MODEL, ledger, now({ nowMs: T0 + 30 * HOUR, localDate: '2026-11-21' }));
    const today = day1.report.today!;
    expect(today.hours).toBe(28);
    expect(today.meanCurveFlowC).toBe(38);
    // 75 % circulation at 36 °C water delivers what about 31-32 °C would continuously.
    expect(today.meanSameHeatFlowC!).toBeLessThan(33);
    expect(today.meanSameHeatFlowC!).toBeGreaterThan(30);

    const day2 = stepShadowCurve(day1.model, ledger, now({ nowMs: T0 + 30 * HOUR, localDate: '2026-11-22' }));
    expect(day2.model.days.map(d => d.date)).toEqual(['2026-11-21']);
    expect(day2.report.today!.hours).toBe(0);
  });

  it('caps the stored daily history', () => {
    let model: ShadowCurveModel = INITIAL_SHADOW_CURVE_MODEL;
    const ledger = simulateHouse(30, 0.8, 20, varied);
    for (let i = 0; i < 40; i++) {
      model = stepShadowCurve(model, ledger, now({ nowMs: T0 + 30 * HOUR, localDate: `day-${i}` })).model;
      model = { ...model, day: model.day ? { ...model.day, hours: 1 } : null };
    }
    expect(model.days.length).toBe(30);
  });
});

describe('fitShadowCurve and parseShadowCurveModel', () => {
  it('falls back to k alone when the room changes carry no information', () => {
    const model: ShadowCurveModel = { ...INITIAL_SHADOW_CURVE_MODEL, sxx: 400 * 30, sxy: 0.8 * 400 * 30, syy: 0.64 * 400 * 30, weight: 30, samples: 30 };
    const fit = fitShadowCurve(model)!;
    expect(fit.k).toBeCloseTo(0.8, 5);
    expect(fit.m).toBeNull();
    expect(fit.rmsC).toBeCloseTo(0, 5);
  });

  it('starts fresh from missing or malformed state and round-trips a saved one', () => {
    expect(parseShadowCurveModel(undefined)).toEqual(INITIAL_SHADOW_CURVE_MODEL);
    expect(parseShadowCurveModel({ sxx: 'x' })).toEqual(INITIAL_SHADOW_CURVE_MODEL);
    const ledger = simulateHouse(40, 0.8, 20, varied);
    const { model } = stepShadowCurve(INITIAL_SHADOW_CURVE_MODEL, ledger, now({ nowMs: T0 + 40 * HOUR }));
    expect(parseShadowCurveModel(JSON.parse(JSON.stringify(model)))).toEqual(model);
  });
});
