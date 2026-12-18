# MELCloud Optimizer - Settings Reference

> Complete reference for all configuration parameters in the MELCloud Heat Pump Optimizer.

**Last Updated:** December 4, 2025

> [!IMPORTANT]
> All settings listed below are **user-configurable** via the Homey settings page. The "Default" column shows initial values only - users can change these to match their preferences. Code must always read current values from `SettingsLoader`, never assume defaults.

---

## Automatic fine-tuning (14.0.80)

These settings live under **Advanced** on the settings page (the three Smart heating switches are near the top; their tuning is under Advanced) and default to
**Automatic**: `deadband_c`, `curve_gate_off_offset_c`, `min_setpoint_change_minutes`, `temp_step_max`,
`preheat_cheap_percentile`, `tank_temp_step`, `temp_step_zone2`, `log_level`.

- Automatic means the key is **unset**; the app then uses the default from `src/constants.ts`
  (`COMFORT_CONSTANTS`, `PRICE_CONSTANTS`, `LogLevel.INFO`), read via `SettingsLoader` /
  service-manager. The page gets the same values from `GET /getSettingDefaults`; never copy
  defaults into the page.
- The page stores a value only when the user changes it, and clears it on "Use automatic".
  A stored value equal to the default is treated as Automatic (migration for users whose page
  previously saved every field).
- Readers must treat `undefined`, `null` and `""` as unset (`Number(null)` is 0).

## Automatic from Homey (14.0.81)

Empty means automatic for these; the app works them out itself and `GET /getSettingDefaults`
returns what it detected (`detected`) so the page can show it.

| Setting | Empty means | Code |
|---------|-------------|------|
| `latitude` / `longitude` | Location set in Homey (`homey:manager:geolocation`) | `getHomeLocation` (`src/util/home-location.ts`) |
| `time_zone_name` | Homey clock zone (`homey.clock.getTimezone()`); the manual offset only if neither exists | `getTimeZoneName` (`src/util/time-zone-helper.ts`) |
| `currency` | Home country's currency (time zone, then coordinates), else EUR | `CurrencyDetector.getCurrencyWithFallback` (`src/util/currency-detector.ts`) |
| `entsoe_area_eic` | Zone of the home: country, then nearest reference town for SE/NO/DK/IT; error (no prices) if unknown | `automaticZone` (`src/entsoe.ts`), `zoneAreaForLocation` (`src/util/entsoe-zone-locator.ts`) |
| `price_data_source` | Tibber when a Tibber token is set, else ENTSO-E; a stored value (older pages) wins, and the page clears it when the token changes | `getPriceSource` (`src/services/settings-loader.ts`) |
| `tibber_home_id` | Tibber's first home; the page preselects the home nearest the Homey (`suggestedHomeId`) for the user to confirm | `getTibberHomes` (`api.ts`) |
| `enable_zone2`, `min_temp_zone2`, `max_temp_zone2` | On (skipped on units without Zone 2); limits = Home comfort range | `getZone2Settings` (`src/services/settings-loader.ts`) |
| `occupancy_source` | Stored once at app start: `manual` if `occupied` was already stored (Flows/switch users), else `presence` | `migrateOccupancySource`, `syncOccupancyFromPresence` (`src/services/presence-service.ts`) |
| `enable_consumer_markup` | **On** for ENTSO-E (only an explicit `false` turns it off) | `consumerMarkupInPrices` (`src/services/settings-loader.ts`) |
| `consumer_markup_config` | Built-in table, in EUR, converted at the price FX rate | `DEFAULT_CONSUMER_MARKUP` (`src/services/consumer-markup-defaults.ts`) |

- Read currency, time zone and location only through these helpers; never `settings.get('currency')` directly.
- A stored copy of the built-in markup table (saved by pages before 14.0.81) counts as built-in,
  whatever `markup_currency_unit` says.
- With the markup on, a user `grid_fee_per_kwh` replaces the table's grid fee inside the price
  (added after VAT), so `gridFeeOnTopOfPrices` returns 0 and nothing adds it again.

### Home/away from presence

With `occupancy_source = 'presence'` the device poll (every 5 min) reads Homey users via
`homey-api` (`homey:manager:api`). Home = any enabled user with `present === true`. Only
*changes* in presence are written to `occupied`, so the `set_occupied` Flow card, the device
switch and the page override until the next arrival or departure. `manual` never reads presence.
Tank: MELCloud reports only the unit's maximum (`Device.MaxTankTemperature`), no minimum; the page
caps `max_tank_temp` at it.

### Comfort temperature (page only)

