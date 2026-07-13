import path from "node:path";

import { paths } from "../../../core/config/project-paths.mjs";
import { appendRunLog } from "../../../core/runtime/run-logger.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../../../core/config/real-session.mjs";
import { readJsonIfExists, readTextIfExists, writeJsonFile, writeTextFile } from "../../../core/storage/text-file.mjs";
import { beijingIsoLike, beijingMinuteStamp } from "../../../core/time/beijing-time.mjs";
import { generateTextWithOverloadedRetry } from "../../../providers/overloaded-retry.mjs";
import {
  readCurrentPlanFact,
  readCurrentWhereaboutsFact,
  readRecentChatFact,
  readUserCurrentStateFact,
} from "../../context/current-facts.mjs";
import { isStrongPhoneNotificationPayload, readPhoneNotificationStore } from "./phone-notifications.mjs";

const DEFAULT_NOTIFICATION_LOOKBACK_MS = 90 * 60 * 1000;
const DEFAULT_REFRESH_MAX_AGE_MS = 20 * 60 * 1000;
const DEFAULT_STATE_TTL_MS = 60 * 60 * 1000;
const RECENT_CHAT_LIMIT = 40;
const PROMPT_PATH = path.join(paths.prompts, "memory", "short", "current_state.md");

const ROLE_LABELS = {
  user: "用户",
  assistant: "优",
  system: "系统",
};

