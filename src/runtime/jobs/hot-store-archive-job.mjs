import fs from "node:fs/promises";
import path from "node:path";

import { paths } from "../../core/config/project-paths.mjs";
import { withFileLock } from "../../core/runtime/file-lock.mjs";
import { readJsonIfExists, writeJsonFile } from "../../core/storage/text-file.mjs";
import { beijingSemanticDateKey } from "../../core/time/beijing-time.mjs";

const PROMISE_TERMINAL = new Set(["done", "dead"]);
const TOOL_TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

function archiveDate(item, now) {
  for (const value of [item?.doneAt, item?.failedAt, item?.finishedAt, item?.updatedAt, item?.createdAt]) {
    const ms = Date.parse(String(value || ""));
    if (Number.isFinite(ms)) return beijingSemanticDateKey(new Date(ms));
  }
  return beijingSemanticDateKey(now);
}

async function archiveStore({ filePath, archiveRoot, key, terminalStatuses, now }) {
  return withFileLock(filePath, async () => {
    const store = await readJsonIfExists(filePath, { version: 1, [key]: [] });
    const items = Array.isArray(store?.[key]) ? store[key] : [];
    const terminal = items.filter((item) => terminalStatuses.has(String(item?.status || "")));
    if (terminal.length === 0) return 0;
    const groups = new Map();
    for (const item of terminal) {
      const day = archiveDate(item, now);
      if (!groups.has(day)) groups.set(day, []);
      groups.get(day).push(item);
    }
    for (const [day, values] of groups) {
      const archivePath = path.join(archiveRoot, `${day}.json`);
      const archive = await readJsonIfExists(archivePath, { version: 1, items: [] });
      const byId = new Map((Array.isArray(archive.items) ? archive.items : []).map((item) => [String(item.id), item]));
      for (const item of values) byId.set(String(item.id), item);
      await writeJsonFile(archivePath, { version: 1, items: [...byId.values()] });
    }
    const terminalIds = new Set(terminal.map((item) => String(item.id)));
    await writeJsonFile(filePath, {
      ...store,
      [key]: items.filter((item) => !terminalIds.has(String(item.id))),
    });
    return terminal.length;
  });
}

async function pruneArchives(archiveRoot, now, retentionDays) {
  let entries;
  try {
    entries = await fs.readdir(archiveRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
  const cutoffMs = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !/^\d{4}-\d{2}-\d{2}\.json$/.test(entry.name)) continue;
    const dayEndMs = Date.parse(`${entry.name.slice(0, 10)}T23:59:59+08:00`);
    if (!Number.isFinite(dayEndMs) || dayEndMs >= cutoffMs) continue;
    const target = path.resolve(archiveRoot, entry.name);
    const root = path.resolve(archiveRoot);
    if (path.dirname(target) !== root) throw new Error("archive prune target escaped archive root");
    await fs.rm(target, { force: true });
    count += 1;
  }
  return count;
}

export class HotStoreArchiveJobRunner {
  constructor({
    promisePath = paths.chatPromises,
    toolTaskPath = paths.toolTasks,
    promiseArchiveRoot = path.join(paths.runtime, "chat", "promise-archive"),
    toolArchiveRoot = path.join(paths.runtime, "tools", "task-archive"),
    retentionDays = 90,
  } = {}) {
    this.promisePath = promisePath;
    this.toolTaskPath = toolTaskPath;
    this.promiseArchiveRoot = promiseArchiveRoot;
    this.toolArchiveRoot = toolArchiveRoot;
    this.retentionDays = Math.max(1, Number(retentionDays) || 90);
  }

  async run({ scheduledAt = new Date() } = {}) {
    const now = scheduledAt instanceof Date ? scheduledAt : new Date(scheduledAt);
    const promiseArchivedCount = await archiveStore({
      filePath: this.promisePath,
      archiveRoot: this.promiseArchiveRoot,
      key: "promises",
      terminalStatuses: PROMISE_TERMINAL,
      now,
    });
    const toolArchivedCount = await archiveStore({
      filePath: this.toolTaskPath,
      archiveRoot: this.toolArchiveRoot,
      key: "tasks",
      terminalStatuses: TOOL_TERMINAL,
      now,
    });
    const promisePrunedCount = await pruneArchives(this.promiseArchiveRoot, now, this.retentionDays);
    const toolPrunedCount = await pruneArchives(this.toolArchiveRoot, now, this.retentionDays);
    return { promiseArchivedCount, toolArchivedCount, promisePrunedCount, toolPrunedCount };
  }
}

export function createHotStoreArchiveJobs({ runner }) {
  return [{
    id: "stores.archive.terminal",
    name: "热存储终态归档",
    enabled: true,
    schedule: { kind: "interval", everyMs: 60 * 60 * 1000 },
    run: ({ scheduledAt }) => runner.run({ scheduledAt }),
  }];
}
