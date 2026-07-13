export function createPromiseCheckJobs({ runner }) {
  return [{
    id: "promise.check.queue",
    name: "承诺抽取队列",
    enabled: true,
    schedule: { kind: "interval", everyMs: 15_000 },
    run: ({ scheduledAt }) => runner.run({ scheduledAt }),
  }];
}
