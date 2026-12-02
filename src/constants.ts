export const COP_THRESHOLDS = {
    EXCELLENT: 0.8,
    GOOD: 0.5,
    POOR: 0.2,
    VERY_POOR: 0.0, // Implicit lower bound
};

export const DEFAULT_WEIGHTS = {
    PRICE_SUMMER: 0.7,
    PRICE_WINTER: 0.4,
    PRICE_TRANSITION: 0.5,
    COP_EFFICIENCY_BONUS_HIGH: 0.3,
    COP_EFFICIENCY_BONUS_MEDIUM: 0.2,
};

export const COMFORT_CONSTANTS = {
    DEFAULT_MIN_TEMP: 18,
    DEFAULT_MAX_TEMP: 23,
    DEFAULT_MIN_TEMP_ZONE2: 18,
    DEFAULT_MAX_TEMP_ZONE2: 23,
    DEFAULT_MIN_TANK_TEMP: 40,
    DEFAULT_MAX_TANK_TEMP: 60,
    DEFAULT_TEMP_STEP: 0.5,
    DEFAULT_TEMP_STEP_ZONE2: 1.0,
    DEFAULT_TANK_TEMP_STEP: 1.0,
    /**
     * Maximum tank setpoint movement per optimization run, in °C.
     *
     * Deliberately larger than DEFAULT_TANK_TEMP_STEP (the rounding grid): the tank is a
     * buffer, not a comfort variable, and capping it at one grid step meant a full-range move
     * took ~20 hourly writes — longer than any cheap window, so the arbitrage never completed
     * while still writing a setpoint every hour.
     *
     * Not unbounded, though: large single jumps can bring a tank's resistance element in,
     * which burns direct electricity and defeats the saving. 4 °C reaches a useful target in
     * one or two runs while staying a modest step for the compressor.
     */
    DEFAULT_TANK_MAX_DELTA_PER_CHANGE: 4.0,
    /**
     * How long a forced hot water request gets to start a reheat before it counts as not started
     * (reported, record cleared), minutes (just under the hourly optimizer interval).
     */
    LOW_TANK_FORCED_WAIT_MINUTES: 50,
    /** Forced hot water started by the app is switched back to auto after this long at most, hours. */
    LOW_TANK_FORCED_MAX_HOURS: 3,
    DEFAULT_DEADBAND: 0.5,
    /**
     * Curve mode with a room sensor: how far the room must be above the zone setpoint before the
     * Ecodan's room thermostat switches heating off. Measured 2026-10-26..11-09 (hourly insights):
     * at +0.5 °C the pump never stopped (24/24 h); stops came at about +0.8 to +1.2 °C, and once
     * off it stayed off until the room fell back to about the setpoint.
     */
    DEFAULT_CURVE_GATE_OFF_OFFSET_C: 1.0,
    DEFAULT_MIN_SETPOINT_CHANGE_MINUTES: 30,
    /** Standard away band: the occupied band moved down by this much (settings page "standard"). */
    DEFAULT_AWAY_OFFSET_C: 2,
    /** Standard night band: the occupied band moved down by this much. */
    DEFAULT_NIGHT_OFFSET_C: 1,
};

export const PRICE_CONSTANTS = {
    /** Share of the coming day counted as cheap (preheat) and, mirrored, as expensive (pause). */
    DEFAULT_CHEAP_PERCENTILE: 0.25,
};

/**
 * Heat pump energy meter for Homey Energy. MELCloud only reports a total per finished day for
 * most units, so the day is followed through the compressor frequency and corrected to that
 * total once it is published.
 */
export const ENERGY_METER_CONSTANTS = {
    /** Longest gap between two compressor samples that is still integrated, minutes. */
    MAX_SAMPLE_GAP_MINUTES: 15,
    /** Finished days used to learn kWh per compressor Hz-hour. */
    CALIBRATION_DAYS: 14,
    /** A day needs this many sampled hours to calibrate (part days would bias the rate). */
    MIN_SAMPLED_HOURS_FOR_CALIBRATION: 20,
    /** Days to wait for MELCloud's day total before the estimate is taken as final. */
    MAX_DAYS_WAITING_FOR_TOTAL: 3,
};

