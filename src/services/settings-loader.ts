import { HomeyLogger } from '../util/logger';
import { COMFORT_CONSTANTS, COMPRESSOR_WATCH_CONSTANTS, PRICE_CONSTANTS, FLOW_BOOST_CONSTANTS, PRICE_SHIFT_CONSTANTS, SCORECARD_CONSTANTS } from '../constants';
import type { FlowBoostSettings } from './flow-boost';
import type { PriceShiftSettings } from './price-shift';
import { HomeyApp } from '../types';
import { validateNumber } from '../util/validation';
import { NightSetbackSettings } from '../util/night-setback';
import { getTimeZoneName } from '../util/time-zone-helper';
import { CurrencyDetector } from '../util/currency-detector';

type SettingsReader = { get(key: string): any };

/**
 * Where hourly prices come from. A stored choice wins (older pages saved one); otherwise a
 * Tibber token means Tibber and no token means ENTSO-E, so users just add or remove the token.
 */
export function getPriceSource(settings: SettingsReader): 'tibber' | 'entsoe' {
    const stored = String(settings.get('price_data_source') || '').toLowerCase();
    if (stored === 'tibber' || stored === 'entsoe') return stored;
    const token = settings.get('tibber_token') || settings.get('tibberToken');
    return typeof token === 'string' && token.trim() ? 'tibber' : 'entsoe';
}

/**
 * Zone 2 control. On unless the user turned it off; the optimizer skips it on units without a
 * Zone 2. Without own limits Zone 2 uses the Home (occupied) comfort range of Zone 1.
 */
export function getZone2Settings(settings: SettingsReader): { enabled: boolean; min: number; max: number } {
    const num = (key: string): number | null => {
        const value = settings.get(key);
        if (value === null || value === undefined || value === '') return null;
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
    };
    const min = num('min_temp_zone2') ?? num('comfort_lower_occupied') ?? COMFORT_CONSTANTS.DEFAULT_MIN_TEMP_ZONE2;
    const max = num('max_temp_zone2') ?? num('comfort_upper_occupied') ?? COMFORT_CONSTANTS.DEFAULT_MAX_TEMP_ZONE2;
    return { enabled: settings.get('enable_zone2') !== false, min, max };
}

/**
 * True when the hourly prices already include the ENTSO-E consumer markup (grid fee, energy tax,
 * VAT). The markup is on unless the user turned it off; Tibber prices are consumer prices anyway.
 */
export function consumerMarkupInPrices(settings: SettingsReader): boolean {
    return getPriceSource(settings) === 'entsoe' && settings.get('enable_consumer_markup') !== false;
}

/**
 * The user's per-kWh grid fee that is not already part of the prices. Zero when the ENTSO-E
 * consumer markup is applied, since that markup carries its own grid fee; adding the setting
 * as well would count it twice.
 */
export function gridFeeOnTopOfPrices(settings: SettingsReader): number {
    if (consumerMarkupInPrices(settings)) return 0;
    const gridFee = settings.get('grid_fee_per_kwh');
    return typeof gridFee === 'number' && Number.isFinite(gridFee) ? gridFee : 0;
}

/**
 * The daily compressor start watch (heating-journal `checkCompressorStarts`). An out-of-range
 * number falls back to its default, as in SettingsLoader.getNumber.
 */
export function loadCompressorWatchSettings(settings: SettingsReader): { enabled: boolean; minStarts: number; ratio: number } {
    const d = COMPRESSOR_WATCH_CONSTANTS;
    const num = (key: string, fallback: number, min: number, max: number): number => {
        const v = settings.get(key);
        return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : fallback;
    };
    const enabled = settings.get('compressor_watch_enabled');
    return {
        enabled: typeof enabled === 'boolean' ? enabled : d.DEFAULT_ENABLED,
        minStarts: num('compressor_alert_min_starts', d.DEFAULT_ALERT_MIN_STARTS, 5, 200),
        ratio: num('compressor_alert_ratio', d.DEFAULT_ALERT_RATIO, 1.2, 5),
    };
}

/** The weekly scorecard note on the timeline (src/util/scorecard.ts). */
export function loadScorecardSettings(settings: SettingsReader): { weeklyNoteEnabled: boolean } {
    const enabled = settings.get('scorecard_weekly_note_enabled');
    return { weeklyNoteEnabled: typeof enabled === 'boolean' ? enabled : SCORECARD_CONSTANTS.DEFAULT_WEEKLY_NOTE_ENABLED };
}