The page shows comfort temperature T and variation V; they write `comfort_lower_occupied = T − V`
and `comfort_upper_occupied = T + V`. Away and night follow the occupied range at
`COMFORT_CONSTANTS.DEFAULT_AWAY_OFFSET_C` / `DEFAULT_NIGHT_OFFSET_C` (2 / 1 °C lower) unless the
user enters their own values. The raw range keys are still what is stored and what the app reads.

## Temperature Zone Settings

### Zone 1 (Primary Heating)

| Setting Key | Default | Range | Description |
|-------------|---------|-------|-------------|
| `comfort_lower_occupied` | 20.0°C | 15-25°C | Minimum temperature when home is occupied |
| `comfort_upper_occupied` | 21.0°C | 15-25°C | Maximum temperature when home is occupied |
| `comfort_lower_away` | 19.0°C | 15-25°C | Minimum temperature when away |
| `comfort_upper_away` | 20.5°C | 15-25°C | Maximum temperature when away |

### Zone 2 (Secondary Heating)

| Setting Key | Default | Range | Description |
|-------------|---------|-------|-------------|
| `zone2_enabled` | false | boolean | Enable Zone 2 optimization |
| `min_temp_zone2` | 17.0°C | 15-25°C | Minimum Zone 2 setpoint |
| `max_temp_zone2` | 22.0°C | 15-25°C | Maximum Zone 2 setpoint |
| `temp_step_zone2` | 0.5°C | 0.5-1.0°C | Step size for Zone 2 adjustments |

### Hot Water Tank

| Setting Key | Default | Range | Description |
|-------------|---------|-------|-------------|
| `tank_min` | 40°C | 35-60°C | Minimum tank temperature |
| `tank_max` | 55°C | 40-70°C | Maximum tank temperature |
| `tank_step` | 1.0°C | 0.5-2.0°C | Step size for tank adjustments |

---

## Safety & Constraint Settings

| Setting Key | Default | Range | Description |
|-------------|---------|-------|-------------|
| `min_setpoint_change_minutes` | 30 | 1-180 min | Minimum time between setpoint changes (anti-cycling) |
| `deadband_c` | 0.5 | 0.1-2.0°C | Minimum temperature change threshold |
| `curve_gate_off_offset_c` | 1.0 | 0.5-2.0°C | Curve mode: room above target at which the unit stops heating. Coasting targets go this far below the room, and writes are only held as no-ops when the room is this far above both targets. In Curve mode the zone target also stops this far below the comfort maximum, so the unit stops at the maximum (`gateTargetCeilingC`, 2026-12-18) |
| `temp_step_max` | 0.5 | 0.5-1.0°C | Maximum temperature step per cycle |

### Flow boost (Curve mode)

Temporary Flow mode when the curve cannot reach the room target (`src/services/flow-boost.ts`).
Read fresh on every optimizer run. State is kept in `flow_boost_state` (not user-facing).

| Setting Key | Default | Range | Description |
|-------------|---------|-------|-------------|
| `flow_boost_enabled` | false | bool | Allow the app to switch zone 1 from Curve to Flow mode for more heat |
| `flow_boost_entry_deficit_c` | 1.5 | 0.5-5°C | Room below the reference by this much counts as a deficit. Reference = zone target, capped at the middle of the comfort band. A room below the comfort minimum counts as a deficit whatever its size (2026-11-28) |
| `flow_boost_entry_hours` | 2 | 1-12 h | The deficit must last this long, with the zone heating, before the boost starts |
| `flow_boost_step_c` | 2 | 1-5°C | Water temperature added above the curve's measured flow on start, and per raise |
| `flow_boost_max_flow_c` | 45 | 30-55°C | Highest water temperature the boost sets |
| `flow_boost_exit_margin_c` | 0.5 | 0-2°C | Back to Curve once the room is within this much of the reference |
| `flow_boost_raise_hours` | 2 | 1-6 h | Hours without a new room high before the water goes up another step |
| `flow_boost_stall_hours` | 4 | 1-24 h | A comfort boost at `flow_boost_max_flow_c` with no new room high for this long has stalled and returns to Curve mode (never while the room is below the comfort minimum) |
| `flow_boost_stall_rest_hours` | 12 | 0-48 h | After a stall, no new comfort boost for this long unless the room falls below the comfort minimum |

