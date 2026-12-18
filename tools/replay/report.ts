/** Plain-text report of a replay bench run. */

import type { Snapshot } from './snapshot';
import type { FreeRunResult, ReplayResult } from './decision-replay';
import type { HarnessResult } from './house-model';
import { formatLevers, type LeverReport } from './levers';

const pct = (n: number, d: number) => (d > 0 ? `${Math.round((n / d) * 100)}%` : '-');
const f = (v: number, digits = 3) => (Number.isFinite(v) ? v.toFixed(digits) : '-');
const local = (ms: number, tz: number) => new Date(ms + tz * 3600000).toISOString().slice(0, 16).replace('T', ' ');

export function formatReport(args: {
  file: string;
  snapshot: Snapshot;
  tz: number;
  replay: ReplayResult;
  free?: { label: string; result: FreeRunResult } | null;
  harness: HarnessResult;
  levers?: LeverReport;
}): string {
  const { snapshot: s, replay: r, harness: hm, tz } = args;
  const lines: string[] = [];
  const archived = s.hours.length;
  const withRun = s.hours.filter(h => h.runRoomC !== null).length;
  const withSplit = s.hours.filter(h => h.hotWaterKWh !== null).length;
  lines.push(`Replay bench - snapshot ${args.file}`);
  lines.push(`Fetched ${local(s.fetchedAtMs, tz)} local. Archive: ${archived} hours, ${withRun} with a run record, ${withSplit} with the hot-water split.`);
  if (s.weather) {
    const known = s.weather.filter(w => w.cloudPct !== null).length;
    lines.push(`Weather: ${s.weather.length} hourly runs with a weather record, ${known} with cloud cover, ${s.weather.length - known} failed fetches. Location ${s.location ? 'known' : 'missing (no sun term)'}.`);
  } else {
    lines.push('Weather: not in this snapshot (fetched before the bench read it); no sun term.');
  }
  lines.push(`Settings fingerprint ${s.fingerprint?.hash ?? '-'} since ${s.fingerprint ? local(s.fingerprint.sinceMs, tz) : '-'}; scoring from ${local(r.fromMs, tz)}.`);
  lines.push('');
  lines.push('1. Decision replay (coast), teacher-forced');
  lines.push(`   Hours scored: ${r.scored}. Skipped: ${Object.entries(r.skipped).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.`);
  lines.push(`   Price thresholds match: ${r.thresholdsMatched}/${r.thresholdsCompared} (${pct(r.thresholdsMatched, r.thresholdsCompared)}).`);
  lines.push(`   Coast codes match: ${r.codesMatched}/${r.scored} (${pct(r.codesMatched, r.scored)}).`);
  const pairs = Object.entries(r.confusion).flatMap(([rec, m]) => Object.entries(m).map(([rep, n]) => `${rec} -> ${rep}: ${n}`));
  if (pairs.length) lines.push(`   Recorded -> replayed: ${pairs.join('; ')}.`);
  for (const m of r.mismatches.slice(0, 20)) {
    lines.push(`   MISMATCH ${local(m.startMs, tz)}: recorded ${m.recordedCode ?? '-'} [${m.recordedThresholds.map(v => v ?? '-').join(', ')}], ` +
      `replay ${m.replayCode ?? '-'} [${m.replayThresholds.map(v => (v === null ? '-' : f(v, 4))).join(', ')}] - ${m.replayReason}`);
  }
  if (r.mismatches.length > 20) lines.push(`   ... and ${r.mismatches.length - 20} more.`);
  if (args.free) {
    const fr = args.free.result;
    lines.push('');
    lines.push(`2. What-if (${args.free.label}), free-running, room as recorded - counts only, no money`);
    lines.push(`   Hours: ${fr.hours}. Coast starts: ${fr.coastStarts} (recorded ${fr.recordedCoastStarts}). Coast hours: ${fr.coastHours} (recorded ${fr.recordedCoastHours}).`);
    for (const st of fr.starts.slice(0, 15)) lines.push(`   start ${local(st.startMs, tz)} - ${st.reason}`);
  }
  lines.push('');
  lines.push('3. House model');
  if (hm.status === 'not_enough_data') {
    lines.push(`   Not enough data: ${hm.usableDays} usable days of ${hm.needDays} needed (${hm.usableHours} usable hours). No fitted numbers reported.`);
  } else {
    lines.push(`   Train ${hm.trainDays} days, test ${hm.testDays} held-out days.`);
    lines.push(`   Room: d_room = ${f(hm.room.a)} x heat_kWh - ${f(hm.room.b)} x (room - outdoor) + ${f(hm.room.c)}`);
    for (const [k, v] of Object.entries(hm.room.horizons)) {
      lines.push(`   ${k} ahead: model MAE ${f(v.modelMae, 2)} C vs naive ${f(v.naiveMae, 2)} C (n=${v.n})`);
    }
    lines.push(`   ${hm.room.beatsNaive ? 'Beats' : 'Does NOT beat'} the naive baseline at every horizon.`);
    if (hm.sun) {
      lines.push(`   With sun: + ${f(hm.sun.d)} x sun (fitted on ${hm.sun.trainRows} rows). Same held-out hours, sun known:`);
      for (const [k, v] of Object.entries(hm.sun.horizons)) {
        lines.push(`   ${k} ahead: with sun ${f(v.sunMae, 2)} C, without ${f(v.baseMae, 2)} C, naive ${f(v.naiveMae, 2)} C (n=${v.n})`);
      }
      lines.push(`   Sun ${hm.sun.improves ? 'lowers' : 'does NOT lower'} the error at every horizon.`);
    } else {
      lines.push('   With sun: not fitted (no sun values, or too few training hours with known cloud cover).');
    }
    if (hm.energy) {
      lines.push(`   Energy (normal hours): ${f(hm.energy.p)} + ${f(hm.energy.q)} x max(0, 20 - outdoor) kWh; MAE ${f(hm.energy.modelMae)} vs mean ${f(hm.energy.meanMae)} (n=${hm.energy.n}) - ${hm.energy.beatsMean ? 'beats' : 'does NOT beat'} the mean.`);
    }
  }
  if (args.levers) {
    lines.push('');
    lines.push('4. Where the money is (recorded hours, best cases know every price in advance)');
    lines.push(...formatLevers(args.levers));
  }
  return lines.join('\n');
}