function compactText(value, maxChars = 180) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function minuteText(value) {
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes < 0) return "停留时间不确定";
  if (minutes < 60) return `约${Math.round(minutes)}分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  return rest ? `约${hours}小时${rest}分钟` : `约${hours}小时`;
}

function eventTime(value) {
  const text = String(value || "").trim();
  return text ? text.replace("T", " ").replace(/\+08:00$/, "") : "";
}

function notificationTime(value) {
  const parsed = Date.parse(String(value || ""));
  if (!Number.isFinite(parsed)) return "";
  return beijingMinuteStamp(new Date(parsed));
}

function renderPlanItem(label, item) {
  if (!item?.line) return "";
  return `${label}：${item.line}`;
}

function runtimeKnownPlacesFromValue(value) {
  if (value?.places && typeof value.places === "object" && !Array.isArray(value.places)) return value.places;
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  return {};
}

function normalizeKnownPlaceReference(tag, place) {
  const label = String(place?.label || tag || "").trim();
  const latitude = Number(place?.latitude ?? place?.lat);
  const longitude = Number(place?.longitude ?? place?.lon ?? place?.lng);
  const radiusMeters = Number(place?.radiusMeters ?? place?.radius);
  const coordinateSystem = String(place?.coordinateSystem || "gps").trim();
  const wifiSsids = Array.isArray(place?.wifiSsids)
    ? place.wifiSsids
    : Array.isArray(place?.ssid)
      ? place.ssid
      : place?.wifiSsid || place?.ssid
        ? [place?.wifiSsid || place?.ssid]
        : [];
  if (!tag || !label || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return {
    tag,
    label,
    latitude,
    longitude,
    radiusMeters: Number.isFinite(radiusMeters) ? radiusMeters : 250,
    coordinateSystem,
    wifiSsids: wifiSsids.map((item) => String(item || "").trim()).filter(Boolean),
  };
}

function knownPlaceSortWeight(tag = "") {
  if (tag === "home") return 0;
  if (tag === "work") return 1;
  return 10;
}

export function renderKnownPlaceReference(places = {}) {
  const rows = Object.entries(places || {})
    .map(([tag, place]) => normalizeKnownPlaceReference(tag, place))
    .filter(Boolean)
    .sort((left, right) => knownPlaceSortWeight(left.tag) - knownPlaceSortWeight(right.tag) || left.tag.localeCompare(right.tag));
  if (!rows.length) return "无已知地点对照。";
  return rows.map((place) => {
    const parts = [
      `- ${place.tag}: ${place.label}`,
      `坐标(${place.coordinateSystem})=${place.latitude},${place.longitude}`,
      `半径=${Math.round(place.radiusMeters)}米`,
    ];
    if (place.wifiSsids.length) parts.push(`Wi-Fi=${place.wifiSsids.join("/")}`);
    return parts.join("；");
  }).join("\n");
}

async function readRuntimeKnownPlaces(knownPlacesPath) {
  const runtimeValue = await readJsonIfExists(knownPlacesPath || paths.whereaboutsKnownPlaces, {});
  return runtimeKnownPlacesFromValue(runtimeValue);
}

export async function readKnownPlaceReferenceFromConfig(config = {}) {
  const whereabouts = config.whereabouts || {};
  const runtimePlaces = await readRuntimeKnownPlaces(whereabouts.knownPlacesPath);
  return {
    ...(whereabouts.knownPlaces || {}),
    ...runtimePlaces,
  };
}

export function renderUserPlanWindowOnly(planWindow) {
  const user = planWindow?.user || {};
  const lines = [
    planWindow?.timeContext || "",
    renderPlanItem("上一段", user.previous),
    renderPlanItem("当前", user.current),
    renderPlanItem("下一段", user.next),
  ].filter(Boolean);
  return lines.length ? lines.join("\n") : "无用户计划。";
}

export function renderLocationFact(current) {
  const snapshot = current?.snapshot;
  if (!snapshot) return "当前位置不确定，停留时间不确定。";
  const freshness = current?.isFresh
    ? "位置新鲜"
    : `位置可能过期，约${current?.ageMinutes ?? "未知"}分钟前更新`;
  const lines = [
    `${freshness}。`,
    `当前位置：${snapshot.placeText || "未知位置"}${snapshot.city ? `（${snapshot.city}）` : ""}。`,
    `停留时间：${minuteText(snapshot.stayDurationMinutes)}。`,
  ];
  if (snapshot.geocode?.formattedAddress) lines.push(`定位地址：${snapshot.geocode.formattedAddress}。`);
  if (snapshot.geocode?.amapLocation) lines.push(`高德坐标：${snapshot.geocode.amapLocation}。`);
  if (snapshot.placeChange?.text) lines.push(`位置变化：${snapshot.placeChange.text}。`);
  return lines.join("");
}

export function renderRecentUserContextFacts(events = []) {
  const lines = [];
  for (const event of (Array.isArray(events) ? events : []).slice(-RECENT_CHAT_LIMIT)) {
    const text = compactText(event?.text, 240);
    if (!text) continue;
    const role = ROLE_LABELS[event?.role] || event?.role || "未知";
    lines.push(`- ${eventTime(event?.at)} ${role}：${text}`.trim());
  }
  return lines.join("\n") || "无最近上下文。";
}

function notificationPayloadText(notification) {
  const payload = notification?.payload || {};
  return [payload.title, payload.text, payload.extra]
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .join(" ");
}

function notificationPackageName(notification) {
  const payload = notification?.payload || {};
  return String(payload.packageName || payload.package || "unknown").trim() || "unknown";
}

function isStrongNotification(notification) {
  if (typeof notification?.isStrong === "boolean") return notification.isStrong;
  return isStrongPhoneNotificationPayload(notification?.payload || {});
}

export function renderStrongNotificationDigest(store, { now = new Date(), lookbackMs = DEFAULT_NOTIFICATION_LOOKBACK_MS } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const threshold = Number.isFinite(nowMs) ? nowMs - lookbackMs : 0;
  const items = [];
  for (const notification of Array.isArray(store?.notifications) ? store.notifications : []) {
    if (notification?.accepted === false) continue;
    if (!isStrongNotification(notification)) continue;
    const receivedMs = Date.parse(String(notification?.receivedAt || ""));
    if (Number.isFinite(receivedMs) && receivedMs < threshold) continue;
    const text = compactText(notificationPayloadText(notification), 220);
    if (!text) continue;
    const at = notificationTime(notification.receivedAt);
    const packageName = notificationPackageName(notification);
    items.push(`- ${at ? `${at} ` : ""}${packageName} | ${text}`.trim());
  }
  return items.slice(-12).join("\n") || "无最近强通知。";
}

export function buildUserCurrentStateInputText({
  now = new Date(),
  recentUserContextFacts = "无明确相关事实。",
  userPlanWindow = "无用户计划。",
  locationFact = "当前位置不确定，停留时间不确定。",
  knownPlaceReference = "无已知地点对照。",
  strongNotificationDigest = null,
} = {}) {
  const notificationDigest = strongNotificationDigest ?? "无最近强通知。";
  return [
    "当前北京时间：",
    beijingMinuteStamp(now),
    "",
    `最近上下文（最近 ${RECENT_CHAT_LIMIT} 条消息，未过滤）：`,
    String(recentUserContextFacts || "").trim() || "无最近上下文。",
    "",
    "用户当前和相邻计划：",
    String(userPlanWindow || "").trim() || "无用户计划。",
    "",
    "位置事实：",
    String(locationFact || "").trim() || "当前位置不确定，停留时间不确定。",
    "",
    "已知地点对照：",
    String(knownPlaceReference || "").trim() || "无已知地点对照。",
    "",
    "最近强通知：",
    String(notificationDigest || "").trim() || "无最近强通知。",
  ].join("\n");
}

export async function collectUserCurrentStateMaterials({
  config = {},
  sessionId = REAL_WEIXIN_SESSION_ID,
  now = new Date(),
} = {}) {
  const effectiveSessionId = resolveSessionId(sessionId);
  const [recentChatFact, planFact, whereaboutsFact, notificationStore, knownPlaces] = await Promise.all([
    readRecentChatFact({ sessionId: effectiveSessionId, limit: RECENT_CHAT_LIMIT }),
    readCurrentPlanFact({ now }),
    readCurrentWhereaboutsFact({ whereaboutsConfig: config.whereabouts || {}, now }),
    readPhoneNotificationStore({ storePath: config.phoneEvents?.notificationStorePath || paths.phoneNotifications }),
    readKnownPlaceReferenceFromConfig(config).catch(() => ({})),
  ]);
  return {
    recentUserContextFacts: renderRecentUserContextFacts(recentChatFact.recentEvents),
    userPlanWindow: renderUserPlanWindowOnly(planFact.planWindow),
    locationFact: renderLocationFact(whereaboutsFact.whereabouts),
    knownPlaceReference: renderKnownPlaceReference(knownPlaces),
    strongNotificationDigest: renderStrongNotificationDigest(notificationStore, { now }),
    sourceCursor: latestUserSourceCursor(recentChatFact.recentEvents),
    strongNotificationCursor: latestStrongNotificationCursor(notificationStore),
    locationSignature: currentStateLocationSignature(whereaboutsFact.whereabouts),
    userPlanSegmentSignature: currentStateUserPlanSegmentSignature(planFact.planWindow),
  };
}

export function currentStateLocationSignature(current) {
  const snapshot = current?.snapshot;
  if (!snapshot) return "unknown";
  const placeTag = String(snapshot.placeTag || "").trim();
  if (placeTag && placeTag !== "unknown") return `tag:${placeTag}`;
  const changedTo = String(snapshot.placeChange?.to || "").trim();
  if (changedTo && changedTo !== "unknown") return `tag:${changedTo}`;
  const placeText = String(
    snapshot.placeText
      || snapshot.geocode?.aoiName
      || snapshot.geocode?.poiName
      || snapshot.geocode?.areaName
      || snapshot.geocode?.formattedAddress
      || "",
  ).trim();
  return placeText ? `place:${placeText}` : "unknown";
}

export function currentStateUserPlanSegmentSignature(planWindow) {
  const current = planWindow?.user?.current;
  const dateKey = String(planWindow?.dateKey || planWindow?.calendarDateKey || "").trim() || "unknown-date";
  if (!current) return `${dateKey}|none`;
  return [dateKey, current.index, current.start, current.end, current.text || current.line || ""]
    .map((value) => String(value ?? "").trim())
    .join("|");
}

function currentStateRefreshSignatures(materials = {}) {
  return {
    locationSignature: String(materials.locationSignature || `rendered:${materials.locationFact || ""}`).trim(),
    userPlanSegmentSignature: String(materials.userPlanSegmentSignature || `rendered:${materials.userPlanWindow || ""}`).trim(),
    sourceCursor: normalizeCursor(materials.sourceCursor),
    strongNotificationCursor: normalizeCursor(materials.strongNotificationCursor),
  };
}

export async function evaluateUserCurrentStateRefresh({
  materials = {},
  now = new Date(),
  statePath,
  maxAgeMs = DEFAULT_REFRESH_MAX_AGE_MS,
} = {}) {
  const previous = await readJsonIfExists(statePath, null);
  const signatures = currentStateRefreshSignatures(materials);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const updatedAtMs = Date.parse(String(previous?.updatedAt || ""));
  const ageMs = Number.isFinite(nowMs) && Number.isFinite(updatedAtMs) ? Math.max(0, nowMs - updatedAtMs) : null;
  const effectiveMaxAgeMs = Math.max(0, Number(maxAgeMs) || DEFAULT_REFRESH_MAX_AGE_MS);
  const triggers = [];
  if (ageMs == null || ageMs >= effectiveMaxAgeMs) triggers.push("max-age");
  if (previous && signatures.locationSignature !== "unknown" && signatures.locationSignature !== previous.locationSignature) {
    triggers.push("location-changed");
  }
  if (previous && signatures.userPlanSegmentSignature !== previous.userPlanSegmentSignature) {
    triggers.push("user-plan-segment-changed");
  }
  if (previous && cursorKey(signatures.sourceCursor) && cursorKey(signatures.sourceCursor) !== cursorKey(previous.sourceCursor)) {
    triggers.push("new-user-event");
  }
  if (previous && cursorKey(signatures.strongNotificationCursor)
    && cursorKey(signatures.strongNotificationCursor) !== cursorKey(previous.strongNotificationCursor)) {
    triggers.push("strong-notification");
  }
  return {
    shouldRefresh: triggers.length > 0,
    triggers,
    ageMs,
    maxAgeMs: effectiveMaxAgeMs,
    previous,
    ...signatures,
  };
}

export function normalizeCurrentStateSummary(text) {
  let value = String(text || "").trim();
  const fenced = value.match(/^```(?:\w+)?\s*([\s\S]*?)```$/);
  if (fenced) value = fenced[1].trim();
  value = value
    .replace(/^["“]+|["”]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return value || "用户当前状态暂时缺少足够材料判断。";
}

export async function refreshUserCurrentState({
  config = {},
  provider = null,
  providerFactory = null,
  now = new Date(),
  outputPath = config.userCurrentState?.outputPath || paths.userCurrentState,
  statePath = config.userCurrentState?.statePath || path.join(path.dirname(outputPath), "current-state-refresh.json"),
  maxAgeMs = config.userCurrentState?.maxAgeMs || DEFAULT_REFRESH_MAX_AGE_MS,
  ttlMs = config.userCurrentState?.ttlMs || DEFAULT_STATE_TTL_MS,
  sessionId = config.userCurrentState?.sessionId || config.activeChat?.sessionId || REAL_WEIXIN_SESSION_ID,
  materials = null,
} = {}) {
  const resolvedMaterials = materials || await collectUserCurrentStateMaterials({ config, sessionId, now });
  const decision = await evaluateUserCurrentStateRefresh({ materials: resolvedMaterials, now, statePath, maxAgeMs });
  if (!decision.shouldRefresh) {
    const currentFact = await readUserCurrentStateFact({ config, outputPath, statePath, now, ttlMs });
    const summary = currentFact.userCurrentStateText;
    await appendRunLog("user_current_state_refresh_skipped", {
      outputPath,
      statePath,
      reason: "no-trigger",
      ageMs: decision.ageMs,
      maxAgeMs: decision.maxAgeMs,
    });
    return {
      ok: true,
      skipped: true,
      reason: "no-trigger",
      triggers: [],
      summary,
      outputPath,
      statePath,
      ageMs: decision.ageMs,
      maxAgeMs: decision.maxAgeMs,
    };
  }

  provider ||= await providerFactory?.();
  if (!provider?.generateText) throw new Error("user current state refresh requires a provider.");
  const instructions = await readTextIfExists(PROMPT_PATH, "");
  const inputText = buildUserCurrentStateInputText({ now, ...resolvedMaterials });
  const result = await generateTextWithOverloadedRetry(provider, {
    purpose: "user-current-state",
    instructions,
    inputText,
  }, {
    onRetry: ({ retryDelayMs, error }) => appendRunLog("user_current_state_overloaded_retry", { retryDelayMs, error }),
  });
  if (!result?.ok) throw new Error(result?.error || "user current state provider failed.");
  const summary = normalizeCurrentStateSummary(result.text);
  await writeTextFile(outputPath, `${summary}\n`);
  const effectiveTtlMs = positiveDuration(ttlMs, DEFAULT_STATE_TTL_MS);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now || ""));
  await writeJsonFile(statePath, {
    version: 2,
    updatedAt: beijingIsoLike(now),
    summary,
    ttlMs: effectiveTtlMs,
    expiresAt: new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) + effectiveTtlMs).toISOString(),
    sourceCursor: decision.sourceCursor,
    strongNotificationCursor: decision.strongNotificationCursor,
    locationSignature: decision.locationSignature,
    userPlanSegmentSignature: decision.userPlanSegmentSignature,
  });
  await appendRunLog("user_current_state_refreshed", {
    outputPath,
    statePath,
    triggers: decision.triggers,
    provider: result.provider || provider.name || "",
    model: result.model || "",
    usage: result.usage || null,
    durationMs: result.durationMs || 0,
    overloadedRetry: result.overloadedRetry || null,
    summaryPreview: summary.slice(0, 240),
  });
  return {
    ok: true,
    skipped: false,
    triggers: decision.triggers,
    summary,
    outputPath,
    statePath,
    inputText,
    provider: result.provider || provider.name || "",
    model: result.model || "",
    usage: result.usage || null,
    durationMs: result.durationMs || 0,
  };
}

function latestUserSourceCursor(events) {
  const event = [...(Array.isArray(events) ? events : [])]
    .reverse()
    .find((item) => item?.role === "user" && (item?.id || item?.eventSeq || item?.at));
  if (!event) return null;
  return {
    eventId: String(event.id || "").trim(),
    eventSeq: Number.isFinite(Number(event.eventSeq)) ? Number(event.eventSeq) : null,
    at: String(event.at || "").trim(),
  };
}

function latestStrongNotificationCursor(store) {
  const notification = [...(Array.isArray(store?.notifications) ? store.notifications : [])]
    .reverse()
    .find((item) => item?.accepted !== false && isStrongNotification(item) && item?.receivedAt);
  if (!notification) return null;
  return {
    receivedAt: String(notification.receivedAt || "").trim(),
    packageName: notificationPackageName(notification),
  };
}

function normalizeCursor(cursor) {
  if (!cursor) return null;
  if (typeof cursor === "string") return cursor.trim() || null;
  if (typeof cursor !== "object" || Array.isArray(cursor)) return null;
  const normalized = {};
  for (const key of Object.keys(cursor).sort()) {
    const value = cursor[key];
    if (value == null || value === "") continue;
    normalized[key] = value;
  }
  return Object.keys(normalized).length ? normalized : null;
}

function cursorKey(cursor) {
  const normalized = normalizeCursor(cursor);
  return normalized == null ? "" : typeof normalized === "string" ? normalized : JSON.stringify(normalized);
}

function positiveDuration(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
