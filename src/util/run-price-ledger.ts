/**
 * Measured savings: did the heat pump run in cheaper-than-average hours?
 *
 * The previous daily figure compared actual consumption against a modelled "fixed 21 °C heat
 * pump" baseline. That gap measured the model's error, not the optimizer: on 2026-10-13 it
 * reported 60 SEK/day (a 17 kWh baseline against a 0.58 kWh partial-day reading) on a device
 * whose savings potential is a few SEK/day.
 *
 * This ledger measures instead of modelling. Every device poll records whether the unit was
 * running; every hourly run records that hour's price. The saving is then
 *
 *     energy × (average price − price actually paid)
 *
 * where "price actually paid" weights each hour's price by the share of polls that saw the unit
 * running. A pump that runs evenly through the day pays the average and saves nothing; one that
 * runs mostly in cheap hours pays less. Per-kWh adders (grid fee, energy tax) are the same in
 * every hour and cancel in the difference, so spot prices are sufficient.
 *
 * That is the **timing** part. The **energy** part compares against a heat pump holding the
 * midpoint of the user's own comfort band all day. Heat loss scales with the indoor-outdoor
 * difference, so over the same hours a normal pump would have needed
 *
 *     heating energy × Σ(baseline − outdoor) / Σ(indoor − outdoor)
 *
 * using the measured indoor and outdoor temperature of each hour. Coasting below the midpoint
 * makes the ratio > 1 (a saving); holding the room above it makes it < 1 (a cost). This is a
 * steady-state degree-hour model: it ignores the building's heat storage within the window, which
 * mostly cancels over a day. Both parts can be negative and are reported as such.
 *
 * Two corrections keep weather from being scored as the optimizer's doing (both seen live on a
 * sunny 2026-10-14, cold morning and 14 °C midday):
 *  - A normal pump does not run evenly; it runs in proportion to heat demand. Its heating energy
 *    is priced at the demand-weighted price, Σ price × (baseline − outdoor)⁺ / Σ (baseline −
 *    outdoor)⁺, so cheap mild hours where nobody would heat do not drag its price down.
 *    Hot-water energy keeps the plain average.
 *  - A room above the midpoint counts as extra heating only in proportion to how much the pump
 *    ran that hour. Sun warming an idle house costs nothing, for either pump.
 *
 * Storage is bounded: only the last LEDGER_RETENTION_HOURS hour buckets are kept.
 */

import { COMPRESSOR_CYCLE_CONSTANTS } from '../constants';

export const RUN_PRICE_LEDGER_SETTING = 'run_price_ledger';
export const LEDGER_RETENTION_HOURS = 48;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Below this mean indoor-outdoor difference the degree-hour ratio is dominated by sensor noise
 * (mild days, summer), so the energy part is not attempted and only timing is reported.
 */
const MIN_MEAN_GRADIENT_C = 3;

/**
 * Sanity bound on the energy ratio. Moving the room around inside a comfort band changes heat
 * loss by a few percent to perhaps 20 %; a ratio outside this range means a bad reading.
 */
const ENERGY_RATIO_MIN = 0.7;
const ENERGY_RATIO_MAX = 1.3;

/**
 * MELCloud `OperationMode` values in which the compressor is producing heat: 1 hot water,
 * 2 heating, 4 hot water storage, 6 legionella, 7 heating eco, 11 heating up. Same set the
 * boiler driver maps to the "heating" operational state.
 */
const RUNNING_OPERATION_MODES = new Set([1, 2, 4, 6, 7, 11]);

/** The subset of those making hot water: 1 hot water, 4 hot water storage, 6 legionella. */
const HOT_WATER_OPERATION_MODES = new Set([1, 4, 6]);

export function isHotWaterOperationMode(operationMode: unknown): boolean {
  return typeof operationMode === 'number' && HOT_WATER_OPERATION_MODES.has(operationMode);
}

