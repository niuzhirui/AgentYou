export function createToolTaskJobs({ runner }) {
  return [
    {
      id: "tool.tasks",
      name: "优的后台工具任务",
      enabled: true,
      schedule: {
        kind: "interval",
        everyMs: 10_000,
      },
      run: () => runner.run(),
    },
  ];
}
