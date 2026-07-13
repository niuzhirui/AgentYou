import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

import { withFileLock } from "../../core/runtime/file-lock.mjs";
import { readJsonIfExists, writeJsonFile } from "../../core/storage/text-file.mjs";
import { beijingSemanticDateKey } from "../../core/time/beijing-time.mjs";

export const SEMANTIC_TRANSCRIPT_V3_VERSION = 3;

function sha256(value) {
  return createHash("sha256").update(String(value || ""), "utf8").digest("hex");
}

function manifestPath(rootDir) {
  return path.join(rootDir, "manifest.json");
}

function eventShardPath(rootDir, day) {
  return path.join(rootDir, "events", `${day}.jsonl`);
}

function dayIndexPath(rootDir, day) {
  return path.join(rootDir, "indexes", `${day}.jsonl`);
}

function globalIndexPath(rootDir) {
  return path.join(rootDir, "indexes", "all.jsonl");
}

function idBucketPath(rootDir, eventId) {
  return path.join(rootDir, "ids", `${sha256(eventId).slice(0, 2)}.jsonl`);
}

function semanticDateKey(at) {
  const timestamp = Date.parse(String(at || ""));
  return Number.isFinite(timestamp) ? beijingSemanticDateKey(new Date(timestamp)) : "unknown";
}

function emptyManifest() {
  return {
    version: SEMANTIC_TRANSCRIPT_V3_VERSION,
    streamId: "global",
    lastEventSeq: 0,
    lastUserEvent: null,
    count: 0,
    days: [],
  };
}

function normalizeManifest(value) {
  if (value == null) return emptyManifest();
  if (value?.version !== SEMANTIC_TRANSCRIPT_V3_VERSION || value?.streamId !== "global") {
    throw new Error(`Unsupported global semantic transcript manifest: ${value?.version ?? "missing"}`);
  }
  return {
    ...emptyManifest(),
    ...value,
    days: Array.isArray(value.days) ? [...new Set(value.days.map(String))].sort() : [],
  };
}

function userEventCursor(event) {
  if (event?.role !== "user") return null;
  return {
    id: String(event.id || ""),
    eventSeq: Number(event.eventSeq),
    at: String(event.at || ""),
  };
}

async function appendDurableLine(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const line = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  const handle = await fs.open(filePath, "a+");
  try {
    const stat = await handle.stat();
    await handle.write(line);
    await handle.sync();
    return { offset: stat.size, bytes: line.length };
  } finally {
    await handle.close();
  }
}

async function writeDurableFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const handle = await fs.open(filePath, "wx");
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readJsonLines(filePath) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return raw.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

