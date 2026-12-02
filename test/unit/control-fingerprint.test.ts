import {
  checkControlFingerprint,
  codeStamp,
  computeControlFingerprint,
  CONTROL_SETTING_KEYS,
  readControlFingerprint
} from '../../src/util/control-fingerprint';

function store(init: Record<string, any> = {}) {
  const data: Record<string, any> = { ...init };
  return { data, get: (k: string) => data[k], set: (k: string, v: any) => { data[k] = v; } };
}

const BASE = { comfort_lower_occupied: 20.5, comfort_upper_occupied: 22, price_shift_coast_enabled: true, flow_boost_max_flow_c: 45 };

describe('control fingerprint', () => {
  it('starts on the first check, then stays unchanged', () => {
    const s = store(BASE);
    const first = checkControlFingerprint(s, '14.0.89', 1000);
    expect(first.changed).toBe(true);
    expect(first.changes).toEqual([]);
    const second = checkControlFingerprint(s, '14.0.89', 2000);
    expect(second.changed).toBe(false);
    expect(second.fingerprint.sinceMs).toBe(1000);
  });

  it('lists the settings and the app version that changed', () => {
    const s = store(BASE);
    checkControlFingerprint(s, '14.0.89', 1000);
    s.data.comfort_lower_occupied = 21;
    s.data.price_shift_preheat_enabled = false;
    const check = checkControlFingerprint(s, '14.0.90', 2000);
    expect(check.changed).toBe(true);
    expect(check.changes).toEqual([
      'app 14.0.89 -> 14.0.90',
      'comfort_lower_occupied 20.5 -> 21',
      'price_shift_preheat_enabled null -> false'
    ]);
    expect(readControlFingerprint(s)?.sinceMs).toBe(2000);
  });

  it('ignores settings outside the allowlist, credentials included', () => {
    const s = store(BASE);
    const a = computeControlFingerprint(s, '1', 0).hash;
    s.data.melcloud_pass = 'secret';
    s.data.occupied = false;
    s.data.flow_boost_state = { active: true };
    const fp = computeControlFingerprint(s, '1', 0);
    expect(fp.hash).toBe(a);
    expect(JSON.stringify(fp)).not.toContain('secret');
    expect(CONTROL_SETTING_KEYS.some(k => /pass|token|user/.test(k))).toBe(false);
  });

  it('treats non-scalar values as null', () => {
    const fp = computeControlFingerprint(store({ grid_fee_per_kwh: NaN, comfort_lower_occupied: { x: 1 } }), null, 0);
    expect(fp.values.grid_fee_per_kwh).toBeNull();
    expect(fp.values.comfort_lower_occupied).toBeNull();
  });
});

describe('build stamp', () => {
  it('marks a dev install with the same version but other code as a change', () => {
    const s = store(BASE);
    checkControlFingerprint(s, '14.0.89', 1000, codeStamp(['code v1']));
    expect(checkControlFingerprint(s, '14.0.89', 2000, codeStamp(['code v1'])).changed).toBe(false);
    const check = checkControlFingerprint(s, '14.0.89', 3000, codeStamp(['code v2']));
    expect(check.changed).toBe(true);
    expect(check.changes).toHaveLength(1);
    expect(check.changes[0]).toMatch(/^build [0-9a-f]{8} -> [0-9a-f]{8}$/);
  });
});