export interface LedgerHour {
  /** Polls in this hour that saw the unit running. */
  run: number;
  /** All polls in this hour. */
  total: number;
  /** Spot price for this hour, recorded by the hourly optimizer run. */
  price?: number;
  /** Midpoint of the user's comfort band for this hour: what a normal heat pump would hold. */
  baselineC?: number;
  /**
   * Lower edge of the comfort band for this hour. A room below it is a comfort failure, not a
   * saving: the energy part counts such an hour as if the room had held this minimum.
   */
  comfortMinC?: number;
  /** Sums and count of indoor/outdoor readings from the polls, for hourly means. */
  indoorSum?: number;
  outdoorSum?: number;
  tempSamples?: number;
  /** Sum and count of the heat pump's power readings (W) from the polls, for the hourly mean. */
  powerWSum?: number;
  powerSamples?: number;
  /**
   * Polls with zone 1 heating (not idle, not hot water, not defrost), compressor on or off. The
   * pump keeps circulating between compressor runs: live 2026-11-22 the water fell only from
   * about 38 to 30 °C in the 25 min after a stop, still 11-15 °C above the room.
   */
  heatPolls?: number;
  /**
   * Polls whose caller tracked zone heating (heating or not). An hour is only complete for the
   * shadow curve when this equals `total`; an hour spanning an app update has fewer.
   */
  trackedPolls?: number;
  /** Sum and count of the flow (water) temperature on those polls: the heat the zone received. */
  flowSum?: number;
  flowSamples?: number;
  /** The same, on the polls with the compressor running: the water temperature that sets COP. */
  runFlowSum?: number;
  runFlowSamples?: number;
  /**
   * What the app was doing in this hour, as of the hourly run: normal, coasting, preheating or a
   * comfort boost. Absent means unknown (an hour before the journal existed, or a missed run).
   */
  mode?: HourMode;
  /**
   * Compressor starts (off -> on between two polls) in this hour, from the compressor frequency.
   * Present once the hour was tracked; a lower bound, since a run shorter than a poll is missed.
   */
  starts?: number;
  /** The last poll with a frequency reading in this hour: its time and whether it ran. */
  lastSampleMs?: number;
  lastOn?: 0 | 1;
  /** Upper edge of the comfort band for this hour, recorded with the price. */
  comfortMaxC?: number;
  /** True when `price` was filled in later from the provider's list (the hour's run failed). */
  priceFilled?: boolean;
  /**
   * Return water temperature on the zone-heating polls (with `flowSum`: the heat the zone got).
   */
  returnSum?: number;
  returnSamples?: number;
  /** The curve's own water target (ListDevices `TargetHCTemperatureZone1`), on every poll. */
  curveTargetSum?: number;
  curveTargetSamples?: number;
  /** The last zone target, zone mode (0 Room, 1 Flow, 2 Curve) and Flow-mode water target seen. */
  zoneTargetC?: number;
  zoneMode?: number;
  flowTargetC?: number;
  /** Hot-water tank: sum and count of its temperature, and the last tank target seen. */
  tankSum?: number;
  tankSamples?: number;
  tankTargetC?: number;
  /**
   * Polls with the unit making hot water (tank, storage, legionella), and the power on those
   * polls. With `powerWSum` this splits the hour's energy between house and tank.
   */
  hotWaterPolls?: number;
  hotWaterPowerWSum?: number;
  /** What the hourly run's zone 1 decision saw (see HourRunRecord). */
  runRoomC?: number;
  runTargetC?: number;
  cheapAtOrBelow?: number;
  expensiveAtOrAbove?: number;
  coastCode?: string;
}

/**
 * What one hourly run's zone 1 decision saw: the room and target at the moment it decided (the
 * sensor steps 0.5 °C, so an hourly mean cannot stand in for it), the price thresholds of its
 * window, and the coast decision's code. Lets an offline replay check itself hour by hour.
 */
export interface HourRunRecord {
  roomC: number | null;
  targetC: number | null;
  cheapAtOrBelow: number | null;
  expensiveAtOrAbove: number | null;
  /** CoastCode from price-shift.ts, or null when coasting was off with nothing pending. */
  coastCode: string | null;
}

/**
 * What else a poll saw, for the hourly archive (src/util/heating-archive.ts). Every field is
 * optional; a missing or non-finite value is simply not recorded.
 */
export interface PollExtras {
  zoneTargetC?: number | null;
  zoneMode?: number | null;
  /** Only meaningful in Flow mode; recorded only then. */
  flowTargetC?: number | null;
  curveTargetC?: number | null;
  /** Return water temperature, kept on zone-heating polls only, like the flow temperature. */
  returnC?: number | null;
  tankC?: number | null;
  tankTargetC?: number | null;
  /** The unit was making hot water on this poll. */
  hotWater?: boolean;
}

