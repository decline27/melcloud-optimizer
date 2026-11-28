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
 *    The zone goes back to Curve mode. A comfort boost also exits when it has stalled: at the
 *    water cap with no new room high for `stallHours`, while the room is at or above the comfort
 *    minimum. The house then cannot be lifted at this weather, and Flow mode only costs a little
 *    more than the curve and blocks any coast. No new comfort boost for `stallRestHours`, unless
 *    the room falls below the comfort minimum.
 *  - release: the zone left Flow mode without the app (the user changed it). Forget the boost
 *    and write nothing; the user's choice wins.
 *
 * Entering and raising wait in expensive hours unless the room is below the comfort minimum:
 * the extra heat costs full delivered price, and a room above the minimum is a preference, not a
 * comfort violation. A comfort boost is never ended for price.
 *
 * Preheat (kind 'preheat', opt-in, see price-shift.ts) is the same boost started for price: in a
 * cheap hour with a peak ahead that pays for the extra heat, from a room at or below the middle of
 * the comfort band, aiming `liftC` above that middle (never above the band top). It needs no
 * deficit and no waiting hours, and it does end for price: once heating now no longer pays against
 * the coming peak (`hold` false) it exits,
 * unless the room is still a comfort deficit, in which case it carries on as a comfort boost. A
 * comfort boost that reaches its target inside a preheat window carries on as a preheat.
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
  /** A comfort boost at the water cap with no new room high for this long ends (stalled). */
  stallHours: number;
  /** After a stall, no new comfort boost for this long, hours (0: none). */
  stallRestHours: number;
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
  /** Why the boost runs: a comfort deficit (default) or a cheap hour before a price peak. */
  kind?: FlowBoostKind;
  /** Not active: a comfort boost stalled at the cap, so none starts again before this, ms. */
  stalledUntilMs?: number;
}

export type FlowBoostKind = 'comfort' | 'preheat';