/**
 * COP (Coefficient of Performance) settings
 */
export interface COPSettings {
    weight: number;
    autoSeasonalMode: boolean;
    summerMode: boolean;
}

/**
 * Safety constraint settings
 */
export interface ConstraintSettings {
    minSetpointChangeMinutes: number;
    deadband: number;
    tempStepMax: number;
    /** Curve mode: room above setpoint (°C) at which the unit's room thermostat stops heating. */
    curveGateOffset: number;
}

/**
 * Price threshold settings
 */
export interface PriceSettings {
    cheapPercentile: number;
}

/**
 * Timezone settings
 */
export interface TimezoneSettings {
    offset: number;
    useDST: boolean;
    name?: string;
}

/**
 * Occupancy state
 */
export interface OccupancySettings {
    occupied: boolean;
}

/**
 * All optimizer settings grouped together
 */
export interface OptimizerSettings {
    cop: COPSettings;
    constraints: ConstraintSettings;
    price: PriceSettings;
    timezone: TimezoneSettings;
    occupancy: OccupancySettings;
}

/**
 * SettingsLoader Service
 * 
 * Provides type-safe access to Homey settings with validation and defaults.
 * Centralizes all settings loading logic.
 */
export class SettingsLoader {
    constructor(
        private readonly homey: HomeyApp,
        private readonly logger: HomeyLogger
    ) { }

    /**
     * Load all optimizer settings at once
     */
    loadAllSettings(): OptimizerSettings {
        return {
            cop: this.loadCOPSettings(),
            constraints: this.loadConstraintSettings(),
            price: this.loadPriceSettings(),
            timezone: this.loadTimezoneSettings(),
            occupancy: this.loadOccupancySettings()
        };
    }

    /**
     * Load COP-related settings
     */
    loadCOPSettings(): COPSettings {
        const weight = this.getNumber('cop_weight', 0.3, { min: 0, max: 1 });
        const autoSeasonalMode = this.getBoolean('auto_seasonal_mode', true);
        const summerMode = this.getBoolean('summer_mode', false);

        this.logger.log(`COP settings loaded - Weight: ${weight}, Auto Seasonal: ${autoSeasonalMode}, Summer Mode: ${summerMode}`);

        return { weight, autoSeasonalMode, summerMode };
    }

    /**
     * Load safety constraint settings
     */
    loadConstraintSettings(): ConstraintSettings {
        const minSetpointChangeMinutes = this.getNumber('min_setpoint_change_minutes', COMFORT_CONSTANTS.DEFAULT_MIN_SETPOINT_CHANGE_MINUTES, { min: 1, max: 180 });
        let deadband = this.getNumber('deadband_c', COMFORT_CONSTANTS.DEFAULT_DEADBAND, { min: 0.1, max: 2 });
        const tempStepMax = this.getNumber('temp_step_max', COMFORT_CONSTANTS.DEFAULT_TEMP_STEP, { min: 0.5, max: 1.0 });

        // Cross-field guard: the setpoint ramp limiter caps every change at tempStepMax before
        // the deadband is tested, so a deadband larger than the step can never be satisfied and
        // the setpoint freezes permanently. deadband_c allows up to 2.0 while temp_step_max caps
        // at 1.0, so this is a UI-reachable configuration.
        if (deadband > tempStepMax) {
            this.logger.log(`Deadband ${deadband}°C exceeds max step ${tempStepMax}°C — clamping to ${tempStepMax}°C to avoid setpoint freeze`);
            deadband = tempStepMax;
        }

        const curveGateOffset = this.getNumber('curve_gate_off_offset_c', COMFORT_CONSTANTS.DEFAULT_CURVE_GATE_OFF_OFFSET_C, { min: 0.5, max: 2 });

        this.logger.log(`Constraint settings loaded - Min change: ${minSetpointChangeMinutes}m, Deadband: ${deadband}°C, Step: ${tempStepMax}°C, Curve stop margin: ${curveGateOffset}°C`);

        return { minSetpointChangeMinutes, deadband, tempStepMax, curveGateOffset };
    }

    /**
     * Load price threshold settings
     */
    loadPriceSettings(): PriceSettings {
        const cheapPercentile = this.getNumber('preheat_cheap_percentile', PRICE_CONSTANTS.DEFAULT_CHEAP_PERCENTILE, { min: 0.05, max: 0.5 });

        this.logger.log(`Price settings loaded - Cheap percentile: ${(cheapPercentile * 100).toFixed(1)}%`);

        return { cheapPercentile };
    }

