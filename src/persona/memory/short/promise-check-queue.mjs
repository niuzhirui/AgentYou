import fs from "node:fs/promises";
import path from "node:path";

import { withFileLock } from "../../../core/runtime/file-lock.mjs";
import { appendRunLog } from "../../../core/runtime/run-logger.mjs";
import { readJsonIfExists, writeJsonFile } from "../../../core/storage/text-file.mjs";
import { beijingIsoLike, beijingSemanticDateKey } from "../../../core/time/beijing-time.mjs";
import { PROMISE_CHECK_TASK_DIR, recordPromisesFromReply } from "./promise-check.mjs";

const MAX_ATTEMPTS = 5;
const DEFAULT_LEASE_MS = 15 * 60 * 1000;
const DEFAULT_ARCHIVE_DAYS = 90;

function compactError(error) {
  return String(error?.stack || error?.message || error || "promise check failed").slice(0, 2000);
}

function retryDelayMs(attempts) {
  return Math.min(30 * 60_000, 60_000 * (2 ** Math.max(0, Number(attempts || 1) - 1)));
}

function taskDue(task, nowMs) {
  if (["pending", "failed"].includes(task?.status)) return true;
  if (task?.status === "retry") {
    const nextAttemptMs = Date.parse(String(task.nextAttemptAt || ""));
    return !Number.isFinite(nextAttemptMs) || nextAttemptMs <= nowMs;
  }
  if (["processing", "running"].includes(task?.status)) {
    const leaseExpiresMs = Date.parse(String(task.leaseExpiresAt || ""));
    return !Number.isFinite(leaseExpiresMs) || leaseExpiresMs <= nowMs;
  }
  return false;
}