async function readLastJsonLines(filePath, limit) {
  const count = Math.max(0, Number(limit) || 0);
  if (count === 0) return [];
  let handle;
  try {
    handle = await fs.open(filePath, "r");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  try {
    const stat = await handle.stat();
    let position = stat.size;
    const chunks = [];
    let newlineCount = 0;
    while (position > 0 && newlineCount <= count) {
      const size = Math.min(64 * 1024, position);
      position -= size;
      const buffer = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(buffer, 0, size, position);
      const chunk = buffer.subarray(0, bytesRead);
      chunks.unshift(chunk);
      for (const byte of chunk) if (byte === 0x0A) newlineCount += 1;
    }
    return Buffer.concat(chunks)
      .toString("utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .slice(-count)
      .map((line) => JSON.parse(line));
  } finally {
    await handle.close();
  }
}

async function readEventAt(rootDir, pointer) {
  if (pointer?.event && typeof pointer.event === "object") return pointer.event;
  const handle = await fs.open(eventShardPath(rootDir, pointer.day), "r");
  try {
    const buffer = Buffer.alloc(Number(pointer.bytes));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, Number(pointer.offset));
    if (bytesRead !== buffer.length) throw new Error(`Short global semantic transcript read at ${pointer.day}:${pointer.offset}`);
    return JSON.parse(buffer.toString("utf8").trim());
  } finally {
    await handle.close();
  }
}

async function readEventsAtPointers(rootDir, day, pointers) {
  if (pointers.length === 0) return [];
  const buffer = await fs.readFile(eventShardPath(rootDir, day));
  return pointers.map((pointer) => {
    const end = Number(pointer.offset) + Number(pointer.bytes);
    if (end > buffer.length) throw new Error(`Short global semantic transcript read at ${day}:${pointer.offset}`);
    return JSON.parse(buffer.subarray(Number(pointer.offset), end).toString("utf8").trim());
  });
}

async function findIdReceipt(rootDir, eventId) {
  const records = await readJsonLines(idBucketPath(rootDir, eventId));
  return records.findLast((record) => record.id === eventId) || null;
}

async function findPointer(filePath, eventId, eventSeq) {
  return (await readJsonLines(filePath))
    .findLast((record) => record.id === eventId && Number(record.eventSeq) === Number(eventSeq)) || null;
}

async function scanShardForEvent(rootDir, receipt) {
  const filePath = eventShardPath(rootDir, receipt.day);
  let buffer;
  try {
    buffer = await fs.readFile(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let start = 0;
  for (let index = 0; index <= buffer.length; index += 1) {
    if (index < buffer.length && buffer[index] !== 0x0A) continue;
    const end = index < buffer.length ? index + 1 : index;
    const raw = buffer.subarray(start, end).toString("utf8").trim();
    if (raw) {
      const event = JSON.parse(raw);
      if (event.id === receipt.id && Number(event.eventSeq) === Number(receipt.eventSeq)) {
        return { id: receipt.id, eventSeq: receipt.eventSeq, day: receipt.day, at: event.at, offset: start, bytes: end - start };
      }
    }
    start = end;
  }
  return null;
}

async function ensureStoredEvent(rootDir, receipt) {
  let pointer = await findPointer(dayIndexPath(rootDir, receipt.day), receipt.id, receipt.eventSeq);
  if (!pointer) pointer = await scanShardForEvent(rootDir, receipt);
  if (!pointer) {
    const location = await appendDurableLine(eventShardPath(rootDir, receipt.day), receipt.event);
    pointer = { id: receipt.id, eventSeq: receipt.eventSeq, day: receipt.day, at: receipt.event.at, ...location };
  }
  if (!await findPointer(dayIndexPath(rootDir, receipt.day), receipt.id, receipt.eventSeq)) {
    await appendDurableLine(dayIndexPath(rootDir, receipt.day), pointer);
  }
  if (!await findPointer(globalIndexPath(rootDir), receipt.id, receipt.eventSeq)) {
    await appendDurableLine(globalIndexPath(rootDir), pointer);
  }
  return pointer;
}

function eventInRange(event, { sinceAt, untilAt, sinceEventSeq }) {
  const eventMs = Date.parse(String(event?.at || ""));
  const sinceMs = Date.parse(String(sinceAt || ""));
  const untilMs = Date.parse(String(untilAt || ""));
  if (Number.isFinite(sinceMs) && (!Number.isFinite(eventMs) || eventMs < sinceMs)) return false;
  if (Number.isFinite(untilMs) && (!Number.isFinite(eventMs) || eventMs >= untilMs)) return false;
  const minimumSeq = Number(sinceEventSeq);
  if (Number.isFinite(minimumSeq) && minimumSeq > 0 && Number(event?.eventSeq || 0) < minimumSeq) return false;
  return true;
}

function dayCanOverlap(day, { dateKey, sinceAt, untilAt }) {
  if (dateKey) return day === dateKey;
  if (day === "unknown") return !sinceAt && !untilAt;
  const sinceMs = Date.parse(String(sinceAt || ""));
  if (Number.isFinite(sinceMs) && day < semanticDateKey(sinceAt)) return false;
  const untilMs = Date.parse(String(untilAt || ""));
  if (Number.isFinite(untilMs) && day > semanticDateKey(untilAt)) return false;
  return true;
}

function byEventSeq(left, right) {
  return Number(left?.eventSeq || 0) - Number(right?.eventSeq || 0);
}

export async function isSemanticTranscriptV3Ready(rootDir) {
  const manifest = await readJsonIfExists(manifestPath(rootDir), null);
  if (manifest == null) return false;
  normalizeManifest(manifest);
  return true;
}

export async function buildSemanticTranscriptV3(events, { rootDir }) {
  if (!rootDir) throw new TypeError("buildSemanticTranscriptV3 requires rootDir");
  const values = Array.isArray(events) ? events : [];
  let existingEntries = [];
  try {
    existingEntries = await fs.readdir(rootDir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existingEntries.length > 0) {
    throw new Error(`Refusing to build semantic transcript into non-empty directory: ${rootDir}`);
  }

  const seenIds = new Set();
  const shards = new Map();
  const dayPointers = new Map();
  const idReceipts = new Map();
  const allPointers = [];
  const manifest = emptyManifest();

  for (let index = 0; index < values.length; index += 1) {
    const sourceEvent = values[index];
    const id = String(sourceEvent?.id || "").trim();
    if (!id) throw new Error(`Semantic transcript event ${index + 1} has no id`);
    if (seenIds.has(id)) throw new Error(`Duplicate semantic transcript event id: ${id}`);
    seenIds.add(id);

    const event = { ...sourceEvent, id, eventSeq: index + 1 };
    const day = semanticDateKey(event.at);
    const line = Buffer.from(`${JSON.stringify(event)}\n`, "utf8");
    const shard = shards.get(day) || { chunks: [], bytes: 0 };
    const pointer = {
      id,
      eventSeq: event.eventSeq,
      day,
      at: event.at,
      offset: shard.bytes,
      bytes: line.length,
    };
    shard.chunks.push(line);
    shard.bytes += line.length;
    shards.set(day, shard);
    const pointers = dayPointers.get(day) || [];
    pointers.push(pointer);
    dayPointers.set(day, pointers);
    allPointers.push(pointer);

    const bucket = sha256(id).slice(0, 2);
    const receipts = idReceipts.get(bucket) || [];
    receipts.push({ status: "committed", ...pointer });
    idReceipts.set(bucket, receipts);

    manifest.lastEventSeq = event.eventSeq;
    manifest.count += 1;
    manifest.lastUserEvent = userEventCursor(event) || manifest.lastUserEvent;
  }

  manifest.days = [...shards.keys()].sort();
  await fs.mkdir(rootDir, { recursive: true });
  for (const day of manifest.days) {
    await writeDurableFile(eventShardPath(rootDir, day), Buffer.concat(shards.get(day).chunks));
    await writeDurableFile(
      dayIndexPath(rootDir, day),
      `${dayPointers.get(day).map((pointer) => JSON.stringify(pointer)).join("\n")}\n`,
    );
  }
  await writeDurableFile(
    globalIndexPath(rootDir),
    allPointers.length > 0 ? `${allPointers.map((pointer) => JSON.stringify(pointer)).join("\n")}\n` : "",
  );
  for (const [bucket, receipts] of idReceipts) {
    await writeDurableFile(
      path.join(rootDir, "ids", `${bucket}.jsonl`),
      `${receipts.map((receipt) => JSON.stringify(receipt)).join("\n")}\n`,
    );
  }
  await writeJsonFile(manifestPath(rootDir), manifest);
  return manifest;
}

export async function appendSemanticEventV3(event, { rootDir }) {
  if (!rootDir) throw new TypeError("appendSemanticEventV3 requires rootDir");
  if (!event?.id) throw new TypeError("appendSemanticEventV3 requires event.id");
  const targetManifestPath = manifestPath(rootDir);
  return withFileLock(targetManifestPath, async () => {
    let manifest = normalizeManifest(await readJsonIfExists(targetManifestPath, null));
    const existing = await findIdReceipt(rootDir, event.id);
    if (existing?.status === "committed") return readEventAt(rootDir, existing);

    let pending = existing;
    if (!pending) {
      const storedEvent = { ...event, eventSeq: Number(manifest.lastEventSeq || 0) + 1 };
      pending = {
        status: "pending",
        id: storedEvent.id,
        eventSeq: storedEvent.eventSeq,
        day: semanticDateKey(storedEvent.at),
        event: storedEvent,
      };
      manifest = {
        ...manifest,
        lastEventSeq: storedEvent.eventSeq,
        lastUserEvent: userEventCursor(storedEvent) || manifest.lastUserEvent || null,
        days: [...new Set([...manifest.days, pending.day])].sort(),
      };
      await writeJsonFile(targetManifestPath, manifest);
      await appendDurableLine(idBucketPath(rootDir, storedEvent.id), pending);
    }

    const pointer = await ensureStoredEvent(rootDir, pending);
    const committed = {
      status: "committed",
      id: pending.id,
      eventSeq: pending.eventSeq,
      day: pending.day,
      at: pending.event.at,
      offset: pointer.offset,
      bytes: pointer.bytes,
    };
    await appendDurableLine(idBucketPath(rootDir, pending.id), committed);
    manifest = {
      ...manifest,
      lastEventSeq: Math.max(Number(manifest.lastEventSeq || 0), Number(pending.eventSeq || 0)),
      lastUserEvent: userEventCursor(pending.event) || manifest.lastUserEvent || null,
      count: Math.max(Number(manifest.count || 0), Number(pending.eventSeq || 0)),
      days: [...new Set([...manifest.days, pending.day])].sort(),
    };
    await writeJsonFile(targetManifestPath, manifest);
    return pending.event;
  });
}

export async function readSemanticTailV3({ rootDir, limit = 40 } = {}) {
  const pointers = await readLastJsonLines(globalIndexPath(rootDir), limit);
  return Promise.all(pointers.map((pointer) => readEventAt(rootDir, pointer)));
}

export async function readLatestSemanticUserCursorV3({ rootDir } = {}) {
  const manifest = normalizeManifest(await readJsonIfExists(manifestPath(rootDir), null));
  return manifest.lastUserEvent || null;
}

export async function readSemanticRangeV3({
  rootDir,
  dateKey = "",
  sinceAt = null,
  untilAt = null,
  sinceEventSeq = null,
} = {}) {
  const manifest = normalizeManifest(await readJsonIfExists(manifestPath(rootDir), null));
  const events = [];
  for (const day of manifest.days.filter((value) => dayCanOverlap(value, { dateKey, sinceAt, untilAt }))) {
    const pointers = (await readJsonLines(dayIndexPath(rootDir, day)))
      .filter((pointer) => eventInRange(pointer, { sinceAt, untilAt, sinceEventSeq }));
    const values = await readEventsAtPointers(rootDir, day, pointers);
    events.push(...values.filter((event) => eventInRange(event, { sinceAt, untilAt, sinceEventSeq })));
  }
  return events.sort(byEventSeq);
}

export async function readSemanticEventsByIdsV3({ rootDir, ids = [] } = {}) {
  const found = [];
  for (const id of new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))) {
    const receipt = await findIdReceipt(rootDir, id);
    if (!receipt) continue;
    const pointer = receipt.status === "committed"
      ? receipt
      : await findPointer(dayIndexPath(rootDir, receipt.day), receipt.id, receipt.eventSeq);
    if (pointer) found.push(await readEventAt(rootDir, pointer));
  }
  return found.sort(byEventSeq);
}
