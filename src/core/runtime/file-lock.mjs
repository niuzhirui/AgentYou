import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

const heldFileLocks = new AsyncLocalStorage();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readOwner(lockDir) {
  try {
    return JSON.parse(await fs.readFile(path.join(lockDir, "owner.json"), "utf8"));
  } catch {
    return null;
  }
}

async function removeStaleLock(lockDir, staleDir) {
  try {
    await fs.rename(lockDir, staleDir);
  } catch {
    return false;
  }
  await fs.rm(staleDir, { recursive: true, force: true });
  return true;
}

async function acquireDirectoryLock(lockDir, {
  timeoutMs = 10_000,
  staleMs = 120_000,
  retryMs = 50,
  owner = {},
} = {}) {
  const token = randomUUID();
  await fs.mkdir(path.dirname(lockDir), { recursive: true });
  const started = Date.now();

  while (Date.now() - started <= timeoutMs) {
    try {
      await fs.mkdir(lockDir);
      await fs.writeFile(path.join(lockDir, "owner.json"), JSON.stringify({
        ...owner,
        token,
        pid: process.pid,
        createdAt: new Date().toISOString(),
      }, null, 2), "utf8");
      return { token, lockDir };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const stat = await fs.stat(lockDir).catch(() => null);
      const ageMs = stat ? Date.now() - stat.mtimeMs : 0;
      const existing = await readOwner(lockDir);
      if (!existing?.pid && ageMs < 5_000) {
        await sleep(retryMs);
        continue;
      }
      if (ageMs >= staleMs) {
        const staleDir = `${lockDir}.stale-${process.pid}-${Date.now()}`;
        if (await removeStaleLock(lockDir, staleDir)) continue;
      }
      await sleep(retryMs);
    }
  }

  throw new Error(`Timed out acquiring file lock: ${lockDir}`);
}

async function releaseDirectoryLock(lock) {
  const owner = await readOwner(lock.lockDir);
  if (owner?.token !== lock.token) return;
  await fs.rm(lock.lockDir, { recursive: true, force: true });
}

function releaseDirectoryLockSync(lock) {
  try {
    const raw = fsSync.readFileSync(path.join(lock.lockDir, "owner.json"), "utf8");
    const owner = JSON.parse(raw);
    if (owner?.token === lock.token) fsSync.rmSync(lock.lockDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup for process exit handlers.
  }
}

export async function withFileLock(filePath, fn, options = {}) {
  const lockKey = path.resolve(filePath);
  const inheritedLocks = heldFileLocks.getStore();
  const inheritedLock = inheritedLocks?.get(lockKey);
  if (inheritedLock && !inheritedLock.released) {
    return fn();
  }

  const lock = await acquireDirectoryLock(`${lockKey}.lock`, {
    ...options,
    owner: {
      kind: "file",
      target: lockKey,
      ...(options.owner || {}),
    },
  });
  const activeLock = { ...lock, released: false };
  const nextLocks = new Map(inheritedLocks || []);
  nextLocks.set(lockKey, activeLock);
  try {
    return await heldFileLocks.run(nextLocks, fn);
  } finally {
    activeLock.released = true;
    await releaseDirectoryLock(lock);
  }
}

export class InstanceAlreadyRunningError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "InstanceAlreadyRunningError";
    this.details = details;
  }
}

export function isPidAlive(pid) {
  const value = Number.parseInt(String(pid || ""), 10);
  if (!Number.isFinite(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

export async function acquireSingleInstanceLock(lockDir, { name = "process" } = {}) {
  await fs.mkdir(path.dirname(lockDir), { recursive: true });
  while (true) {
    try {
      const lock = await acquireDirectoryLock(lockDir, {
        timeoutMs: 1,
        staleMs: 24 * 60 * 60 * 1000,
        owner: { kind: "single-instance", name },
      });
      return {
        lockDir,
        release: () => releaseDirectoryLock(lock),
        releaseSync: () => releaseDirectoryLockSync(lock),
      };
    } catch (error) {
      const owner = await readOwner(lockDir);
      if (isPidAlive(owner?.pid)) {
        throw new InstanceAlreadyRunningError(`${name} is already running.`, {
          lockDir,
          pid: owner.pid,
          createdAt: owner.createdAt || null,
        });
      }
      const staleDir = `${lockDir}.stale-${process.pid}-${Date.now()}`;
      if (await removeStaleLock(lockDir, staleDir)) continue;
      throw error;
    }
  }
}
