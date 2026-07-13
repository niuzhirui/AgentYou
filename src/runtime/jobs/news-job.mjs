export function createNewsJobs({ config, runner }) {
  if (!config.news.enabled) return [];
  return [
    {
      id: "news-daily",
      name: "每日新闻",
      enabled: true,
      schedule: {
        kind: "daily",
        time: config.news.time,
        timeZone: "Asia/Shanghai",
        dueWindowMs: config.news.dueWindowMs,
      },
      run: ({ jobId }) => runner.run({ dryRun: false, reason: "scheduled", jobId }),
    },
  ];
}
