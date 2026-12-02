/**
 * Price shifting for space heating in Curve mode: pause (coast) in expensive hours, and heat
 * ahead (preheat, as a flow boost - see flow-boost.ts) in cheap hours before a price peak.
 *
 * Why this exists: in Curve mode the zone setpoint is only an on/off gate and the curve decides
 * how much heat flows. The optimizer's normal setpoint moves of one step per hour never crossed
 * the room temperature, so the pump drew the same power at 2.7 and 4.4 SEK/kWh (live week to
 * 2026-11-24, setpoint 21-23 °C, room 18-20.5 °C). And the price tiers it used called the
 * 4.0-4.5 SEK evening peak "moderate". So this module ranks the hours itself.
 *
 *  - Ranking: every known hourly price from `horizonHours` before this hour to `horizonHours`
 *    after it. The cheapest `cheapShare` of them is cheap, the same share at the top expensive.
 *    Prices are compared with the per-kWh adder that is not already in them (`gridFee`), since a
 *    ratio of delivered prices is what pays.
 *  - Coast: an expensive hour, Curve mode, no boost running, and the room at or above the middle
 *    of the comfort band. The setpoint goes below the room by the curve stop margin (rounded
 *    down to the setpoint grid) in one write, and back to the target it replaced in one write
 *    when the expensive hours end or the room has fallen `coastDropC`. Never below the comfort
 *    minimum. The check runs hourly, so between checks the unit's own thermostat at the coast
 *    setpoint is the backstop.
 *  - Preheat window: an expensive hour within `horizonHours` (the peak), this hour among the
 *    cheapest `cheapShare` of the hours left before that peak, and the delivered ratio between
 *    them at least `preheatMinRatio` (the extra heat is bought at full price, and hotter water
 *    costs COP). Only hours still to come are compared: ranking against hours already past called
 *    a 3.3 SEK midday dip before a 5.06 SEK peak "normal" because the night before was cheaper
 *    (live 2026-11-24). A running preheat carries on while the ratio still pays and the hour is
 *    not expensive (`preheatHold`), so it does not switch Flow mode off and on between hours.
 *    The flow boost uses both. A preheat starts only within `preheatMaxHours` of the first
 *    expensive hour, and runs at most that long (an 8 h night preheat saved nothing, live
 *    2026-11-25).
 *  - Coast after preheat: stored heat only pays if the unit then stops in the peak. Within
 *    `horizonHours` of a preheat, a coast may start below the band middle (the comfort minimum
 *    and the stop-margin rule still hold): live 2026-11-24 the room after a preheat was 20.5 °C,
 *    under the 21 °C middle, and the peak was skipped only because the normal optimizer had
 *    happened to step the target down to 19 °C.
 *
 * Pure: no I/O. The optimizer persists the state and performs the writes.
 */

import { analysePriceSpread, DEFAULT_MIN_ABSOLUTE_SPREAD } from '../util/price-spread';
import { ZoneOperationMode } from '../util/zone-mode';

export interface PriceShiftSettings {
  coastEnabled: boolean;
  preheatEnabled: boolean;
  /** Share of the ranked hours counted as cheap, and the same share at the top as expensive. */
  cheapShare: number;
  /** Hours before and after now that are ranked; also how far ahead a peak counts. */
  horizonHours: number;
  /** Largest setpoint move of one coast write (start or end), °C. */
  coastStepC: number;
  /** Hours the room needs after a coast before another can start (peak aiming). */
  coastRecoveryHours: number;
  /**
   * Least saving per kWh, coast window price minus the price of the hours right after it (when
   * the pump buys the heat back), for a coast to start. 0 turns the test off.
   */
  coastMinGain: number;
  /** End the coast once the room has fallen this far since it started, °C. */
  coastDropC: number;
  /** Preheat aims this far above the middle of the comfort band (never above its top), °C. */
  preheatLiftC: number;
  /** Delivered price ratio, peak to now, needed before buying extra heat now. */
  preheatMinRatio: number;
  /** Preheat starts at most this many hours before the first expensive hour, and runs at most this long. */
  preheatMaxHours: number;
}

export interface HourPrice {
  time: string;
  price: number;
}

