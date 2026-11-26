import Homey from 'homey';
import { BaseApiService } from '../../src/services/base-api-service';
import { MelCloudApi } from '../../src/services/melcloud-api';
import { HotWaterService } from '../../src/services/hot-water/hot-water-service';
import { ErrorHandler } from '../../src/util/error-handler';
import { HomeyLogger, LogLevel } from '../../src/util/logger';
import { MelCloudDevice } from '../../src/types';
import { getZoneOperationalState } from '../../src/util/zone-mode';
import { isRunningOperationMode, recordRunSample } from '../../src/util/run-price-ledger';
import { coastReachedEnd, parseCoastState, PRICE_COAST_STATE_KEY } from '../../src/services/price-shift';
import { SettingsLoader } from '../../src/services/settings-loader';
import { PresenceService, syncOccupancyFromPresence } from '../../src/services/presence-service';
import {
  applyMeasuredDay,
  dayBefore,
  daysAwaitingTotal,
  EnergyMeterState,
  estimatedPowerW,
  expireOpenDays,
  initEnergyMeter,
  kWhPerHzHour,
  meterReading,
  recordCompressorSample
} from '../../src/util/energy-meter';
import {
  initCompressorCycles,
  recordCycleSample,
  summarizeCycles
} from '../../src/util/compressor-cycles';
import {
  initPowerCalibration,
  overheadSharePct,
  recordPowerSample,
  summarizePowerCalibration
} from '../../src/util/power-calibration';
import { HouseMeterService } from '../../src/services/house-meter-service';
import { COMPRESSOR_CYCLE_CONSTANTS, ENERGY_METER_CONSTANTS, PRICE_SHIFT_CONSTANTS } from '../../src/constants';
import { getTimeZoneName } from '../../src/util/time-zone-helper';
import moment from 'moment-timezone';
import { COMFORT_CONSTANTS } from '../../src/constants';
// Circuit breaker protection is handled by the API service layer (base-api-service.ts)

/**
 * Energy data interface for ATW devices
 */
interface EnergyData {
  TotalHeatingConsumed?: number;
  TotalHeatingProduced?: number;
  TotalHotWaterConsumed?: number;
  TotalHotWaterProduced?: number;
  TotalCoolingConsumed?: number;
  TotalCoolingProduced?: number;
  CoP?: number[];
  AverageHeatingCOP?: number;
  AverageHotWaterCOP?: number;
  [key: string]: any;
}