/**
 * Compressor cycle tracker: starts, run length and run share over a rolling window, from the
 * same `HeatPumpFrequency` samples the energy meter uses.
 */
export const COMPRESSOR_CYCLE_CONSTANTS = {
    /** Window the published figures cover, hours. */
    WINDOW_HOURS: 24,
    /** Samples kept, hours: a little over the window so a full window is always available. */
    RETENTION_HOURS: 26,
    /** Hard cap on stored samples, in case the poll interval is set very short. */
    MAX_SAMPLES: 2000,
    /**
     * Longest gap between two samples still treated as continuous, minutes. Across a longer gap
     * (restart, MELCloud outage) a start or stop is unknown, so nothing is counted.
     */
    MAX_SAMPLE_GAP_MINUTES: 15,
    /** Sampled time needed before the figures are published, hours. */
    MIN_COVERAGE_HOURS: 1,
};

/**
 * Compressor start watch (src/util/heating-journal.ts `checkCompressorStarts`): once a day, when
 * yesterday's record is written, compare its compressor starts with the days before. Live
 * 2026-11-23..26 ran about 10 starts a day; 20-22 Nov and 27 Nov about 30, in milder weather.
 * Starts are counted from the 5-minute polls, so they are a lower bound.
 */
export const COMPRESSOR_WATCH_CONSTANTS = {
    DEFAULT_ENABLED: true,
    /** Never warn below this many starts in a day. */
    DEFAULT_ALERT_MIN_STARTS: 24,
    /** Warn when the day had at least this many times the usual starts. */
    DEFAULT_ALERT_RATIO: 2,
    /** "Usual" is the median of up to this many earlier days. */
    BASELINE_DAYS: 7,
    /** Earlier days needed before there is a usual; until then only the minimum applies. */
    MIN_BASELINE_DAYS: 3,
    /** Hours of the day whose starts were tracked for the day to count. */
    MIN_TRACKED_HOURS: 20,
};

/**
 * Compressor power from the house meter (Tibber Pulse, P1 reader and similar). Each time the
 * compressor starts or stops between two polls, the change in house power is one measurement
 * of the compressor's draw. Other loads switching at the same moment add noise in both
 * directions, so the figure used is the median of many steps, never a single one.
 */
export const POWER_CALIBRATION_CONSTANTS = {
    /** Longest gap between the two polls around a start or stop that still counts, minutes. */
    MAX_PAIR_GAP_MINUTES: 10,
    /** House meter readings older than this are not used, minutes. */
    MAX_READING_AGE_MINUTES: 5,
    /** With no house meter found, how often the device list is searched again, minutes. */
    RESCAN_MINUTES: 30,
    /**
     * Plausible compressor draw per Hz (W/Hz). Steps outside are another load switching at the
     * same moment (a kettle, an EV charger) and are dropped before the median.
     */
    MIN_W_PER_HZ: 2,
    MAX_W_PER_HZ: 60,
    /** Steps needed before the measured figure replaces the estimate. */
    MIN_STEPS: 12,
    /** Steps kept: the most recent ones, so the figure follows the season. */
    MAX_STEPS: 120,
    /** Steps older than this are dropped, days. */
    RETENTION_DAYS: 21,
};

/**
 * Flow boost: a Curve-mode house whose curve cannot reach the room target gets more heat by
 * switching zone 1 to Flow mode with a capped water temperature, and back to Curve once the room
 * has recovered. MELCloud cannot change the curve itself (no remote curve or offset), so Flow
 * mode is the only remote way to deliver more heat. Every value below is a default for a user
 * setting; the optimizer reads the live values through SettingsLoader.loadFlowBoostSettings.
 *
 * Measured 2026-11-22: target 22 °C, room fell 21.5 -> 18.5 °C over 26 h at 2-4 °C outdoor while
 * the curve held the water at 35-37 °C and the compressor ran only 73 % of the time.
 */
