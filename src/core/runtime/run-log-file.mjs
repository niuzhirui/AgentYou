import { appendFile, mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_RUN_LOG_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_RUN_LOG_TAIL_BYTES = 4 * 1024 * 1024;
export const DEFAULT_RUN_LOG_RETENTION_DAYS = 14;
export const DEFAULT_RUN_LOG_TOTAL_MAX_BYTES = 512 * 1024 * 1024;
export const DEFAULT_RUN_LOG_RETENTION_CHECK_INTERVAL_MS = 15 * 60 * 1000;

let rotationSequence = 0;
const lastRetentionCheckByPath = new Map();

export async function appendRotatingRunLogLine(filePath, line, {
  maxBytes = DEFAULT_RUN_LOG_MAX_BYTES,
  now = new Date(),
  retentionDays = DEFAULT_RUN_LOG_RETENTION_DAYS,
  totalMaxBytes = DEFAULT_RUN_LOG_TOTAL_MAX_BYTES,
  retentionCheckIntervalMs = DEFAULT_RUN_LOG_RETENTION_CHECK_INTERVAL_MS,
} = {}) {
  const text = String(line || "");
  await mkdir(path.dirname(filePath), { recursive: true });
  const currentSize = await fileSize(filePath);
  const lineBytes = Buffer.byteLength(text);
  let archivePath = "";
  if (currentSize > 0 && currentSize + lineBytes > positiveBytes(maxBytes, DEFAULT_RUN_LOG_MAX_BYTES)) {
    archivePath = rotatedRunLogPath(filePath, now);
    try {
      await rename(filePath, archivePath);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      archivePath = "";
    }
  }
  await appendFile(filePath, text, "utf8");
  const retention = await maybePruneRotatedRunLogs(filePath, {
    now,
    force: Boolean(archivePath),
    retentionDays,
    totalMaxBytes,
    retentionCheckIntervalMs,
  });
  return { archivePath, rotated: Boolean(archivePath), retention };
}

export async function pruneRotatedRunLogs(filePath, {
  now = new Date(),
  retentionDays = DEFAULT_RUN_LOG_RETENTION_DAYS,
  totalMaxBytes = DEFAULT_RUN_LOG_TOTAL_MAX_BYTES,
} = {}) {
  const nowMs = validDateMs(now, Date.now());
  const retentionMs = positiveNumber(retentionDays, DEFAULT_RUN_LOG_RETENTION_DAYS) * 24 * 60 * 60 * 1000;
  const totalLimit = positiveBytes(totalMaxBytes, DEFAULT_RUN_LOG_TOTAL_MAX_BYTES);
  const archives = await rotatedRunLogFiles(filePath);
  const deletedFiles = [];
  let deletedBytes = 0;
  let remaining = [];

  for (const archive of archives) {
    if (archive.mtimeMs >= nowMs - retentionMs) {
      remaining.push(archive);
      continue;
    }
    if (await removeRotatedLog(archive.path)) {
      deletedFiles.push(archive.path);
      deletedBytes += archive.size;
    }
  }

  const activeBytes = await fileSize(filePath);
  let totalBytes = activeBytes + remaining.reduce((sum, archive) => sum + archive.size, 0);
  remaining = remaining.sort((left, right) => left.mtimeMs - right.mtimeMs || left.path.localeCompare(right.path));
  for (const archive of remaining) {
    if (totalBytes <= totalLimit) break;
    if (!await removeRotatedLog(archive.path)) continue;
    deletedFiles.push(archive.path);
    deletedBytes += archive.size;
    totalBytes -= archive.size;
  }
  return {
    deletedFiles,
    deletedBytes,
    totalBytes,
    activeBytes,
    totalLimit,
  };
}

export async function readRecentRunLogLines(filePath, { tailBytes = DEFAULT_RUN_LOG_TAIL_BYTES, archiveCount = 1 } = {}) {
  const files = await recentRunLogFiles(filePath, archiveCount);
  const lines = [];
  for (const candidate of files) {
    lines.push(...await readJsonlTailLines(candidate, tailBytes));
  }
  return lines;
}

async function recentRunLogFiles(filePath, archiveCount) {
  const activeExists = await fileExists(filePath);
  const archives = await rotatedRunLogFiles(filePath);
  const selectedArchives = archives
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
    .slice(0, Math.max(0, Number(archiveCount) || 0))
    .reverse()
    .map((entry) => entry.path);
  return [...selectedArchives, ...(activeExists ? [filePath] : [])];
}

async function readJsonlTailLines(filePath, maxBytes) {
  const fileStat = await stat(filePath);
  const bytesToRead = Math.min(fileStat.size, positiveBytes(maxBytes, DEFAULT_RUN_LOG_TAIL_BYTES));
  if (bytesToRead <= 0) return [];
  const start = fileStat.size - bytesToRead;
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(bytesToRead);
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, start);
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
    if (start > 0) lines.shift();
    return lines.filter(Boolean);
  } finally {
    await handle.close();
  }
}

function rotatedRunLogPath(filePath, now) {
  const ext = path.extname(filePath);
  const stem = path.basename(filePath, ext);
  const stamp = now.toISOString().replace(/[-:.]/g, "");
  rotationSequence += 1;
  return path.join(path.dirname(filePath), `${stem}.${stamp}.${process.pid}.${rotationSequence}${ext}`);
}

async function maybePruneRotatedRunLogs(filePath, {
  now,
  force,
  retentionDays,
  totalMaxBytes,
  retentionCheckIntervalMs,
}) {
  const key = path.resolve(filePath);
  const nowMs = validDateMs(now, Date.now());
  const intervalMs = Math.max(0, Number(retentionCheckIntervalMs) || 0);
  const lastCheckAt = lastRetentionCheckByPath.get(key) || 0;
  if (!force && nowMs - lastCheckAt < intervalMs) return null;
  lastRetentionCheckByPath.set(key, nowMs);
  return pruneRotatedRunLogs(filePath, { now, retentionDays, totalMaxBytes });
}

async function rotatedRunLogFiles(filePath) {
  const dir = path.dirname(filePath);
  const archives = [];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !isRotatedRunLogName(filePath, entry.name)) continue;
      const archivePath = path.join(dir, entry.name);
      const archiveStat = await stat(archivePath);
      archives.push({
        path: archivePath,
        mtimeMs: archiveStat.mtimeMs,
        size: archiveStat.size,
      });
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return archives;
}

function isRotatedRunLogName(filePath, candidateName) {
  const ext = path.extname(filePath);
  const stem = path.basename(filePath, ext);
  const pattern = new RegExp(`^${escapeRegExp(stem)}\\.\\d{8}T\\d{9}Z\\.\\d+\\.\\d+${escapeRegExp(ext)}$`);
  return pattern.test(candidateName);
}

async function removeRotatedLog(filePath) {
  try {
    await unlink(filePath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function fileExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function fileSize(filePath) {
  try {
    return (await stat(filePath)).size;
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
}

function positiveBytes(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function validDateMs(value, fallback) {
  const parsed = value instanceof Date ? value.getTime() : Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
