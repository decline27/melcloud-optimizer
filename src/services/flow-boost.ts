/**
 * Flow boost: the decision of whether to switch zone 1 from Curve to Flow mode for more heat.
 *
 * In Curve mode the zone setpoint only gates heating on and off; the curve decides the water
 * temperature, so once the room is below the setpoint nothing the app writes can add heat.
 * MELCloud has no remote curve or curve offset. Flow mode with `SetHeatFlowTemperatureZone1` is
 * the only remote lever on power, so the boost uses it for as short a time as it can:
 *
 *  The reference temperature is the zone target, but never above the middle of the comfort band.
 *  The optimizer raises the zone target while the room is cold (in Flow mode those writes are not
 *  held as no-ops), and following it would keep the boost running far past what the user wants:
 *  live 2026-11-23 the target went 22 -> 23 -> 24 within two hours of boosting.
 *
 *  - enter: Curve mode, zone heating, and the room has stayed at least `entryDeficitC` below the
 *    reference for `entryHours`. The water target starts `stepC` above the curve's measured
 *    flow, capped at `maxFlowC`.
 *  - raise: still below the reference, the room has made no new high for `raiseHours` (since the
 *    last write or the last rise, whichever is later), and at least `minWriteGapMinutes` have
 *    passed. One step per write, never above `maxFlowC`. A slow house with a 0.5 °C sensor shows
 *    nothing for an hour or more after a change, so one hour was too short (live 2026-11-23:
 *    first 0.5 °C step 1.5 h after entering).
 *  - exit: the room is within `exitMarginC` of the reference, or the user turned the boost off.
 *    The zone goes back to Curve mode.
 *  - release: the zone left Flow mode without the app (the user changed it). Forget the boost
 *    and write nothing; the user's choice wins.
 *
 * Entering and raising wait in expensive hours unless the room is below the comfort minimum:
 * the extra heat costs full delivered price, and a room above the minimum is a preference, not a
 * comfort violation. An active boost is never ended for price.
 *
 * Pure: no I/O. The optimizer persists the returned state and performs the writes.
 */

import { ZoneOperationMode } from '../util/zone-mode';
import { FLOW_BOOST_CONSTANTS } from '../constants';

export interface FlowBoostSettings {
  enabled: boolean;
  entryDeficitC: number;
  entryHours: number;
  stepC: number;
  maxFlowC: number;
  exitMarginC: number;
  /** Hours without a new room high before the water is raised another step. */
  raiseHours: number;
}

export interface FlowBoostState {
  active: boolean;
  /** When the current deficit was first seen (not active), ms. Null when there is none. */
  deficitSinceMs: number | null;
  startedAtMs?: number;
  lastWriteAtMs?: number;
  flowTargetC?: number;
  /** Highest room temperature seen since the last write, °C. */
  bestRoomC?: number;
  /** When `bestRoomC` was last raised (or the last write, if later), ms. */
  lastProgressAtMs?: number;
  /** Mean heat pump power in the hours before the boost, W: the baseline for its extra cost. */
  preBoostPowerW?: number;
}

export interface FlowBoostInput {
  nowMs: number;
  /** OperationModeZone1: 0 Room, 1 Flow, 2 Curve. */
  zoneMode: number | undefined;
  /** Zone 1 is space heating right now (not idle, not a hot water run, not defrost). */
  zoneHeating: boolean;
  roomC: number;
  zoneTargetC: number;
  comfortMinC: number;
  comfortMaxC: number;
  /** Water temperature leaving the unit, °C. Only meaningful while the zone is heating. */
  measuredFlowC: number | null;
  priceExpensive: boolean;
  minWriteGapMinutes: number;
}

export type FlowBoostAction = 'none' | 'enter' | 'raise' | 'hold' | 'exit' | 'release';

export interface FlowBoostDecision {
  action: FlowBoostAction;
  /** Water target to write, for enter and raise. */
  flowTargetC?: number;
  reason: string;
  state: FlowBoostState;
}

export const INITIAL_FLOW_BOOST_STATE: FlowBoostState = { active: false, deficitSinceMs: null };