    /**
     * Load timezone settings
     */
    loadTimezoneSettings(): TimezoneSettings {
        const offset = this.getNumber('time_zone_offset', 1, { min: -12, max: 14 });
        const useDST = this.getBoolean('use_dst', false);
        const name = getTimeZoneName(this.homey as any) || '';

        this.logger.log(`Timezone settings loaded - Offset: UTC${offset >= 0 ? '+' : ''}${offset}, DST: ${useDST}${name ? `, Name: ${name}` : ''}`);

        return {
            offset,
            useDST,
            name: name.length > 0 ? name : undefined
        };
    }

    /**
     * Load occupancy state
     */
    loadOccupancySettings(): OccupancySettings {
        const occupied = this.getBoolean('occupied', true);

        this.logger.log(`Occupancy loaded - ${occupied ? 'Home (Occupied)' : 'Away'}`);

        return { occupied };
    }

    /**
     * Load night setback settings
     */
    loadNightSetbackSettings(): NightSetbackSettings {
        const enabled = this.getBoolean('night_setback_enabled', false);
        const startHour = this.getNumber('night_start_hour', 22, { min: 0, max: 23 });
        const endHour = this.getNumber('night_end_hour', 6, { min: 0, max: 23 });
        const minTemp = this.getNumber('comfort_lower_night', 17.0, { min: 14, max: 22 });
        const maxTemp = this.getNumber('comfort_upper_night', 19.0, { min: 15, max: 23 });
        if (minTemp >= maxTemp) {
            this.logger.log('Night setback band invalid (min >= max), using defaults');
            return { enabled, startHour, endHour, minTemp: 17.0, maxTemp: 19.0 };
        }
        return { enabled, startHour, endHour, minTemp, maxTemp };
    }

    /**
     * Flow boost settings (Curve mode: temporary Flow mode when the curve cannot reach the target).
     * Read fresh on every optimizer run, so a change on the settings page applies at the next run.
     */
    loadFlowBoostSettings(): FlowBoostSettings {
        const d = FLOW_BOOST_CONSTANTS;
        return {
            enabled: this.getBoolean('flow_boost_enabled', d.DEFAULT_ENABLED) === true,
            entryDeficitC: this.getNumber('flow_boost_entry_deficit_c', d.DEFAULT_ENTRY_DEFICIT_C, { min: 0.5, max: 5 }),
            entryHours: this.getNumber('flow_boost_entry_hours', d.DEFAULT_ENTRY_HOURS, { min: 1, max: 12 }),
            stepC: this.getNumber('flow_boost_step_c', d.DEFAULT_STEP_C, { min: 1, max: 5 }),
            maxFlowC: this.getNumber('flow_boost_max_flow_c', d.DEFAULT_MAX_FLOW_C, { min: 30, max: 55 }),
            exitMarginC: this.getNumber('flow_boost_exit_margin_c', d.DEFAULT_EXIT_MARGIN_C, { min: 0, max: 2 }),
            raiseHours: this.getNumber('flow_boost_raise_hours', d.DEFAULT_RAISE_HOURS, { min: 1, max: 6 }),
            stallHours: this.getNumber('flow_boost_stall_hours', d.DEFAULT_STALL_HOURS, { min: 1, max: 24 }),
            stallRestHours: this.getNumber('flow_boost_stall_rest_hours', d.DEFAULT_STALL_REST_HOURS, { min: 0, max: 48 }),
        };
    }

