/**
 * Replay bench input: a snapshot of what the app stores, read from the Homey on demand. Only
 * named, non-secret keys and endpoints are read (never the whole settings object). Offline tool:
 * not part of the Homey app (see tools/replay/README.md).
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ArchiveHour } from '../../src/util/heating-archive';
import type { DailyRecord, JournalEvent } from '../../src/util/heating-journal';
import type { ControlFingerprint } from '../../src/util/control-fingerprint';

export interface Snapshot {
  fetchedAtMs: number;
  /** Settings the replay needs: the control-fingerprint allowlist plus a few non-secret extras. */
  settings: Record<string, string | number | boolean | null>;
  fingerprint: ControlFingerprint | null;
  hours: ArchiveHour[];
  days: DailyRecord[];
  events: JournalEvent[];
  /** Cloud cover per hourly run, from the thermal model's points. Absent in older snapshots. */
  weather?: WeatherHour[];
  /** Home location rounded to 0.1 degree: enough for the sun's height. */
  location?: { lat: number; lon: number } | null;
}

export interface WeatherHour {
  /** Start of the hour the run fell in. */
  startMs: number;
  /** null when the weather fetch failed for that run. */
  cloudPct: number | null;
}

interface StoredThermalPoint {
  timestamp?: string;
  weatherMissing?: boolean;
  weatherConditions?: { windSpeed?: number; humidity?: number; cloudCover?: number };
}

/**
 * Hourly cloud cover from the stored thermal points. A failed fetch is flagged since Dec 2026;
 * before that it shows as wind, humidity and cloud all 0 (humidity 0 never happens outdoors).
 */
export function weatherFromThermalPoints(points: unknown): WeatherHour[] {
  if (!Array.isArray(points)) return [];
  const byHour = new Map<number, number | null>();
  for (const p of points as StoredThermalPoint[]) {
    const t = p?.timestamp ? Date.parse(p.timestamp) : NaN;
    if (!Number.isFinite(t)) continue;
    const w = p.weatherConditions;
    const failed = p.weatherMissing === true || !w || typeof w.cloudCover !== 'number' ||
      (w.windSpeed === 0 && w.humidity === 0 && w.cloudCover === 0);
    byHour.set(Math.floor(t / 3600000) * 3600000, failed ? null : w!.cloudCover as number);
  }
  return [...byHour.entries()].sort((a, b) => a[0] - b[0]).map(([startMs, cloudPct]) => ({ startMs, cloudPct }));
}

const APP = 'com.melcloud.optimize';
/** Read besides the fingerprint's values: time zone and how the grid fee applies. */
const EXTRA_KEYS = ['time_zone_offset', 'use_dst', 'enable_consumer_markup'];

/**
 * One read through the `homey` CLI. Its output is cut at 64 KB when written into a pipe, so it is
 * sent to a temporary file instead (the path is passed as an argument, never into the command).
 */
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function homeyGet(apiPath: string): unknown {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-'));
  const file = path.join(dir, 'out.json');
  try {
    // The Homey API rate-limits: a pause before each read, and a few slower retries.
    for (let attempt = 0; ; attempt++) {
      sleep(attempt === 0 ? 1000 : 15000 * attempt);
      let failed = false;
      try {
        execFileSync('sh', ['-c', 'homey api raw --path "$1" --json > "$2"', 'sh', apiPath, file], {
          stdio: ['ignore', 'ignore', 'ignore']
        });
      } catch {
        failed = true;
      }
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const parsed = text ? JSON.parse(text) : null;
      const error = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.error === 'string' ? parsed.error : null;
      if (!failed && !error) return parsed;
      if (attempt >= 3) throw new Error(`Homey read failed for ${apiPath}: ${error ?? 'homey CLI error'}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const setting = (key: string) => homeyGet(`/api/manager/apps/app/${APP}/setting/${key}`);

/** Reads a snapshot from the Homey through the logged-in `homey` CLI. */
export function fetchSnapshot(): Snapshot {
  const fingerprint = setting('control_fingerprint') as ControlFingerprint | null;
  const settings: Snapshot['settings'] = { ...(fingerprint?.values ?? {}) };
  for (const key of EXTRA_KEYS) {
    const v = setting(key);
    settings[key] = typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean' ? v : null;
  }
  const archive = homeyGet(`/api/app/${APP}/heatingArchive?days=120`) as { success?: boolean; hours?: ArchiveHour[] };
  if (!archive?.success) throw new Error('heatingArchive endpoint failed');
  const days = setting('heating_journal_days');
  const events = setting('heating_journal_events');
  const thermal = setting('thermal_model_data');
  const lat = Number(setting('latitude'));
  const lon = Number(setting('longitude'));
  const round1 = (v: number) => Math.round(v * 10) / 10;
  return {
    fetchedAtMs: Date.now(),
    settings,
    fingerprint,
    hours: archive.hours ?? [],
    days: Array.isArray(days) ? days as DailyRecord[] : [],
    events: Array.isArray(events) ? events as JournalEvent[] : [],
    weather: weatherFromThermalPoints(typeof thermal === 'string' ? JSON.parse(thermal) : thermal),
    location: Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0) ? { lat: round1(lat), lon: round1(lon) } : null
  };
}

export function saveSnapshot(snapshot: Snapshot, dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `snapshot-${new Date(snapshot.fetchedAtMs).toISOString().slice(0, 16).replace(':', '')}.json`);
  fs.writeFileSync(file, JSON.stringify(snapshot));
  return file;
}

/** The given file, or the newest snapshot in `dir`. */
export function loadSnapshot(fileOrDir: string): { file: string; snapshot: Snapshot } {
  let file = fileOrDir;
  if (fs.existsSync(fileOrDir) && fs.statSync(fileOrDir).isDirectory()) {
    const names = fs.readdirSync(fileOrDir).filter(n => /^snapshot-.*\.json$/.test(n)).sort();
    if (names.length === 0) throw new Error(`no snapshot in ${fileOrDir}; run the fetch first`);
    file = path.join(fileOrDir, names[names.length - 1]);
  }
  return { file, snapshot: JSON.parse(fs.readFileSync(file, 'utf8')) as Snapshot };
}
