import { BEIJING_TIME_ZONE } from "../../core/time/beijing-time.mjs";

const HEARTBEAT_INTERVAL_MS = 60_000;

export function createHeartbeatJobs({ config, runner }) {
  if (config.heartbeat?.enabled === false) return [];
  const tickIntervalMs = Math.max(60_000, Number(config.heartbeat?.intervalMs) || HEARTBEAT_INTERVAL_MS);
  return [
    {
      id: "heartbeat.tick",
      name: "优的心跳",
      enabled: true,
      schedule: {
        kind: "interval",
        everyMs: tickIntervalMs,
        timeZone: BEIJING_TIME_ZONE,
      },
      run: ({ jobId, scheduledAt }) => runner.run({ jobId, scheduledAt }),
    },
  ];
}
