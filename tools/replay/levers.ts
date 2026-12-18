/**
 * Where the money is: what each lever achieved in the archive against a best case that knows
 * every price in advance. Offline arithmetic on recorded hours, no model. The best cases are
 * ceilings, not forecasts: no control reaches them, and the retiming ones ignore comfort.
 */

import type { ArchiveHour } from '../../src/util/heating-archive';

export interface LeverReport {
  /** Whole local days with 24 priced hours. */
  days: number;
  space: { kWh: number; cost: number; atDayMean: number };
  hotWater: {
    kWh: number; cost: number; atDayMean: number;
    /** Reheats that began with the tank at or above the minimum: the ones free to move. */
    movableKWh: number; movableCost: number;
    /** The same energy in the day's two cheapest hours. */
    movableAtCheapest: number;
    /** Reheats that began below the minimum: comfort first, they stay where they are. */
    fixedKWh: number; fixedCost: number;
  };
  coast: {
    hours: number;
    /** Expensive hours with the room high enough to coast that the gain test refused. */
    refusedGainLow: number;
    /** Mean space energy of a normal Curve hour, kWh: what one coast hour skips at most. */
    normalHourKWh: number;
  };
  boost: { hours: number; kWh: number; cost: number };
  band: {
    hoursWithBand: number; belowMin: number; aboveMax: number;
    /** Space energy bought with the room at or above the band maximum in Curve mode. */
    heatedAtMaxKWh: number; heatedAtMaxCost: number;
  };
  writes: { zonePerDay: number; tankPerDay: number };
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function leverReport(
  hours: ArchiveHour[],
  opts: { tzOffsetHours: number; tankMinC: number | null; coastDropC: number }
): LeverReport {
  const dayOf = (ms: number) => Math.floor((ms + opts.tzOffsetHours * 3600000) / 86400000);
  const byDay = new Map<number, ArchiveHour[]>();
  for (const h of hours) {
    if (!isNum(h.price) || !isNum(h.kWh)) continue;
    const d = dayOf(h.startMs);
    if (!byDay.has(d)) byDay.set(d, []);
    (byDay.get(d) as ArchiveHour[]).push(h);
  }
  const r: LeverReport = {
    days: 0,
    space: { kWh: 0, cost: 0, atDayMean: 0 },
    hotWater: { kWh: 0, cost: 0, atDayMean: 0, movableKWh: 0, movableCost: 0, movableAtCheapest: 0, fixedKWh: 0, fixedCost: 0 },
    coast: { hours: 0, refusedGainLow: 0, normalHourKWh: 0 },
    boost: { hours: 0, kWh: 0, cost: 0 },
    band: { hoursWithBand: 0, belowMin: 0, aboveMax: 0, heatedAtMaxKWh: 0, heatedAtMaxCost: 0 },
    writes: { zonePerDay: 0, tankPerDay: 0 }
  };
  let normalSum = 0;
  let normalN = 0;
  let zoneWrites = 0;
  let tankWrites = 0;
  let prev: ArchiveHour | null = null;
  for (const day of [...byDay.values()]) {
    if (day.length < 24) continue;
    r.days += 1;
    day.sort((a, b) => a.startMs - b.startMs);
    const prices = day.map(h => h.price as number);
    const dayMean = prices.reduce((s, p) => s + p, 0) / prices.length;
    const sorted = [...prices].sort((a, b) => a - b);
    const cheapest = (sorted[0] + sorted[1]) / 2;
    let reheatMovable = false;
    for (let i = 0; i < day.length; i++) {
      const h = day[i];
      const price = h.price as number;
      const hw = isNum(h.hotWaterKWh) ? h.hotWaterKWh : 0;
      const space = Math.max(0, (h.kWh as number) - hw);
      r.space.kWh += space; r.space.cost += space * price; r.space.atDayMean += space * dayMean;
      r.hotWater.kWh += hw; r.hotWater.cost += hw * price; r.hotWater.atDayMean += hw * dayMean;
      if (hw > 0) {
        // A reheat keeps the class of the hour it began in.
        const before = i > 0 ? day[i - 1] : prev;
        const began = !(before && isNum(before.hotWaterKWh) && before.hotWaterKWh > 0);
        if (began) reheatMovable = opts.tankMinC === null || !isNum(h.tankC) || h.tankC >= opts.tankMinC;
        if (reheatMovable) { r.hotWater.movableKWh += hw; r.hotWater.movableCost += hw * price; r.hotWater.movableAtCheapest += hw * cheapest; }
        else { r.hotWater.fixedKWh += hw; r.hotWater.fixedCost += hw * price; }
      }
      if (h.mode === 'coast') r.coast.hours += 1;
      if (h.mode === 'boost') { r.boost.hours += 1; r.boost.kWh += space; r.boost.cost += space * price; }
      if (h.mode === 'none' && h.zoneMode === 2 && hw === 0 && space > 0) { normalSum += space; normalN += 1; }
      if (h.coastCode === 'gain_low' && isNum(h.runRoomC) && isNum(h.comfortMinC) &&
        h.runRoomC - opts.coastDropC >= h.comfortMinC - 1e-6) {
        r.coast.refusedGainLow += 1;
      }
      if (isNum(h.comfortMinC) && isNum(h.comfortMaxC) && isNum(h.roomC)) {
        r.band.hoursWithBand += 1;
        if (h.roomC < h.comfortMinC - 0.01) r.band.belowMin += 1;
        if (h.roomC > h.comfortMaxC + 0.01) r.band.aboveMax += 1;
        if (h.roomC >= h.comfortMaxC - 0.01 && h.zoneMode === 2) { r.band.heatedAtMaxKWh += space; r.band.heatedAtMaxCost += space * price; }
      }
      if (prev && isNum(prev.zoneTargetC) && isNum(h.zoneTargetC) && prev.zoneTargetC !== h.zoneTargetC) zoneWrites += 1;
      if (prev && isNum(prev.tankTargetC) && isNum(h.tankTargetC) && prev.tankTargetC !== h.tankTargetC) tankWrites += 1;
      prev = h;
    }
  }
  r.coast.normalHourKWh = normalN > 0 ? normalSum / normalN : 0;
  r.writes.zonePerDay = r.days > 0 ? zoneWrites / r.days : 0;
  r.writes.tankPerDay = r.days > 0 ? tankWrites / r.days : 0;
  return r;
}

export function formatLevers(r: LeverReport): string[] {
  const n = (v: number, d = 1) => v.toFixed(d);
  const perDay = (v: number) => (r.days > 0 ? n(v / r.days, 2) : '-');
  const total = r.space.cost + r.hotWater.cost;
  if (r.days === 0) return ['   No whole priced days in the archive yet.'];
  return [
    `   ${r.days} whole days. Heat pump ${n(r.space.kWh + r.hotWater.kWh, 0)} kWh, ${n(total, 0)} in all (${perDay(total)} a day). Prices as the app stores them.`,
    `   Space heat: ${n(r.space.kWh, 0)} kWh, paid ${n(r.space.cost, 0)}; at each day's mean price ${n(r.space.atDayMean, 0)}. Timing gained ${n(r.space.atDayMean - r.space.cost)} (${perDay(r.space.atDayMean - r.space.cost)} a day).`,
    `   Hot water: ${n(r.hotWater.kWh)} kWh, paid ${n(r.hotWater.cost)}; at the mean ${n(r.hotWater.atDayMean)}. Timing gained ${n(r.hotWater.atDayMean - r.hotWater.cost)}.`,
    `     Free to move (tank at or above its minimum when the reheat began): ${n(r.hotWater.movableKWh)} kWh, paid ${n(r.hotWater.movableCost)}; in each day's two cheapest hours ${n(r.hotWater.movableAtCheapest)}. Ceiling ${n(r.hotWater.movableCost - r.hotWater.movableAtCheapest)} (${perDay(r.hotWater.movableCost - r.hotWater.movableAtCheapest)} a day).`,
    `     Not free (began below the minimum, comfort first): ${n(r.hotWater.fixedKWh)} kWh, paid ${n(r.hotWater.fixedCost)}.`,
    `   Coast: ${r.coast.hours} hours coasted. The gain test refused ${r.coast.refusedGainLow} expensive hours with room to coast (a normal hour buys ${n(r.coast.normalHourKWh, 2)} kWh). A coast spends the room's reserve, so they cannot all be taken: --set price_shift_coast_min_gain=0 counts the ones that fit.`,
    `   Boost: ${r.boost.hours} hours, ${n(r.boost.kWh)} kWh, ${n(r.boost.cost)} (all of it, not the extra over a normal hour).`,
    `   Comfort band (${r.band.hoursWithBand} hours with a band): below the minimum ${r.band.belowMin} h, above the maximum ${r.band.aboveMax} h. Bought with the room at or above the maximum in Curve mode: ${n(r.band.heatedAtMaxKWh)} kWh, ${n(r.band.heatedAtMaxCost)}.`,
    `   Target changes seen hour to hour: zone ${n(r.writes.zonePerDay)} a day, tank ${n(r.writes.tankPerDay)} a day.`
  ];
}
