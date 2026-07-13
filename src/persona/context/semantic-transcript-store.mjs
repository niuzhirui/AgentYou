import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

import { paths } from "../../core/config/project-paths.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../../core/config/real-session.mjs";
import { withFileLock } from "../../core/runtime/file-lock.mjs";
import { appendTextFile, readJsonIfExists, readTextIfExists, writeJsonFile } from "../../core/storage/text-file.mjs";
import { beijingIsoLike, isInBeijingSemanticDate } from "../../core/time/beijing-time.mjs";
import {
  appendSemanticEventV3,
  isSemanticTranscriptV3Ready,
  readLatestSemanticUserCursorV3,
  readSemanticEventsByIdsV3,
  readSemanticRangeV3,
  readSemanticTailV3,
} from "./semantic-transcript-v3.mjs";

const TRANSCRIPT_PATH = path.join(paths.runtime, "transcript", "semantic.jsonl");
const TRANSCRIPT_V3_ROOT = path.join(paths.runtime, "transcript", "semantic-v3");
const TRANSCRIPT_SWITCH_LOCK = `${TRANSCRIPT_PATH}.store-switch`;

export const semanticTranscriptPaths = Object.freeze({
  legacyPath: TRANSCRIPT_PATH,
  v3Root: TRANSCRIPT_V3_ROOT,
  switchLockPath: TRANSCRIPT_SWITCH_LOCK,
});

function normalizedEntry(event) {
  return {
    id: event.id || randomUUID(),
    at: event.at || beijingIsoLike(),
    sessionId: resolveSessionId(event.sessionId),
    channel: event.channel || "local",
    role: event.role || "system",
    source: event.source || "unknown",
    text: String(event.text || ""),
    meta: event.meta || {},
  };
}

function legacyReceiptPath(filePath, event) {
  const conversationHash = createHash("sha256")
    .update(`${event.channel}\u0000${event.sessionId}`, "utf8")
    .digest("hex");
  const idHash = createHash("sha256").update(String(event.id), "utf8").digest("hex");
  return path.join(`${filePath}.idempotency`, conversationHash, `${idHash}.json`);
}

async function readLegacyEvents(filePath, sessionId = null, channel = null) {
  const raw = await readTextIfExists(filePath, "");
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (sessionId && parsed.sessionId !== sessionId) continue;
      if (channel && parsed.channel !== channel) continue;
      events.push(parsed);
    } catch {
      // Historical malformed lines remain excluded until the explicit v2 migration reports them.
    }
  }
  return events;
}

async function appendLegacyEvent(entry, filePath, { idempotent }) {
  return withFileLock(filePath, async () => {
    if (!idempotent) {
      await appendTextFile(filePath, `${JSON.stringify(entry)}\n`);
      return entry;
    }

    const receiptPath = legacyReceiptPath(filePath, entry);
    const receipt = await readJsonIfExists(receiptPath, null);
    if (receipt?.status === "committed" && receipt.event) return receipt.event;
    const storedEvent = receipt?.event || entry;
    if (!receipt) {
      await writeJsonFile(receiptPath, { status: "pending", event: storedEvent });
      await appendTextFile(filePath, `${JSON.stringify(storedEvent)}\n`);
      await writeJsonFile(receiptPath, { status: "committed", event: storedEvent });
      return storedEvent;
    }
    const existing = (await readLegacyEvents(filePath, storedEvent.sessionId))
      .find((candidate) => candidate.channel === storedEvent.channel && candidate.id === storedEvent.id);
    if (!existing) {
      await appendTextFile(filePath, `${JSON.stringify(storedEvent)}\n`);
    }
    const committedEvent = existing || storedEvent;
    await writeJsonFile(receiptPath, { status: "committed", event: committedEvent });
    return committedEvent;
  });
}

function isDefaultTranscript(filePath, storeRoot) {
  if (storeRoot) return false;
  return filePath == null || path.resolve(filePath) === path.resolve(TRANSCRIPT_PATH);
}

async function shouldUseV3(filePath, storeRoot) {
  if (storeRoot) return true;
  if (!isDefaultTranscript(filePath, null)) return false;
  return isSemanticTranscriptV3Ready(TRANSCRIPT_V3_ROOT);
}