export interface PriceWindow {
  /** Hours ranked. */
  hours: number;
  currentPrice: number | null;
  /** Highest price still counted as cheap, and lowest counted as expensive. */
  cheapAtOrBelow: number | null;
  expensiveAtOrAbove: number | null;
  isCheap: boolean;
  isExpensive: boolean;
  /** Highest expensive-hour price after this hour, within the horizon. */
  upcomingPeakPrice: number | null;
  /** (peak + adder) / (now + adder). */
  peakRatio: number | null;
  /** Hours from this hour to the first expensive hour ahead, within the horizon. */
  hoursToExpensive: number | null;
  /** Expensive now and the spread is large enough to be worth retiming. */
  coastWorth: boolean;
  /**
   * Start of a later coast window (same length as a coast lasts) that saves at least the
   * retiming threshold more than one starting now, close enough that a coast now would leave the
   * room too low for it. Null when none: a coast now is as good as it gets. Optional in fixtures.
   */
  coastBetterLaterMs?: number | null;
  /** Mean price of the coast window starting now, and of the better later one. */
  coastWindowPrice?: number | null;
  coastBetterLaterPrice?: number | null;
  /**
   * Coast window price minus the mean price of the recovery hours after it. Undefined when no
   * coast length was given (no peak aiming); null when the recovery hours are not priced yet.
   */
  coastGain?: number | null;
  /** Start a preheat: a peak ahead, now among the cheapest hours left before it, and the ratio pays. */
  preheatWorth: boolean;
  /** Keep a running preheat: a peak ahead, the ratio still pays, and this hour is not expensive. */
  preheatHold: boolean;
  reason: string;
}

const HOUR_MS = 3600000;

