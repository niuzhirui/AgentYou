import fs from "node:fs/promises";

import { paths } from "../../core/config/project-paths.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../../core/config/real-session.mjs";
import { readJsonIfExists, readTextIfExists } from "../../core/storage/text-file.mjs";
import { readCurrentPlanWindow, renderLifePlanWindow } from "../memory/daily/daily-plan-store.mjs";
import { readCurrentWhereabouts, renderWhereaboutsContext } from "../memory/short/whereabouts.mjs";
import { readRecentChatEvents } from "./transcript-read-model.mjs";

const USER_CURRENT_STATE_MAX_CHARS = 2 * 1024;
const USER_CURRENT_STATE_DEFAULT_TTL_MS = 60 * 60 * 1000;
const EMPTY_WHEREABOUTS = { snapshot: null, isFresh: false, ageMinutes: null };

export function trimCurrentFactText(value, maxChars) {
  const text = String(value || "").trim();
  const max = Number(maxChars);
  if (!max || text.length <= max) return text;
  return text.slice(0, max).trim();
}

export async function readCurrentPlanFact({ now = new Date() } = {}) {
  const planWindow = await readCurrentPlanWindow({ now });
  return {
    planWindow,
    planText: renderLifePlanWindow(planWindow),
  };
}

export async function readCurrentWhereaboutsFact({
  whereaboutsConfig = {},
  now = new Date(),
} = {}) {
  let whereabouts = EMPTY_WHEREABOUTS;
  try {
    whereabouts = await readCurrentWhereabouts({ config: whereaboutsConfig || {}, now });
  } catch {
    whereabouts = EMPTY_WHEREABOUTS;
  }
  return {
    whereabouts,
    whereaboutsText: renderWhereaboutsContext(whereabouts),
  };
}

export async function readUserCurrentStateFact({
  config = {},
  outputPath = config.userCurrentState?.outputPath || paths.userCurrentState,
  statePath = config.userCurrentState?.statePath || paths.userCurrentStateRefreshState,
  maxChars = USER_CURRENT_STATE_MAX_CHARS,
  now = new Date(),
  ttlMs = config.userCurrentState?.ttlMs || USER_CURRENT_STATE_DEFAULT_TTL_MS,
} = {}) {
  const [state, projectionText, projectionStat] = await Promise.all([
    readJsonIfExists(statePath, null),
    readTextIfExists(outputPath, ""),
    fs.stat(outputPath).catch(() => null),
  ]);
  const summary = String(state?.summary || projectionText || "").trim();
  const updatedAt = String(state?.updatedAt || projectionStat?.mtime?.toISOString?.() || "").trim();
  const updatedAtMs = Date.parse(updatedAt);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now || ""));
  const effectiveTtlMs = positiveDuration(state?.ttlMs ?? ttlMs, USER_CURRENT_STATE_DEFAULT_TTL_MS);
  const ageMs = Number.isFinite(updatedAtMs) && Number.isFinite(nowMs)
    ? Math.max(0, nowMs - updatedAtMs)
    : null;
  const stale = !summary || ageMs == null || ageMs >= effectiveTtlMs;
  return {
    userCurrentStateText: stale ? "" : trimCurrentFactText(summary, maxChars),
    stale,
    updatedAt,
    ageMs,
    ttlMs: effectiveTtlMs,
    sourceCursor: state?.sourceCursor || null,
    strongNotificationCursor: state?.strongNotificationCursor || null,
  };
}

function positiveDuration(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export async function readRecentChatFact({
  sessionId = REAL_WEIXIN_SESSION_ID,
  limit = 40,
  filePath = undefined,
} = {}) {
  const effectiveSessionId = resolveSessionId(sessionId);
  const recentEvents = await readRecentChatEvents({ sessionId: effectiveSessionId, limit, filePath });
  return {
    sessionId: effectiveSessionId,
    recentEvents,
  };
}
