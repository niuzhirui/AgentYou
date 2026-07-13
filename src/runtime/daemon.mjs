import { parseArgs } from "../core/cli/args.mjs";
import { loadConfig } from "../core/config/load-config.mjs";
import { paths } from "../core/config/project-paths.mjs";
import { installProxy } from "../core/net/proxy.mjs";
import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { beijingIsoLike } from "../core/time/beijing-time.mjs";
import { AgentYouScheduler } from "./scheduler.mjs";
import { startAgentYouLocalApiServer } from "./local-api-server.mjs";
import { createRuntimeJobs } from "./runtime-jobs.mjs";
import { acquireSingleInstanceLock, InstanceAlreadyRunningError } from "../core/runtime/file-lock.mjs";
import { resetRunningToolTasks } from "../tools/tool-tasks.mjs";

function createSchedulerLogger() {
  return {
    event: (event, payload = {}) => appendRunLog(event, payload),
  };
}

async function main() {
  const args = parseArgs();
  if (args.provider) process.env.AGENTYOU_LLM_PROVIDER = args.provider;
  const config = loadConfig();
  let instanceLock = null;
  let scheduler = null;
  let localApi = null;
  let shutdownPromise = null;
  let shutdownRequested = false;
  let requestedSignal = null;
  try {
    instanceLock = await acquireSingleInstanceLock(paths.daemonLock, { name: "AgentYou daemon" });
  } catch (error) {
    if (error instanceof InstanceAlreadyRunningError) {
      console.log(JSON.stringify({
        ok: true,
        mode: "daemon-already-running",
        now: beijingIsoLike(),
        details: error.details,
      }, null, 2));
      return;
    }
    throw error;
  }
  const releaseLockSync = () => instanceLock?.releaseSync?.();
  process.once("exit", releaseLockSync);
  const signalHandlers = new Map();
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const handler = () => {
      requestedSignal ||= signal;
      shutdownRequested = true;
    };
    signalHandlers.set(signal, handler);
    process.once(signal, handler);
  }
  const shutdown = async () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      await appendRunLog("daemon_stopping", {
        signal: requestedSignal,
        schedulerInFlightCount: scheduler?.inFlightJobs?.size || 0,
      }).catch(() => undefined);
      await localApi?.close?.({ forceAfterMs: 10_000 }).catch((error) => appendRunLog("local_api_stop_failed", {
        error: String(error?.message || error),
      }));
      const schedulerStop = await scheduler?.stop?.({ waitForJobs: true, timeoutMs: 30_000 });
      await appendRunLog("daemon_stopped", {
        signal: requestedSignal,
        schedulerIdle: schedulerStop?.idle ?? true,
        inFlightJobIds: schedulerStop?.inFlightJobIds || [],
      }).catch(() => undefined);
      await instanceLock?.release?.();
    })();
    return shutdownPromise;
  };
  try {
    installProxy(config.proxyUrl);
    const resetToolTasks = await resetRunningToolTasks(paths.toolTasks);
    if (resetToolTasks.length > 0) {
      await appendRunLog("tool_tasks_reset_running_on_startup", {
        count: resetToolTasks.length,
        taskIds: resetToolTasks.map((task) => task.id),
      });
    }
    const runtimeJobs = createRuntimeJobs({ config });
    scheduler = new AgentYouScheduler({
      statePath: paths.schedulerState,
      logger: createSchedulerLogger(),
      options: config.scheduler,
      jobs: runtimeJobs.jobs,
    });
    await scheduler.init();
    if (args.once || args.force) {
      await scheduler.tick();
      await scheduler.waitForIdle();
      console.log(JSON.stringify({
        ok: true,
        mode: "daemon-once",
        now: beijingIsoLike(),
        paths: {
          runtime: paths.runtime,
          dailyPlansDir: paths.dailyPlansDir,
          dailyLogsDir: paths.dailyLogsDir,
        },
        schedulerState: scheduler.state,
      }, null, 2));
      return;
    }
    localApi = await startAgentYouLocalApiServer({
      config,
      logger: createSchedulerLogger(),
      onActiveChatConfigUpdate: async () => {
        await scheduler.replaceJobsById(
          ["heartbeat.tick"],
          runtimeJobs.heartbeatJobs(),
        );
      },
      readiness: async () => {
        const schedulerReadiness = scheduler.getReadiness();
        return {
          ok: schedulerReadiness.ready,
          scheduler: schedulerReadiness,
        };
      },
    });
    console.log(JSON.stringify({
      ok: true,
      mode: "daemon",
      now: beijingIsoLike(),
      scheduler: config.scheduler,
      localApi: localApi.started ? { host: localApi.host, port: localApi.port } : { started: false },
      jobs: scheduler.jobs.map((job) => ({ id: job.id, name: job.name, schedule: job.schedule })),
      provider: config.llm.provider,
    }, null, 2));
    scheduler.start();
    while (config.daemon.enabled && !shutdownRequested) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(config.scheduler.tickIntervalMs, 1000)));
    }
  } finally {
    for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
    await shutdown();
    process.removeListener("exit", releaseLockSync);
    if (requestedSignal) process.exitCode = requestedSignal === "SIGINT" ? 130 : 143;
  }
}

await main();