function hourStart(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

/**
 * Ranks the hourly prices around now. `prices` are hourly means (quarter-hours already
 * aggregated, as `TibberPriceInfo.prices` are). Too few hours, or no price for this hour, gives
 * a window that is neither cheap nor expensive.
 */
export function classifyPriceWindow(
  prices: HourPrice[],
  nowMs: number,
  options: {
    horizonHours: number; cheapShare: number; gridFee: number; preheatMinRatio: number; preheatMaxHours?: number;
    /** How long a coast lasts, hours (learned from the journal). Without it no peak aiming. */
    coastHours?: number;
    /** How long the room needs to recover after a coast, hours. */
    coastRecoveryHours?: number;
  }
): PriceWindow {
  const nowHour = hourStart(nowMs);
  const fromMs = nowHour - options.horizonHours * HOUR_MS;
  const toMs = nowHour + options.horizonHours * HOUR_MS;
  const byHour = new Map<number, number>();
  for (const p of prices ?? []) {
    const t = Date.parse(p?.time);
    if (!Number.isFinite(t) || typeof p.price !== 'number' || !Number.isFinite(p.price)) continue;
    const h = hourStart(t);
    if (h >= fromMs && h <= toMs) byHour.set(h, p.price);
  }
  const currentPrice = byHour.has(nowHour) ? (byHour.get(nowHour) as number) : null;
  const none = (reason: string): PriceWindow => ({
    hours: byHour.size,
    currentPrice,
    cheapAtOrBelow: null,
    expensiveAtOrAbove: null,
    isCheap: false,
    isExpensive: false,
    upcomingPeakPrice: null,
    peakRatio: null,
    hoursToExpensive: null,
    coastWorth: false,
    coastBetterLaterMs: null,
    coastWindowPrice: null,
    coastBetterLaterPrice: null,
    preheatWorth: false,
    preheatHold: false,
    reason
  });
  // Half the window, at least, so a ranking is not made from a handful of hours.
  if (byHour.size < options.horizonHours) return none(`only ${byHour.size} priced hours around now`);
  if (currentPrice === null) return none('no price for this hour');

  const sorted = [...byHour.values()].sort((a, b) => a - b);
  const last = sorted.length - 1;
  const cheapAtOrBelow = sorted[Math.floor(last * options.cheapShare)];
  const expensiveAtOrAbove = sorted[Math.ceil(last * (1 - options.cheapShare))];
  // A flat day: everything would be both cheap and expensive.
  if (expensiveAtOrAbove <= cheapAtOrBelow) return none('prices flat around now');

  const isCheap = currentPrice <= cheapAtOrBelow;
  const isExpensive = currentPrice >= expensiveAtOrAbove;
  const fee = Number.isFinite(options.gridFee) ? Math.max(0, options.gridFee) : 0;

  let upcomingPeakPrice: number | null = null;
  let peakHour: number | null = null;
  for (const [h, price] of byHour) {
    if (h > nowHour && price >= expensiveAtOrAbove &&
      (upcomingPeakPrice === null || price > upcomingPeakPrice || (price === upcomingPeakPrice && h < (peakHour as number)))) {
      upcomingPeakPrice = price;
      peakHour = h;
    }
  }
  const peakRatio = upcomingPeakPrice !== null && currentPrice + fee > 0
    ? (upcomingPeakPrice + fee) / (currentPrice + fee)
    : null;
  const spread = analysePriceSpread([...byHour.values()].map(price => ({ price })), { fixedAdderPerKwh: fee });
  const coastWorth = isExpensive && spread.worthRetiming;

  // Peak aiming: a coast spends the room's stored heat for about `coastHours`, then the room needs
  // `coastRecoveryHours` before another coast can start. A later window that starts inside that
  // span competes for the same heat, so a coast now waits for it when it saves at least the
  // retiming threshold more per kWh (adders cancel in a difference). Only fully priced windows
  // compete; the window starting now may run past the known prices.
  let coastBetterLaterMs: number | null = null;
  let coastWindowPrice: number | null = null;
  let coastBetterLaterPrice: number | null = null;
  let coastGain: number | null | undefined;
  const coastLen = Number.isFinite(options.coastHours) ? Math.max(1, Math.round(options.coastHours as number)) : 0;
  if (isExpensive && coastLen > 0) {
    const windowMean = (start: number, full: boolean): number | null => {
      let sum = 0;
      let n = 0;
      for (let i = 0; i < coastLen; i++) {
        const p = byHour.get(start + i * HOUR_MS);
        if (p === undefined) {
          if (full) return null;
          continue;
        }
        sum += p;
        n += 1;
      }
      return n > 0 ? sum / n : null;
    };
    coastWindowPrice = windowMean(nowHour, false);
    // The pump buys the heat back as soon as the coast ends: the hours right after the window.
    // Live 2026-11-28 a 3.12 night hour coasted against 2.85 after it, saved about 0.7 SEK and
    // left the room below the minimum for hours.
    const recoveryLen = Math.max(1, Math.round(Number.isFinite(options.coastRecoveryHours) ? (options.coastRecoveryHours as number) : 0));
    let recoverySum = 0;
    let recoveryN = 0;
    for (let i = 0; i < recoveryLen; i++) {
      const p = byHour.get(nowHour + (coastLen + i) * HOUR_MS);
      if (p === undefined) break;
      recoverySum += p;
      recoveryN += 1;
    }
    coastGain = coastWindowPrice !== null && recoveryN === recoveryLen ? coastWindowPrice - recoverySum / recoveryN : null;
    const reach = coastLen + Math.max(0, Number.isFinite(options.coastRecoveryHours) ? (options.coastRecoveryHours as number) : 0);
    if (coastWindowPrice !== null) {
      for (let k = 1; k <= Math.floor(reach); k++) {
        const start = nowHour + k * HOUR_MS;
        const mean = windowMean(start, true);
        if (mean === null) continue;
        if (mean - coastWindowPrice >= DEFAULT_MIN_ABSOLUTE_SPREAD - 1e-9 &&
          (coastBetterLaterPrice === null || mean > coastBetterLaterPrice)) {
          coastBetterLaterPrice = mean;
          coastBetterLaterMs = start;
        }
      }
    }
  }

  let firstExpensive: number | null = null;
  for (const [h, price] of byHour) {
    if (h > nowHour && price >= expensiveAtOrAbove && (firstExpensive === null || h < firstExpensive)) firstExpensive = h;
  }
  const hoursToExpensive = firstExpensive === null ? null : Math.round((firstExpensive - nowHour) / HOUR_MS);
  const maxLead = Number.isFinite(options.preheatMaxHours) ? (options.preheatMaxHours as number) : Infinity;
  const closeEnough = hoursToExpensive !== null && hoursToExpensive <= maxLead;

  // Preheat: compare only with the hours still left before the peak (now included).
  let cheapBeforePeak = false;
  if (peakHour !== null) {
    const before = [...byHour.entries()].filter(([h]) => h >= nowHour && h < (peakHour as number)).map(([, p]) => p).sort((a, b) => a - b);
    cheapBeforePeak = before.length > 0 && currentPrice <= before[Math.floor((before.length - 1) * options.cheapShare)];
  }
  const ratioPays = peakRatio !== null && peakRatio >= options.preheatMinRatio;
  const preheatWorth = cheapBeforePeak && ratioPays && !isExpensive && closeEnough;
  const preheatHold = ratioPays && !isExpensive;

  const fmt = (v: number) => v.toFixed(2);
  const peakAt = peakHour !== null ? ` at ${new Date(peakHour).toISOString().slice(11, 16)} UTC` : '';
  const leadNote = cheapBeforePeak && ratioPays && !closeEnough
    ? `; the first expensive hour is ${hoursToExpensive} h away (preheat starts within ${maxLead} h)`
    : '';
  const holdNote = preheatHold && peakRatio !== null
    ? `; a running preheat still pays (ratio ${peakRatio.toFixed(2)} to the ${fmt(upcomingPeakPrice as number)} peak)`
    : '';
  const reason = isExpensive
    ? `expensive hour (${fmt(currentPrice)} >= ${fmt(expensiveAtOrAbove)})`
    : preheatWorth
      ? `cheap hour before the peak (${fmt(currentPrice)}, peak ${fmt(upcomingPeakPrice as number)}${peakAt}, delivered ratio ${(peakRatio as number).toFixed(2)})`
    : isCheap
      ? upcomingPeakPrice === null
        ? `cheap hour (${fmt(currentPrice)}), no peak in the next ${options.horizonHours} h`
        : `cheap hour (${fmt(currentPrice)}), peak ${fmt(upcomingPeakPrice)} ahead, delivered ratio ${(peakRatio as number).toFixed(2)}` +
          (ratioPays ? '' : ` < ${options.preheatMinRatio}`) + leadNote + holdNote
      : `normal hour (${fmt(currentPrice)}, cheap <= ${fmt(cheapAtOrBelow)}, expensive >= ${fmt(expensiveAtOrAbove)})` + leadNote + holdNote;

  return {
    hours: byHour.size,
    currentPrice,
    cheapAtOrBelow,
    expensiveAtOrAbove,
    isCheap,
    isExpensive,
    upcomingPeakPrice,
    peakRatio,
    hoursToExpensive,
    coastWorth,
    coastBetterLaterMs,
    coastWindowPrice,
    coastBetterLaterPrice,
    coastGain,
    preheatWorth,
    preheatHold,
    reason
  };
}

export interface CoastState {
  active: boolean;
  startedAtMs?: number;
  /** Room when the coast started, °C. */
  startRoomC?: number;
  /** The zone target the coast replaced; restored when it ends, °C. */
  restoreTargetC?: number;
  coastTargetC?: number;
  /** A coast that did not stop the unit: no new coast until the expensive hours are over. */
  blockedUntilNotExpensive?: boolean;
}

export const INITIAL_COAST_STATE: CoastState = { active: false };

export function parseCoastState(raw: unknown): CoastState {
  if (!raw || typeof raw !== 'object') return { ...INITIAL_COAST_STATE };
  const r = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const blocked = r.blockedUntilNotExpensive === true ? { blockedUntilNotExpensive: true } : {};
  const active = r.active === true &&
    num(r.startRoomC) !== undefined && num(r.restoreTargetC) !== undefined && num(r.coastTargetC) !== undefined;
  if (!active) return { active: false, ...blocked };
  return {
    active: true,
    startedAtMs: num(r.startedAtMs),
    startRoomC: num(r.startRoomC),
    restoreTargetC: num(r.restoreTargetC),
    coastTargetC: num(r.coastTargetC),
    ...blocked
  };
}

export interface CoastInput {
  nowMs: number;
  zoneMode: number | undefined;
  /** Zone 1 is space heating right now. */
  zoneHeating: boolean;
  roomC: number;
  /** The zone target on the unit now, °C. */
  currentTargetC: number;
  comfortMinC: number;
  comfortMaxC: number;
  /** Room above the setpoint at which the unit stops heating in Curve mode, °C. */
  gateOffsetC: number;
  /** Setpoint grid (rounding step), °C. */
  gridStepC: number;
  boostActive: boolean;
  /** Minutes the unit gets to react before a coast that left it heating is called failed. */
  reactMinutes: number;
  window: PriceWindow;
}

export type CoastAction = 'none' | 'start' | 'hold' | 'end';

/**
 * Short, stable code for why a coast decision came out as it did, for the hourly archive (the
 * reason text is for people and may change).
 */
export type CoastCode =
  | 'start' | 'hold'
  | 'end_off' | 'end_mode' | 'end_boost' | 'end_not_expensive' | 'end_room_drop' | 'end_below_min' | 'end_failed'
  | 'no_room' | 'off' | 'blocked' | 'not_curve' | 'boost' | 'not_expensive' | 'spread_small' | 'better_later'
  | 'gain_unpriced' | 'gain_low' | 'room_guard' | 'floor' | 'target_low' | 'write_limit';

export interface CoastDecision {
  action: CoastAction;
  /** Zone target to propose for start, hold and end, °C. */
  targetC?: number;
  reason: string;
  /** State to persist once the write (if any) is confirmed. */
  state: CoastState;
  /** An end because the coast did not stop the unit. */
  failed?: boolean;
  /** Why, as a stable code. Always set by decideCoast. */
  code?: CoastCode;
}

const EPS = 1e-6;

/** Settings key of the persisted coast state. */
export const PRICE_COAST_STATE_KEY = 'price_coast_state';

/**
 * Lowest target a coast writes: the comfort minimum less the stop margin. The room is guarded
 * separately (a coast starts only where its drop ends at or above the minimum, and ends on it).
 */
export function coastFloorC(input: { comfortMinC: number; gateOffsetC: number }): number {
  return input.comfortMinC - Math.max(0, input.gateOffsetC);
}

const fmtP = (v: number | null | undefined) => (v === null || v === undefined ? '?' : v.toFixed(2));

export function decideCoast(input: CoastInput, previous: CoastState, settings: PriceShiftSettings): CoastDecision {
  const { roomC, window } = input;
  const fmt = (v: number) => v.toFixed(1);
  // The block lasts while the hours stay expensive; it clears on the first other hour.
  const blocked = previous.blockedUntilNotExpensive === true && window.isExpensive;
  const idle: CoastState = blocked ? { active: false, blockedUntilNotExpensive: true } : { active: false };

  if (!Number.isFinite(roomC)) {
    return previous.active
      ? { action: 'hold', targetC: previous.coastTargetC, reason: 'Room temperature unavailable; holding the coast', state: previous, code: 'hold' }
      : { action: 'none', reason: 'Room temperature unavailable', state: idle, code: 'no_room' };
  }

  if (previous.active) {
    const restore = previous.restoreTargetC as number;
    const startRoomC = previous.startRoomC as number;
    const coastTargetC = previous.coastTargetC as number;
    const end = (code: CoastCode, reason: string, failed = false): CoastDecision => ({
      action: 'end',
      targetC: restore,
      reason: `${reason}; target back to ${fmt(restore)}°C`,
      state: failed ? { active: false, blockedUntilNotExpensive: true } : { active: false },
      ...(failed ? { failed: true } : {}),
      code
    });
    if (!settings.coastEnabled) return end('end_off', 'Coasting turned off');
    if (input.zoneMode !== ZoneOperationMode.Curve) return end('end_mode', 'Zone 1 left Curve mode');
    if (input.boostActive) return end('end_boost', 'Flow boost running');
    if (!window.isExpensive) return end('end_not_expensive', `Expensive hours over (${window.reason})`);
    if (roomC <= startRoomC - settings.coastDropC + EPS) {
      return end('end_room_drop', `Room fell ${fmt(startRoomC)} -> ${fmt(roomC)}°C while coasting`);
    }
    if (roomC < input.comfortMinC) return end('end_below_min', `Room ${fmt(roomC)}°C below the comfort minimum`);
    const sinceMin = previous.startedAtMs !== undefined ? (input.nowMs - previous.startedAtMs) / 60000 : Infinity;
    if (input.zoneHeating && sinceMin >= input.reactMinutes && roomC > coastTargetC + EPS) {
      return end('end_failed', `Unit still heating ${Math.round(sinceMin)} min after the target went to ${fmt(coastTargetC)}°C with the room at ${fmt(roomC)}°C; coast did not stop it`, true);
    }
    return {
      action: 'hold',
      targetC: coastTargetC,
      reason: `Coasting at ${fmt(coastTargetC)}°C through an expensive hour (room ${fmt(startRoomC)} -> ${fmt(roomC)}°C, ends at ${fmt(startRoomC - settings.coastDropC)}°C)`,
      state: previous,
      code: 'hold'
    };
  }

  if (!settings.coastEnabled) return { action: 'none', reason: 'Coasting off', state: idle, code: 'off' };
  if (blocked) return { action: 'none', reason: 'A coast this expensive stretch did not stop the unit; not retrying until it ends', state: idle, code: 'blocked' };
  if (input.zoneMode !== ZoneOperationMode.Curve) return { action: 'none', reason: 'Zone 1 not in Curve mode', state: idle, code: 'not_curve' };
  if (input.boostActive) return { action: 'none', reason: 'Flow boost running', state: idle, code: 'boost' };
  if (!window.isExpensive) return { action: 'none', reason: `Not an expensive hour (${window.reason})`, state: idle, code: 'not_expensive' };
  if (!window.coastWorth) return { action: 'none', reason: 'Expensive hour, but the price spread is too small to matter', state: idle, code: 'spread_small' };
  if (window.coastBetterLaterMs !== null && window.coastBetterLaterMs !== undefined) {
    const at = new Date(window.coastBetterLaterMs).toISOString().slice(11, 16);
    return {
      action: 'none',
      reason: `Expensive hour, but a coast from ${at} UTC saves more (mean ${fmtP(window.coastBetterLaterPrice)} vs ${fmtP(window.coastWindowPrice)} now); waiting for it`,
      state: idle,
      code: 'better_later'
    };
  }
  if (settings.coastMinGain > 0 && window.coastGain !== undefined) {
    if (window.coastGain === null) {
      return { action: 'none', reason: 'Expensive hour, but the hours after a coast are not priced yet; not coasting blind', state: idle, code: 'gain_unpriced' };
    }
    if (window.coastGain < settings.coastMinGain - EPS) {
      return {
        action: 'none',
        reason: `Expensive hour, but a coast saves only ${fmtP(window.coastGain)}/kWh against the hours that buy the heat back (needs ${fmtP(settings.coastMinGain)})`,
        state: idle,
        code: 'gain_low'
      };
    }
  }
  // Room guard (owner's choice 2026-11-26): the coast ends once the room has fallen coastDropC,
  // so it may only start where that end is still at or above the comfort minimum. The target
  // itself may sit up to the stop margin below the minimum: in Curve mode it is an on/off gate,
  // not a temperature the room is taken to.
  if (roomC - settings.coastDropC < input.comfortMinC - EPS) {
    return {
      action: 'none',
      reason: `Expensive hour, but room ${fmt(roomC)}°C is within the ${fmt(settings.coastDropC)}°C coast drop of the ${fmt(input.comfortMinC)}°C comfort minimum`,
      state: idle,
      code: 'room_guard'
    };
  }
  const step = input.gridStepC > 0 ? input.gridStepC : 0.5;
  // Rounded down: rounding up could leave the target too close to the room to stop the unit.
  const coastTargetC = Math.floor((roomC - input.gateOffsetC) / step + EPS) * step;
  if (coastTargetC < coastFloorC(input) - EPS) {
    return { action: 'none', reason: `Expensive hour, but a target low enough to stop the unit (${fmt(coastTargetC)}°C) is more than the stop margin below the comfort minimum`, state: idle, code: 'floor' };
  }
  if (coastTargetC >= input.currentTargetC - EPS) {
    return { action: 'none', reason: `Expensive hour; target ${fmt(input.currentTargetC)}°C already at or below ${fmt(coastTargetC)}°C`, state: idle, code: 'target_low' };
  }
  return {
    action: 'start',
    targetC: coastTargetC,
    reason: `Expensive hour (${window.reason}), room ${fmt(roomC)}°C: coasting, target ${fmt(input.currentTargetC)} -> ${fmt(coastTargetC)}°C`,
    state: {
      active: true,
      startedAtMs: input.nowMs,
      startRoomC: roomC,
      restoreTargetC: input.currentTargetC,
      coastTargetC
    },
    code: 'start'
  };
}