module.exports = class BoilerDevice extends Homey.Device {
  private presenceService?: PresenceService;
  /** Flow temperature from the last unit reading (sampleCompressor), for the shadow curve. */
  private lastFlowC: number | null = null;
  /** Start time of the coast the poll last ended early, so one coast triggers one run. */
  private coastGuardRunFor: number | null = null;
  private houseMeterService?: HouseMeterService;
  /** Compressor W/Hz measured with the house meter, once enough starts and stops were seen. */
  private measuredWPerHz: number | null = null;
  private averageDailyKWh: number | null = null;
  private melCloudApi?: MelCloudApi;
  private logger!: HomeyLogger;
  private updateInterval?: NodeJS.Timeout;
  private deviceId!: string;
  private buildingId!: number;
  private energyReportInterval?: NodeJS.Timeout;
  private hasZone2: boolean = false;
  private zone2Checked: boolean = false;
  private energyBasedZone2Check: boolean = false;
  private hotWaterService?: HotWaterService;
  private lastEnergyFetchTime: number = 0; // Throttle energy API calls
  
  // Power command debouncing properties (Task 1.1)
  private powerCommandDebounce?: NodeJS.Timeout;
  private lastPowerCommand?: { value: boolean; timestamp: number };
  private readonly POWER_COMMAND_DELAY = 3000; // 3 seconds minimum

  // Task 2.1: Configurable polling intervals with smart adaptive polling
  private pollingConfig = {
    dataInterval: 300000,     // 5 minutes (optimized from 120000 / 2 minutes)
    energyInterval: 900000,   // 15 minutes (optimized from 300000 / 5 minutes)
    fastPollDuration: 600000, // 10 minutes of fast polling after commands
    fastPollInterval: 300000  // 5 minutes during fast poll mode (changed from 60000 / 1 minute)
  };
  
  private fastPollUntil?: number;
  private currentDataInterval: number = this.pollingConfig.dataInterval;
  private currentEnergyInterval: number = this.pollingConfig.energyInterval;

  // Task 2.2: Circuit breaker metrics (actual circuit breaker lives in the API service)
  private lastSuccessfulUpdate?: Date;
  private circuitBreakerMetrics = {
    dataCallFailures: 0,
    energyCallFailures: 0,
    lastFailureTime: null as Date | null,
    degradedModeActive: false
  };
  private pollingSettingsListenerAttached = false;
  private readonly onPollingSettingChange = (key: string) => {
    if (!key.startsWith('polling_')) {
      return;
    }

    this.logger.log(`Polling setting changed: ${key}, reinitializing...`);
    this.initializePollingConfiguration(true);
  };

  /**
   * onInit is called when the device is initialized.
   */
  async onInit() {
    this.logger = new HomeyLogger(this.homey, {
      level: LogLevel.INFO,
      logToTimeline: false,
      prefix: `BoilerDevice[${this.getName()}]`,
      includeTimestamps: true,
      includeSourceModule: true
    });

    this.logger.log('BoilerDevice has been initialized');

    // Set up global homeySettings for the API if not already set
    if (!(global as any).homeySettings) {
      (global as any).homeySettings = this.homey.settings;
    }

    // Set up global logger if not already set
    if (!(global as any).logger) {
      (global as any).logger = this.logger;
    }

    // Get device configuration from store or settings
    const storeDeviceId = this.getStoreValue('melcloud_device_id');
    const storeBuildingId = this.getStoreValue('melcloud_building_id');
    const settingsDeviceId = this.getSetting('device_id');
    const settingsBuildingId = this.getSetting('building_id');

    this.deviceId = storeDeviceId || settingsDeviceId;
    this.buildingId = storeBuildingId || settingsBuildingId;

    if (!this.deviceId || !this.buildingId) {
      this.logger.error('Device ID or Building ID not found in store or settings');
      this.setUnavailable('Device configuration missing');
      return;
    }

    this.logger.log(`Initialized for MELCloud device ${this.deviceId} in building ${this.buildingId}`);

    // Initialize MELCloud API
    try {
      this.melCloudApi = new MelCloudApi(this.logger);
      this.logger.log('MELCloud API initialized for device');
    } catch (error) {
      this.logger.error('Failed to initialize MELCloud API:', error);
      this.setUnavailable('Failed to initialize MELCloud API');
      return;
    }

    // Task 2.1: Initialize configurable polling intervals
    this.initializePollingConfiguration();

    // Task 2.2: Initialize circuit breakers for API protection
    // Circuit breaker protection is handled by the API service layer (base-api-service.ts)

    // Ensure all required capabilities are available
    await this.ensureCapabilities();

    // Set up initial capability listeners (Zone 1 and common capabilities)
    this.setupInitialCapabilityListeners();
    
    // Set up settings listener for occupied state
    this.setupSettingsListener();

    // Start data fetching (Zone 2 check and setup will happen here)
    await this.startDataFetching();
  }

  /**
   * Ensure all required capabilities are available on the device
   */
  private async ensureCapabilities() {
    const requiredCapabilities = [
      'onoff',
      'hot_water_mode',
      'measure_temperature',
      'measure_temperature.outdoor',
      'measure_temperature.tank',
      'target_temperature',
      'target_temperature.tank',
      'thermostat_mode',
      'operational_state',
      'operational_state.hot_water',
      'operational_state.zone1',
      'measure_power',
      'meter_power',
      'heating_cop',
      'hotwater_cop',
      'compressor_starts',
      'compressor_avg_run',
      'compressor_run_share',
      'measure_temperature.flow',
      'measure_temperature.return',
      'flow_return_delta',
      'power_overhead_share',
      'alarm_generic.offline',
      'holiday_mode',
      'legionella_now',
      'occupied'
    ];

    // Zone 2 capabilities - added conditionally
    const zone2Capabilities = [
      'measure_temperature.zone2',
      'target_temperature.zone2',
      'thermostat_mode.zone2',
      'operational_state.zone2'
    ];

    this.logger.log('Checking required capabilities...');

    // Energy rows from before 14.0.39. Devices added back then still carry them, frozen at old
    // values next to the current ones, so remove them.
    const legacyCapabilities = [
      'meter_power.heating',
      'meter_power.produced_heating',
      'meter_power.hotwater',
      'meter_power.produced_hotwater'
    ];
    for (const capability of legacyCapabilities) {
      if (this.hasCapability(capability)) {
        try {
          await this.removeCapability(capability);
          this.logger.log(`Removed legacy capability: ${capability}`);
        } catch (error) {
          this.logger.error(`Failed to remove legacy capability ${capability}:`, error);
        }
      }
    }
    
    for (const capability of requiredCapabilities) {
      if (!this.hasCapability(capability)) {
        try {
          await this.addCapability(capability);
          this.logger.log(`Added missing capability: ${capability}`);
          
          // Set initial values for custom capabilities
          if (capability === 'heating_cop') {
            await this.setCapabilityValue(capability, 0);
          } else if (capability === 'hotwater_cop') {
            await this.setCapabilityValue(capability, 0);
          } else if (capability === 'occupied') {
            // Initialize occupied capability with settings value
            const occupiedSetting = this.homey.settings.get('occupied');
            const initialValue = occupiedSetting !== null && occupiedSetting !== undefined ? !!occupiedSetting : true;
            await this.setCapabilityValue(capability, initialValue);
            this.logger.log(`Initialized occupied capability with value: ${initialValue}`);
          }
        } catch (error) {
          this.logger.error(`Failed to add capability ${capability}:`, error);
        }
      } else {
        this.logger.debug(`Capability ${capability} already exists`);
      }
    }

    // Only add Zone 2 capabilities if not previously detected as unsupported
    const zone2Known = this.getStoreValue('zone2_supported');
    if (zone2Known !== false) {
      for (const capability of zone2Capabilities) {
        if (!this.hasCapability(capability)) {
          try {
            await this.addCapability(capability);
            this.logger.log(`Added Zone 2 capability: ${capability}`);
          } catch (error) {
            this.logger.error(`Failed to add Zone 2 capability ${capability}:`, error);
          }
        }
      }
    } else {
      this.logger.log('Zone 2 previously detected as unsupported, skipping capability setup');
    }
    
    this.logger.log('Capability check completed');
  }

  /**
   * Remove Zone 2 capabilities if not supported by the device
   */
  private async removeZone2Capabilities() {
    const zone2Capabilities = [
      'measure_temperature.zone2',
      'target_temperature.zone2', 
      'thermostat_mode.zone2',
      'operational_state.zone2'
    ];

    this.logger.log('Removing Zone 2 capabilities as device does not support Zone 2');
    
    for (const capability of zone2Capabilities) {
      if (this.hasCapability(capability)) {
        try {
          await this.removeCapability(capability);
          this.logger.log(`Removed Zone 2 capability: ${capability}`);
        } catch (error) {
          this.logger.error(`Failed to remove Zone 2 capability ${capability}:`, error);
        }
      }
    }
  }

  /**
   * Add Zone 2 capabilities if supported by the device
   */
  private async ensureZone2Capabilities() {
    const zone2Capabilities = [
      'measure_temperature.zone2',
      'target_temperature.zone2', 
      'thermostat_mode.zone2',
      'operational_state.zone2'
    ];

    this.logger.log('Adding Zone 2 capabilities as device supports Zone 2');
    
    for (const capability of zone2Capabilities) {
      if (!this.hasCapability(capability)) {
        try {
          await this.addCapability(capability);
          this.logger.log(`Added Zone 2 capability: ${capability}`);
        } catch (error) {
          this.logger.error(`Failed to add Zone 2 capability ${capability}:`, error);
        }
      }
    }
  }

  /**
   * Check if device supports Zone 2 based on device data
   */
  private checkZone2Support(deviceState: any): boolean {
    // Check if Zone 2 temperature data is valid (above -30°C)
    // Invalid readings like -39°C indicate Zone 2 sensor is not connected
    const hasValidZone2Temperature = deviceState.RoomTemperatureZone2 !== undefined && 
                                   deviceState.RoomTemperatureZone2 !== null &&
                                   deviceState.RoomTemperatureZone2 > -30;
    
    // Check if Zone 2 has a custom name (indicates user configuration)
    const hasZone2Name = deviceState.Zone2Name !== undefined && 
                        deviceState.Zone2Name !== null && 
                        deviceState.Zone2Name.trim() !== '';

    // Check if Zone 2 is idle (if both zones are idle, might indicate single zone)
    const zone1Idle = deviceState.IdleZone1 === true;
    const zone2Idle = deviceState.IdleZone2 === true;
    const bothZonesIdle = zone1Idle && zone2Idle;

    // Zone 2 is considered available if:
    // 1. Temperature reading is valid (above -30°C), OR
    // 2. Zone 2 has a custom name
    // Additional consideration: If both zones are idle and temp is invalid, likely single zone
    const hasZone2 = (hasValidZone2Temperature || hasZone2Name) && 
                     !(bothZonesIdle && !hasValidZone2Temperature && !hasZone2Name);
    
    this.logger.log(`Zone 2 support check:`);
    this.logger.log(`  - Temperature: ${deviceState.RoomTemperatureZone2}°C (valid: ${hasValidZone2Temperature})`);
    this.logger.log(`  - Zone name: "${deviceState.Zone2Name}" (has name: ${hasZone2Name})`);
    this.logger.log(`  - Zone 1 idle: ${zone1Idle}, Zone 2 idle: ${zone2Idle}`);
    this.logger.log(`  - Final result: ${hasZone2}`);
    
    return hasZone2;
  }

  /**
   * Set up initial capability listeners for device control (Zone 1 and common capabilities)
   */
  private setupInitialCapabilityListeners() {
    // Listen for target temperature changes (Zone 1)
    this.registerCapabilityListener('target_temperature', async (value: number) => {
      this.logger.log(`Target temperature (Zone 1) changed to ${value}°C`);
      
      try {
        // Ensure global settings are available
        if (!(global as any).homeySettings) {
          (global as any).homeySettings = this.homey.settings;
        }

        if (this.melCloudApi) {
          // Use ATW zone temperature method to match device type
          const success = await this.melCloudApi.setZoneTemperature(
            this.deviceId,
            this.buildingId,
            value,
            1
          );

          if (success) {
            this.logger.log(`Successfully set target temperature (Zone 1) to ${value}°C`);
            
            // Task 2.1: Enable fast polling after temperature change for better responsiveness
            this.enableFastPolling('temperature command (Zone 1)');
            
            return value;
          } else {
            this.logger.error('Failed to set target temperature (Zone 1)');
            throw new Error('Failed to set target temperature (Zone 1)');
          }
        } else {
          throw new Error('MELCloud API not available');
        }
      } catch (error) {
        this.logger.error('Error setting target temperature (Zone 1):', error);
        throw error;
      }
    });

    // Listen for tank target temperature changes (if available)
    if (this.hasCapability('target_temperature.tank')) {
      this.registerCapabilityListener('target_temperature.tank', async (value: number) => {
        this.logger.log(`Target tank temperature changed to ${value}°C`);
        
        try {
          // Clamp to configured constraints for tank temperature (align with optimizer)
          const minTank = (this.homey.settings.get('min_tank_temp') as number) ?? 40;
          const maxTank = (this.homey.settings.get('max_tank_temp') as number) ?? 60;
          const storedStep = Number(this.homey.settings.get('tank_temp_step'));
          const step = Number.isFinite(storedStep) && storedStep > 0 ? storedStep : COMFORT_CONSTANTS.DEFAULT_TANK_TEMP_STEP;
          const roundToStep = (v: number, s: number) => Math.round(v / s) * s;
          let target = roundToStep(value, step);
          if (target < minTank) target = minTank;
          if (target > maxTank) target = maxTank;
          if (target !== value) {
            this.logger.log(`Adjusted tank target to ${target}°C (constraints min=${minTank}, max=${maxTank}, step=${step})`);
          }

          if (this.melCloudApi) {
            const success = await this.melCloudApi.setTankTemperature(
              this.deviceId,
              this.buildingId,
              target
            );

            if (success) {
              this.logger.log(`Successfully set target tank temperature to ${target}°C`);
              
              // Task 2.1: Enable fast polling after temperature change for better responsiveness
              this.enableFastPolling('tank temperature command');
              
              return target;
            } else {
              this.logger.error('Failed to set target tank temperature');
              throw new Error('Failed to set target tank temperature');
            }
          } else {
            throw new Error('MELCloud API not available');
          }
        } catch (error) {
          this.logger.error('Error setting target tank temperature:', error);
          throw error;
        }
      });
    }

    // Listen for hot water mode changes
    this.registerCapabilityListener('hot_water_mode', async (value: string) => {
      this.logger.log(`Hot water mode changed to ${value}`);
      
      try {
        if (this.melCloudApi) {
          const forced = value === 'forced';
          this.logger.log(`Setting hot water mode to: ${value} (forced: ${forced})`);
          
          const success = await this.melCloudApi.setHotWaterMode(this.deviceId, this.buildingId, forced);
          
          if (success) {
            this.logger.log(`Successfully set hot water mode to ${value}`);
            return value;
          } else {
            this.logger.error(`Failed to set hot water mode to ${value}`);
            throw new Error(`Failed to set hot water mode to ${value}`);
          }
        } else {
          throw new Error('MELCloud API not available');
        }
      } catch (error) {
        this.logger.error('Error setting hot water mode:', error);
        throw error;
      }
    });

    // Listen for holiday mode changes
    this.registerCapabilityListener('holiday_mode', async (value: boolean) => {
      this.logger.log(`Holiday mode changed to ${value}`);
      try {
        if (!this.melCloudApi) throw new Error('MELCloud API not available');
        const success = await this.melCloudApi.setHolidayMode(this.deviceId, this.buildingId, value);
        if (success) return value; else throw new Error('Failed to set holiday mode');
      } catch (error) {
        this.logger.error('Error setting holiday mode:', error);
        throw error;
      }
    });


    // Note: legionella_now is read-only - it reflects whether the heat pump
    // is currently running a legionella prevention cycle (OperationMode === 6)
    // The MELCloud API does not support programmatically triggering this cycle.

    // Home/Away (occupied) state capability
    this.registerCapabilityListener('occupied', async (value: boolean) => {
      this.logger.log(`Home/Away state changed to ${value ? 'Home (Occupied)' : 'Away'}`);
      try {
        // Update the Homey settings
        this.homey.settings.set('occupied', value);
        this.logger.log(`Settings updated: occupied = ${value}`);
        return value;
      } catch (error) {
        this.logger.error('Error setting occupied state:', error);
        throw error;
      }
    });

    // Listen for on/off changes (with debouncing - Task 1.1)
    this.registerCapabilityListener('onoff', async (value: boolean) => {
      this.logger.log(`Device power changed to ${value ? 'on' : 'off'}`);
      
      // Check if we need to debounce this command
      const now = Date.now();
      if (this.lastPowerCommand) {
        const timeSinceLastCommand = now - this.lastPowerCommand.timestamp;
        
        if (timeSinceLastCommand < this.POWER_COMMAND_DELAY) {
          const remainingDelay = this.POWER_COMMAND_DELAY - timeSinceLastCommand;
          this.logger.log(`Power command debounced. Waiting ${remainingDelay}ms before executing.`);
          
          // Clear any existing debounce timer
          if (this.powerCommandDebounce) {
            clearTimeout(this.powerCommandDebounce);
          }
          
          // Set up a new debounced command
          return new Promise<boolean>((resolve, reject) => {
            this.powerCommandDebounce = setTimeout(async () => {
              try {
                const result = await this.executePowerCommand(value);
                resolve(result);
              } catch (error) {
                reject(error);
              }
            }, remainingDelay);
          });
        }
      }
      
      // Execute command immediately if no recent command
      return await this.executePowerCommand(value);
    });

    // Listen for thermostat mode changes (Zone 1)
    this.registerCapabilityListener('thermostat_mode', async (value: string) => {
      this.logger.log(`Thermostat mode (Zone 1) changed to ${value}`);
      
      try {
        if (this.melCloudApi) {
          const modeMap: { [key: string]: number } = {
            'room': 0,
            'flow': 1,
            'curve': 2
          };
          
          const mode = modeMap[value];
          if (mode === undefined) {
            throw new Error(`Invalid thermostat mode: ${value}`);
          }
          
          const success = await this.melCloudApi.setOperationMode(this.deviceId, this.buildingId, mode, 1);
          
          if (success) {
            this.logger.log(`Successfully set thermostat mode (Zone 1) to ${value}`);
            return value;
          } else {
            this.logger.error(`Failed to set thermostat mode (Zone 1) to ${value}`);
            throw new Error(`Failed to set thermostat mode (Zone 1) to ${value}`);
          }
        } else {
          throw new Error('MELCloud API not available');
        }
      } catch (error) {
        this.logger.error('Error setting thermostat mode:', error);
        throw error;
      }
    });
  }

  /**
   * Set up Zone 2 capability listeners (only if Zone 2 is supported)
   */
  private async setupZone2CapabilityListeners() {
    // Only set up listeners after Zone 2 check is complete
    if (!this.zone2Checked) {
      this.logger.log('Zone 2 check not completed yet, skipping Zone 2 listeners setup');
      return;
    }

    if (!this.hasZone2) {
      this.logger.log('Device does not support Zone 2, skipping Zone 2 listeners setup');
      return;
    }

    this.logger.log('Setting up Zone 2 capability listeners');

    // Listen for Zone 2 target temperature changes (if available)
    if (this.hasCapability('target_temperature.zone2')) {
      this.registerCapabilityListener('target_temperature.zone2', async (value: number) => {
        this.logger.log(`Target temperature (Zone 2) changed to ${value}°C`);
        
        try {
          if (this.melCloudApi) {
            const success = await this.melCloudApi.setZoneTemperature(
              this.deviceId,
              this.buildingId,
              value,
              2
            );

            if (success) {
              this.logger.log(`Successfully set target temperature (Zone 2) to ${value}°C`);
              return value;
            } else {
              this.logger.error('Failed to set target temperature (Zone 2)');
              throw new Error('Failed to set target temperature (Zone 2)');
            }
          } else {
            throw new Error('MELCloud API not available');
          }
        } catch (error) {
          this.logger.error('Error setting target temperature (Zone 2):', error);
          throw error;
        }
      });
    }

    // Listen for Zone 2 thermostat mode changes (if available)
    if (this.hasCapability('thermostat_mode.zone2')) {
      this.registerCapabilityListener('thermostat_mode.zone2', async (value: string) => {
        this.logger.log(`Thermostat mode (Zone 2) changed to ${value}`);
        
        try {
          if (this.melCloudApi) {
            const modeMap: { [key: string]: number } = {
              'room': 0,
              'flow': 1,
              'curve': 2
            };
            
            const mode = modeMap[value];
            if (mode === undefined) {
              throw new Error(`Invalid thermostat mode: ${value}`);
            }
            
            const success = await this.melCloudApi.setOperationMode(this.deviceId, this.buildingId, mode, 2);
            
            if (success) {
              this.logger.log(`Successfully set thermostat mode (Zone 2) to ${value}`);
              return value;
            } else {
              this.logger.error(`Failed to set thermostat mode (Zone 2) to ${value}`);
              throw new Error(`Failed to set thermostat mode (Zone 2) to ${value}`);
            }
          } else {
            throw new Error('MELCloud API not available');
          }
        } catch (error) {
          this.logger.error('Error setting Zone 2 thermostat mode:', error);
          throw error;
        }
      });
    }

  }

  /**
   * Setup settings listener for occupied state
   */
  private setupSettingsListener() {
    // Listen for changes to the 'occupied' setting and sync with capability
    this.homey.settings.on('set', (key: string) => {
      if (key === 'occupied') {
        const newValue = this.homey.settings.get('occupied');
        const boolValue = !!newValue;
        
        this.logger.log(`Settings 'occupied' changed to: ${boolValue}`);
        
        // Update the capability value to match the setting
        if (this.hasCapability('occupied')) {
          this.setCapabilityValue('occupied', boolValue).catch((error) => {
            this.logger.error('Error syncing occupied capability with setting:', error);
          });
        }
      }
    });
  }

  /**
   * Execute power command with tracking for debouncing (Task 1.1) and fast polling trigger (Task 2.1)
   */
  private async executePowerCommand(value: boolean): Promise<boolean> {
    try {
      if (!this.melCloudApi) {
        throw new Error('MELCloud API not available');
      }

      // Check if device is actually offline (Task 1.3)
      if (this.hasCapability('alarm_generic.offline')) {
        const isOffline = this.getCapabilityValue('alarm_generic.offline');
        if (isOffline) {
          this.logger.warn(`Attempting to send power command to offline device. Command may not be executed.`);
          // Still attempt the command as the device might come back online
        }
      }

      // Update tracking before making the call
      this.lastPowerCommand = { value, timestamp: Date.now() };
      
      const success = await this.melCloudApi.setDevicePower(this.deviceId, this.buildingId, value);
      
      if (success) {
        this.logger.log(`Successfully set power to ${value ? 'on' : 'off'}`);
        
        // Task 2.1: Enable fast polling after power command for better responsiveness
        this.enableFastPolling('power command');
        
        return value;
      } else {
        this.logger.error(`Failed to set power to ${value ? 'on' : 'off'}`);
        throw new Error(`Failed to set power to ${value ? 'on' : 'off'}`);
      }
    } catch (error) {
      this.logger.error('Error setting power state:', error);
      throw error;
    }
  }

  /**
   * Task 2.1: Start fetching data from MELCloud API with adaptive polling intervals
   * Task 2.2: Use circuit breaker protected data fetching
   */
  private async startDataFetching() {
    // Initial fetch with circuit breaker protection
    await this.fetchDeviceDataWithProtection();

    // Start adaptive polling instead of fixed interval
    this.scheduleNextDataFetch();

    this.logger.log(`Started adaptive data fetching with circuit breaker protection (normal: ${this.currentDataInterval}ms, fast: ${this.pollingConfig.fastPollInterval}ms)`);
  }

  /**
   * Fetch device data from MELCloud API
   */
  private async fetchDeviceData() {
    try {
      if (!this.melCloudApi) {
        this.logger.error('MELCloud API not available');
        return;
      }

      // Check if we have credentials and login if needed
      const email = this.homey.settings.get('melcloud_user');
      const password = this.homey.settings.get('melcloud_pass');

      if (!email || !password) {
        this.logger.error('MELCloud credentials not configured');
        this.setUnavailable('MELCloud credentials not configured');
        return;
      }

      // Set up global homeySettings for the API (temporary)
      if (!(global as any).homeySettings) {
        (global as any).homeySettings = this.homey.settings;
      }

      // Get device state from MELCloud
      const deviceState: MelCloudDevice = await this.melCloudApi.getDeviceState(
        this.deviceId,
        this.buildingId
      );

      // Update capabilities based on device state
      await this.updateCapabilities(deviceState);

      // Feed the hot water learning model using fresh device telemetry
      await this.collectHotWaterUsage(deviceState);

      // Mark device as available if it was unavailable
      if (!this.getAvailable()) {
        await this.setAvailable();
        this.logger.log('Device marked as available');
      }

    } catch (error) {
      this.logger.error('Failed to fetch device data:', error);
      this.setWarning('Failed to fetch data from MELCloud');
    }
  }

  /**
   * Collect hot water usage data using the shared Hot Water Service
   */
  private async collectHotWaterUsage(deviceState: MelCloudDevice) {
    try {
      const service = this.getHotWaterService();
      if (!service || typeof service.collectData !== 'function') {
        return;
      }

      await service.collectData(deviceState);
    } catch (error) {
      this.logger.error('Failed to collect hot water usage data during polling:', error);
    }
  }

  /**
   * Get (or lazily initialize) the Hot Water Service instance
   */
  private getHotWaterService(): HotWaterService | null {
    if (this.hotWaterService) {
      return this.hotWaterService;
    }

    const homeyWithService = this.homey as any;
    if (homeyWithService.hotWaterService && typeof homeyWithService.hotWaterService.collectData === 'function') {
      this.hotWaterService = homeyWithService.hotWaterService as HotWaterService;
      return this.hotWaterService;
    }

    try {
      const service = new HotWaterService(this.homey as any);
      homeyWithService.hotWaterService = service;
      this.hotWaterService = service;
      return this.hotWaterService;
    } catch (error) {
      this.logger.error('Failed to initialize Hot Water Service for polling:', error);
      return null;
    }
  }


  /**
   * Update device capabilities based on MELCloud device state
   */
  private async updateCapabilities(deviceState: MelCloudDevice) {
    try {
      // Check Zone 2 support on first data fetch
      if (!this.zone2Checked) {
        this.hasZone2 = this.checkZone2Support(deviceState);
        this.zone2Checked = true;
        await this.setStoreValue('zone2_supported', this.hasZone2);

        if (!this.hasZone2) {
          this.logger.log('Device does not support Zone 2, removing Zone 2 capabilities');
          await this.removeZone2Capabilities();
        } else {
          this.logger.log('Device supports Zone 2, keeping Zone 2 capabilities');
          // Set up Zone 2 capability listeners now that we know Zone 2 is supported
          await this.setupZone2CapabilityListeners();
        }
      }

      // Log the complete device state for debugging
      this.logger.log('MELCloud device state keys:', Object.keys(deviceState));
      this.logger.log('MELCloud device state:', JSON.stringify(deviceState, null, 2));
      
      // Set device online/offline status using improved detection (Task 1.3)
      if (this.hasCapability('alarm_generic.offline')) {
        // A successful API response means the device is reachable.
        // LastCommunication staleness is a known MELCloud false positive — do not use it.
        await this.setCapabilityValue('alarm_generic.offline', false);
      }

      // Update power state
      if (deviceState.Power !== undefined && this.hasCapability('onoff')) {
        const currentPower = this.getCapabilityValue('onoff');
        if (currentPower !== deviceState.Power) {
          await this.setCapabilityValue('onoff', deviceState.Power);
          this.logger.log(`Updated power state: ${deviceState.Power ? 'on' : 'off'}`);
        }
      }

      // Update indoor temperature (Zone 1)
      if (deviceState.RoomTemperatureZone1 !== undefined && deviceState.RoomTemperatureZone1 > -30) {
        const currentIndoor = this.getCapabilityValue('measure_temperature');
        if (currentIndoor !== deviceState.RoomTemperatureZone1) {
          await this.setCapabilityValue('measure_temperature', deviceState.RoomTemperatureZone1);
          this.logger.log(`Updated indoor temperature (Zone 1): ${deviceState.RoomTemperatureZone1}°C`);
        }
      }

      // Update Zone 2 temperature (if available and valid)
      if (deviceState.RoomTemperatureZone2 !== undefined && deviceState.RoomTemperatureZone2 > -30 && this.hasCapability('measure_temperature.zone2')) {
        const currentZone2 = this.getCapabilityValue('measure_temperature.zone2');
        if (currentZone2 !== deviceState.RoomTemperatureZone2) {
          await this.setCapabilityValue('measure_temperature.zone2', deviceState.RoomTemperatureZone2);
          this.logger.log(`Updated indoor temperature (Zone 2): ${deviceState.RoomTemperatureZone2}°C`);
        }
      }

      // Update tank temperature (if available)
      if (deviceState.TankWaterTemperature !== undefined && this.hasCapability('measure_temperature.tank')) {
        const currentTank = this.getCapabilityValue('measure_temperature.tank');
        if (currentTank !== deviceState.TankWaterTemperature) {
          await this.setCapabilityValue('measure_temperature.tank', deviceState.TankWaterTemperature);
          this.logger.log(`Updated tank temperature: ${deviceState.TankWaterTemperature}°C`);
        }
      }

      // Update outdoor temperature
      if (deviceState.OutdoorTemperature !== undefined) {
        const currentOutdoor = this.getCapabilityValue('measure_temperature.outdoor');
        if (currentOutdoor !== deviceState.OutdoorTemperature) {
          await this.setCapabilityValue('measure_temperature.outdoor', deviceState.OutdoorTemperature);
          this.logger.log(`Updated outdoor temperature: ${deviceState.OutdoorTemperature}°C`);
        }
      }

      // Guard: skip polling overwrite if optimizer set a temperature recently.
      // The optimizer writes 'last_setpoint_change_ms' via StateManager after every successful setpoint apply.
      // MELCloud can take several minutes to reflect the new value, so polling would otherwise revert the
      // Homey capability back to the old temperature within the same optimization cycle.
      const OPTIMIZER_GRACE_PERIOD_MS = 55 * 60 * 1000; // 55 minutes — expires just before the next hourly run
      const lastSetpointChangeMs = Number(this.homey.settings.get('last_setpoint_change_ms')) || 0;
      const optimizerSetRecently = lastSetpointChangeMs > 0 && (Date.now() - lastSetpointChangeMs) < OPTIMIZER_GRACE_PERIOD_MS;

      // Update target temperature (Zone 1)
      if (deviceState.SetTemperatureZone1 !== undefined) {
        if (optimizerSetRecently) {
          this.logger.log(`Skipping Zone1 poll overwrite — optimizer set ${((Date.now() - lastSetpointChangeMs) / 60000).toFixed(1)}m ago (grace period active)`);
        } else {
          const currentTarget = this.getCapabilityValue('target_temperature');
          if (currentTarget !== deviceState.SetTemperatureZone1) {
            await this.setCapabilityValue('target_temperature', deviceState.SetTemperatureZone1);
            this.logger.log(`Updated target temperature (Zone 1): ${deviceState.SetTemperatureZone1}°C`);
          }
        }
      }

      // Update Zone 2 target temperature (if available)
      if (deviceState.SetTemperatureZone2 !== undefined && this.hasCapability('target_temperature.zone2')) {
        if (optimizerSetRecently) {
          this.logger.log(`Skipping Zone2 poll overwrite — optimizer set recently (grace period active)`);
        } else {
          const currentTargetZone2 = this.getCapabilityValue('target_temperature.zone2');
          if (currentTargetZone2 !== deviceState.SetTemperatureZone2) {
            await this.setCapabilityValue('target_temperature.zone2', deviceState.SetTemperatureZone2);
            this.logger.log(`Updated target temperature (Zone 2): ${deviceState.SetTemperatureZone2}°C`);
          }
        }
      }

      // Update tank target temperature (if available)
      if (deviceState.SetTankWaterTemperature !== undefined && this.hasCapability('target_temperature.tank')) {
        if (optimizerSetRecently) {
          this.logger.log(`Skipping tank poll overwrite — optimizer set recently (grace period active)`);
        } else {
          const currentTargetTank = this.getCapabilityValue('target_temperature.tank');
          if (currentTargetTank !== deviceState.SetTankWaterTemperature) {
            await this.setCapabilityValue('target_temperature.tank', deviceState.SetTankWaterTemperature);
            this.logger.log(`Updated target tank temperature: ${deviceState.SetTankWaterTemperature}°C`);
          }
        }
      }

      // Update energy consumption and production data - Use API data if available
      await this.updateEnergyData(deviceState);

      // Update device state information
      await this.updateDeviceStateInfo(deviceState);

      // Update hot water mode
      await this.updateHotWaterMode(deviceState);

      // Update operational states
      await this.updateOperationalStates(deviceState);

      // Update holiday mode
      if (this.hasCapability('holiday_mode') && (deviceState as any).HolidayMode !== undefined) {
        const current = this.getCapabilityValue('holiday_mode');
        if (current !== (deviceState as any).HolidayMode) {
          await this.setCapabilityValue('holiday_mode', (deviceState as any).HolidayMode);
          this.logger.log(`Updated holiday mode: ${(deviceState as any).HolidayMode}`);
        }
      }

      // Update legionella cycle status (read-only - reflects OperationMode === 6)
      if (this.hasCapability('legionella_now')) {
        const isLegionellaRunning = deviceState.OperationMode === 6;
        const current = this.getCapabilityValue('legionella_now');
        if (current !== isLegionellaRunning) {
          await this.setCapabilityValue('legionella_now', isLegionellaRunning);
          this.logger.log(`Updated legionella cycle status: ${isLegionellaRunning ? 'running' : 'not running'}`);
        }
      }

      this.logger.debug('Device capabilities updated successfully');

    } catch (error) {
      this.logger.error('Error updating capabilities:', error);
      // Mark device as offline on error
      if (this.hasCapability('alarm_generic.offline')) {
        await this.setCapabilityValue('alarm_generic.offline', true);
      }
    }
  }

  /**
   * Update energy data from MELCloud device state
   */
  private async updateEnergyData(deviceState: MelCloudDevice) {
    try {
      // Energy comes from MELCloud's energy report (7-day daily average) and its per-day
      // counters (the cumulative meter); Device/Get carries neither. Throttled.
      const timeSinceLastEnergyFetch = Date.now() - this.lastEnergyFetchTime;
      const energyFetchThrottleMs = this.currentEnergyInterval; // Use configured energy interval as throttle
      
      if (timeSinceLastEnergyFetch >= energyFetchThrottleMs) {
        await this.fetchEnergyDataFromApi();
        this.lastEnergyFetchTime = Date.now();
      } else {
        this.logger.debug(`Skipping energy API call (last fetch ${Math.round(timeSinceLastEnergyFetch / 1000)}s ago, throttle ${Math.round(energyFetchThrottleMs / 1000)}s)`);
      }
      
      // Start energy reporting if not already started
      if (!this.energyReportInterval) {
        this.startEnergyReporting();
      }

    } catch (error) {
      // Keep the last real values; never show estimates as measurements.
      this.logger.error('Error updating energy data:', error);
    }
  }

  /**
   * Update a single energy capability if it exists
   */
  private async updateEnergyCapability(capability: string, value: number) {
    if (this.hasCapability(capability)) {
      const currentValue = this.getCapabilityValue(capability);
      if (currentValue !== value) {
        await this.setCapabilityValue(capability, Math.round(value * 100) / 100); // Round to 2 decimal places
        this.logger.log(`Updated ${capability}: ${value.toFixed(2)}`);
      }
    }
  }

  /** Local date (YYYY-MM-DD) in the home's time zone, the day MELCloud's totals refer to. */
  private localDate(ms: number = Date.now()): string {
    return moment.tz(ms, getTimeZoneName(this.homey) || 'UTC').format('YYYY-MM-DD');
  }

  private loadEnergyMeter(): EnergyMeterState {
    const stored = this.getStoreValue('energy_meter') as { version?: number; date?: string } | null;
    // A first-version meter counted MELCloud's list counter, which is the previous day's total.
    const carriedThrough = stored && stored.version !== 2 && stored.date ? dayBefore(stored.date) : null;
    return initEnergyMeter(stored, carriedThrough);
  }

  /**
   * Writes the meter (kWh, never lower) and the live power: from the compressor draw measured
   * with the house meter when known, else from the rate learned from MELCloud's day totals.
   */
  private async publishEnergyMeter(state: EnergyMeterState, hz: number | null) {
    const next = meterReading(state, this.averageDailyKWh);
    await this.setStoreValue('energy_meter', next);
    const kWh = Math.round(next.meterKWh * 1000) / 1000;
    if (this.hasCapability('meter_power') && this.getCapabilityValue('meter_power') !== kWh) {
      await this.setCapabilityValue('meter_power', kWh);
    }
    if (hz !== null && this.hasCapability('measure_power')) {
      const watts = this.measuredWPerHz !== null
        ? Math.round(this.measuredWPerHz * Math.max(0, hz))
        : estimatedPowerW(next, hz);
      if (watts !== null && this.getCapabilityValue('measure_power') !== watts) {
        await this.setCapabilityValue('measure_power', watts);
      }
    }
  }

  /**
   * One compressor sample per poll: feeds the power calibration, the energy meter and the cycle
   * tracker, and publishes the water temperatures. Returns the frequency (Hz), or null when
   * MELCloud did not report it.
   */
  private async sampleCompressor(): Promise<number | null> {
    this.lastFlowC = null;
    if (!this.melCloudApi) return null;
    try {
      const readings = await this.melCloudApi.getUnitReadings(this.deviceId);
      this.lastFlowC = readings.flowC;
      await this.publishWaterTemperatures(readings.flowC, readings.returnC);
      const hz = readings.hz;
      if (hz === null) return null;
      const now = Date.now();
      const state = recordCompressorSample(this.loadEnergyMeter(), now, this.localDate(now), hz);
      await this.calibrateCompressorPower(now, hz, state);
      await this.publishEnergyMeter(state, hz);
      await this.publishCompressorCycles(now, hz);
      return hz;
    } catch (error) {
      this.logger.error('Failed to read compressor frequency:', error as Error);
      return null;
    }
  }

  /**
   * Records the sample in the cycle tracker and publishes starts, average run length and run
   * share over the last 24 h. Nothing is published until an hour has been sampled, so a restart
   * does not show a misleading zero. A failure here must not stop the energy meter or the poll.
   */
  private async publishCompressorCycles(nowMs: number, hz: number) {
    try {
      const state = recordCycleSample(initCompressorCycles(this.getStoreValue('compressor_cycles')), nowMs, hz);
      await this.setStoreValue('compressor_cycles', state);

      const summary = summarizeCycles(state, nowMs);
      if (summary.coverageHours < COMPRESSOR_CYCLE_CONSTANTS.MIN_COVERAGE_HOURS) return;

      await this.updateNumberCapability('compressor_starts', summary.starts);
      await this.updateNumberCapability('compressor_run_share', Math.round(summary.runSharePct * 10) / 10);
      if (summary.avgRunMinutes !== null) {
        await this.updateNumberCapability('compressor_avg_run', Math.round(summary.avgRunMinutes * 10) / 10);
      }
      this.logger.debug(
        `Compressor cycles (${summary.coverageHours.toFixed(1)} h sampled): ${summary.starts} starts, ` +
        `${summary.startsPerHour.toFixed(2)}/h, avg run ${summary.avgRunMinutes === null ? 'n/a' : `${summary.avgRunMinutes.toFixed(1)} min`}, ` +
        `run share ${summary.runSharePct.toFixed(1)}%`
      );
    } catch (error) {
      this.logger.error('Failed to update compressor cycle tracker:', error as Error);
    }
  }

  /**
   * Flow and return water temperature at the unit, and the difference. A run that stops while
   * the room still calls for heat, with flow far above its usual level, points at the water
   * temperature limit; a small difference at full output points at too much pump flow.
   */
  private async publishWaterTemperatures(flowC: number | null, returnC: number | null) {
    try {
      if (flowC !== null) await this.updateNumberCapability('measure_temperature.flow', flowC);
      if (returnC !== null) await this.updateNumberCapability('measure_temperature.return', returnC);
      if (flowC !== null && returnC !== null) {
        await this.updateNumberCapability('flow_return_delta', Math.round((flowC - returnC) * 10) / 10);
      }
    } catch (error) {
      this.logger.error('Failed to update water temperatures:', error as Error);
    }
  }

  /**
   * Reads house power with the compressor sample and learns the compressor's draw from the
   * steps at each start and stop. Without a house meter nothing changes. A failure here must
   * not stop the energy meter or the poll.
   */
  private async calibrateCompressorPower(nowMs: number, hz: number, meter: EnergyMeterState) {
    try {
      if (!this.houseMeterService) this.houseMeterService = new HouseMeterService(this.homey);
      const houseW = await this.houseMeterService.powerW(nowMs).catch((error: unknown) => {
        this.logger.debug('House meter not readable:', error as Error);
        return null;
      });
      const state = recordPowerSample(initPowerCalibration(this.getStoreValue('power_calibration')), nowMs, hz, houseW);
      await this.setStoreValue('power_calibration', state);

      const summary = summarizePowerCalibration(state, nowMs);
      this.measuredWPerHz = summary.wPerHz;
      if (summary.wPerHz === null) return;

      const rate = kWhPerHzHour(meter);
      const overhead = overheadSharePct(rate === null ? null : rate * 1000, summary.wPerHz);
      if (overhead !== null) await this.updateNumberCapability('power_overhead_share', Math.round(overhead));
      this.logger.debug(
        `Compressor draw from house meter: ${summary.wPerHz.toFixed(1)} W/Hz over ${summary.steps} starts/stops` +
        (rate === null ? '' : `; MELCloud day totals give ${(rate * 1000).toFixed(1)} W/Hz`)
      );
    } catch (error) {
      this.logger.error('Failed to calibrate compressor power:', error as Error);
    }
  }

  private async updateNumberCapability(capability: string, value: number) {
    if (this.hasCapability(capability) && this.getCapabilityValue(capability) !== value) {
      await this.setCapabilityValue(capability, value);
    }
  }

  /**
   * Replace estimates with MELCloud's measured totals for finished days, once published.
   * A day with the compressor never running may legitimately total 0.
   */
  private async reconcileMeasuredDays() {
    if (!this.melCloudApi) return;
    try {
      const today = this.localDate();
      let state = this.loadEnergyMeter();
      for (const date of daysAwaitingTotal(state, today)) {
        const kWh = await this.melCloudApi.getDayEnergyConsumed(this.deviceId, this.buildingId, date).catch(() => null);
        const day = state.open.find(d => d.date === date);
        const idleDay = !!day && day.hzHours === 0 && day.sampledHours >= ENERGY_METER_CONSTANTS.MIN_SAMPLED_HOURS_FOR_CALIBRATION;
        if (kWh !== null && (kWh > 0 || idleDay)) {
          state = applyMeasuredDay(state, date, kWh);
          this.logger.log(`Energy meter: ${date} measured ${kWh.toFixed(2)} kWh`);
        }
      }
      state = expireOpenDays(state, today, this.averageDailyKWh);
      await this.publishEnergyMeter(state, null);
    } catch (error) {
      this.logger.error('Failed to reconcile energy meter:', error as Error);
    }
  }

  /**
   * Task 2.1: Start energy reporting with configurable interval
   * Task 2.2: Use circuit breaker protected energy fetching
   */
  private startEnergyReporting() {
    if (this.energyReportInterval) {
      clearInterval(this.energyReportInterval);
    }
    
    // Report energy data using configured interval (default 15 minutes)
    this.energyReportInterval = setInterval(async () => {
      // Task 2.2: Use circuit breaker protected energy fetch
      await this.fetchEnergyDataWithProtection();
    }, this.currentEnergyInterval);

    this.logger.log(`Energy reporting started with circuit breaker protection (every ${this.currentEnergyInterval / 60000} minutes)`);
  }

  /**
   * Fetch and update energy data from MELCloud API
   */
  private async fetchEnergyDataFromApi() {
    if (!this.melCloudApi) {
      this.logger.error('MELCloud API not available for energy data');
      return;
    }

    try {
      // Update timestamp to prevent duplicate calls during fast polling
      this.lastEnergyFetchTime = Date.now();
      
      // Get energy data for today
      const energyTotals = await this.melCloudApi.getDailyEnergyTotals(
        this.deviceId,
        this.buildingId
      );

      this.logger.log('Energy data retrieved:', energyTotals);

      // Check Zone 2 support from energy API if not already done
      if (!this.energyBasedZone2Check && energyTotals.HasZone2 !== undefined) {
        this.energyBasedZone2Check = true;
        const energyHasZone2 = energyTotals.HasZone2;
        
        this.logger.log(`Energy API reports Zone 2 support: ${energyHasZone2}`);
        
        // If energy API says no Zone 2 but we detected it from device state, remove Zone 2 capabilities
        if (!energyHasZone2 && this.hasZone2) {
          this.logger.log('Energy API indicates no Zone 2 support, overriding device state detection');
          this.hasZone2 = false;
          await this.setStoreValue('zone2_supported', false);
          await this.removeZone2Capabilities();
        } else if (energyHasZone2 && !this.hasZone2) {
          this.logger.log('Energy API indicates Zone 2 support, adding Zone 2 capabilities');
          this.hasZone2 = true;
          await this.setStoreValue('zone2_supported', true);
          // Re-add Zone 2 capabilities and set up listeners
          await this.ensureZone2Capabilities();
          await this.setupZone2CapabilityListeners();
        }
      }

      // Update energy capabilities directly (API already returns kWh values)
      if (this.hasCapability('meter_power.heating_consumed')) {
        await this.setCapabilityValue('meter_power.heating_consumed', energyTotals.TotalHeatingConsumed || 0);
      }
      if (this.hasCapability('meter_power.heating_produced')) {
        await this.setCapabilityValue('meter_power.heating_produced', energyTotals.TotalHeatingProduced || 0);
      }
      if (this.hasCapability('meter_power.hotwater_consumed')) {
        await this.setCapabilityValue('meter_power.hotwater_consumed', energyTotals.TotalHotWaterConsumed || 0);
      }
      if (this.hasCapability('meter_power.hotwater_produced')) {
        await this.setCapabilityValue('meter_power.hotwater_produced', energyTotals.TotalHotWaterProduced || 0);
      }


      // Update COP capabilities with proper error handling
      if (this.hasCapability('heating_cop')) {
        // Prefer explicit field, then averageCOP, then legacy AverageHeatingCOP, then calculate
        let heatingCOP = (energyTotals as any).heatingCOP ?? (energyTotals as any).averageCOP ?? energyTotals.AverageHeatingCOP ?? 0;
        if (!heatingCOP || heatingCOP === 0) {
          heatingCOP = this.calculateCOP(
            energyTotals.TotalHeatingProduced || 0,
            energyTotals.TotalHeatingConsumed || 0
          );
        }
        await this.setCapabilityValue('heating_cop', heatingCOP);
        this.logger.log(`Heating COP set: ${heatingCOP} ${((energyTotals as any).heatingCOP || energyTotals.AverageHeatingCOP) ? '(from API)' : '(calculated)'}`);
      }

      if (this.hasCapability('hotwater_cop')) {
        // Prefer explicit field, then averageCOP, then legacy AverageHotWaterCOP, then calculate
        let hotWaterCOP = (energyTotals as any).hotWaterCOP ?? (energyTotals as any).averageCOP ?? energyTotals.AverageHotWaterCOP ?? 0;
        if (!hotWaterCOP || hotWaterCOP === 0) {
          hotWaterCOP = this.calculateCOP(
            energyTotals.TotalHotWaterProduced || 0,
            energyTotals.TotalHotWaterConsumed || 0
          );
        }
        await this.setCapabilityValue('hotwater_cop', hotWaterCOP);
        this.logger.log(`Hot Water COP set: ${hotWaterCOP} ${((energyTotals as any).hotWaterCOP || energyTotals.AverageHotWaterCOP) ? '(from API)' : '(calculated)'}`);
      }

      // MELCloud's recent average day (kWh): used by the meter until a rate is learned.
      const averageDay = (energyTotals.TotalHeatingConsumed || 0) + (energyTotals.TotalHotWaterConsumed || 0);
      this.averageDailyKWh = averageDay > 0 ? averageDay : this.averageDailyKWh;
      await this.reconcileMeasuredDays();

    } catch (error) {
      this.logger.warn('Failed to update energy data:', {
        error: error instanceof Error ? error.message : String(error),
        deviceId: this.deviceId,
        buildingId: this.buildingId
      });
    }
  }

  /**
   * Calculate Coefficient of Performance (COP)
   * COP = Energy Produced / Energy Consumed
   */
  private calculateCOP(produced: number, consumed: number): number {
    // Return 0 if consumed is 0 or very small to avoid division by zero
    if (consumed <= 0.001) return 0;
    
    const cop = produced / consumed;
    
    // Sanity check: COP should be reasonable for heat pumps (typically 1.5-6.0)
    // If it's outside this range, something might be wrong with the data
    if (cop < 0 || cop > 10) {
      this.logger.warn(`Unusual COP calculated: ${cop} (Produced: ${produced}, Consumed: ${consumed})`);
      return 0;
    }
    
    // Round to 2 decimal places for cleaner display
    return Math.round(cop * 100) / 100;
  }

  /**
   * Update device state information
   */
  private async updateDeviceStateInfo(deviceState: MelCloudDevice) {
    try {
      // For ATW devices, use OperationModeZone1 for thermostat_mode instead of OperationMode
      if (deviceState.OperationModeZone1 !== undefined && this.hasCapability('thermostat_mode')) {
        const thermostatMode = this.convertOperationMode(deviceState.OperationModeZone1);
        const currentMode = this.getCapabilityValue('thermostat_mode');
        if (currentMode !== thermostatMode) {
          await this.setCapabilityValue('thermostat_mode', thermostatMode);
          this.logger.debug(`Updated thermostat mode (Zone 1): ${thermostatMode} (${deviceState.OperationModeZone1})`);
        }
      }

      // Update Zone 2 thermostat mode if available
      if (deviceState.OperationModeZone2 !== undefined && this.hasCapability('thermostat_mode.zone2')) {
        const thermostatModeZone2 = this.convertOperationMode(deviceState.OperationModeZone2);
        const currentModeZone2 = this.getCapabilityValue('thermostat_mode.zone2');
        if (currentModeZone2 !== thermostatModeZone2) {
          await this.setCapabilityValue('thermostat_mode.zone2', thermostatModeZone2);
          this.logger.debug(`Updated thermostat mode (Zone 2): ${thermostatModeZone2} (${deviceState.OperationModeZone2})`);
        }
      }

      // Update on/off state
      if (deviceState.Power !== undefined) {
        const currentOnOff = this.getCapabilityValue('onoff');
        if (currentOnOff !== deviceState.Power) {
          await this.setCapabilityValue('onoff', deviceState.Power);
          this.logger.debug(`Updated power state: ${deviceState.Power ? 'on' : 'off'}`);
        }
      } else if (deviceState.IdleZone1 !== undefined) {
        const currentOnOff = this.getCapabilityValue('onoff');
        const isOn = !deviceState.IdleZone1; // Idle means off, so invert
        if (currentOnOff !== isOn) {
          await this.setCapabilityValue('onoff', isOn);
          this.logger.debug(`Updated power state: ${isOn ? 'on' : 'off'}`);
        }
      }
    } catch (error) {
      this.logger.error('Error updating device state info:', error);
    }
  }

  /**
   * Update hot water mode capability based on device state
   */
  private async updateHotWaterMode(deviceState: MelCloudDevice) {
    try {
      if (deviceState.ForcedHotWaterMode !== undefined && this.hasCapability('hot_water_mode')) {
        const hotWaterMode = deviceState.ForcedHotWaterMode ? 'forced' : 'auto';
        const currentMode = this.getCapabilityValue('hot_water_mode');
        if (currentMode !== hotWaterMode) {
          await this.setCapabilityValue('hot_water_mode', hotWaterMode);
          this.logger.log(`Updated hot water mode: ${hotWaterMode}`);
        }
      }
    } catch (error) {
      this.logger.error('Error updating hot water mode:', error);
    }
  }

  /**
   * A running coast (price pause) whose room has fallen its full drop ends now rather than at
   * the next hourly run: the coast target may sit below the comfort minimum, so waiting up to an
   * hour could take the room past it. Runs the optimizer once per coast; never throws.
   */
  private checkCoastGuard(roomC: number): void {
    try {
      const state = parseCoastState(this.homey.settings.get(PRICE_COAST_STATE_KEY));
      if (!state.active || state.startedAtMs === undefined || this.coastGuardRunFor === state.startedAtMs) return;
      // At most one setpoint change an hour: a coast that reached its drop sooner waits for the hourly run.
      const lastWriteMs = Number(this.homey.settings.get('last_setpoint_change_ms')) || state.startedAtMs;
      if (Date.now() - lastWriteMs < PRICE_SHIFT_CONSTANTS.COAST_GUARD_MIN_GAP_MINUTES * 60000) return;
      const shift = new SettingsLoader(this.homey as any, this.logger).loadPriceShiftSettings();
      if (!coastReachedEnd(state, Number.isFinite(roomC) && roomC > -39 ? roomC : null, shift.coastDropC)) return;
      this.coastGuardRunFor = state.startedAtMs;
      this.logger.log(`Coast guard: room ${roomC.toFixed(1)}°C has fallen the ${shift.coastDropC}°C coast drop; running the optimizer now to end the coast`);
      const app = (this.homey as unknown as { app?: unknown }).app as { runHourlyOptimizer?: () => Promise<unknown> };
      if (typeof app?.runHourlyOptimizer === 'function') {
        app.runHourlyOptimizer().catch(err => this.logger.error('Coast guard optimizer run failed', err as Error));
      }
    } catch (error) {
      this.logger.error('Coast guard check failed', error as Error);
    }
  }

  /**
   * Update operational state capabilities
   */
  private async updateOperationalStates(deviceState: MelCloudDevice) {
    try {
      // Compressor frequency (Hz): feeds the energy meter, and is the run signal. MELCloud's
      // operation mode stays "heating zones" while the compressor is off between cycles.
      const compressorHz = await this.sampleCompressor();

      // Feed the measured-savings ledger: one sample per poll, run or not, with the room and
      // outdoor temperature for the energy comparison. MELCloud reports -39 for a missing sensor.
      if (deviceState.OperationMode !== undefined) {
        try {
          const room = Number(deviceState.RoomTemperatureZone1);
          const outdoor = Number(deviceState.OutdoorTemperature);
          const running = compressorHz !== null
            ? compressorHz > 0
            : isRunningOperationMode(deviceState.OperationMode);
          // Power as just published by sampleCompressor (null without a frequency reading).
          const powerW = compressorHz !== null && this.hasCapability('measure_power')
            ? Number(this.getCapabilityValue('measure_power'))
            : null;
          recordRunSample(
            this.homey.settings,
            Date.now(),
            running,
            Number.isFinite(room) && room > -39 ? room : null,
            Number.isFinite(outdoor) && outdoor > -39 ? outdoor : null,
            Number.isFinite(powerW) ? powerW : null,
            // Zone heating, compressor on or off (the pump circulates between runs). Hot water
            // runs and defrost are not: their flow temperature says nothing about the house.
            getZoneOperationalState(deviceState, 'Zone1') === 'heating'
              ? { flowC: this.lastFlowC, compressorOn: running }
              : null
          );
        } catch (ledgerErr) {
          this.logger.error('Failed to record run sample', ledgerErr as Error);
        }
        this.checkCoastGuard(Number(deviceState.RoomTemperatureZone1));
      }

      // Home/away from Homey presence (when chosen); a failure must not stop the poll.
      try {
        if (!this.presenceService) this.presenceService = new PresenceService(this.homey);
        await syncOccupancyFromPresence(this.homey.settings, this.presenceService, this.logger);
      } catch (presenceErr) {
        this.logger.error('Failed to read Homey presence', presenceErr as Error);
      }

      // Main operational state based on OperationMode
      if (deviceState.OperationMode !== undefined && this.hasCapability('operational_state')) {
        const operationState = this.getOperationModeState(deviceState.OperationMode);
        const currentState = this.getCapabilityValue('operational_state');
        if (currentState !== operationState) {
          await this.setCapabilityValue('operational_state', operationState);
          this.logger.log(`Updated operational state: ${operationState}`);
        }
      }

      // Hot water operational state
      if (this.hasCapability('operational_state.hot_water')) {
        const hotWaterState = this.getHotWaterOperationalState(deviceState);
        const currentHotWaterState = this.getCapabilityValue('operational_state.hot_water');
        if (currentHotWaterState !== hotWaterState) {
          await this.setCapabilityValue('operational_state.hot_water', hotWaterState);
          this.logger.log(`Updated hot water state: ${hotWaterState}`);
        }
      }

      // Zone 1 operational state
      if (this.hasCapability('operational_state.zone1')) {
        const zone1State = getZoneOperationalState(deviceState, 'Zone1');
        const currentZone1State = this.getCapabilityValue('operational_state.zone1');
        if (currentZone1State !== zone1State) {
          await this.setCapabilityValue('operational_state.zone1', zone1State);
          this.logger.log(`Updated Zone 1 state: ${zone1State}`);
        }
      }

      // Zone 2 operational state
      if (this.hasCapability('operational_state.zone2')) {
        const zone2State = getZoneOperationalState(deviceState, 'Zone2');
        const currentZone2State = this.getCapabilityValue('operational_state.zone2');
        if (currentZone2State !== zone2State) {
          await this.setCapabilityValue('operational_state.zone2', zone2State);
          this.logger.log(`Updated Zone 2 state: ${zone2State}`);
        }
      }

    } catch (error) {
      this.logger.error('Error updating operational states:', error);
    }
  }

  /**
   * Convert MELCloud operation mode to our thermostat mode values
   */
  private convertOperationMode(operationMode: number): string {
    // Map MELCloud operation modes to our thermostat mode values
    // These mappings should match the actual MELCloud API values
    switch (operationMode) {
      case 0: return 'room';    // Room temperature control
      case 1: return 'flow';    // Flow temperature control  
      case 2: return 'curve';   // Curve control
      default: return 'room';   // Default to room control
    }
  }

  /**
   * Get main operation mode state
   */
  private getOperationModeState(operationMode: number): string {
    // MELCloud OperationMode values (ATW):
    // 0 = idle, 1 = hot water, 2 = heating zones, 3 = cooling,
    // 4 = hot water storage, 6 = legionella, 7 = heating eco, 11 = heating up
    if (operationMode === 3) {
      return 'cooling';
    }

    if (operationMode === 5) {
      return 'defrost';
    }

    if (operationMode === 0) {
      return 'idle';
    }

    if (operationMode === 1 || operationMode === 4) {
      return 'hot_water';
    }

    if (operationMode === 6) {
      return 'legionella';
    }

    if ([2, 7, 11].includes(operationMode)) {
      return 'heating';
    }

    return 'idle';
  }

  /**
   * Get hot water operational state
   */
  private getHotWaterOperationalState(deviceState: MelCloudDevice): string {
    if (deviceState.ProhibitHotWater) {
      return 'prohibited';
    }
    
    // Check if hot water is actively being produced
    if (deviceState.OperationMode === 1 || deviceState.OperationMode === 4) { // DHW / storage modes
      return 'dhw';
    }
    
    // Check for legionella mode
    if (deviceState.OperationMode === 6) {
      return 'legionella';
    }
    
    return 'idle';
  }

  /**
   * onAdded is called when the user adds the device, called just after pairing.
   */
  async onAdded() {
    this.logger.log('BoilerDevice has been added');
  }

  /**
   * onSettings is called when the user updates the device's settings.
   */
  async onSettings({
    oldSettings,
    newSettings,
    changedKeys,
  }: {
    oldSettings: { [key: string]: boolean | string | number | undefined | null };
    newSettings: { [key: string]: boolean | string | number | undefined | null };
    changedKeys: string[];
  }): Promise<string | void> {
    this.logger.log("BoilerDevice settings were changed");

    // Check if device ID or building ID changed
    if (changedKeys.includes('device_id') || changedKeys.includes('building_id')) {
      this.deviceId = newSettings.device_id as string;
      this.buildingId = newSettings.building_id as number;
      
      this.logger.log(`Device configuration updated: Device ID=${this.deviceId}, Building ID=${this.buildingId}`);
      
      // Restart data fetching with new configuration
      if (this.updateInterval) {
        clearInterval(this.updateInterval);
      }
      await this.startDataFetching();
    }
  }

  /**
   * Task 2.2: Protected API data fetching (circuit breaker is in the API service layer)
   */
  private async fetchDeviceDataWithProtection() {
    try {
      // Call fetchDeviceData directly - the API service already has its own
      // circuit breaker in throttledApiCall, so wrapping with a second one
      // causes double-open cascades and amplified backoff.
      const deviceData = await this.fetchDeviceData();

      // Success - update metrics and clear degraded mode
      this.lastSuccessfulUpdate = new Date();
      this.circuitBreakerMetrics.degradedModeActive = false;
      await this.setAvailable();

      return deviceData;

    } catch (error) {
      this.circuitBreakerMetrics.dataCallFailures++;
      this.circuitBreakerMetrics.lastFailureTime = new Date();

      const errorMessage = error instanceof Error ? error.message : String(error);
      if (errorMessage.includes('circuit') && errorMessage.includes('open')) {
        // Circuit breaker is open - enter degraded mode instead of crashing
        await this.enterDegradedMode('API circuit breaker is open');
        this.logger.warn('Entering degraded mode due to API circuit breaker activation');
      } else {
        // Regular API error
        this.logger.error('API call failed:', error);
      }
      // Don't re-throw: let the device continue in degraded mode rather than
      // surfacing an unhandled error that crashes the polling loop.
    }
  }

  /**
   * Task 2.2: Protected energy data fetching with circuit breaker
   */
  private async fetchEnergyDataWithProtection() {
    try {
      // Call fetchEnergyDataFromApi directly - the API service already has its
      // own circuit breaker in throttledApiCall.
      await this.fetchEnergyDataFromApi();

    } catch (error) {
      this.circuitBreakerMetrics.energyCallFailures++;

      const errorMessage = error instanceof Error ? error.message : String(error);
      if (errorMessage.includes('circuit') && errorMessage.includes('open')) {
        this.logger.warn('Energy circuit breaker is open, skipping energy updates');
      } else {
        this.logger.error('Energy API call failed:', error);
      }
      // Don't re-throw: energy data is non-critical, just log and continue.
    }
  }

  /**
   * Task 2.2: Enter degraded mode during API failures
   */
  private async enterDegradedMode(reason: string) {
    this.circuitBreakerMetrics.degradedModeActive = true;
    
    // Set device as warning state but not unavailable
    await this.setWarning(`Degraded mode: ${reason}`);
    
    // Disable non-essential polling temporarily
    if (this.energyReportInterval) {
      clearInterval(this.energyReportInterval);
      this.logger.log('Energy reporting paused during degraded mode');
    }
    
    // Notify user
    try {
      await this.homey.notifications.createNotification({
        excerpt: `${this.getName()} is in degraded mode: ${reason}`
      });
    } catch (err) {
      this.logger.error('Failed to send notification:', err);
    }
  }

  /**
   * Task 2.2: Get circuit breaker status for monitoring
   */
  private getCircuitBreakerStatus() {
    return {
      degradedMode: this.circuitBreakerMetrics.degradedModeActive,
      lastSuccessfulUpdate: this.lastSuccessfulUpdate,
      failureCounts: {
        data: this.circuitBreakerMetrics.dataCallFailures,
        energy: this.circuitBreakerMetrics.energyCallFailures
      }
    };
  }

  /**
   * Task 2.1: Initialize configurable polling intervals
   */
  private initializePollingConfiguration(forceReschedule: boolean = false) {
    try {
      // Get user-configured intervals from settings (in minutes, convert to ms)
      const dataIntervalMinutes = this.getSetting('polling_data_interval') || 5;
      const energyIntervalMinutes = this.getSetting('polling_energy_interval') || 15;
      const adaptiveMode = this.getSetting('polling_adaptive_mode') !== false; // default true

      const previousDataInterval = this.currentDataInterval;
      const previousEnergyInterval = this.currentEnergyInterval;

      // Validate and apply intervals
      this.currentDataInterval = Math.max(60000, dataIntervalMinutes * 60000); // Min 1 minute
      this.currentEnergyInterval = Math.max(300000, energyIntervalMinutes * 60000); // Min 5 minutes

      // Update config
      this.pollingConfig.dataInterval = this.currentDataInterval;
      this.pollingConfig.energyInterval = this.currentEnergyInterval;
      
      this.logger.log(`Polling configuration initialized:`);
      this.logger.log(`  - Data interval: ${dataIntervalMinutes} minutes (${this.currentDataInterval}ms)`);
      this.logger.log(`  - Energy interval: ${energyIntervalMinutes} minutes (${this.currentEnergyInterval}ms)`);
      this.logger.log(`  - Adaptive mode: ${adaptiveMode ? 'enabled' : 'disabled'}`);

      if (!this.pollingSettingsListenerAttached) {
        this.homey.settings.on('set', this.onPollingSettingChange);
        this.pollingSettingsListenerAttached = true;
      }

      if (forceReschedule) {
        const dataIntervalChanged = this.currentDataInterval !== previousDataInterval;
        const energyIntervalChanged = this.currentEnergyInterval !== previousEnergyInterval;

        if (dataIntervalChanged) {
          this.logger.log('Data polling interval updated, restarting scheduler');
        }
        if (energyIntervalChanged) {
          this.logger.log('Energy polling interval updated, restarting scheduler');
        }

        // Restart timers so new configuration takes effect immediately
        this.scheduleNextDataFetch();
        if (this.energyReportInterval) {
          this.startEnergyReporting();
        }
      }
    } catch (error) {
      this.logger.error('Error initializing polling configuration, using defaults:', error);
      // Keep default values on error
    }
  }

  /**
   * Task 2.1: Check if fast polling should be used based on recent commands
   */
  private shouldUseFastPolling(): boolean {
    const adaptiveMode = this.getSetting('polling_adaptive_mode') !== false;
    const inFastPollWindow = this.fastPollUntil ? Date.now() < this.fastPollUntil : false;
    
    return adaptiveMode && inFastPollWindow;
  }

  /**
   * Task 2.1: Enable fast polling for a period after user commands
   */
  private enableFastPolling(reason: string = 'user command') {
    const adaptiveMode = this.getSetting('polling_adaptive_mode') !== false;
    
    if (adaptiveMode) {
      const wasFastPolling = this.shouldUseFastPolling();
      this.fastPollUntil = Date.now() + this.pollingConfig.fastPollDuration;
      this.logger.debug(`Fast polling enabled for 10 minutes after ${reason}`);
      
      // If we just entered fast mode, restart the scheduler so it takes effect immediately
      if (!wasFastPolling) {
        this.scheduleNextDataFetch();
      }
    }
  }

  /**
   * Task 2.1: Dynamically schedule next data fetch based on current polling mode
   * Task 2.2: Use circuit breaker protected data fetching
   */
  private scheduleNextDataFetch() {
    if (this.updateInterval) {
      clearTimeout(this.updateInterval);
    }

    const interval = this.shouldUseFastPolling() 
      ? this.pollingConfig.fastPollInterval 
      : this.currentDataInterval;

    this.updateInterval = setTimeout(async () => {
      try {
        // Task 2.2: Use circuit breaker protected fetch
        await this.fetchDeviceDataWithProtection();
        this.scheduleNextDataFetch(); // Reschedule dynamically
      } catch (error) {
        this.logger.error('Error during scheduled data fetch:', error);
        this.scheduleNextDataFetch(); // Continue despite errors
      }
    }, interval);
    
    this.logger.debug(`Next data fetch scheduled in ${interval}ms (${this.shouldUseFastPolling() ? 'fast' : 'normal'} mode)`);
  }

  /**
   * onRenamed is called when the user updates the device's name.
   */
  async onRenamed(name: string) {
    this.logger.log(`BoilerDevice was renamed to ${name}`);
  }

  /**
   * onDeleted is called when the user deleted the device.
   */
  async onDeleted() {
    this.logger.log('BoilerDevice has been deleted');
    
    // Task 2.1: Clean up adaptive polling timeout (now using setTimeout instead of setInterval)
    if (this.updateInterval) {
      clearTimeout(this.updateInterval);
      this.updateInterval = undefined;
    }

    // Clean up energy report interval
    if (this.energyReportInterval) {
      clearInterval(this.energyReportInterval);
      this.energyReportInterval = undefined;
    }

    // Clean up power command debounce timer (Task 1.1)
    if (this.powerCommandDebounce) {
      clearTimeout(this.powerCommandDebounce);
      this.powerCommandDebounce = undefined;
    }

    // Task 2.1: Clear fast polling state
    this.fastPollUntil = undefined;

    // Task 2.2: Circuit breaker cleanup is handled by the API service layer

    // Clean up MELCloud API
    if (this.melCloudApi) {
      this.melCloudApi.cleanup();
    }

    if (this.pollingSettingsListenerAttached) {
      const settingsWithOff = this.homey.settings as typeof this.homey.settings & { off?: (event: string, callback: (key: string) => void) => void };
      if (typeof settingsWithOff.off === 'function') {
        try {
          settingsWithOff.off('set', this.onPollingSettingChange);
        } catch (error) {
          this.logger.error('Failed to detach polling settings listener:', error);
        }
      }
      this.pollingSettingsListenerAttached = false;
    }
  }

};
