import { paths } from "../../../core/config/project-paths.mjs";
import { readJsonIfExists, updateJsonFile } from "../../../core/storage/text-file.mjs";

const DEFAULT_STORE = {
  version: 1,
  notifications: [],
  lastUpdatedAt: null,
};

const TASKER_NOTIFICATION_FIELDS = ["packageName", "title", "text", "extra", "source", "timestamp"];
const NON_STRONG_NOTIFICATION_PACKAGES = new Set([
  "com.tencent.mm",
  "com.alibaba.android.rimet",
]);

export async function readPhoneNotificationStore({ storePath = paths.phoneNotifications } = {}) {
  return await readJsonIfExists(storePath, DEFAULT_STORE);
}

function packageNameFromPayload(payload = {}) {
  return String(payload.packageName || payload.package || "unknown").trim() || "unknown";
}

function packageNameOf(notification) {
  const payload = notification?.payload && typeof notification.payload === "object" ? notification.payload : {};
  return packageNameFromPayload(payload);
}

export function isStrongPhoneNotificationPayload(payload = {}) {
  return !NON_STRONG_NOTIFICATION_PACKAGES.has(packageNameFromPayload(payload));
}

function trimNotificationsPerPackage(notifications, maxNotifications) {
  const counts = new Map();
  const keepIndexes = new Set();
  for (let index = notifications.length - 1; index >= 0; index -= 1) {
    const notification = notifications[index];
    const packageName = packageNameOf(notification);
    const count = counts.get(packageName) || 0;
    if (count >= maxNotifications) continue;
    counts.set(packageName, count + 1);
    keepIndexes.add(index);
  }
  return notifications.filter((_, index) => keepIndexes.has(index));
}

async function appendPhoneNotification(notification, {
  config = {},
  storePath = config.notificationStorePath || paths.phoneNotifications,
} = {}) {
  const maxNotifications = Math.max(1, Number(config.maxNotifications || 200));
  await updateJsonFile(storePath, (store) => {
    const notifications = Array.isArray(store?.notifications) ? store.notifications : [];
    return {
      version: 1,
      notifications: trimNotificationsPerPackage([...notifications, notification], maxNotifications),
      lastUpdatedAt: notification.receivedAt,
    };
  }, DEFAULT_STORE);
}

export async function ingestPhoneNotification(payload, {
  config = {},
  storePath = config.notificationStorePath || paths.phoneNotifications,
  now = new Date(),
} = {}) {
  const receivedAt = now.toISOString();
  const normalizedPayload = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : { value: payload };
  const notification = {
    receivedAt,
    isStrong: isStrongPhoneNotificationPayload(normalizedPayload),
    payload: normalizedPayload,
  };
  await appendPhoneNotification(notification, { config, storePath });
  return { ok: true, accepted: true, notification };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchFieldEnd(text, nextField) {
  const pattern = nextField
    ? new RegExp(`"\\s*,\\s*\\r?\\n\\s*"${escapeRegExp(nextField)}"\\s*:\\s*"`)
    : /"\s*\r?\n\s*}\s*$/;
  return pattern.exec(text);
}

export function recoverTaskerNotificationPayload(rawBody) {
  const text = String(rawBody || "").trim();
  if (!text.startsWith("{") || !text.endsWith("}")) return null;
  const payload = {};
  let cursor = 0;

  for (let index = 0; index < TASKER_NOTIFICATION_FIELDS.length; index += 1) {
    const field = TASKER_NOTIFICATION_FIELDS[index];
    const marker = `"${field}": "`;
    const markerIndex = text.indexOf(marker, cursor);
    if (markerIndex < 0) return null;
    const valueStart = markerIndex + marker.length;
    const rest = text.slice(valueStart);
    const endMatch = matchFieldEnd(rest, TASKER_NOTIFICATION_FIELDS[index + 1]);
    if (!endMatch) return null;
    payload[field] = rest.slice(0, endMatch.index);
    cursor = valueStart + endMatch.index;
  }

  return payload.source === "honor-tasker" ? payload : null;
}

export async function recordPhoneNotificationFailure({
  error = "",
  rawBody = "",
  packageName = "",
  source = "honor-tasker",
} = {}, {
  config = {},
  storePath = config.notificationStorePath || paths.phoneNotifications,
  now = new Date(),
} = {}) {
  const receivedAt = now.toISOString();
  const notification = {
    receivedAt,
    accepted: false,
    isStrong: false,
    reason: "invalid_json",
    payload: {
      packageName: String(packageName || "unknown").trim() || "unknown",
      source,
      error: String(error || ""),
      rawBodyPreview: String(rawBody || "").slice(0, 2000),
    },
  };
  await appendPhoneNotification(notification, { config, storePath });
  return { ok: false, accepted: false, reason: "invalid_json", notification };
}
