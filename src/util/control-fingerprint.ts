/**
 * Change markers for the heating journal. A short fingerprint of the settings that steer heating,
 * plus the app version, so a later review can split its days at every change instead of mixing
 * two configurations (the 25-26 Nov 2026 review had to drop two days by hand: five builds and two
 * band changes).
 *
 * Only the explicit allowlist below is read: never credentials, state or learned values.
 */

const FINGERPRINT_KEY = 'control_fingerprint';

/** Settings that change how the app heats. Presence (`occupied`) is excluded: it is not a setting change. */
export const CONTROL_SETTING_KEYS: ReadonlyArray<string> = [
  'comfort_lower_occupied', 'comfort_upper_occupied',
  'comfort_lower_away', 'comfort_upper_away',
  'comfort_lower_night', 'comfort_upper_night',
  'night_setback_enabled', 'night_start_hour', 'night_end_hour',
  'deadband_c', 'temp_step_max', 'min_setpoint_change_minutes', 'curve_gate_off_offset_c',
  'enable_tank_control', 'min_tank_temp', 'max_tank_temp', 'tank_temp_step',
  'cop_weight', 'preheat_enable', 'preheat_cheap_percentile', 'preheat_horizon_hours',
  'price_data_source', 'grid_fee_per_kwh', 'occupancy_source',
  'flow_boost_enabled', 'flow_boost_entry_deficit_c', 'flow_boost_entry_hours', 'flow_boost_exit_margin_c',
  'flow_boost_max_flow_c', 'flow_boost_raise_hours', 'flow_boost_step_c',
  'flow_boost_stall_hours', 'flow_boost_stall_rest_hours',
  'price_shift_coast_enabled', 'price_shift_coast_drop_c', 'price_shift_coast_step_c',
  'price_shift_coast_min_gain', 'price_shift_coast_recovery_hours',
  'price_shift_preheat_enabled', 'price_shift_preheat_lift_c', 'price_shift_preheat_max_hours',
  'price_shift_preheat_min_ratio'
];

export interface ControlFingerprint {
  hash: string;
  appVersion: string | null;
  /**
   * A hash of the running code. Dev installs keep the manifest version, so without this the
   * builds of 25-28 Nov 2026 would not have shown up as changes. Null when it cannot be read.
   */
  build?: string | null;
  values: Record<string, string | number | boolean | null>;
  /** When this fingerprint was first seen. */
  sinceMs: number;
}

export interface FingerprintCheck {
  fingerprint: ControlFingerprint;
  /** True when it differs from the stored one, or none was stored. */
  changed: boolean;
  /** Human-readable list of what changed, e.g. "comfort_lower_occupied 20 -> 20.5". */
  changes: string[];
}

interface SettingsLike {
  get(key: string): any;
  set(key: string, value: any): void;
}

function scalar(v: unknown): string | number | boolean | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  return null;
}

/** 32-bit FNV-1a, hex. Enough to tell configurations apart; not a security hash. */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** A short stamp of some code: the FNV-1a hash of the given file contents together. */
export function codeStamp(contents: string[]): string {
  return fnv1a(contents.join('\u0000'));
}

export function computeControlFingerprint(
  settings: SettingsLike,
  appVersion: string | null,
  nowMs: number,
  build: string | null = null
): ControlFingerprint {
  const values: ControlFingerprint['values'] = {};
  for (const key of CONTROL_SETTING_KEYS) values[key] = scalar(settings.get(key));
  const hash = fnv1a(JSON.stringify([appVersion, build, CONTROL_SETTING_KEYS.map(k => values[k])]));
  return { hash, appVersion, build, values, sinceMs: nowMs };
}

export function readControlFingerprint(settings: SettingsLike): ControlFingerprint | null {
  const raw = settings.get(FINGERPRINT_KEY);
  return raw && typeof raw === 'object' && typeof raw.hash === 'string' ? raw as ControlFingerprint : null;
}

/**
 * Compares the current settings and app version with the stored fingerprint, and stores the new
 * one when it changed. The caller journals the change.
 */
export function checkControlFingerprint(
  settings: SettingsLike,
  appVersion: string | null,
  nowMs: number,
  build: string | null = null
): FingerprintCheck {
  const previous = readControlFingerprint(settings);
  const current = computeControlFingerprint(settings, appVersion, nowMs, build);
  if (previous && previous.hash === current.hash) {
    return { fingerprint: previous, changed: false, changes: [] };
  }
  const changes: string[] = [];
  if (previous) {
    if (previous.appVersion !== current.appVersion) changes.push(`app ${previous.appVersion ?? '?'} -> ${current.appVersion ?? '?'}`);
    if ((previous.build ?? null) !== current.build) changes.push(`build ${previous.build ?? '?'} -> ${current.build ?? '?'}`);
    for (const key of CONTROL_SETTING_KEYS) {
      const before = previous.values?.[key] ?? null;
      const after = current.values[key];
      if (before !== after) changes.push(`${key} ${String(before)} -> ${String(after)}`);
    }
  }
  settings.set(FINGERPRINT_KEY, current);
  return { fingerprint: current, changed: true, changes };
}