/** Reads a persisted state, falling back to the initial state for anything malformed. */
export function parseFlowBoostState(raw: unknown): FlowBoostState {
  if (!raw || typeof raw !== 'object') return { ...INITIAL_FLOW_BOOST_STATE };
  const r = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const active = r.active === true && num(r.flowTargetC) !== undefined;
  return {
    active,
    deficitSinceMs: num(r.deficitSinceMs) ?? null,
    ...(active ? {
      startedAtMs: num(r.startedAtMs),
      lastWriteAtMs: num(r.lastWriteAtMs),
      flowTargetC: num(r.flowTargetC),
      // roomAtLastWriteC: field name before 2026-11-23, read so a running boost carries over.
      bestRoomC: num(r.bestRoomC) ?? num(r.roomAtLastWriteC),
      lastProgressAtMs: num(r.lastProgressAtMs) ?? num(r.lastWriteAtMs),
      ...(num(r.preBoostPowerW) !== undefined ? { preBoostPowerW: num(r.preBoostPowerW) } : {})
    } : {})
  };
}

function clampFlow(valueC: number, maxFlowC: number): number {
  const cap = Math.min(maxFlowC, FLOW_BOOST_CONSTANTS.FLOW_SETPOINT_MAX_C);
  return Math.max(FLOW_BOOST_CONSTANTS.FLOW_SETPOINT_MIN_C, Math.min(cap, Math.round(valueC)));
}

export function decideFlowBoost(
  input: FlowBoostInput,
  previous: FlowBoostState,
  settings: FlowBoostSettings
): FlowBoostDecision {
  const { nowMs, roomC, priceExpensive } = input;
  const bandMidC = (input.comfortMinC + input.comfortMaxC) / 2;
  const referenceC = Math.min(input.zoneTargetC, bandMidC);
  const deficitC = referenceC - roomC;
  const belowComfortMin = roomC < input.comfortMinC;
  const fmt = (v: number) => v.toFixed(1);
  const idle: FlowBoostState = { active: false, deficitSinceMs: null };

  if (![roomC, referenceC].every(Number.isFinite)) {
    return { action: previous.active ? 'hold' : 'none', reason: 'Room or target temperature unavailable', state: previous };
  }

  if (previous.active) {
    if (input.zoneMode !== ZoneOperationMode.Flow) {
      return {
        action: 'release',
        reason: `Zone 1 left Flow mode outside the app (mode ${input.zoneMode ?? 'unreported'}); boost released without writing`,
        state: idle
      };
    }
    if (!settings.enabled) {
      return { action: 'exit', reason: 'Flow boost turned off; returning to Curve mode', state: idle };
    }
    if (deficitC <= settings.exitMarginC) {
      return {
        action: 'exit',
        reason: `Room ${fmt(roomC)}°C is within ${settings.exitMarginC}°C of the ${fmt(referenceC)}°C target; returning to Curve mode`,
        state: idle
      };
    }
    const flowTargetC = previous.flowTargetC as number;
    // A new room high is progress: remember it and give the current water target more time.
    const progressed = previous.bestRoomC === undefined || roomC > previous.bestRoomC;
    const tracked: FlowBoostState = progressed
      ? { ...previous, bestRoomC: roomC, lastProgressAtMs: nowMs }
      : previous;
    if (progressed) {
      return {
        action: 'hold',
        reason: `Holding ${flowTargetC}°C water: room rising (${previous.bestRoomC !== undefined ? fmt(previous.bestRoomC) + ' -> ' : ''}${fmt(roomC)}°C)`,
        state: tracked
      };
    }
    const sinceWriteMin = previous.lastWriteAtMs ? (nowMs - previous.lastWriteAtMs) / 60000 : Infinity;
    const sinceProgressH = (nowMs - Math.max(previous.lastWriteAtMs ?? 0, previous.lastProgressAtMs ?? 0)) / 3600000;
    if (sinceWriteMin < input.minWriteGapMinutes || sinceProgressH < settings.raiseHours) {
      return {
        action: 'hold',
        reason: `Holding ${flowTargetC}°C water: no new room high for ${sinceProgressH.toFixed(1)} h (raise after ${settings.raiseHours} h)`,
        state: tracked
      };
    }
    if (priceExpensive && !belowComfortMin) {
      return { action: 'hold', reason: `Holding ${flowTargetC}°C water: expensive hour and room above the comfort minimum`, state: tracked };
    }
    const next = clampFlow(flowTargetC + settings.stepC, settings.maxFlowC);
    if (next <= flowTargetC) {
      return { action: 'hold', reason: `Holding ${flowTargetC}°C water: at the ${settings.maxFlowC}°C cap`, state: tracked };
    }
    return {
      action: 'raise',
      flowTargetC: next,
      reason: `Room ${fmt(roomC)}°C no new high for ${sinceProgressH.toFixed(1)} h, ${fmt(deficitC)}°C below target; water ${flowTargetC} -> ${next}°C`,
      state: { ...previous, flowTargetC: next, lastWriteAtMs: nowMs, bestRoomC: roomC, lastProgressAtMs: nowMs }
    };
  }

  // Not active.
  if (!settings.enabled) {
    return { action: 'none', reason: 'Flow boost off', state: idle };
  }
  if (input.zoneMode !== ZoneOperationMode.Curve) {
    return { action: 'none', reason: 'Zone 1 not in Curve mode', state: idle };
  }
  if (deficitC < settings.entryDeficitC) {
    return { action: 'none', reason: `Room ${fmt(roomC)}°C within ${settings.entryDeficitC}°C of the ${fmt(referenceC)}°C target`, state: idle };
  }

  const deficitSinceMs = previous.deficitSinceMs ?? nowMs;
  const waiting: FlowBoostState = { active: false, deficitSinceMs };
  const deficitHours = (nowMs - deficitSinceMs) / 3600000;
  if (deficitHours < settings.entryHours) {
    return {
      action: 'none',
      reason: `Room ${fmt(deficitC)}°C below target for ${deficitHours.toFixed(1)} h (boost after ${settings.entryHours} h)`,
      state: waiting
    };
  }
  if (!input.zoneHeating) {
    return { action: 'none', reason: 'Deficit long enough, but the zone is not heating right now (hot water, defrost or idle)', state: waiting };
  }
  if (input.measuredFlowC === null || !Number.isFinite(input.measuredFlowC)) {
    return { action: 'none', reason: 'Deficit long enough, but no flow temperature reading', state: waiting };
  }
  if (priceExpensive && !belowComfortMin) {
    return { action: 'none', reason: 'Deficit long enough; waiting out an expensive hour (room above the comfort minimum)', state: waiting };
  }
  const target = clampFlow(input.measuredFlowC + settings.stepC, settings.maxFlowC);
  if (target <= input.measuredFlowC) {
    return {
      action: 'none',
      reason: `Curve already delivers ${fmt(input.measuredFlowC)}°C water, at or above the ${settings.maxFlowC}°C boost cap`,
      state: waiting
    };
  }
  return {
    action: 'enter',
    flowTargetC: target,
    reason: `Room ${fmt(roomC)}°C has been ${fmt(deficitC)}°C+ below the ${fmt(referenceC)}°C target for ` +
      `${deficitHours.toFixed(1)} h with the curve at ${fmt(input.measuredFlowC)}°C water; Flow mode at ${target}°C`,
    state: {
      active: true,
      deficitSinceMs: null,
      startedAtMs: nowMs,
      lastWriteAtMs: nowMs,
      flowTargetC: target,
      bestRoomC: roomC,
      lastProgressAtMs: nowMs
    }
  };
}

