import WeatherApi = require('../../weather');

const logger = { log: jest.fn(), error: jest.fn() };

function metNo(startIso: string, hours: number, cloud: (i: number) => number) {
  const t0 = Date.parse(startIso);
  return {
    properties: {
      timeseries: Array.from({ length: hours }, (_, i) => ({
        time: new Date(t0 + i * 3600000).toISOString(),
        data: {
          instant: { details: { air_temperature: 1, relative_humidity: 70, wind_speed: 5, cloud_area_fraction: cloud(i) } },
          next_1_hours: { summary: { symbol_code: 'cloudy' }, details: { precipitation_amount: 0.4 } }
        }
      }))
    }
  };
}

describe('WeatherApi fetch failure', () => {
  afterEach(() => jest.useRealTimers());

  it('maps next-hour precipitation', async () => {
    const api = new WeatherApi('test', logger);
    (api as any).getJSON = jest.fn().mockResolvedValue(metNo('2026-12-12T10:00:00Z', 3, () => 50));
    const f = await api.getForecast(55.6, 13.0);
    expect(f.current.precipitation).toBe(0.4);
    expect(f.hourly[1].precipitation).toBe(0.4);
  });

  it('uses the last forecast for this hour when a fetch within 6 h fails', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-12T10:02:00Z'));
    const api = new WeatherApi('test', logger);
    const getJSON = jest.fn().mockResolvedValueOnce(metNo('2026-12-12T10:00:00Z', 10, i => i * 10));
    (api as any).getJSON = getJSON;
    await api.getForecast(55.6, 13.0);

    jest.setSystemTime(new Date('2026-12-12T13:05:00Z'));
    getJSON.mockRejectedValueOnce(new Error('timeout'));
    const f = await api.getForecast(55.6, 13.0);
    expect(f.current.cloudCover).toBe(30); // the 13:00 entry
    expect((f.current as any).time).toBeUndefined();
    expect(f.hourly[0].time).toBe('2026-12-12T13:00:00.000Z');
  });

  it('reports no weather when the last forecast is older than 6 h', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-12T10:02:00Z'));
    const api = new WeatherApi('test', logger);
    const getJSON = jest.fn().mockResolvedValueOnce(metNo('2026-12-12T10:00:00Z', 12, () => 40));
    (api as any).getJSON = getJSON;
    await api.getForecast(55.6, 13.0);

    jest.setSystemTime(new Date('2026-12-12T16:30:00Z'));
    getJSON.mockRejectedValueOnce(new Error('timeout'));
    const f = await api.getForecast(55.6, 13.0);
    expect(f.current.cloudCover).toBeNull();
    expect(f.hourly).toHaveLength(0);
  });

  it('treats an empty met.no answer as a failure', async () => {
    const api = new WeatherApi('test', logger);
    (api as any).getJSON = jest.fn().mockResolvedValue({ properties: { timeseries: [] } });
    const f = await api.getForecast(55.6, 13.0);
    expect(f.current.cloudCover).toBeNull();
    expect(logger.error).toHaveBeenCalledWith('Weather forecast fetch failed', expect.any(Error));
  });
});