export type HourMode = 'none' | 'coast' | 'preheat' | 'boost';

export interface RunPriceLedger {
  /** Keyed by the UTC start of the hour, in milliseconds, as a string. */
  hours: Record<string, LedgerHour>;
}

export interface SettingsLike {
  get(key: string): any;
  set(key: string, value: any): void;
}

export interface RunPriceSavings {
  /** Hours that had both a price and at least one poll. */
  hoursUsed: number;
  /** Mean price over those hours: what an evenly-running pump would pay. */
  averagePrice: number;
  /**
   * Demand-weighted price: what a normal pump pays for heating, running in proportion to
   * (baseline − outdoor). Equals averagePrice when temperatures or the baseline are missing.
   */
  normalPumpHeatingPrice: number;
  /** Run-weighted mean price: what this pump actually paid. */
  paidPrice: number;
  /** Energy attributed to the hours used, kWh. */
  energyKWh: number;
  /**
   * Normal-pump heating energy ÷ actual heating energy over the same hours. 1 when the energy
   * part could not be computed (no temperatures, no baseline, or too small a gradient).
   */
  energyRatio: number;
  /** Energy a normal pump would have used over the same hours, kWh. */
  baselineEnergyKWh: number;
  /** Per-kWh adder (grid fee) included in the costs and in the energy part. */
  perKwhAdder: number;
  /**
   * A normal pump: heating at normalPumpHeatingPrice, hot water at averagePrice, each plus the
   * per-kWh adder (delivered price).
   */
  baselineCost: number;
  /** energyKWh × (paidPrice + adder). */
  actualCost: number;
  /** From running in cheaper hours than a normal pump would, for the same energy. */
  timingSavings: number;
  /**
   * From using less heating energy than a normal pump. A kWh not bought saves the whole
   * delivered price, so this is priced at normalPumpHeatingPrice + adder.
   */
  energySavings: number;
  /** baselineCost − actualCost = timingSavings + energySavings. */
  savings: number;
}

export function isRunningOperationMode(operationMode: unknown): boolean {
  return typeof operationMode === 'number' && RUNNING_OPERATION_MODES.has(operationMode);
}

export function hourStartMs(nowMs: number): number {
  return Math.floor(nowMs / HOUR_MS) * HOUR_MS;
}

/**
 * Start of the local day containing `nowMs`, as a UTC timestamp. Mirrors the offset logic the
 * hourly run uses to name the day (`time_zone_offset` plus the `use_dst` summer hour), so the
 * ledger's "today" and the savings history's "today" are the same day.
 */
export function localDayStartMs(nowMs: number, tzOffsetHours: number, useDST: boolean): number {
  let offsetHours = Number.isFinite(tzOffsetHours) ? tzOffsetHours : 0;
  if (useDST) {
    const month = new Date(nowMs).getUTCMonth();
    if (month > 2 && month < 10) offsetHours += 1;
  }
  const offsetMs = offsetHours * HOUR_MS;
  return Math.floor((nowMs + offsetMs) / DAY_MS) * DAY_MS - offsetMs;
}

/** Local calendar date (YYYY-MM-DD) for `nowMs`, by the same offset rule as localDayStartMs. */
export function localDateString(nowMs: number, tzOffsetHours: number, useDST: boolean): string {
  const dayStart = localDayStartMs(nowMs, tzOffsetHours, useDST);
  // Midday of the local day is unambiguously inside it whatever the offset.
  const localMidday = dayStart + 12 * HOUR_MS;
  let offsetHours = Number.isFinite(tzOffsetHours) ? tzOffsetHours : 0;
  if (useDST) {
    const month = new Date(nowMs).getUTCMonth();
    if (month > 2 && month < 10) offsetHours += 1;
  }
  return new Date(localMidday + offsetHours * HOUR_MS).toISOString().slice(0, 10);
}

function readLedger(settings: SettingsLike): RunPriceLedger {
  const raw = settings.get(RUN_PRICE_LEDGER_SETTING);
  if (raw && typeof raw === 'object' && raw.hours && typeof raw.hours === 'object') {
    return { hours: { ...raw.hours } };
  }
  return { hours: {} };
}