export interface PreheatInput {
  enabled: boolean;
  /** Cheap hour, a peak within the horizon, and a delivered ratio that pays for the extra heat. */
  window: boolean;
  /**
   * Keeps a running preheat going: the ratio to the coming peak still pays and the hour is not
   * expensive. Entry needs `window`; without `hold`, `window` alone decides both.
   */
  hold?: boolean;
  /** A preheat ends after this many hours however the prices look. */
  maxHours?: number;
  /** Preheat aims this far above the middle of the comfort band, °C. */
  liftC: number;
  /** Why the window is open or shut, for the log. */
  windowReason: string;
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
  /** Price-driven preheat; absent or null means off. */
  preheat?: PreheatInput | null;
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
    ...(!active && num(r.stalledUntilMs) !== undefined ? { stalledUntilMs: num(r.stalledUntilMs) } : {}),
    ...(active ? {
      startedAtMs: num(r.startedAtMs),
      lastWriteAtMs: num(r.lastWriteAtMs),
      flowTargetC: num(r.flowTargetC),
      // roomAtLastWriteC: field name before 2026-11-23, read so a running boost carries over.
      bestRoomC: num(r.bestRoomC) ?? num(r.roomAtLastWriteC),
      lastProgressAtMs: num(r.lastProgressAtMs) ?? num(r.lastWriteAtMs),
      ...(num(r.preBoostPowerW) !== undefined ? { preBoostPowerW: num(r.preBoostPowerW) } : {}),
      // A preheat must survive a restart as a preheat, or it would never end for price.
      kind: r.kind === 'preheat' ? 'preheat' as const : 'comfort' as const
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
  const preheat = input.preheat ?? null;
  const preheatRefC = preheat ? Math.min(bandMidC + preheat.liftC, input.comfortMaxC) : NaN;
  const preheatOpen = !!preheat && preheat.enabled && preheat.window && Number.isFinite(preheatRefC);
  const preheatKeep = preheatOpen || (!!preheat && preheat.enabled && preheat.hold === true && Number.isFinite(preheatRefC));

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
    const kind = previous.kind ?? 'comfort';
    if (kind === 'preheat') {
      const comfortWouldRun = settings.enabled && deficitC >= settings.entryDeficitC;
      const ranH = previous.startedAtMs !== undefined ? (nowMs - previous.startedAtMs) / 3600000 : 0;
      const expired = !!preheat && Number.isFinite(preheat.maxHours) && ranH >= (preheat.maxHours as number) - 0.05;
      if (!preheatKeep || expired) {
        if (comfortWouldRun) {
          return {
            action: 'hold',
            reason: `Preheat window closed, but room ${fmt(roomC)}°C is still ${fmt(deficitC)}°C below the ${fmt(referenceC)}°C target; carrying on as a comfort boost`,
            // A new segment: the journal records the preheat's end and the comfort boost's start.
            state: { ...previous, kind: 'comfort', startedAtMs: nowMs }
          };
        }
        const why = !preheat || !preheat.enabled
          ? 'Preheat turned off'
          : !preheatKeep
            ? `Heating ahead no longer pays (${preheat.windowReason})`
            : `Preheat reached its ${preheat.maxHours} h limit`;
        return { action: 'exit', reason: `${why}; returning to Curve mode`, state: idle };
      }
      if (roomC >= preheatRefC - settings.exitMarginC) {
        return {
          action: 'exit',
          reason: `Preheat done: room ${fmt(roomC)}°C is within ${settings.exitMarginC}°C of the ${fmt(preheatRefC)}°C preheat target; returning to Curve mode`,
          state: idle
        };
      }
      return continueBoost(input, previous, settings, preheatRefC, false);
    }
    if (!settings.enabled) {
      return { action: 'exit', reason: 'Flow boost turned off; returning to Curve mode', state: idle };
    }
    if (deficitC <= settings.exitMarginC) {
      if (preheatOpen && roomC < preheatRefC - settings.exitMarginC) {
        return {
          action: 'hold',
          reason: `Room ${fmt(roomC)}°C has recovered; cheap hour before a price peak (${(preheat as PreheatInput).windowReason}), preheating on toward ${fmt(preheatRefC)}°C`,
          // A new segment: the preheat's hour limit counts from here, not from the comfort boost's start.
          state: { ...previous, kind: 'preheat', startedAtMs: nowMs }
        };
      }
      return {
        action: 'exit',
        reason: `Room ${fmt(roomC)}°C is within ${settings.exitMarginC}°C of the ${fmt(referenceC)}°C target; returning to Curve mode`,
        state: idle
      };
    }
    const stalled = stallCheck(input, previous, settings);
    if (stalled && !belowComfortMin) {
      return {
        action: 'exit',
        reason: `Boost stalled: water at the ${previous.flowTargetC}°C cap and no new room high for ${stalled.toFixed(1)} h ` +
          `(room ${fmt(roomC)}°C, target ${fmt(referenceC)}°C); returning to Curve mode, no comfort boost for ${settings.stallRestHours} h`,
        state: settings.stallRestHours > 0
          ? { active: false, deficitSinceMs: null, stalledUntilMs: nowMs + settings.stallRestHours * 3600000 }
          : idle
      };
    }
    return continueBoost(input, previous, settings, referenceC, priceExpensive && !belowComfortMin);
  }

  // Not active.
  const comfort = decideComfortEntry(input, previous, settings, referenceC, deficitC, belowComfortMin);
  if (comfort.action === 'enter' || !preheatOpen) return comfort;

  // Preheat entry: price-driven, from a room at or below the middle of the band.
  const skip = (why: string): FlowBoostDecision => ({ ...comfort, reason: `${comfort.reason}; no preheat: ${why}` });
  if (input.zoneMode !== ZoneOperationMode.Curve) return skip('zone 1 not in Curve mode');
  if (roomC > bandMidC || roomC >= preheatRefC - settings.exitMarginC) {
    return skip(`room ${fmt(roomC)}°C already above the ${fmt(bandMidC)}°C middle of the comfort range`);
  }
  if (!input.zoneHeating) return skip('zone not heating right now');
  if (input.measuredFlowC === null || !Number.isFinite(input.measuredFlowC)) return skip('no flow temperature reading');
  const target = clampFlow(input.measuredFlowC + settings.stepC, settings.maxFlowC);
  if (target <= input.measuredFlowC) return skip(`curve already at or above the ${settings.maxFlowC}°C cap`);
  return {
    action: 'enter',
    flowTargetC: target,
    reason: `Preheat: ${(preheat as PreheatInput).windowReason}; room ${fmt(roomC)}°C, aiming for ${fmt(preheatRefC)}°C ` +
      `with the curve at ${fmt(input.measuredFlowC)}°C water; Flow mode at ${target}°C`,
    state: {
      active: true,
      deficitSinceMs: null,
      startedAtMs: nowMs,
      lastWriteAtMs: nowMs,
      flowTargetC: target,
      bestRoomC: roomC,
      lastProgressAtMs: nowMs,
      kind: 'preheat'
    }
  };
}

/**
 * Hours a boost has sat at the water cap without a new room high, when that is at least
 * `stallHours`; null otherwise. A rise this run (room above the best seen) is progress.
 */
function stallCheck(input: FlowBoostInput, previous: FlowBoostState, settings: FlowBoostSettings): number | null {
  const flowTargetC = previous.flowTargetC;
  if (flowTargetC === undefined || !Number.isFinite(settings.stallHours)) return null;
  if (clampFlow(flowTargetC + settings.stepC, settings.maxFlowC) > flowTargetC) return null;
  if (previous.bestRoomC === undefined || input.roomC > previous.bestRoomC) return null;
  const sinceH = (input.nowMs - Math.max(previous.lastWriteAtMs ?? 0, previous.lastProgressAtMs ?? 0)) / 3600000;
  return sinceH >= settings.stallHours - 0.05 ? sinceH : null;
}

/** Hold or raise an active boost toward `referenceC`. */
function continueBoost(
  input: FlowBoostInput,
  previous: FlowBoostState,
  settings: FlowBoostSettings,
  referenceC: number,
  priceBlocked: boolean
): FlowBoostDecision {
  const { nowMs, roomC } = input;
  const fmt = (v: number) => v.toFixed(1);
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
  if (priceBlocked) {
    return { action: 'hold', reason: `Holding ${flowTargetC}°C water: expensive hour and room above the comfort minimum`, state: tracked };
  }
  const next = clampFlow(flowTargetC + settings.stepC, settings.maxFlowC);
  if (next <= flowTargetC) {
    return { action: 'hold', reason: `Holding ${flowTargetC}°C water: at the ${settings.maxFlowC}°C cap`, state: tracked };
  }
  return {
    action: 'raise',
    flowTargetC: next,
    reason: `Room ${fmt(roomC)}°C no new high for ${sinceProgressH.toFixed(1)} h, ${fmt(referenceC - roomC)}°C below target; water ${flowTargetC} -> ${next}°C`,
    state: { ...previous, flowTargetC: next, lastWriteAtMs: nowMs, bestRoomC: roomC, lastProgressAtMs: nowMs }
  };
}

/** Whether a comfort boost starts: a lasting deficit below the reference with the zone heating. */
function decideComfortEntry(
  input: FlowBoostInput,
  previous: FlowBoostState,
  settings: FlowBoostSettings,
  referenceC: number,
  deficitC: number,
  belowComfortMin: boolean
): FlowBoostDecision {
  const { nowMs, roomC, priceExpensive } = input;
  const fmt = (v: number) => v.toFixed(1);
  const idle: FlowBoostState = { active: false, deficitSinceMs: null };
  if (!settings.enabled) {
    return { action: 'none', reason: 'Flow boost off', state: idle };
  }
  if (input.zoneMode !== ZoneOperationMode.Curve) {
    return { action: 'none', reason: 'Zone 1 not in Curve mode', state: idle };
  }
  const resting = previous.stalledUntilMs !== undefined && nowMs < previous.stalledUntilMs;
  const rest: FlowBoostState = resting ? { ...idle, stalledUntilMs: previous.stalledUntilMs } : idle;
  // A room below the comfort minimum is a comfort failure whatever the deficit to the target:
  // with a 20.5-22 band the deficit rule alone waited for 19.75 (live 2026-11-28, room 20.0 for
  // hours after a night coast while the curve could not win the heat back).
  if (deficitC < settings.entryDeficitC && !belowComfortMin) {
    return { action: 'none', reason: `Room ${fmt(roomC)}°C within ${settings.entryDeficitC}°C of the ${fmt(referenceC)}°C target`, state: rest };
  }
  if (resting && !belowComfortMin) {
    const leftH = ((previous.stalledUntilMs as number) - nowMs) / 3600000;
    return {
      action: 'none',
      reason: `Room ${fmt(deficitC)}°C below target, but the last boost stalled at the water cap; no comfort boost for another ${leftH.toFixed(1)} h`,
      state: rest
    };
  }

  const deficitSinceMs = previous.deficitSinceMs ?? nowMs;
  const waiting: FlowBoostState = { active: false, deficitSinceMs };
  const deficitHours = (nowMs - deficitSinceMs) / 3600000;
  const why = deficitC >= settings.entryDeficitC
    ? `${fmt(deficitC)}°C below target`
    : `below the ${fmt(input.comfortMinC)}°C comfort minimum`;
  if (deficitHours < settings.entryHours) {
    return {
      action: 'none',
      reason: `Room ${fmt(roomC)}°C ${why} for ${deficitHours.toFixed(1)} h (boost after ${settings.entryHours} h)`,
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
    reason: (deficitC >= settings.entryDeficitC
      ? `Room ${fmt(roomC)}°C has been ${fmt(deficitC)}°C+ below the ${fmt(referenceC)}°C target for `
      : `Room ${fmt(roomC)}°C has been below the ${fmt(input.comfortMinC)}°C comfort minimum for `) +
      `${deficitHours.toFixed(1)} h with the curve at ${fmt(input.measuredFlowC)}°C water; Flow mode at ${target}°C`,
    state: {
      active: true,
      deficitSinceMs: null,
      startedAtMs: nowMs,
      lastWriteAtMs: nowMs,
      flowTargetC: target,
      bestRoomC: roomC,
      lastProgressAtMs: nowMs,
      kind: 'comfort'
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
