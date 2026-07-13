export function createWeatherJobs({ config, runner }) {
  if (!config.weather.enabled) return [];
  return [
    {
      id: "weather-morning",
      name: "早间天气",
      enabled: true,
      schedule: {
        kind: "daily",
        time: config.weather.morningTime,
        timeZone: "Asia/Shanghai",
        dueWindowMs: config.weather.dueWindowMs,
      },
      run: ({ jobId }) => runner.run({ mode: "morning", dryRun: false, reason: "scheduled", jobId }),
    },
    {
      id: "weather-night",
      name: "晚间天气",
      enabled: true,
      schedule: {
        kind: "daily",
        time: config.weather.nightTime,
        timeZone: "Asia/Shanghai",
        dueWindowMs: config.weather.dueWindowMs,
      },
      run: ({ jobId }) => runner.run({ mode: "night", dryRun: false, reason: "scheduled", jobId }),
    },
  ];
}