function writeLedger(settings: SettingsLike, ledger: RunPriceLedger, nowMs: number): void {
  const cutoff = hourStartMs(nowMs) - (LEDGER_RETENTION_HOURS - 1) * HOUR_MS;
  const pruned: Record<string, LedgerHour> = {};
  for (const [key, hour] of Object.entries(ledger.hours)) {
    if (Number(key) >= cutoff) pruned[key] = hour;
  }
  settings.set(RUN_PRICE_LEDGER_SETTING, { hours: pruned });
}

/**
 * Record one device poll. Indoor and outdoor temperatures are optional; a reading is only kept
 * when both are finite, so the hourly means always pair up. `spaceHeating` is given when the
 * zone was heating on this poll (see `heatPolls`), with the flow temperature if MELCloud had one
 * and whether the compressor ran, and null when it was not.
 */
export function recordRunSample(
  settings: SettingsLike,
  nowMs: number,
  running: boolean,
  indoorC?: number | null,
  outdoorC?: number | null,
  powerW?: number | null,
  spaceHeating?: { flowC: number | null; compressorOn: boolean } | null,
  /** True when `running` came from the compressor frequency: only then are starts counted. */
  fromCompressorFrequency = false,
  extras?: PollExtras | null
): void {
  const ledger = readLedger(settings);
  const key = String(hourStartMs(nowMs));
  const hour = ledger.hours[key] ?? { run: 0, total: 0 };
  const next: LedgerHour = { ...hour, run: hour.run + (running ? 1 : 0), total: hour.total + 1 };
  if (fromCompressorFrequency) {
    // The previous frequency poll: earlier in this hour, else the end of the hour before.
    const prev = hour.lastSampleMs !== undefined ? hour : ledger.hours[String(hourStartMs(nowMs) - HOUR_MS)];
    const gapMs = prev?.lastSampleMs !== undefined ? nowMs - prev.lastSampleMs : Infinity;
    const continuous = gapMs > 0 && gapMs <= COMPRESSOR_CYCLE_CONSTANTS.MAX_SAMPLE_GAP_MINUTES * 60000;
    next.starts = (hour.starts ?? 0) + (continuous && prev?.lastOn === 0 && running ? 1 : 0);
    next.lastSampleMs = nowMs;
    next.lastOn = running ? 1 : 0;
  }
  if (Number.isFinite(indoorC) && Number.isFinite(outdoorC)) {
    next.indoorSum = (hour.indoorSum ?? 0) + (indoorC as number);
    next.outdoorSum = (hour.outdoorSum ?? 0) + (outdoorC as number);
    next.tempSamples = (hour.tempSamples ?? 0) + 1;
  }
  if (Number.isFinite(powerW) && (powerW as number) >= 0) {
    next.powerWSum = (hour.powerWSum ?? 0) + (powerW as number);
    next.powerSamples = (hour.powerSamples ?? 0) + 1;
  }
  // null = polled, not space heating; undefined = a caller that does not track it.
  if (spaceHeating !== undefined) {
    next.heatPolls = (hour.heatPolls ?? 0) + (spaceHeating ? 1 : 0);
    next.trackedPolls = (hour.trackedPolls ?? 0) + 1;
    if (spaceHeating && Number.isFinite(spaceHeating.flowC)) {
      next.flowSum = (hour.flowSum ?? 0) + (spaceHeating.flowC as number);
      next.flowSamples = (hour.flowSamples ?? 0) + 1;
      if (spaceHeating.compressorOn) {
        next.runFlowSum = (hour.runFlowSum ?? 0) + (spaceHeating.flowC as number);
        next.runFlowSamples = (hour.runFlowSamples ?? 0) + 1;
      }
    }
  }
  if (extras) applyPollExtras(next, hour, extras, Boolean(spaceHeating), powerW);
  ledger.hours[key] = next;
  writeLedger(settings, ledger, nowMs);
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Adds what else a poll saw to `next` (a copy of `hour`). */
function applyPollExtras(
  next: LedgerHour,
  hour: LedgerHour,
  extras: PollExtras,
  zoneHeating: boolean,
  powerW: number | null | undefined
): void {
  if (isNum(extras.zoneTargetC)) next.zoneTargetC = extras.zoneTargetC;
  if (isNum(extras.zoneMode)) next.zoneMode = extras.zoneMode;
  if (isNum(extras.flowTargetC) && extras.zoneMode === 1) next.flowTargetC = extras.flowTargetC;
  if (isNum(extras.tankTargetC)) next.tankTargetC = extras.tankTargetC;
  if (isNum(extras.curveTargetC)) {
    next.curveTargetSum = (hour.curveTargetSum ?? 0) + extras.curveTargetC;
    next.curveTargetSamples = (hour.curveTargetSamples ?? 0) + 1;
  }
  if (isNum(extras.tankC)) {
    next.tankSum = (hour.tankSum ?? 0) + extras.tankC;
    next.tankSamples = (hour.tankSamples ?? 0) + 1;
  }
  if (zoneHeating && isNum(extras.returnC)) {
    next.returnSum = (hour.returnSum ?? 0) + extras.returnC;
    next.returnSamples = (hour.returnSamples ?? 0) + 1;
  }
  if (extras.hotWater !== undefined) {
    next.hotWaterPolls = (hour.hotWaterPolls ?? 0) + (extras.hotWater ? 1 : 0);
    if (extras.hotWater && isNum(powerW) && powerW >= 0) {
      next.hotWaterPowerWSum = (hour.hotWaterPowerWSum ?? 0) + powerW;
    }
  }
}

/**
 * Record the spot price, and the normal-pump baseline temperature, for the hour containing
 * `nowMs`. The baseline is the midpoint of the user's comfort band in force for that hour;
 * `comfortMinC` its lower edge and `comfortMaxC` its upper edge.
 */
export function recordHourPrice(
  settings: SettingsLike,
  nowMs: number,
  price: number,
  baselineC?: number | null,
  comfortMinC?: number | null,
  mode?: HourMode | null,
  comfortMaxC?: number | null,
  run?: HourRunRecord | null
): void {
  if (!Number.isFinite(price)) return;
  const ledger = readLedger(settings);
  const key = String(hourStartMs(nowMs));
  const hour = ledger.hours[key] ?? { run: 0, total: 0 };
  const next: LedgerHour = { ...hour, price };
  delete next.priceFilled;
  if (Number.isFinite(baselineC)) next.baselineC = baselineC as number;
  if (Number.isFinite(comfortMinC)) next.comfortMinC = comfortMinC as number;
  if (Number.isFinite(comfortMaxC)) next.comfortMaxC = comfortMaxC as number;
  if (mode) next.mode = mode;
  if (run) {
    if (isNum(run.roomC)) next.runRoomC = run.roomC;
    if (isNum(run.targetC)) next.runTargetC = run.targetC;
    if (isNum(run.cheapAtOrBelow)) next.cheapAtOrBelow = run.cheapAtOrBelow;
    if (isNum(run.expensiveAtOrAbove)) next.expensiveAtOrAbove = run.expensiveAtOrAbove;
    if (typeof run.coastCode === 'string' && run.coastCode) next.coastCode = run.coastCode;
  }
  ledger.hours[key] = next;
  writeLedger(settings, ledger, nowMs);
}

/**
 * Gives a price to earlier ledger hours that have polls but none, because their hourly run
 * failed (a price fetch abort records nothing). `prices` is the provider's hourly list. Such an
 * hour is marked `priceFilled`; its mode stays unknown. Writes only when something changed.
 * Returns the number of hours filled.
 */
export function fillMissingHourPrices(
  settings: SettingsLike,
  nowMs: number,
  prices: Array<{ time: string; price: number }> | null | undefined
): number {
  if (!Array.isArray(prices) || prices.length === 0) return 0;
  const byHour = new Map<number, number>();
  for (const p of prices) {
    const t = Date.parse(p?.time);
    if (Number.isFinite(t) && isNum(p.price)) byHour.set(hourStartMs(t), p.price);
  }
  const ledger = readLedger(settings);
  const current = hourStartMs(nowMs);
  let filled = 0;
  for (const [key, hour] of Object.entries(ledger.hours)) {
    const start = Number(key);
    if (start >= current || isNum(hour.price)) continue;
    const price = byHour.get(start);
    if (price === undefined) continue;
    ledger.hours[key] = { ...hour, price, priceFilled: true };
    filled += 1;
  }
  if (filled > 0) writeLedger(settings, ledger, nowMs);
  return filled;
}

/**
 * Normal-pump heating energy ÷ actual heating energy over the given hours (steady-state
 * degree-hours). 1 when it cannot be computed reliably.
 */
function computeEnergyRatio(hours: LedgerHour[]): number {
  const withTemps = hours.filter(h =>
    (h.tempSamples ?? 0) > 0 && Number.isFinite(h.baselineC));
  if (withTemps.length === 0) return 1;

  let baselineDegreeHours = 0;
  let actualDegreeHours = 0;
  for (const h of withTemps) {
    // Below the comfort minimum the house was too cold, not economical (live 2026-11-23: room
    // 18.5-20 °C against a 22.25 midpoint was reported as 9 SEK saved). Count it as the minimum.
    const rawIndoor = (h.indoorSum as number) / (h.tempSamples as number);
    const measuredIndoor = Number.isFinite(h.comfortMinC) ? Math.max(rawIndoor, h.comfortMinC as number) : rawIndoor;
    const outdoor = (h.outdoorSum as number) / (h.tempSamples as number);
    const baseline = h.baselineC as number;
    // Above the midpoint, only the share the pump itself produced counts: sun on an idle
    // house would have warmed the normal pump's house just the same.
    const duty = h.total > 0 ? h.run / h.total : 0;
    const indoor = measuredIndoor > baseline
      ? baseline + (measuredIndoor - baseline) * duty
      : measuredIndoor;
    baselineDegreeHours += baseline - outdoor;
    actualDegreeHours += indoor - outdoor;
  }

  if (actualDegreeHours / withTemps.length < MIN_MEAN_GRADIENT_C || baselineDegreeHours <= 0) return 1;
  const ratio = baselineDegreeHours / actualDegreeHours;
  return Math.min(ENERGY_RATIO_MAX, Math.max(ENERGY_RATIO_MIN, ratio));
}

/**
 * Price a normal pump pays for heating: each hour weighted by its heat demand
 * (baseline − outdoor)⁺. Null when no hour has temperatures, a baseline and positive demand.
 */
function computeDemandWeightedPrice(hours: LedgerHour[]): number | null {
  let weightSum = 0;
  let weightedPrice = 0;
  for (const h of hours) {
    if (!((h.tempSamples ?? 0) > 0) || !Number.isFinite(h.baselineC) || typeof h.price !== 'number') continue;
    const outdoor = (h.outdoorSum as number) / (h.tempSamples as number);
    const demand = Math.max(0, (h.baselineC as number) - outdoor);
    weightSum += demand;
    weightedPrice += demand * h.price;
  }
  return weightSum > 0 ? weightedPrice / weightSum : null;
}

/**
 * Savings for hours in [fromMs, toMs). `dailyEnergyKWh` is a full day's consumption and
 * `dailyHeatingKWh` its space-heating share; the energy attributed to the window is proportional
 * to the hours actually covered, so a half-elapsed day is not credited with a whole day's energy.
 * Without `dailyHeatingKWh` the energy part is zero (hot-water energy does not depend on the room).
 *
 * Returns null when no hour in the window has both a price and a poll.
 */
export function computeRunPriceSavings(
  ledger: RunPriceLedger,
  fromMs: number,
  toMs: number,
  dailyEnergyKWh: number,
  dailyHeatingKWh?: number,
  perKwhAdder?: number
): RunPriceSavings | null {
  const adder = Number.isFinite(perKwhAdder) && (perKwhAdder as number) > 0 ? (perKwhAdder as number) : 0;
  const usable = Object.entries(ledger.hours)
    .map(([key, hour]) => ({ start: Number(key), hour }))
    .filter(({ start, hour }) =>
      start >= fromMs && start < toMs &&
      hour.total > 0 &&
      typeof hour.price === 'number' && Number.isFinite(hour.price));

  if (usable.length === 0) return null;

  const averagePrice = usable.reduce((sum, { hour }) => sum + (hour.price as number), 0) / usable.length;

  const dutySum = usable.reduce((sum, { hour }) => sum + hour.run / hour.total, 0);
  const paidPrice = dutySum > 0
    ? usable.reduce((sum, { hour }) => sum + (hour.run / hour.total) * (hour.price as number), 0) / dutySum
    : averagePrice;

  const windowShare = usable.length / 24;
  const energyKWh = Number.isFinite(dailyEnergyKWh) && dailyEnergyKWh > 0
    ? dailyEnergyKWh * windowShare
    : 0;
  const heatingKWh = Number.isFinite(dailyHeatingKWh) && (dailyHeatingKWh as number) > 0
    ? Math.min(energyKWh, (dailyHeatingKWh as number) * windowShare)
    : 0;

  const hours = usable.map(({ hour }) => hour);
  const energyRatio = heatingKWh > 0 ? computeEnergyRatio(hours) : 1;
  const normalPumpHeatingPrice = computeDemandWeightedPrice(hours) ?? averagePrice;
  const otherKWh = energyKWh - heatingKWh;
  const baselineEnergyKWh = otherKWh + heatingKWh * energyRatio;

  // Delivered costs. The adder cancels in the timing part (the same kWh is bought either way)
  // and counts in full in the energy part (a kWh not bought saves spot + grid fee).
  const baselineCost = heatingKWh * energyRatio * (normalPumpHeatingPrice + adder) + otherKWh * (averagePrice + adder);
  const actualCost = energyKWh * (paidPrice + adder);
  const timingSavings = heatingKWh * (normalPumpHeatingPrice - paidPrice) + otherKWh * (averagePrice - paidPrice);
  const energySavings = heatingKWh * (energyRatio - 1) * (normalPumpHeatingPrice + adder);

  return {
    hoursUsed: usable.length,
    averagePrice,
    normalPumpHeatingPrice,
    paidPrice,
    energyKWh,
    energyRatio,
    perKwhAdder: adder,
    baselineEnergyKWh,
    baselineCost,
    actualCost,
    timingSavings,
    energySavings,
    savings: baselineCost - actualCost
  };
}

export function readRunPriceLedger(settings: SettingsLike): RunPriceLedger {
  return readLedger(settings);
}

export interface EnergyWindow {
  /** Energy over the window from the hourly mean power, kWh. Hours without power samples are skipped. */
  energyKWh: number;
  /** That energy priced at each hour's recorded price. Hours without a price are left out. */
  cost: number;
  /** Hours of the window covered by power samples. */
  coveredHours: number;
  /** Mean power over the covered hours, W. Null when nothing is covered. */
  meanPowerW: number | null;
  /** Energy in covered hours that had no recorded price, kWh (not in `cost`). */
  unpricedKWh: number;
}

/**
 * Energy and cost of the heat pump between `fromMs` and `toMs`, from the hourly mean power the
 * polls recorded. Partial hours at either end count in proportion. The power is what the device
 * publishes (house-meter calibrated W/Hz when available, else the MELCloud day-total model), so
 * this is an estimate, not a meter reading.
 */
export function summarizeEnergyWindow(ledger: RunPriceLedger, fromMs: number, toMs: number): EnergyWindow {
  let energyKWh = 0;
  let cost = 0;
  let coveredHours = 0;
  let unpricedKWh = 0;
  if (!(toMs > fromMs)) return { energyKWh, cost, coveredHours, meanPowerW: null, unpricedKWh };
  for (let start = hourStartMs(fromMs); start < toMs; start += HOUR_MS) {
    const hour = ledger.hours[String(start)];
    if (!hour || !hour.powerSamples) continue;
    const overlap = (Math.min(toMs, start + HOUR_MS) - Math.max(fromMs, start)) / HOUR_MS;
    if (overlap <= 0) continue;
    const kWh = ((hour.powerWSum as number) / hour.powerSamples / 1000) * overlap;
    energyKWh += kWh;
    coveredHours += overlap;
    if (Number.isFinite(hour.price)) cost += kWh * (hour.price as number);
    else unpricedKWh += kWh;
  }
  return {
    energyKWh,
    cost,
    coveredHours,
    meanPowerW: coveredHours > 0 ? (energyKWh / coveredHours) * 1000 : null,
    unpricedKWh
  };
}