    /**
     * Price shifting (Curve mode): coast in expensive hours, preheat before peaks. The cheap share
     * is the existing `preheat_cheap_percentile`. Read fresh on every optimizer run.
     */
    loadPriceShiftSettings(): PriceShiftSettings {
        const d = PRICE_SHIFT_CONSTANTS;
        return {
            coastEnabled: this.getBoolean('price_shift_coast_enabled', d.DEFAULT_COAST_ENABLED) === true,
            preheatEnabled: this.getBoolean('price_shift_preheat_enabled', d.DEFAULT_PREHEAT_ENABLED) === true,
            cheapShare: this.getNumber('preheat_cheap_percentile', PRICE_CONSTANTS.DEFAULT_CHEAP_PERCENTILE, { min: 0.05, max: 0.5 }),
            horizonHours: this.getNumber('preheat_horizon_hours', d.DEFAULT_HORIZON_HOURS, { min: 4, max: 24 }),
            coastStepC: this.getNumber('price_shift_coast_step_c', d.DEFAULT_COAST_STEP_C, { min: 1, max: 6 }),
            coastRecoveryHours: this.getNumber('price_shift_coast_recovery_hours', d.DEFAULT_COAST_RECOVERY_HOURS, { min: 0, max: 8 }),
            coastMinGain: this.getNumber('price_shift_coast_min_gain', d.DEFAULT_COAST_MIN_GAIN, { min: 0, max: 5 }),
            coastDropC: this.getNumber('price_shift_coast_drop_c', d.DEFAULT_COAST_DROP_C, { min: 0.5, max: 2 }),
            preheatLiftC: this.getNumber('price_shift_preheat_lift_c', d.DEFAULT_PREHEAT_LIFT_C, { min: 0.5, max: 2 }),
            preheatMinRatio: this.getNumber('price_shift_preheat_min_ratio', d.DEFAULT_PREHEAT_MIN_RATIO, { min: 1, max: 2 }),
            preheatMaxHours: this.getNumber('price_shift_preheat_max_hours', d.DEFAULT_PREHEAT_MAX_HOURS, { min: 1, max: 8 }),
        };
    }

    /**
     * Get a setting with type safety and default value
     * @param key Setting key
     * @param defaultValue Default value if setting is missing or invalid
     */
    private get<T>(key: string, defaultValue: T): T {
        const value = this.homey.settings.get(key);

        // Return default if value is null or undefined
        if (value === null || value === undefined) {
            return defaultValue;
        }

        // Type validation based on default value type
        const defaultType = typeof defaultValue;
        const valueType = typeof value;

        if (defaultType !== valueType) {
            this.logger.log(`Setting '${key}' has unexpected type: expected ${defaultType}, got ${valueType}. Using default.`);
            return defaultValue;
        }

        return value as T;
    }

    /**
     * Get number setting with range validation
     * @param key Setting key
     * @param defaultValue Default value
     * @param options Optional min/max validation
     */
    getNumber(
        key: string,
        defaultValue: number,
        options?: { min?: number; max?: number }
    ): number {
        const value = this.get(key, defaultValue);

        if (!Number.isFinite(value)) {
            return defaultValue;
        }

        if (options) {
            if (options.min !== undefined && value < options.min) {
                this.logger.log(`Setting '${key}' value ${value} below minimum ${options.min}. Using default.`);
                return defaultValue;
            }
            if (options.max !== undefined && value > options.max) {
                this.logger.log(`Setting '${key}' value ${value} above maximum ${options.max}. Using default.`);
                return defaultValue;
            }
        }

        return value;
    }

    /**
     * Get boolean setting
     * @param key Setting key
     * @param defaultValue Default value
     */
    getBoolean(key: string, defaultValue: boolean): boolean {
        return this.get(key, defaultValue);
    }

    /**
     * Get string setting
     * @param key Setting key
     * @param defaultValue Default value
     */
    getString(key: string, defaultValue: string): string {
        const value = this.get(key, defaultValue);
        return typeof value === 'string' ? value : defaultValue;
    }

    /**
     * Get currency code setting
     */
    getCurrency(): string {
        return CurrencyDetector.getCurrencyWithFallback(this.homey as any);
    }

    /**
     * Grid fee per kWh to add to the prices (zero when the consumer markup already includes it)
     */
    getGridFee(): number {
        return gridFeeOnTopOfPrices(this.homey.settings);
    }

    /**
     * Save a setting
     * @param key Setting key
     * @param value Value to save
     */
    saveSetting<T>(key: string, value: T): void {
        try {
            this.homey.settings.set(key, value);
        } catch (error) {
            this.logger.error(`Failed to save setting '${key}':`, error);
            throw error;
        }
    }

    /**
     * Save COP settings
     */
    saveCOPSettings(settings: COPSettings): void {
        this.saveSetting('cop_weight', settings.weight);
        this.saveSetting('auto_seasonal_mode', settings.autoSeasonalMode);
        this.saveSetting('summer_mode', settings.summerMode);
        this.logger.log('COP settings saved');
    }

    /**
     * Save price settings
     */
    savePriceSettings(settings: PriceSettings): void {
        this.saveSetting('preheat_cheap_percentile', settings.cheapPercentile);
        this.logger.log('Price settings saved');
    }

    /**
     * Save occupancy state
     */
    saveOccupancy(occupied: boolean): void {
        this.saveSetting('occupied', occupied);
        this.logger.log(`Occupancy saved - ${occupied ? 'Home (Occupied)' : 'Away'}`);
    }
}
