import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { withFileLock } from "../runtime/file-lock.mjs";

export class JsonFileCorruptionError extends Error {
  constructor(filePath, cause) {
    super(`JSON file is corrupt: ${filePath}`, { cause });
    this.name = "JsonFileCorruptionError";
    this.code = "EJSONCORRUPT";
    this.filePath = filePath;
  }
}

function backupPathFor(filePath) {
  return `${filePath}.bak`;
}

function tempPathFor(filePath, label = "tmp") {
  return path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.${label}`,
  );
}

function parseJson(raw, filePath) {
  try {
    return JSON.parse(String(raw).replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new JsonFileCorruptionError(filePath, error);
  }
}

async function readUtf8(filePath) {
  return fs.readFile(filePath, "utf8");
}

async function writeDurableTemp(filePath, text, label) {
  const tempPath = tempPathFor(filePath, label);
  let handle = null;
  try {
    handle = await fs.open(tempPath, "wx", 0o600);
    await handle.writeFile(String(text), "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    return tempPath;
  } catch (error) {
    await handle?.close().catch(() => {});
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function replaceWithText(filePath, text, label) {
  const tempPath = await writeDurableTemp(filePath, text, label);
  try {
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function writeJsonUnlocked(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const json = JSON.stringify(value, null, 2);
  if (json === undefined) throw new TypeError(`Value is not JSON-serializable: ${filePath}`);
  const serialized = `${json}\n`;
  let previous = null;
  try {
    const candidate = await readUtf8(filePath);
    parseJson(candidate, filePath);
    previous = candidate;
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "EJSONCORRUPT") throw error;
  }
  if (previous != null) {
    await replaceWithText(backupPathFor(filePath), previous, "backup-tmp");
  }
  await replaceWithText(filePath, serialized, "write-tmp");
}

async function recoverJsonFromBackup(filePath, originalError) {
  return withFileLock(filePath, async () => {
    try {
      return parseJson(await readUtf8(filePath), filePath);
    } catch (error) {
      if (error.code === "ENOENT") throw error;
      if (error.code !== "EJSONCORRUPT") throw error;
    }

    const backupPath = backupPathFor(filePath);
    let backupRaw;
    try {
      backupRaw = await readUtf8(backupPath);
    } catch (error) {
      if (error.code === "ENOENT") throw originalError;
      throw error;
    }
    const recovered = parseJson(backupRaw, backupPath);
    const corruptCopyPath = `${filePath}.corrupt-${Date.now()}`;
    const corruptRaw = await readUtf8(filePath).catch(() => null);
    if (corruptRaw != null) {
      await replaceWithText(corruptCopyPath, corruptRaw, "corrupt-tmp");
    }
    await replaceWithText(filePath, backupRaw, "recovery-tmp");
    return recovered;
  });
}

export async function readTextIfExists(filePath, fallback = "") {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

export async function writeTextFile(filePath, text) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, String(text), "utf8");
}

export async function appendTextFile(filePath, text) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.appendFile(filePath, String(text), "utf8");
}

export async function readJsonIfExists(filePath, fallback = null) {
  let raw;
  try {
    raw = await readUtf8(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
  try {
    return parseJson(raw, filePath);
  } catch (error) {
    if (error.code !== "EJSONCORRUPT") throw error;
    return recoverJsonFromBackup(filePath, error);
  }
}

export async function readJsonFile(filePath, fallback = null) {
  return readJsonIfExists(filePath, fallback);
}

export async function writeJsonFile(filePath, value) {
  await withFileLock(filePath, () => writeJsonUnlocked(filePath, value));
}

export async function updateJsonFile(filePath, update, fallback = null) {
  if (typeof update !== "function") throw new TypeError("updateJsonFile requires an update function");
  return withFileLock(filePath, async () => {
    const current = await readJsonIfExists(filePath, fallback);
    const next = await update(current);
    await writeJsonUnlocked(filePath, next);
    return next;
  });
}
