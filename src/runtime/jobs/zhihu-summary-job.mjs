export function createZhihuSummaryJobs({ config, runner }) {
  if (!config.zhihuSummary.enabled) return [];
  return [
    {
      id: "zhihu-summary",
      name: "知乎晨报摘要生产",
      enabled: true,
      schedule: {
        kind: "daily",
        time: config.zhihuSummary.time,
        timeZone: "Asia/Shanghai",
        dueWindowMs: config.zhihuSummary.dueWindowMs,
      },
      run: ({ jobId }) => runner.run({ dryRun: false, reason: "scheduled", jobId }),
    },
  ];
}