async function listTaskPaths(taskDir) {
  let entries;
  try {
    entries = await fs.readdir(taskDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => path.join(taskDir, entry.name))
    .sort();
}

async function claimTask(taskPath, { now, leaseMs }) {
  let claimed = null;
  await withFileLock(taskPath, async () => {
    const task = await readJsonIfExists(taskPath, null);
    if (!task || !taskDue(task, now.getTime())) return;
    const attempts = Math.max(0, Number(task.attempts) || 0) + 1;
    claimed = {
      ...task,
      status: "processing",
      attempts,
      startedAt: beijingIsoLike(now),
      leaseExpiresAt: new Date(now.getTime() + leaseMs).toISOString(),
      nextAttemptAt: null,
      lastError: null,
    };
    await writeJsonFile(taskPath, claimed);
  });
  return claimed;
}

async function finishTask(taskPath, task, update) {
  let finished = null;
  await withFileLock(taskPath, async () => {
    const current = await readJsonIfExists(taskPath, null);
    if (!current || current.id !== task.id || Number(current.attempts || 0) !== Number(task.attempts || 0)) return;
    finished = { ...current, ...update, leaseExpiresAt: null };
    await writeJsonFile(taskPath, finished);
  });
  return finished;
}

async function archiveTerminalTask(taskPath, task, { taskDir, now }) {
  if (!task || !["done", "dead"].includes(task.status)) return false;
  const day = beijingSemanticDateKey(now);
  const archivePath = path.join(taskDir, "archive", day, `${task.id}.json`);
  const receiptPath = path.join(taskDir, "receipts", `${task.id}.json`);
  await writeJsonFile(archivePath, task);
  await writeJsonFile(receiptPath, {
    version: 1,
    taskId: task.id,
    status: task.status,
    archivedAt: beijingIsoLike(now),
    archivePath: path.relative(taskDir, archivePath).replaceAll("\\", "/"),
  });
  await fs.rm(taskPath, { force: true });
  return true;
}

async function pruneArchive(taskDir, { now, retentionDays }) {
  const archiveRoot = path.join(taskDir, "archive");
  let entries;
  try {
    entries = await fs.readdir(archiveRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
  const cutoffMs = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
  let removedCount = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue;
    const dayEndMs = Date.parse(`${entry.name}T23:59:59+08:00`);
    if (!Number.isFinite(dayEndMs) || dayEndMs >= cutoffMs) continue;
    await fs.rm(path.join(archiveRoot, entry.name), { recursive: true, force: true });
    removedCount += 1;
  }
  return removedCount;
}

export class PromiseCheckTaskRunner {
  constructor({
    providerFactory,
    taskDir = PROMISE_CHECK_TASK_DIR,
    promiseStorePath = undefined,
    maxTasksPerRun = 3,
    leaseMs = DEFAULT_LEASE_MS,
    archiveRetentionDays = DEFAULT_ARCHIVE_DAYS,
  } = {}) {
    this.providerFactory = providerFactory;
    this.taskDir = taskDir;
    this.promiseStorePath = promiseStorePath;
    this.maxTasksPerRun = Math.max(1, Number(maxTasksPerRun) || 3);
    this.leaseMs = Math.max(60_000, Number(leaseMs) || DEFAULT_LEASE_MS);
    this.archiveRetentionDays = Math.max(1, Number(archiveRetentionDays) || DEFAULT_ARCHIVE_DAYS);
  }

  async processTask(taskPath, now) {
    const existing = await readJsonIfExists(taskPath, null);
    if (["done", "dead"].includes(existing?.status)) {
      await archiveTerminalTask(taskPath, existing, { taskDir: this.taskDir, now });
      return { status: "archived" };
    }
    const task = await claimTask(taskPath, { now, leaseMs: this.leaseMs });
    if (!task) return { status: "skipped" };
    try {
      const provider = await this.providerFactory(task);
      const result = await recordPromisesFromReply({
        provider,
        sessionId: task.sessionId,
        channel: task.channel || "local",
        userText: task.userText || "",
        assistantText: task.assistantText || "",
        triggerText: task.triggerText || "",
        sourceEventIds: Array.isArray(task.sourceEventIds) ? task.sourceEventIds : [],
        now: new Date(task.createdAt || now),
        promiseStorePath: this.promiseStorePath,
      });
      if (result.error) throw new Error(result.error);
      const finished = await finishTask(taskPath, task, {
        status: "done",
        finishedAt: beijingIsoLike(now),
        result: {
          checked: result.checked,
          createdCount: result.created?.length || 0,
          provider: result.provider || "",
          model: result.model || "",
          usage: result.usage || null,
          usageBreakdown: result.usageBreakdown || [],
          durationMs: result.durationMs || 0,
          error: null,
        },
      });
      if (finished) await archiveTerminalTask(taskPath, finished, { taskDir: this.taskDir, now });
      await appendRunLog("promise_check_async_finished", {
        taskId: task.id,
        sessionId: task.sessionId,
        channel: task.channel || "local",
        createdCount: result.created?.length || 0,
      });
      return { status: "done", createdCount: result.created?.length || 0 };
    } catch (error) {
      const dead = task.attempts >= MAX_ATTEMPTS;
      const finished = await finishTask(taskPath, task, {
        status: dead ? "dead" : "retry",
        finishedAt: dead ? beijingIsoLike(now) : null,
        nextAttemptAt: dead ? null : new Date(now.getTime() + retryDelayMs(task.attempts)).toISOString(),
        lastError: compactError(error),
      });
      if (dead && finished) await archiveTerminalTask(taskPath, finished, { taskDir: this.taskDir, now });
      await appendRunLog(dead ? "promise_check_async_dead" : "promise_check_async_retry", {
        taskId: task.id,
        sessionId: task.sessionId,
        channel: task.channel || "local",
        attempts: task.attempts,
        nextAttemptAt: finished?.nextAttemptAt || null,
        error: String(error?.message || error),
      });
      return { status: dead ? "dead" : "retry" };
    }
  }

  async run({ scheduledAt = new Date() } = {}) {
    const now = scheduledAt instanceof Date ? scheduledAt : new Date(scheduledAt);
    const counters = { processedCount: 0, doneCount: 0, retryCount: 0, deadCount: 0, archivedCount: 0 };
    const dueTaskPaths = [];
    for (const taskPath of await listTaskPaths(this.taskDir)) {
      const task = await readJsonIfExists(taskPath, null);
      if (["done", "dead"].includes(task?.status) && counters.archivedCount < 100) {
        if (await archiveTerminalTask(taskPath, task, { taskDir: this.taskDir, now })) {
          counters.processedCount += 1;
          counters.archivedCount += 1;
        }
        continue;
      }
      if (dueTaskPaths.length < this.maxTasksPerRun && taskDue(task, now.getTime())) dueTaskPaths.push(taskPath);
    }
    for (const taskPath of dueTaskPaths) {
      const result = await this.processTask(taskPath, now);
      if (result.status === "skipped") continue;
      counters.processedCount += 1;
      if (result.status === "done") counters.doneCount += 1;
      if (result.status === "retry") counters.retryCount += 1;
      if (result.status === "dead") counters.deadCount += 1;
      if (result.status === "archived") counters.archivedCount += 1;
    }
    counters.prunedArchiveCount = await pruneArchive(this.taskDir, {
      now,
      retentionDays: this.archiveRetentionDays,
    });
    return counters;
  }
}