export const FLOW_BOOST_CONSTANTS = {
    /** Off unless the user turns it on: it overrides the user's chosen Curve mode. */
    DEFAULT_ENABLED: false,
    /** Room below the reference (see DEFAULT_EXIT_MARGIN_C) by at least this much is a deficit, °C. */
    DEFAULT_ENTRY_DEFICIT_C: 1.5,
    /** The deficit must last this long, with the zone heating, before the boost starts, hours. */
    DEFAULT_ENTRY_HOURS: 2,
    /** Water temperature added above the curve's measured flow on entry, and per raise, °C. */
    DEFAULT_STEP_C: 2,
    /** Highest water temperature the boost ever sets, °C. */
    DEFAULT_MAX_FLOW_C: 45,
    /**
     * The boost ends once the room is within this much of the reference, °C. The reference is
     * the zone target, capped at the middle of the comfort band (the optimizer raises the target
     * while the room is cold: 22 -> 24 °C within two hours of boosting, live 2026-11-23).
     */
    DEFAULT_EXIT_MARGIN_C: 0.5,
    /**
     * Hours without a new room high before the water is raised another step. Live 2026-11-23 the
     * first 0.5 °C sensor step came 1.5 h after the boost started, so one hour raised too early.
     */
    DEFAULT_RAISE_HOURS: 2,
    /**
     * A comfort boost at the water cap whose room has made no new high for this long has stalled:
     * it ends and returns to Curve mode, hours. Live 2026-11-26 00-06: six hours at the 45 °C cap
     * at 0 °C outdoor held the room at 20.5 °C without raising it, and kept any coast from starting.
     */
    DEFAULT_STALL_HOURS: 4,
    /** After a stall, no new comfort boost for this long (unless the room drops below the comfort minimum), hours. */
    DEFAULT_STALL_REST_HOURS: 12,
    /** Hardware range MELCloud accepts for SetHeatFlowTemperatureZone1, °C. Not a preference. */
    FLOW_SETPOINT_MIN_C: 25,
    FLOW_SETPOINT_MAX_C: 60,
};

/**
 * Shadow curve: the app's own heating curve, learned from the polls and only logged, never
 * written. It answers whether running zone 1 in Flow mode on an app curve would beat the unit's
 * curve, before anyone switches (see documentation/BRANCH_CURVE_MODE_AND_LEARNING_FIXES.md).
 * These are learning parameters, not user preferences: nothing here changes what the unit does.
 */
export const SHADOW_CURVE_CONSTANTS = {
    /** Older hours count half as much after this long, so the fit follows the season, days. */
    HALF_LIFE_DAYS: 14,
    /** Usable hours (decay-weighted) needed before the fit is reported. */
    MIN_FIT_WEIGHT_HOURS: 24,
    /** Polls an hour needs to be used (12 at the 5-minute poll). */
    MIN_POLLS_PER_HOUR: 6,
    /**
     * Below this room-outdoor difference the hour is skipped: heat loss is small and sun or
     * cooking dominate, so it says little about the curve, °C.
     */
    MIN_GRADIENT_C: 3,
    /** Hours the shadow allows to close a room deficit when it says what it would set. */
    RECOVERY_HOURS: 6,
    /** Daily comparisons kept. */
    HISTORY_DAYS: 30,
};

/**
 * The app's own heating journal (src/util/heating-journal.ts): bounds on what it keeps.
 */
export const HEATING_JOURNAL_CONSTANTS = {
    /** Daily records kept. */
    DAILY_HISTORY_DAYS: 90,
    /** Events older than this are dropped. */
    EVENT_HISTORY_DAYS: 60,
    /** At most this many events kept (a few a day). */
    MAX_EVENTS: 300,
};

/**
 * The hourly heating archive (src/util/heating-archive.ts): one row per hour, about 100 bytes.
 */