Raises need `flow_boost_raise_hours` without a new room high and at least `min_setpoint_change_minutes` since the last write.
Entering and raising wait out EXPENSIVE / VERY_EXPENSIVE hours unless the room is below the comfort
minimum. If the zone leaves Flow mode outside the app, the boost is released without a write.
A stalled boost (live 2026-11-26: six hours at the 45 °C cap, room flat at 20.5 °C at 0 °C outdoor)
means the house cannot be lifted at this weather: Flow mode then only costs a little more than the
curve and keeps any coast from starting, so it ends and rests.

### Price shifting (Curve mode)

Coast in expensive hours and preheat before price peaks (`src/services/price-shift.ts`). Both off
by default, read fresh on every run. The hours are ranked by the app itself over
`preheat_horizon_hours` either side of now (the Tibber/ENTSO-E price tiers called a 4.0-4.5 SEK
evening peak "moderate"), compared with the grid fee that is not already in the prices. Coast
state is kept in `price_coast_state` (not user-facing).

| Setting Key | Default | Range | Description |
|-------------|---------|-------|-------------|
| `price_shift_coast_enabled` | false | bool | Pause heating in expensive hours when the room is at least `price_shift_coast_drop_c` above the comfort minimum |
| `price_shift_coast_step_c` | 3 | 1-6°C | Largest move of the one write that starts a coast and the one that ends it (replaces `temp_step_max` for those two writes only) |
| `price_shift_coast_drop_c` | 0.5 | 0.5-2°C | The coast ends once the room has fallen this much since it started |
| `price_shift_coast_recovery_hours` | 2 | 0-8 h | Peak aiming: a coast does not start when a coast window starting within (learned coast length + this) has a mean price at least 0.05/kWh higher |
| `price_shift_coast_min_gain` | 0.5 | 0-5 /kWh | A coast starts only when its window price minus the mean price of the recovery hours right after it (when the pump buys the heat back) is at least this. Unpriced recovery hours block the coast. 0 turns it off. Added 2026-11-28 after a 3.12 night coast saved 0.7 SEK and left the room below the minimum for hours |
| `price_shift_preheat_enabled` | false | bool | Run a flow boost in cheap hours before a peak (works with `flow_boost_enabled` on or off) |
| `price_shift_preheat_lift_c` | 1 | 0.5-2°C | Preheat aims this far above the middle of the comfort band, never above its top |
| `price_shift_preheat_min_ratio` | 1.25 | 1-2 | Delivered price ratio, peak to now, needed before preheating |
| `price_shift_preheat_max_hours` | 4 | 1-8 | Preheat starts only this many hours before the first expensive hour at most, and runs at most this long |
| `preheat_horizon_hours` | 12 | 4-24 h | Hours either side of now that are ranked; how far ahead a peak counts |
| `preheat_cheap_percentile` | 0.25 | 0.05-0.5 | Share of the ranked hours counted cheap; the same share at the top counts expensive |