function assertDefaultTestRuntimeIsolated() {
  if (process.env.AGENTYOU_RUNTIME_DIR) return;
  const entryPath = path.resolve(process.argv[1] || "");
  const testsSegment = `${path.sep}tests${path.sep}`;
  if (entryPath.includes(testsSegment)) {
    throw new Error("Refusing to write the default semantic transcript from a direct test process without AGENTYOU_RUNTIME_DIR.");
  }
}

async function assertLegacyTranscriptWasMigrated() {
  if (await isSemanticTranscriptV3Ready(TRANSCRIPT_V3_ROOT)) return;
  try {
    const stat = await fs.stat(TRANSCRIPT_PATH);
    if (stat.size > 0) {
      throw new Error(`Legacy semantic transcript requires explicit v3 migration before new events can be appended: ${TRANSCRIPT_PATH}`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export async function appendSemanticEvent(event, filePath = undefined, { storeRoot = null } = {}) {
  const entry = normalizedEntry(event);
  const idempotent = Boolean(event?.id);
  if (storeRoot) return appendSemanticEventV3(entry, { rootDir: storeRoot });
  const targetPath = filePath || TRANSCRIPT_PATH;
  if (!isDefaultTranscript(filePath, null)) {
    return appendLegacyEvent(entry, targetPath, { idempotent });
  }
  assertDefaultTestRuntimeIsolated();
  return withFileLock(TRANSCRIPT_SWITCH_LOCK, async () => {
    await assertLegacyTranscriptWasMigrated();
    return appendSemanticEventV3(entry, { rootDir: TRANSCRIPT_V3_ROOT });
  });
}

export async function appendSemanticEventOnce(event, filePath = undefined, options = {}) {
  if (!event?.id) throw new TypeError("appendSemanticEventOnce requires an explicit event.id");
  return appendSemanticEvent(event, filePath, options);
}

export async function readSemanticEvents({ sessionId = REAL_WEIXIN_SESSION_ID, channel = null, limit = 40, filePath = undefined, storeRoot = null } = {}) {
  const effectiveSessionId = resolveSessionId(sessionId);
  if (await shouldUseV3(filePath, storeRoot)) {
    return readSemanticTailV3({ rootDir: storeRoot || TRANSCRIPT_V3_ROOT, limit });
  }
  const events = await readLegacyEvents(filePath || TRANSCRIPT_PATH, effectiveSessionId, channel);
  return events.slice(-Math.max(0, Number(limit) || 0));
}

export async function readLatestSemanticUserCursor({
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = null,
  filePath = undefined,
  storeRoot = null,
} = {}) {
  const effectiveSessionId = resolveSessionId(sessionId);
  if (await shouldUseV3(filePath, storeRoot)) {
    return readLatestSemanticUserCursorV3({ rootDir: storeRoot || TRANSCRIPT_V3_ROOT });
  }
  const events = await readLegacyEvents(filePath || TRANSCRIPT_PATH, effectiveSessionId, channel);
  const event = events.findLast((item) => item?.role === "user");
  if (!event) return null;
  const eventSeq = Number(event.eventSeq);
  return {
    id: String(event.id || ""),
    eventSeq: Number.isFinite(eventSeq) ? eventSeq : null,
    at: String(event.at || ""),
  };
}

export function sameSemanticUserCursor(left, right) {
  if (!left || !right) return left === right;
  return left.id === right.id
    && left.eventSeq === right.eventSeq
    && left.at === right.at;
}

export async function readAllSemanticEvents({ sessionId = REAL_WEIXIN_SESSION_ID, channel = null, filePath = undefined, storeRoot = null } = {}) {
  const effectiveSessionId = resolveSessionId(sessionId);
  if (await shouldUseV3(filePath, storeRoot)) {
    return readSemanticRangeV3({ rootDir: storeRoot || TRANSCRIPT_V3_ROOT });
  }
  return readLegacyEvents(filePath || TRANSCRIPT_PATH, effectiveSessionId, channel);
}

export async function readSemanticEventRange({
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = null,
  dateKey = "",
  sinceAt = null,
  untilAt = null,
  sinceEventSeq = null,
  filePath = undefined,
  storeRoot = null,
} = {}) {
  const effectiveSessionId = resolveSessionId(sessionId);
  if (await shouldUseV3(filePath, storeRoot)) {
    return readSemanticRangeV3({
      rootDir: storeRoot || TRANSCRIPT_V3_ROOT,
      dateKey,
      sinceAt,
      untilAt,
      sinceEventSeq,
    });
  }
  const events = await readLegacyEvents(filePath || TRANSCRIPT_PATH, effectiveSessionId, channel);
  return events.filter((event) => {
    if (dateKey && !isInBeijingSemanticDate(event?.at, dateKey)) return false;
    const eventMs = Date.parse(String(event?.at || ""));
    const sinceMs = Date.parse(String(sinceAt || ""));
    const untilMs = Date.parse(String(untilAt || ""));
    if (Number.isFinite(sinceMs) && (!Number.isFinite(eventMs) || eventMs < sinceMs)) return false;
    if (Number.isFinite(untilMs) && (!Number.isFinite(eventMs) || eventMs >= untilMs)) return false;
    return true;
  });
}

export async function readSemanticEventsSince({ sessionId = REAL_WEIXIN_SESSION_ID, channel = null, sinceAt = null, sinceEventSeq = null, filePath = undefined, storeRoot = null } = {}) {
  return readSemanticEventRange({ sessionId, channel, sinceAt, sinceEventSeq, filePath, storeRoot });
}

export async function readSemanticEventsByIds({
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = null,
  ids = [],
  filePath = undefined,
  storeRoot = null,
} = {}) {
  const effectiveSessionId = resolveSessionId(sessionId);
  if (await shouldUseV3(filePath, storeRoot)) {
    return readSemanticEventsByIdsV3({ rootDir: storeRoot || TRANSCRIPT_V3_ROOT, ids });
  }
  const wanted = new Set((Array.isArray(ids) ? ids : []).map(String));
  return (await readLegacyEvents(filePath || TRANSCRIPT_PATH, effectiveSessionId, channel))
    .filter((event) => wanted.has(String(event.id)));
}

export function mediaRefsFromEvent(event) {
  const refs = [];
  const push = (raw, fallback = {}) => {
    const mediaPath = String(raw?.mediaPath || raw?.mediaUrl || raw?.imagePath || raw?.path || raw?.url || raw || "").trim();
    if (!mediaPath) return;
    const kind = String(raw?.contentKind || raw?.kind || raw?.mediaKind || fallback.contentKind || fallback.kind || "media").trim() || "media";
    refs.push({
      kind,
      contentKind: kind,
      deliveryKind: String(raw?.deliveryKind || raw?.deliveryMediaKind || fallback.deliveryKind || raw?.kind || kind).trim() || kind,
      mediaPath,
      mediaType: String(raw?.mediaType || fallback.mediaType || "").trim(),
      source: String(raw?.source || fallback.source || event?.source || "").trim(),
      role: event?.role || "",
      at: event?.at || "",
      eventId: event?.id || "",
    });
  };
  for (const media of Array.isArray(event?.meta?.mediaInputs) ? event.meta.mediaInputs : []) {
    push(media, { source: "media-input" });
  }
  for (const media of Array.isArray(event?.meta?.mediaRefs) ? event.meta.mediaRefs : []) {
    push(media, { source: "media-ref" });
  }
  for (const mediaUrl of Array.isArray(event?.meta?.mediaUrls) ? event.meta.mediaUrls : []) {
    push(mediaUrl, { source: "media-url" });
  }
  return refs;
}

export function renderSemanticEvent(event) {
  const role = event.role === "assistant" ? "优" : event.role === "user" ? "用户" : event.role;
  const lines = [];
  const text = String(event?.text || "").trim();
  if (text) lines.push(`${event.at || ""} ${role}: ${text}`.trim());
  else if (mediaRefsFromEvent(event).length > 0) lines.push(`${event.at || ""} ${role}:`.trim());
  for (const media of mediaRefsFromEvent(event)) {
    const label = media.kind === "image" ? "图片" : media.kind;
    lines.push(`[${label}: ${media.mediaPath}]`);
  }
  return lines.join("\n");
}

export function renderSemanticContext(events) {
  return (Array.isArray(events) ? events : [])
    .map(renderSemanticEvent)
    .filter(Boolean)
    .join("\n");
}