export const HEATING_ARCHIVE_CONSTANTS = {
    /** Hours older than this are dropped (90 days, about 210 KB). Matches the daily journal. */
    HISTORY_DAYS: 90,
};

/**
 * Scorecard v1 (src/util/scorecard.ts). These are measurement definitions, not control values:
 * changing one means bumping SCORECARD_VERSION.
 */
export const SCORECARD_CONSTANTS = {
    /** Fixed base for weather degree-hours, °C. Not the comfort band, which the user moves. */
    WEATHER_BASE_C: 20,
    /** Days after a change day that are also left out while the house settles. */
    SETTLE_DAYS: 1,
    /** Archive hours with an outdoor reading a day needs to use hourly figures. */
    MIN_HOURLY_HOURS: 20,
    /** Tracked hours a day needs for its compressor starts to count. */
    MIN_TRACKED_START_HOURS: 20,
    /** The Monday timeline note is on unless the user turns it off. */
    DEFAULT_WEEKLY_NOTE_ENABLED: true,
};

/**
 * Price shifting in Curve mode (src/services/price-shift.ts): coast in expensive hours, preheat
 * (as a flow boost) in cheap hours before a peak. Defaults only; every value is a user setting.
 */
export const PRICE_SHIFT_CONSTANTS = {
    /** Off unless the user turns them on. */
    DEFAULT_COAST_ENABLED: false,
    DEFAULT_PREHEAT_ENABLED: false,
    /** Hours ranked either side of now, and how far ahead a peak counts. */
    DEFAULT_HORIZON_HOURS: 12,
    /**
     * Largest setpoint move of one coast write. The target has to cross the room in one write:
     * from the top of a 19-23 °C band to 1 °C below a 21 °C room is 3 °C.
     */
    DEFAULT_COAST_STEP_C: 3,
    /** The coast ends once the room has fallen this far since it started, °C. */
    DEFAULT_COAST_DROP_C: 0.5,
    /** Preheat aims this far above the middle of the comfort band. Tibber's envelope is +1 K up. */
    DEFAULT_PREHEAT_LIFT_C: 1,
    /** Delivered peak-to-now ratio before preheating pays: about 1.17-1.3 for +1 K (2026-08-01 research). */
    DEFAULT_PREHEAT_MIN_RATIO: 1.25,
    /**
     * Preheat only starts this close to the first expensive hour, and never runs longer. Live
     * 2026-11-24/25: a 3 h preheat right before the evening peak paid; an 8 h one through the
     * night held the room level on a colder night and saved nothing in the morning peak.
     */
    DEFAULT_PREHEAT_MAX_HOURS: 4,
    /**
     * Hours the room needs to recover after a coast before another coast can start, so a coast
     * waits for a dearer window starting within (coast length + this). Live 2026-11-25: the room
     * was back to its pre-coast reading about 1.7 h after the coast ended.
     */
    DEFAULT_COAST_RECOVERY_HOURS: 2,
    /** Least saving per kWh against the recovery hours for a coast to start (owner's yes 2026-11-28). */
    DEFAULT_COAST_MIN_GAIN: 0.5,
    /**
     * How long a coast lasts until the room has fallen the coast drop, hours, before the journal
     * has any coast that ended that way. Live 2026-11-25: 3.3 h for 0.5 °C at about 1.5 °C outdoor.
     * A learning default, not a preference: replaced by the median of recent coasts.
     */
    DEFAULT_COAST_HOURS: 3,
    /** Recent drop-ended coasts the learned coast length is the median of. */
    COAST_HOURS_SAMPLES: 10,
};

export const OPTIMIZATION_CONSTANTS = {
    /**
     * An optimizer run still in flight after this long no longer holds back the next one
     * (api.ts single-flight): a run that never settles must not block every later run, minutes.
     */
    HOURLY_RUN_MAX_MINUTES: 15,
    MIN_SAVINGS_FOR_LEARNING: 0.05, // NOK/EUR etc
    MAX_RECONNECT_ATTEMPTS: 3,
    RECONNECT_DELAY_MS: 5000,
};
