import { ingestPhoneNotification, recoverTaskerNotificationPayload, recordPhoneNotificationFailure } from "../persona/memory/short/phone-notifications.mjs";
import { ingestWhereabouts } from "../persona/memory/short/whereabouts.mjs";
import { appendHeartbeatLocationEvent } from "../heartbeat/location-events.mjs";

function parseJsonBodyText(text) {
  return text ? JSON.parse(text) : {};
}

function packageNameFromRawBody(text) {
  const match = String(text || "").match(/"packageName"\s*:\s*"([^"]+)"/);
  return match?.[1] || "";
}

export async function handleWhereaboutsSignal({
  payload,
  config = {},
  logger = null,
  now = new Date(),
} = {}) {
  const result = await ingestWhereabouts(payload, {
    config: { ...(config?.whereabouts || {}), proxyUrl: config?.proxyUrl || "" },
    now,
  });
  const heartbeatLocationEvent = result.locationEvent?.trigger
    ? await appendHeartbeatLocationEvent({
      locationEvent: result.locationEvent,
      snapshot: result.snapshot,
      now,
    })
    : null;
  await logger?.event?.("whereabouts_ingested", {
    source: result.snapshot?.source || "",
    city: result.snapshot?.city || "",
    citySource: result.snapshot?.citySource || "",
    placeTag: result.snapshot?.placeTag || "",
    locationTrigger: result.locationEvent?.trigger || "",
    heartbeatLocationEventId: heartbeatLocationEvent?.id || null,
    isInBeijing: result.snapshot?.isInBeijing === true,
    stayDurationMinutes: result.snapshot?.stayDurationMinutes ?? null,
  });
  if (heartbeatLocationEvent) result.heartbeatLocationEvent = heartbeatLocationEvent;
  return result;
}

export async function handlePhoneNotificationRawSignal({
  rawBody = "",
  config = {},
  logger = null,
  now = new Date(),
} = {}) {
  let payload = null;
  try {
    payload = parseJsonBodyText(rawBody);
  } catch (error) {
    payload = recoverTaskerNotificationPayload(rawBody);
    if (payload) {
      const result = await ingestPhoneNotification(payload, { config: config?.phoneEvents || {}, now });
      await logger?.event?.("phone_notification_ingested", {
        accepted: true,
        reason: "recovered_invalid_json",
        packageName: result.notification?.payload?.packageName || result.notification?.payload?.package || "",
        error: String(error?.message || error),
      });
      return { statusCode: 200, result: { ...result, reason: "recovered_invalid_json" } };
    }
    const result = await recordPhoneNotificationFailure({
      error: String(error?.message || error),
      rawBody,
      packageName: packageNameFromRawBody(rawBody),
    }, { config: config?.phoneEvents || {}, now });
    await logger?.event?.("phone_notification_ingest_failed", {
      reason: result.reason,
      packageName: result.notification?.payload?.packageName || "",
      error: result.notification?.payload?.error || "",
    });
    return { statusCode: 400, result };
  }
  const result = await ingestPhoneNotification(payload, { config: config?.phoneEvents || {}, now });
  await logger?.event?.("phone_notification_ingested", {
    accepted: result.accepted === true,
    reason: result.reason || "",
    packageName: result.notification?.payload?.packageName || result.notification?.payload?.package || "",
  });
  return { statusCode: 200, result };
}