Coast: starts only where the room minus `price_shift_coast_drop_c` is still at or above the
comfort minimum (room guard, owner's choice 2026-11-26). Target = room - `curve_gate_off_offset_c`,
rounded down to the setpoint grid; it may sit up to the stop margin below the comfort minimum,
because in Curve mode the target is an on/off gate, not a temperature the room is taken to. Only
if one write can get there. Ends (target back to the value it replaced, within the band) when
the hours stop being expensive, the room has dropped `price_shift_coast_drop_c`, the mode changes,
or a boost starts. If the zone is still heating a run later, the coast is abandoned and not
retried until the expensive stretch ends.

Peak aiming: a coast lasts about as long as recent coasts that ended on the room drop (median of
the last 10 in the journal, 3 h until there is one). It spends the room's stored heat, and the room
then needs `price_shift_coast_recovery_hours` before another coast can start, so a coast does not
start when a fully priced window of that length, starting within (coast length + recovery), has a
mean price at least the retiming threshold (0.05/kWh) higher. Live 2026-11-26: without this the
coast would start at 09:00 (4.9) and use up the room before the 16-19 peak (5.4-5.6).

Checked hourly (the owner's rule: at most one setpoint change an hour); at the measured cooling
rate the room falls about 0.15 °C past the drop before the next check, under the 0.5 °C sensor step.
A run that stops early (stale prices, MELCloud unreachable) ends a coast whose target is below the
comfort minimum. If the app or MELCloud is down mid-coast, the unit's own thermostat at the coast
target is the limit: up to the stop margin below the minimum.

Preheat: a flow boost of kind `preheat` (same cap and step as the flow boost), entered at once
from a room at or below the band middle when a peak lies ahead whose delivered ratio to now
clears `price_shift_preheat_min_ratio`, and this hour is among the cheapest
`preheat_cheap_percentile` of the hours left before that peak (only hours still to come are
ranked, so a midday dip before an evening peak counts even after a cheaper night). It keeps going
while the ratio still clears and the hour is not expensive, and ends when the room is within
`flow_boost_exit_margin_c` of its target or heating ahead no longer pays (it carries on as a
comfort boost if the room is still a comfort deficit). It starts only within
`price_shift_preheat_max_hours` of the first expensive hour and never runs longer than that.

Coast after preheat: a preheat still running when the expensive hours begin is treated as over
for the coast decision, so the coast starts that same hour (not when a comfort deficit will carry
the boost on as a comfort boost).

The app keeps its own heating journal (`src/util/heating-journal.ts`, not user-facing), so price
shifting can be judged later without anything running outside the app:

- `heating_journal_days`: one record per finished local day (newest 90), written once by the
  first hourly run of the next day from the run-price ledger: energy and cost, paid vs average
  price, energy/cost/hours split by app mode (`none`, `coast`, `preheat`, `boost`, `unknown`),
  room mean/min, outdoor mean, hours below the comfort minimum, and the measured-savings figures.
- `heating_journal_events`: coast and boost starts/ends (60 days, at most 300) with room, price,
  duration and the energy measured over the window. A coast window that drew full power did not
  stop the unit.
- Each ledger hour carries `mode`, set by the hourly run.

Timeline notices only for problems: a coast abandoned because the unit kept heating, and a boost
write MELCloud did not confirm (once per failure streak, `flow_boost_write_failing`).

The shadow curve (`shadow_curve`, not user-facing) learns an app-side heating curve from the polls
and only logs what it would set; it has no settings and never writes to the unit. It uses
`flow_boost_max_flow_c` as its cap.

### Compressor start watch

Each poll with a compressor frequency reading adds to that hour's `starts` in the run-price ledger
(off to on between two polls at most 15 minutes apart, so a lower bound). The daily journal record
carries `compressorStarts`, `startsByMode` and `startsTrackedHours`. When the first run of a day
writes yesterday's record, the app compares its starts with the median of up to 7 earlier tracked
days and, if both limits are reached, writes a `compressor_starts_high` journal event and a Homey
notification. The message says whether most starts fell in coast/preheat/boost hours (the app's
price shifting) or in normal hours (weather or the curve), and gives the outdoor means.

| Key | Default | Range | Meaning |
|-----|---------|-------|---------|
| `compressor_watch_enabled` | true | on/off | The daily check and its notification |
| `compressor_alert_min_starts` | 24 | 5-200 | Never warn below this many starts in a day |
| `compressor_alert_ratio` | 2 | 1.2-5 | Warn at this many times the usual (needs 3 earlier tracked days; until then only the minimum applies) |

A day needs at least 20 tracked hours, so the day of an update is not judged.

### Hourly archive, change markers and scorecard

Groundwork for reviewing changes on data rather than anecdotes. All of it lives in the app.

- `heating_archive` (`src/util/heating-archive.ts`, not user-facing): one row per finished hour
  for 90 days (about 250 KB), about 115 bytes each, stored as `{ v, cols, rows }` (rows read by column name).
  Columns: price (and whether it was filled after a failed run), comfort min/max, app mode, polls,
  running polls, compressor starts, room, outdoor, kWh and its hot-water part, zone-heating and
  hot-water polls, flow / running flow / return water, the curve's water target
  (`TargetHCTemperatureZone1`), zone target, zone mode, Flow-mode water target, tank and tank
  target. Written once a day from the 48 h run-price ledger; a missed day is caught up the next.
- `control_fingerprint` (not user-facing): a hash of an explicit allowlist of control settings
  (`src/util/control-fingerprint.ts`), the app version and a stamp of the running code (dev
  installs keep the version). A change writes a `config_change`
  journal event listing what changed; each daily record carries `configHash` and `appVersion`.
- `manual_change` journal events: changes the app cannot see (the curve shift on the
  controller), posted to `POST /changeNote` with `{ "text": "...", "atMs": <optional, past 60 days> }`.
- Scorecard v1 (`src/util/scorecard.ts`), read with `GET /scorecard?from=YYYY-MM-DD&to=YYYY-MM-DD`
  (default: the last 7 full days). Definitions are fixed in that file and versioned. Change days
  and the day after are left out, and periods between changes are reported as separate segments.
  `GET /heatingArchive?from&to` returns the archive rows as objects.

| Key | Default | Range | Meaning |
|-----|---------|-------|---------|
| `scorecard_weekly_note_enabled` | true | on/off | A Homey notification with last week's scorecard, posted when Sunday's daily record is written (Monday's first run) |

---

## COP (Coefficient of Performance) Settings

| Setting Key | Default | Range | Description |
|-------------|---------|-------|-------------|
| `cop_weight` | 0.3 | 0-1 | How much COP influences optimization decisions |
| `auto_seasonal_mode` | true | boolean | Auto-detect summer/winter based on date |
| `summer_mode` | false | boolean | Manual summer mode override |

---

## Price Settings

| Setting Key | Default | Range | Description |
|-------------|---------|-------|-------------|
| `preheat_cheap_percentile` | 0.25 | 0.05-0.5 | Threshold for "cheap" electricity (25th percentile) |
| `grid_fee_per_kwh` | 0 | 0+ | Fixed grid fee added to spot price (local currency/kWh) |
| `currency_code` | NOK | string | Display currency (NOK, SEK, EUR, etc.) |

### Price Provider Selection

| Setting Key | Values | Description |
|-------------|--------|-------------|
| `price_provider` | `tibber`, `entsoe` | Which API to fetch prices from |
| `tibber_api_key` | string | Tibber API token (required for Tibber) |
| `entsoe_area_eic` | string | ENTSO-E bidding zone EIC code |
| `entsoe_security_token` | string | ENTSO-E API token (optional, has default) |

### Consumer Markup (ENTSO-E Only)

| Setting Key | Default | Description |
|-------------|---------|-------------|
| `enable_consumer_markup` | false | Add retailer markup to spot prices |
| `consumer_markup_config` | JSON | Markup configuration (tiered pricing) |
| `markup_currency_unit` | LOCAL | Markup currency (LOCAL or EUR) |

---

## Timezone Settings

| Setting Key | Default | Range | Description |
|-------------|---------|-------|-------------|
| `time_zone_offset` | 1 | -12 to 14 | UTC offset in hours |
| `use_dst` | false | boolean | Adjust for daylight saving time |
| `time_zone_name` | "" | IANA name | e.g., "Europe/Stockholm" |

---

## Occupancy State

| Setting Key | Default | Description |
|-------------|---------|-------------|
| `occupied` | true | Current home/away state |

---

## Thermal Model Storage Keys

These are internal storage keys managed by the thermal learning system:

| Key | Description |
|-----|-------------|
| `thermal_model_characteristics` | Learned thermal properties (heatingRate, coolingRate, thermalMass, confidence) |
| `thermal_model_data` | Raw thermal data points (capped at 356 points) |
| `thermal_model_aggregated_data` | Aggregated thermal data (capped at 307 points) |

---

## COP Tracking Storage Keys

| Key | Description |
|-----|-------------|
| `cop_guards_v1` | COP normalization state (min/max observed, history) |
| `cop_snapshots_daily` | Daily COP snapshots |
| `cop_snapshots_weekly` | Weekly COP aggregates |

---

## Adaptive Learning Storage Keys

| Key | Description |
|-----|-------------|
| `adaptive_business_parameters` | Learned price sensitivity, COP thresholds, learning cycles |

---

## Savings & Metrics Storage Keys

| Key | Description |
|-----|-------------|
| `savings_history` | Daily savings records (30-day rolling) |
| `display_savings_history` | Formatted savings for UI display |
| `orchestrator_metrics` | Optimization run statistics |

---

## State Tracking Keys

| Key | Description |
|-----|-------------|
| `last_setpoint_change_ms` | Zone 1 last change timestamp |
| `last_issued_setpoint_c` | Zone 1 last issued setpoint |
| `last_zone2_setpoint_change_ms` | Zone 2 last change timestamp |
| `last_zone2_issued_setpoint_c` | Zone 2 last issued setpoint |
| `last_tank_setpoint_change_ms` | Tank last change timestamp |
| `last_tank_issued_setpoint_c` | Tank last issued setpoint |

---

## Hot Water Learning Storage Keys

| Key | Description |
|-----|-------------|
| `hot_water_usage_data` | Raw hot water usage data points |
| `hot_water_aggregated_data` | Aggregated usage patterns |
| `hot_water_usage_patterns` | Learned peak hours and demand curves |

---

## Debug & Development

| Setting Key | Description |
|-------------|-------------|
| `verbose_logging` | Enable detailed logging |
| `DEBUG_OPT_EXPORT` | Export optimization data as JSON snapshot |

---

## See Also

- [USER_GUIDE.md](./USER_GUIDE.md) - End-user documentation
- [ARCHITECTURE.md](../ARCHITECTURE.md) - System architecture
- [SERVICES_REFERENCE.md](./SERVICES_REFERENCE.md) - Service documentation
