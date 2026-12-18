/**
 * Replay bench CLI (offline, on this Mac; nothing is scheduled and nothing is written to the Homey).
 *
 *   npm run replay:fetch                      read a snapshot from the Homey into replay-data/
 *   npm run replay                            report on the newest snapshot
 *   npm run replay -- --tomorrow-hour 13      when tomorrow's prices are assumed known (local hour)
 *   npm run replay -- --from 2026-12-03T00:00 score from this local time instead of the last change
 *   npm run replay -- --set price_shift_coast_min_gain=0.3   what-if with changed settings
 */

import * as path from 'path';
import { fetchSnapshot, loadSnapshot, saveSnapshot } from './snapshot';
import { configFromSettings, replayFree, replayRecordedHours } from './decision-replay';
import { runHarness } from './house-model';
import { formatReport } from './report';
import { sunProxy } from './sun';
import { leverReport } from './levers';

const DATA_DIR = path.resolve(__dirname, '../../../replay-data');

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function args(name: string): string[] {
  const out: string[] = [];
  process.argv.forEach((a, i) => { if (a === `--${name}` && process.argv[i + 1]) out.push(process.argv[i + 1]); });
  return out;
}

function parseValue(v: string): string | number | boolean {
  if (v === 'true') return true;
  if (v === 'false') return false;
  const n = Number(v);
  return Number.isFinite(n) && v.trim() !== '' ? n : v;
}

function main(): void {
  const command = process.argv[2] ?? 'run';
  if (command === 'fetch') {
    const file = saveSnapshot(fetchSnapshot(), DATA_DIR);
    console.log(`Saved ${file}`);
    return;
  }
  const { file, snapshot } = loadSnapshot(arg('snapshot') ?? DATA_DIR);
  const tomorrowHour = Number(arg('tomorrow-hour') ?? 14);
  const cfg = configFromSettings(snapshot.settings, tomorrowHour);
  const tz = cfg.calendar.tzOffsetHours;

  // Score only since the last change: the snapshot holds the current settings only.
  const lastManual = snapshot.events.filter(e => e.type === 'manual_change').reduce((m, e) => Math.max(m, e.atMs), -Infinity);
  const fromArg = arg('from');
  const fromMs = fromArg
    ? Date.parse(`${fromArg}:00Z`) - tz * 3600000
    : Math.max(snapshot.fingerprint?.sinceMs ?? -Infinity, lastManual);

  const replay = replayRecordedHours(snapshot.hours, snapshot.events, cfg, fromMs);
  const overrides = args('set');
  let free = null;
  if (overrides.length > 0) {
    const values = { ...snapshot.settings };
    for (const o of overrides) {
      const [k, v] = o.split('=');
      if (k && v !== undefined) values[k] = parseValue(v);
    }
    free = { label: overrides.join(', '), result: replayFree(snapshot.hours, snapshot.events, configFromSettings(values, tomorrowHour), fromMs) };
  }
  // Sun per archived hour: 0 at night, null when the sun was up and the cloud cover is unknown.
  let sun: Map<number, number | null> | undefined;
  if (snapshot.location && snapshot.weather) {
    const cloud = new Map(snapshot.weather.map(w => [w.startMs, w.cloudPct]));
    const { lat, lon } = snapshot.location;
    sun = new Map(snapshot.hours.map(h => [h.startMs, sunProxy(h.startMs, lat, lon, cloud.get(h.startMs) ?? null)]));
  }
  const harness = runHarness(snapshot.hours, cfg.calendar, undefined, sun);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const levers = leverReport(snapshot.hours, {
    tzOffsetHours: tz,
    tankMinC: num(snapshot.settings.min_tank_temp),
    coastDropC: cfg.shift.coastDropC
  });
  console.log(formatReport({ file, snapshot, tz, replay, free, harness, levers }));
}

main();
