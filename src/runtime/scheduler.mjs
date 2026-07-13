import { randomUUID } from "node:crypto";
import { readJsonIfExists, writeJsonFile } from "../core/storage/text-file.mjs";
import { BEIJING_TIME_ZONE } from "../core/time/beijing-time.mjs";

const DEFAULT_STATE = {
  version: 2,
  instanceId: null,
  enabled: true,
  startedAt: null,
  stoppingAt: null,
  stoppedAt: null,
  lastTickAt: null,
  tickCount: 0,
  jobCount: 0,
  jobs: {},
  lastError: null,
  recoveredLeaseCount: 0,
};

const COUNTER_KEY_PATTERN = /(?:count|total)$/i;

function jsonSnapshot(value) {
  return JSON.parse(JSON.stringify(value));
}

function errorMessage(error) {
  return String(error?.message || error || "Unknown scheduler error").slice(0, 1000);
}

function errorCode(error, fallback = "JOB_FAILED") {
  const normalized = String(error?.code || fallback)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return normalized || fallback;
}

function resultCounters(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return {};
  const counters = {};
  for (const [key, value] of Object.entries(result)) {
    if (!COUNTER_KEY_PATTERN.test(key) || !Number.isFinite(value)) continue;
    counters[key] = value;
  }
  return counters;
}

function jobResultSummary({ status, startedAt, finishedAt = null, durationMs = null, result = null, errorCode: resultErrorCode = null }) {
  return {
    status,
    startedAt: startedAt || null,
    finishedAt: finishedAt || null,
    durationMs: Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : null,
    counters: resultCounters(result),
    errorCode: resultErrorCode || null,
  };
}

function hasFixedJobResultShape(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 6
    && ["status", "startedAt", "finishedAt", "durationMs", "counters", "errorCode"]
      .every((key) => Object.hasOwn(value, key));
}

function interruptedDurationMs(startedAt, finishedAt) {
  const startedMs = Date.parse(startedAt || "");
  const finishedMs = Date.parse(finishedAt || "");
  if (!Number.isFinite(startedMs) || !Number.isFinite(finishedMs)) return null;
  return Math.max(0, finishedMs - startedMs);
}

function sanitizeInterval(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1000) return 30_000;
  return parsed;
}

function localDateParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const hour = map.hour === "24" ? "00" : map.hour;
  return {
    dateKey: `${map.year}-${map.month}-${map.day}`,
    minuteOfDay: Number.parseInt(hour, 10) * 60 + Number.parseInt(map.minute, 10),
  };
}

function parseTimeToMinute(value) {
  const match = String(value || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) throw new Error(`Invalid daily schedule time: ${value}`);
  const hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) throw new Error(`Invalid daily schedule time: ${value}`);
  return hour * 60 + minute;
}

function intervalMsForJob(job) {
  const everyMs = Number.parseInt(job.schedule?.everyMs, 10);
  if (!Number.isFinite(everyMs) || everyMs < 1000) {
    throw new Error(`Invalid interval schedule everyMs for job ${job.id}: ${job.schedule?.everyMs}`);
  }
  return everyMs;
}

function alignNextRunAtMs({ dueAtMs, intervalMs, nowMs }) {
  let nextRunAtMs = dueAtMs + intervalMs;
  if (nextRunAtMs <= nowMs) {
    const missed = Math.floor((nowMs - nextRunAtMs) / intervalMs) + 1;
    nextRunAtMs += missed * intervalMs;
  }
  return nextRunAtMs;
}

