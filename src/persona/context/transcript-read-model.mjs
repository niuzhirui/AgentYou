import {
  readAllSemanticEvents,
  readSemanticEventRange,
  readSemanticEvents,
} from "./semantic-transcript-store.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../../core/config/real-session.mjs";
import { beijingSemanticDateKey } from "../../core/time/beijing-time.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

export async function readRecentChatEvents({
  sessionId = REAL_WEIXIN_SESSION_ID,
  limit = 40,
  filePath = undefined,
} = {}) {
  return readSemanticEvents({ sessionId: resolveSessionId(sessionId), limit, filePath });
}

export async function readCareHookEvents({
  sessionId = REAL_WEIXIN_SESSION_ID,
  filePath = undefined,
} = {}) {
  return readAllSemanticEvents({ sessionId: resolveSessionId(sessionId), filePath });
}

export async function readTodayReviewEvents({
  sessionId = REAL_WEIXIN_SESSION_ID,
  now = new Date(),
  filePath = undefined,
} = {}) {
  const dateKey = beijingSemanticDateKey(now);
  const events = await readSemanticEventRange({ sessionId: resolveSessionId(sessionId), dateKey, filePath });
  return events.filter((event) => {
    if (event?.role === "user") return event?.source === "passive-chat";
    if (event?.role !== "assistant") return false;
    return event?.source === "passive-chat" || event?.source === "active-chat";
  });
}

export async function readRelationshipEventsForDate({
  sessionId = REAL_WEIXIN_SESSION_ID,
  dateKey = "",
  filePath = undefined,
} = {}) {
  const key = String(dateKey || "");
  return key
    ? readSemanticEventRange({ sessionId: resolveSessionId(sessionId), dateKey: key, filePath })
    : readAllSemanticEvents({ sessionId: resolveSessionId(sessionId), filePath });
}

export async function readCareHookEvidenceEvents({
  sessionId = REAL_WEIXIN_SESSION_ID,
  now = new Date(),
  filePath = undefined,
  windowMs = DAY_MS,
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const sinceAt = new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) - windowMs);
  const events = await readSemanticEventRange({
    sessionId: resolveSessionId(sessionId),
    sinceAt: sinceAt.toISOString(),
    filePath,
  });
  return { events, sinceAt };
}
