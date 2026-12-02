/**
 * Which hourly prices the app knew at a given moment. The price cache (price-cache-service.ts)
 * re-fetches every hour and holds the provider's list: today's local hours, plus tomorrow's once
 * they are published (the cache expects them from 13:30 local). Yesterday is never in it. Using
 * every archived price instead would let the replay see prices the app could not have known.
 */

import type { ArchiveHour } from '../../src/util/heating-archive';
import type { HourPrice } from '../../src/services/price-shift';
import { localDayStartMs } from '../../src/util/run-price-ledger';

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;

export interface Calendar {
  tzOffsetHours: number;
  useDst: boolean;
}

export function localHourOf(ms: number, cal: Calendar): number {
  return Math.floor((ms - localDayStartMs(ms, cal.tzOffsetHours, cal.useDst)) / HOUR_MS);
}

/**
 * The price list the app would have held at `nowMs`, and the end of the span it covers.
 * `tomorrowFromLocalHour`: the first local hour whose run already had tomorrow's prices.
 */
export function knownPricesAt(
  priced: ArchiveHour[],
  nowMs: number,
  cal: Calendar,
  tomorrowFromLocalHour: number
): { prices: HourPrice[]; fromMs: number; toMs: number } {
  const fromMs = localDayStartMs(nowMs, cal.tzOffsetHours, cal.useDst);
  const toMs = fromMs + (localHourOf(nowMs, cal) >= tomorrowFromLocalHour ? 2 : 1) * DAY_MS;
  const prices = priced
    .filter(h => h.price !== null && h.startMs >= fromMs && h.startMs < toMs)
    .map(h => ({ time: new Date(h.startMs).toISOString(), price: h.price as number }));
  return { prices, fromMs, toMs };
}