function latestRunMs(jobState) {
  for (const value of [jobState.lastStartedAt, jobState.lastFinishedAt]) {
    const parsed = Date.parse(value || "");
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function rescheduleChangedIntervalJob(job, jobState, now) {
  const intervalMs = intervalMsForJob(job);
  const nowMs = now.getTime();
  const lastRunAtMs = latestRunMs(jobState);
  const nextRunAtMs = lastRunAtMs == null ? nowMs : Math.max(nowMs, lastRunAtMs + intervalMs);
  jobState.nextRunAtMs = nextRunAtMs;
  jobState.nextRunAt = new Date(nextRunAtMs).toISOString();
}

function intervalJobDueNow(job, now) {
  const intervalMs = intervalMsForJob(job);
  const jobState = job.state || {};
  const nowMs = now.getTime();
  if (!Number.isFinite(Number(jobState.nextRunAtMs))) {
    jobState.nextRunAtMs = nowMs;
    jobState.nextRunAt = now.toISOString();
    return true;
  }
  return nowMs >= Number(jobState.nextRunAtMs);
}

function dailyJobDueNow(job, now) {
  const timeZone = job.schedule.timeZone || BEIJING_TIME_ZONE;
  const { dateKey, minuteOfDay } = localDateParts(now, timeZone);
  const scheduledMinute = parseTimeToMinute(job.schedule.time);
  if ((job.state || {}).lastRunDateKey === dateKey) return false;
  const elapsedMs = (minuteOfDay - scheduledMinute) * 60_000;
  if (job.schedule.allowLate === true) return elapsedMs >= 0;
  const dueWindowMs = Math.max(60_000, Number.parseInt(job.schedule.dueWindowMs ?? 600_000, 10));
  return elapsedMs >= 0 && elapsedMs <= dueWindowMs;
}

function jobDueNow(job, now) {
  if (!job?.enabled) return false;
  if (job.schedule?.kind === "interval") return intervalJobDueNow(job, now);
  if (job.schedule?.kind === "daily") return dailyJobDueNow(job, now);
  return false;
}

export class AgentYouScheduler {
  constructor({ statePath, logger, options = {}, jobs = [], now = () => new Date() }) {
    this.statePath = statePath;
    this.logger = logger;
    this.options = {
      enabled: options.enabled !== false,
      tickIntervalMs: sanitizeInterval(options.tickIntervalMs),
    };
    this.now = now;
    this.jobs = jobs;
    this.instanceId = randomUUID();
    this.timer = null;
    this.state = null;
    this.ticking = false;
    this.tickPromise = null;
    this.inFlightJobs = new Map();
    this.persistQueue = Promise.resolve();
    this.stopping = false;
    this.stopped = false;
  }

  async init() {
    const saved = await readJsonIfExists(this.statePath, DEFAULT_STATE);
    const initializedAt = this.now().toISOString();
    const recoveredLeases = [];
    this.state = {
      ...DEFAULT_STATE,
      ...saved,
      version: DEFAULT_STATE.version,
      instanceId: this.instanceId,
      enabled: this.options.enabled,
      jobCount: this.jobs.length,
      jobs: {},
      lastError: null,
      stoppingAt: null,
      recoveredLeaseCount: 0,
    };
    for (const job of this.jobs) {
      const jobState = {
        ...((saved.jobs || {})[job.id] || {}),
        id: job.id,
        name: job.name,
        enabled: job.enabled !== false,
        schedule: job.schedule,
      };
      if (jobState.lastResult != null && !hasFixedJobResultShape(jobState.lastResult)) {
        const legacyResult = jobState.lastResult;
        jobState.lastResult = jobResultSummary({
          status: jobState.lastStatus || "unknown",
          startedAt: jobState.lastStartedAt || null,
          finishedAt: jobState.lastFinishedAt || null,
          durationMs: jobState.lastDurationMs,
          result: legacyResult,
          errorCode: ["error", "failed"].includes(jobState.lastStatus) ? "LEGACY_JOB_ERROR" : null,
        });
      }
      jobState.lastError = ["error", "failed"].includes(jobState.lastStatus)
        ? (jobState.lastResult?.errorCode || "JOB_FAILED")
        : null;
      if (jobState.lease || jobState.lastStatus === "running") {
        const startedAt = jobState.lease?.startedAt || jobState.lastStartedAt || null;
        jobState.lastFinishedAt = initializedAt;
        jobState.lastStatus = "interrupted";
        jobState.lastError = "STALE_LEASE";
        jobState.lastResult = jobResultSummary({
          status: "interrupted",
          startedAt,
          finishedAt: initializedAt,
          durationMs: interruptedDurationMs(startedAt, initializedAt),
          errorCode: "STALE_LEASE",
        });
        delete jobState.lease;
        recoveredLeases.push(job.id);
      }
      this.state.jobs[job.id] = jobState;
      job.state = jobState;
    }
    this.state.recoveredLeaseCount = recoveredLeases.length;
    await this.persist();
    await this.logger?.event?.("scheduler_initialized", {
      enabled: this.state.enabled,
      tickIntervalMs: this.options.tickIntervalMs,
      jobCount: this.state.jobCount,
      recoveredLeaseCount: recoveredLeases.length,
    });
    if (recoveredLeases.length > 0) {
      await this.logger?.event?.("scheduler_stale_leases_recovered", {
        jobIds: recoveredLeases,
        count: recoveredLeases.length,
      });
    }
  }

  async persist() {
    const snapshot = jsonSnapshot(this.state);
    const write = this.persistQueue
      .catch(() => undefined)
      .then(() => writeJsonFile(this.statePath, snapshot));
    this.persistQueue = write;
    await write;
  }

  async replaceJobsById(ids, nextJobs = []) {
    const idSet = new Set(ids);
    const replacementIds = new Set(nextJobs.map((job) => job.id));
    this.jobs = [
      ...this.jobs.filter((job) => !idSet.has(job.id)),
      ...nextJobs,
    ];
    if (!this.state) return;
    for (const id of idSet) {
      if (!replacementIds.has(id)) delete this.state.jobs[id];
    }
    for (const job of nextJobs) {
      const saved = this.state.jobs[job.id] || {};
      const scheduleChanged = JSON.stringify(saved.schedule || null) !== JSON.stringify(job.schedule || null);
      const jobState = {
        ...saved,
        id: job.id,
        name: job.name,
        enabled: job.enabled !== false,
        schedule: job.schedule,
      };
      if (scheduleChanged) {
        if (job.schedule?.kind === "interval") {
          rescheduleChangedIntervalJob(job, jobState, this.now());
        } else {
          delete jobState.nextRunAtMs;
          delete jobState.nextRunAt;
        }
      }
      this.state.jobs[job.id] = jobState;
      job.state = jobState;
    }
    this.state.jobCount = this.jobs.length;
    await this.persist();
    await this.logger?.event?.("scheduler_jobs_reloaded", {
      jobIds: [...idSet],
      jobCount: this.state.jobCount,
    });
  }

  start() {
    if (!this.options.enabled || this.timer) return;
    if (!this.state) throw new Error("Scheduler must be initialized before start().");
    this.stopping = false;
    this.stopped = false;
    this.state.instanceId = this.instanceId;
    this.state.startedAt = this.now().toISOString();
    this.state.stoppingAt = null;
    this.state.stoppedAt = null;
    this.state.lastError = null;
    void this.persist().catch((error) => {
      this.state.lastError = errorMessage(error);
    });
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.tickIntervalMs);
    this.timer.unref?.();
    void this.tick();
    void this.emit("scheduler_started", {
      tickIntervalMs: this.options.tickIntervalMs,
      jobCount: this.state.jobCount,
    });
  }

  async tick() {
    if (!this.options.enabled || this.stopping || this.stopped) {
      return { ok: true, dispatchedJobIds: [], skippedReason: "scheduler-not-running" };
    }
    if (this.ticking) {
      return { ok: true, dispatchedJobIds: [], skippedReason: "tick-in-progress" };
    }
    this.ticking = true;
    const operation = this.performTick();
    this.tickPromise = operation;
    try {
      return await operation;
    } catch (error) {
      this.state.lastError = errorMessage(error);
      await this.persist().catch(() => undefined);
      await this.emit("scheduler_failed", { error: this.state.lastError });
      return { ok: false, dispatchedJobIds: [], error: this.state.lastError };
    } finally {
      this.ticking = false;
      if (this.tickPromise === operation) this.tickPromise = null;
    }
  }

  async performTick() {
    this.state.lastTickAt = this.now().toISOString();
    this.state.tickCount = Number(this.state.tickCount || 0) + 1;
    this.state.jobCount = this.jobs.length;
    this.state.lastError = null;
    const now = this.now();
    const dueJobs = this.jobs.filter((job) => jobDueNow(job, now));
    await this.persist();
    if (this.stopping || this.stopped) {
      return { ok: true, dispatchedJobIds: [], skippedReason: "scheduler-stopping" };
    }
    const dispatchedJobIds = [];
    const inFlightJobIds = [];
    for (const job of dueJobs) {
      if (this.launchJob(job, now)) dispatchedJobIds.push(job.id);
      else inFlightJobIds.push(job.id);
    }
    return { ok: true, dispatchedJobIds, inFlightJobIds };
  }

  launchJob(job, scheduledAt) {
    if (this.inFlightJobs.has(job.id)) return false;
    const lease = {
      id: randomUUID(),
      instanceId: this.instanceId,
      startedAt: this.now().toISOString(),
    };
    const entry = {
      jobId: job.id,
      name: job.name,
      startedAt: lease.startedAt,
      leaseId: lease.id,
      promise: null,
    };
    entry.promise = Promise.resolve()
      .then(() => this.runJob(job, scheduledAt, lease))
      .catch(async (error) => {
        this.state.lastError = errorMessage(error);
        await this.emit("scheduler_job_dispatch_failed", {
          jobId: job.id,
          name: job.name,
          error: this.state.lastError,
        });
      })
      .finally(() => {
        if (this.inFlightJobs.get(job.id) === entry) this.inFlightJobs.delete(job.id);
      });
    this.inFlightJobs.set(job.id, entry);
    return true;
  }

  async runJob(job, scheduledAt, lease) {
    const dateKey = job.schedule?.kind === "daily"
      ? localDateParts(scheduledAt, job.schedule?.timeZone || BEIJING_TIME_ZONE).dateKey
      : null;
    const startedAt = lease.startedAt;
    const started = performance.now();
    try {
      const jobState = this.state.jobs[job.id];
      if (!jobState) return;
      jobState.lastStartedAt = startedAt;
      if (dateKey) jobState.lastStartedDateKey = dateKey;
      if (job.schedule?.kind === "interval") {
        const intervalMs = intervalMsForJob(job);
        const dueAtMs = Number.isFinite(Number(jobState.nextRunAtMs))
          ? Number(jobState.nextRunAtMs)
          : scheduledAt.getTime();
        const nextRunAtMs = alignNextRunAtMs({ dueAtMs, intervalMs, nowMs: scheduledAt.getTime() });
        jobState.nextRunAtMs = nextRunAtMs;
        jobState.nextRunAt = new Date(nextRunAtMs).toISOString();
      }
      jobState.lastStatus = "running";
      jobState.lastError = null;
      jobState.lease = lease;
      jobState.lastResult = jobResultSummary({ status: "running", startedAt });
      await this.persist();
      await this.emit("scheduler_job_started", { jobId: job.id, name: job.name, leaseId: lease.id });

      const result = await job.run({ scheduledAt, jobId: job.id });
      const finishedAt = this.now().toISOString();
      const durationMs = Math.round(performance.now() - started);
      const currentState = this.state.jobs[job.id];
      if (currentState && currentState.lease?.id === lease.id) {
        currentState.lastFinishedAt = finishedAt;
        currentState.lastStatus = "ok";
        if (dateKey) currentState.lastRunDateKey = dateKey;
        currentState.lastDurationMs = durationMs;
        currentState.lastError = null;
        currentState.lastResult = jobResultSummary({
          status: "ok",
          startedAt,
          finishedAt,
          durationMs,
          result,
        });
        delete currentState.lease;
        await this.persist();
      }
      await this.emit("scheduler_job_finished", {
        jobId: job.id,
        name: job.name,
        durationMs,
        result: jobResultSummary({ status: "ok", startedAt, finishedAt, durationMs, result }),
      });
    } catch (error) {
      const finishedAt = this.now().toISOString();
      const durationMs = Math.round(performance.now() - started);
      const message = errorMessage(error);
      const code = errorCode(error);
      const currentState = this.state.jobs[job.id];
      if (currentState && currentState.lease?.id === lease.id) {
        currentState.lastFinishedAt = finishedAt;
        currentState.lastStatus = "error";
        currentState.lastDurationMs = durationMs;
        currentState.lastError = code;
        currentState.lastResult = jobResultSummary({
          status: "error",
          startedAt,
          finishedAt,
          durationMs,
          errorCode: code,
        });
        delete currentState.lease;
        await this.persist().catch(() => undefined);
      }
      await this.emit("scheduler_job_failed", {
        jobId: job.id,
        name: job.name,
        durationMs,
        error: message,
        errorCode: code,
      });
    }
  }

  async emit(event, payload) {
    try {
      await this.logger?.event?.(event, payload);
    } catch {
      // Telemetry failure must not change job execution semantics.
    }
  }

  async waitForIdle({ timeoutMs = 0 } = {}) {
    const wait = async () => {
      while (this.inFlightJobs.size > 0) {
        const promises = [...this.inFlightJobs.values()].map((entry) => entry.promise);
        await Promise.allSettled(promises);
      }
      return true;
    };
    const parsedTimeoutMs = Number(timeoutMs);
    if (!Number.isFinite(parsedTimeoutMs) || parsedTimeoutMs <= 0) {
      await wait();
      return { idle: true, inFlightJobIds: [] };
    }
    let timeout = null;
    const idle = await Promise.race([
      wait(),
      new Promise((resolve) => {
        timeout = setTimeout(() => resolve(false), parsedTimeoutMs);
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    return {
      idle: idle === true,
      inFlightJobIds: [...this.inFlightJobs.keys()],
    };
  }

  getReadiness({ now = this.now(), maxTickAgeMs, stuckJobAfterMs = 15 * 60 * 1000 } = {}) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    const lastTickMs = Date.parse(this.state?.lastTickAt || "");
    const tickAgeMs = Number.isFinite(nowMs) && Number.isFinite(lastTickMs)
      ? Math.max(0, nowMs - lastTickMs)
      : null;
    const tickLimitMs = Number.isFinite(Number(maxTickAgeMs))
      ? Math.max(1000, Number(maxTickAgeMs))
      : Math.max(60_000, this.options.tickIntervalMs * 3);
    const stuckLimitMs = Number.isFinite(Number(stuckJobAfterMs))
      ? Math.max(1000, Number(stuckJobAfterMs))
      : 15 * 60 * 1000;
    const inFlightJobs = [...this.inFlightJobs.values()].map((entry) => {
      const startedMs = Date.parse(entry.startedAt || "");
      const runningForMs = Number.isFinite(nowMs) && Number.isFinite(startedMs)
        ? Math.max(0, nowMs - startedMs)
        : null;
      return {
        jobId: entry.jobId,
        name: entry.name,
        startedAt: entry.startedAt,
        runningForMs,
        stuck: Number.isFinite(runningForMs) && runningForMs >= stuckLimitMs,
      };
    });
    const reasons = [];
    if (!this.state) reasons.push("scheduler_not_initialized");
    if (this.stopping) reasons.push("scheduler_stopping");
    if (this.options.enabled && this.stopped) reasons.push("scheduler_stopped");
    if (this.options.enabled && !this.stopping && !this.stopped && !this.timer) reasons.push("scheduler_not_started");
    if (this.options.enabled && this.timer && tickAgeMs == null) reasons.push("scheduler_tick_missing");
    if (this.options.enabled && this.timer && tickAgeMs != null && tickAgeMs > tickLimitMs) reasons.push("scheduler_tick_stale");
    if (this.state?.lastError) reasons.push("scheduler_error");
    const stuckJobs = inFlightJobs.filter((job) => job.stuck);
    const ready = reasons.length === 0;
    return {
      ready,
      status: ready ? (stuckJobs.length > 0 ? "degraded" : "ready") : "not-ready",
      initialized: Boolean(this.state),
      enabled: this.options.enabled,
      running: Boolean(this.timer),
      stopping: this.stopping,
      lastTickAt: this.state?.lastTickAt || null,
      tickAgeMs,
      maxTickAgeMs: tickLimitMs,
      inFlightCount: inFlightJobs.length,
      inFlightJobs,
      stuckJobs,
      recoveredLeaseCount: Number(this.state?.recoveredLeaseCount || 0),
      reasons,
    };
  }

  async stop({ waitForJobs = true, timeoutMs = 0 } = {}) {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.state) return;
    this.stopping = true;
    this.state.stoppingAt = this.now().toISOString();
    await this.persist();
    if (this.tickPromise) await this.tickPromise.catch(() => undefined);
    const idleResult = waitForJobs
      ? await this.waitForIdle({ timeoutMs })
      : { idle: this.inFlightJobs.size === 0, inFlightJobIds: [...this.inFlightJobs.keys()] };
    this.state.stoppedAt = this.now().toISOString();
    this.state.stoppingAt = null;
    if (!idleResult.idle) {
      this.state.lastError = `Scheduler stopped with active jobs: ${idleResult.inFlightJobIds.join(", ")}`;
    }
    await this.persist();
    await this.emit("scheduler_stopped", {
      tickCount: this.state.tickCount,
      jobCount: this.state.jobCount,
      idle: idleResult.idle,
      inFlightJobIds: idleResult.inFlightJobIds,
    });
    this.stopping = false;
    this.stopped = true;
    return idleResult;
  }
}
