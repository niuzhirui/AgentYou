import { paths } from "../core/config/project-paths.mjs";
import { loadConfig } from "../core/config/load-config.mjs";
import { parseArgs } from "../core/cli/args.mjs";
import { readProviderState } from "../providers/provider-state.mjs";
import { providerSelectionDisplayName } from "../providers/provider-switch.mjs";
import { beijingDateKeyOffset, beijingIsoLike, beijingSemanticDateKey } from "../core/time/beijing-time.mjs";
import { readJsonIfExists, readTextIfExists } from "../core/storage/text-file.mjs";
import { loadPersona } from "../persona/base/load-persona.mjs";
import { dailyLogPath, dailyPlanPath } from "../persona/memory/daily/daily-plan-store.mjs";

function summarizeSchedulerJobs(jobs = {}) {
  return Object.values(jobs).map((job) => ({
    id: job.id || "",
    name: job.name || "",
    enabled: job.enabled !== false,
    status: job.lastStatus || "never-run",
    lastStartedAt: job.lastStartedAt || null,
    lastFinishedAt: job.lastFinishedAt || null,
    durationMs: Number.isFinite(job.lastDurationMs) ? job.lastDurationMs : null,
    errorCode: normalizeErrorCode(job.lastResult?.errorCode || job.lastError),
    counters: job.lastResult?.counters || {},
  }));
}

function normalizeErrorCode(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(text) ? text : "JOB_ERROR";
}

const args = parseArgs();
if (args.provider) process.env.AGENTYOU_LLM_PROVIDER = args.provider;
const verbose = args.verbose === true || String(args.verbose || "").toLowerCase() === "true";

const config = loadConfig();
const [providerState, schedulerState] = await Promise.all([
  readProviderState(),
  readJsonIfExists(paths.schedulerState, null),
]);
const schedulerJobs = summarizeSchedulerJobs(schedulerState?.jobs || {});

const output = {
  ok: true,
  project: "AgentYou",
  now: beijingIsoLike(),
  providers: {
    main: providerSelectionDisplayName({
      provider: providerState.provider || config.llm.provider,
      model: providerState.model || "",
    }),
    chat: providerSelectionDisplayName(providerState.chat || {}),
  },
  daemon: {
    enabled: config.daemon.enabled,
  },
  localApi: {
    enabled: config.server.enabled,
    host: config.server.host,
    port: config.server.port,
    tokenConfigured: Boolean(config.server.token),
  },
  scheduler: schedulerState ? {
    enabled: schedulerState.enabled,
    startedAt: schedulerState.startedAt || null,
    stoppingAt: schedulerState.stoppingAt || null,
    stoppedAt: schedulerState.stoppedAt || null,
    lastTickAt: schedulerState.lastTickAt || null,
    tickCount: schedulerState.tickCount || 0,
    jobCount: schedulerState.jobCount || schedulerJobs.length,
    runningJobCount: schedulerJobs.filter((job) => job.status === "running").length,
    failedJobCount: schedulerJobs.filter((job) => ["error", "failed", "interrupted"].includes(job.status)).length,
    hasError: Boolean(schedulerState.lastError),
  } : null,
};

if (verbose) {
  const persona = await loadPersona();
  const today = beijingSemanticDateKey();
  const yesterday = beijingDateKeyOffset(today, -1);
  const [lifePlan, userPlan, dailyLog] = await Promise.all([
    readTextIfExists(dailyPlanPath("life", today), ""),
    readTextIfExists(dailyPlanPath("user", today), ""),
    readTextIfExists(dailyLogPath(yesterday), ""),
  ]);
  output.details = {
    providerState: {
      provider: providerState.provider || "",
      model: providerState.model || "",
      chat: {
        provider: providerState.chat?.provider || "",
        model: providerState.chat?.model || "",
      },
    },
    schedulerJobs,
    paths: {
      projectRoot: paths.projectRoot,
      runtime: paths.runtime,
    },
    personaChars: {
      identity: persona.identity.length,
      style: persona.style.length,
      lifeTaste: persona.lifeTaste.length,
      user: persona.user.length,
      userTaste: persona.userTaste.length,
    },
    runtimeChars: {
      lifePlan: lifePlan.length,
      userPlan: userPlan.length,
      dailyLog: dailyLog.length,
    },
  };
}

console.log(JSON.stringify(output, null, 2));