export interface FlowBoostCost {
  hours: number;
  energyKWh: number;
  cost: number;
  /** Energy above the pre-boost mean power over the same hours, kWh. Null without a baseline. */
  extraKWh: number | null;
  /** Extra energy priced at the boost's mean price. Null without a baseline. */
  extraCost: number | null;
}

/**
 * The boost's own energy and cost, and what it used above the pre-boost power. The baseline is
 * the curve's mean power in the hours before the boost: a rough counterfactual (the curve would
 * have drawn more as the evening got colder), so the extra is an estimate.
 */
export function flowBoostCost(
  window: { energyKWh: number; cost: number; coveredHours: number; unpricedKWh: number },
  preBoostPowerW: number | undefined
): FlowBoostCost {
  const { energyKWh, cost, coveredHours } = window;
  if (preBoostPowerW === undefined || !Number.isFinite(preBoostPowerW) || coveredHours <= 0) {
    return { hours: coveredHours, energyKWh, cost, extraKWh: null, extraCost: null };
  }
  const extraKWh = energyKWh - (preBoostPowerW / 1000) * coveredHours;
  const pricedKWh = energyKWh - window.unpricedKWh;
  const meanPrice = pricedKWh > 0 ? cost / pricedKWh : 0;
  return { hours: coveredHours, energyKWh, cost, extraKWh, extraCost: extraKWh * meanPrice };
}
