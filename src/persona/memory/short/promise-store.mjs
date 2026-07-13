import { randomUUID } from "node:crypto";

import { paths } from "../../../core/config/project-paths.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../../../core/config/real-session.mjs";
import { withFileLock } from "../../../core/runtime/file-lock.mjs";
import { readJsonFile, writeJsonFile } from "../../../core/storage/text-file.mjs";
import { beijingIsoLike, beijingMinuteStamp } from "../../../core/time/beijing-time.mjs";

function defaultStore() {
  return { version: 1, promises: [] };
}

const MAX_DELIVERY_ATTEMPTS = 5;

export async function readPromiseStore(filePath = paths.chatPromises) {
  const store = await readJsonFile(filePath, defaultStore());
  return {
    version: 1,
    promises: Array.isArray(store?.promises) ? [...store.promises] : [],
  };
}

export async function createChatPromise({
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
  dueAt,
  locationTrigger = "",
  condition = "",
  messageHint = "",
  sourceEventIds = [],
  createdAt = beijingIsoLike(),
} = {}, filePath = paths.chatPromises) {
  sessionId = resolveSessionId(sessionId);
  const normalizedDueAt = normalizeDueAt(dueAt);
  const normalizedLocationTrigger = normalizeLocationTrigger(locationTrigger);
  const triggerType = normalizedLocationTrigger ? "location" : "time";
  if (triggerType === "time" && !normalizedDueAt) return { created: false, reason: "missing-due-at", promise: null };
  return withFileLock(filePath, async () => {
    const store = await readPromiseStore(filePath);
    const duplicate = store.promises.find((promise) => (
      isOutstandingPromiseStatus(promise.status)
      && promise.sessionId === sessionId
      && promise.channel === channel
      && promiseTriggerType(promise) === triggerType
      && promiseTriggerKey(promise) === (triggerType === "location" ? normalizedLocationTrigger : normalizedDueAt)
      && compact(promise.messageHint, 80) === compact(messageHint, 80)
    ));
    if (duplicate) return { created: false, reason: "duplicate", promise: duplicate };
    const promise = {
      id: randomUUID(),
      status: "open",
      sessionId,
      channel,
      createdAt,
      triggerType,
      condition: compact(condition, 300),
      messageHint: compact(messageHint, 300),
      sourceEventIds: Array.isArray(sourceEventIds) ? sourceEventIds.map(String).filter(Boolean) : [],
    };
    if (triggerType === "location") {
      promise.locationTrigger = normalizedLocationTrigger;
    } else {
      promise.dueAt = normalizedDueAt;
    }
    store.promises.push(promise);
    await writeJsonFile(filePath, store);
    return { created: true, promise };
  });
}

export async function claimDueChatPromise({ now = new Date(), sessionId = REAL_WEIXIN_SESSION_ID, channel = "local" } = {}, filePath = paths.chatPromises) {
  sessionId = resolveSessionId(sessionId);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  return withFileLock(filePath, async () => {
    const store = await readPromiseStore(filePath);
    const promise = store.promises.find((item) => (
      isClaimablePromise(item, nowMs)
      && item.sessionId === sessionId
      && item.channel === channel
      && promiseTriggerType(item) === "time"
      && item.dueAt
      && Date.parse(`${item.dueAt.replace(" ", "T")}:00+08:00`) <= nowMs
    ));
    if (!promise) return null;
    promise.status = "claimed";
    promise.claimedAt = beijingIsoLike(now);
    await writeJsonFile(filePath, store);
    return promise;
  });
}

export async function claimLocationChatPromise({ locationTrigger = "", sessionId = REAL_WEIXIN_SESSION_ID, channel = "local", now = new Date() } = {}, filePath = paths.chatPromises) {
  sessionId = resolveSessionId(sessionId);
  const normalizedLocationTrigger = normalizeLocationTrigger(locationTrigger);
  if (!normalizedLocationTrigger) return null;
  return withFileLock(filePath, async () => {
    const store = await readPromiseStore(filePath);
    const promise = store.promises.find((item) => (
      isClaimablePromise(item, new Date(now).getTime())
      && item.sessionId === sessionId
      && item.channel === channel
      && promiseTriggerType(item) === "location"
      && item.locationTrigger === normalizedLocationTrigger
    ));
    if (!promise) return null;
    promise.status = "claimed";
    promise.claimedAt = beijingIsoLike(now);
    promise.claimedLocationTrigger = normalizedLocationTrigger;
    await writeJsonFile(filePath, store);
    return promise;
  });
}

export async function claimChatPromiseById({ id, sessionId = REAL_WEIXIN_SESSION_ID, channel = "local", now = new Date() } = {}, filePath = paths.chatPromises) {
  const normalizedId = String(id || "").trim();
  if (!normalizedId) return null;
  sessionId = resolveSessionId(sessionId);
  return withFileLock(filePath, async () => {
    const store = await readPromiseStore(filePath);
    const promise = store.promises.find((item) => (
      item.id === normalizedId
      && isClaimablePromise(item, new Date(now).getTime())
      && item.sessionId === sessionId
      && item.channel === channel
    ));
    if (!promise) return null;
    promise.status = "claimed";
    promise.claimedAt = beijingIsoLike(now);
    await writeJsonFile(filePath, store);
    return promise;
  });
}

export async function settleChatPromise({
  id,
  ok,
  error = "",
  receiptId = "",
  deliveryId = "",
  deliveredAt = "",
} = {}, filePath = paths.chatPromises) {
  if (!id) return null;
  const normalizedReceiptId = String(receiptId || "").trim();
  return withFileLock(filePath, async () => {
    const store = await readPromiseStore(filePath);
    const promise = store.promises.find((item) => item.id === id);
    if (!promise) return null;
    if (promise.status === "done" || promise.status === "dead") return promise;
    if (!ok && normalizedReceiptId && promise.lastFailedDeliveryReceiptId === normalizedReceiptId) return promise;
    if (ok) {
      promise.status = "done";
      promise.doneAt = deliveredAt && Number.isFinite(Date.parse(deliveredAt))
        ? new Date(deliveredAt).toISOString()
        : beijingIsoLike();
      promise.deliveryReceiptId = String(receiptId || promise.deliveryReceiptId || "").trim() || null;
      promise.deliveryId = String(deliveryId || "").trim() || null;
      promise.nextAttemptAt = null;
      promise.lastError = null;
    } else {
      const attempts = Number(promise.attempts || 0) + 1;
      promise.attempts = attempts;
      promise.status = attempts >= MAX_DELIVERY_ATTEMPTS ? "dead" : "retry";
      promise.nextAttemptAt = promise.status === "retry"
        ? new Date(Date.now() + retryDelayMs(attempts)).toISOString()
        : null;
      promise.lastError = compact(error, 300);
      promise.failedAt = beijingIsoLike();
      promise.lastFailedDeliveryReceiptId = normalizedReceiptId || null;
      promise.deliveryReceiptId = null;
      promise.pendingDeliveryAt = null;
    }
    await writeJsonFile(filePath, store);
    return promise;
  });
}

export async function markChatPromisePendingDelivery({ id, receiptId, now = new Date() } = {}, filePath = paths.chatPromises) {
  const normalizedId = String(id || "").trim();
  const normalizedReceiptId = String(receiptId || "").trim();
  if (!normalizedId || !normalizedReceiptId) return null;
  return withFileLock(filePath, async () => {
    const store = await readPromiseStore(filePath);
    const promise = store.promises.find((item) => item.id === normalizedId);
    if (!promise) return null;
    if (promise.status === "done" || promise.status === "dead") return promise;
    if (promise.status === "pending_delivery" && promise.deliveryReceiptId && promise.deliveryReceiptId !== normalizedReceiptId) {
      throw new Error(`promise already awaits another delivery: ${normalizedId}`);
    }
    promise.status = "pending_delivery";
    promise.deliveryReceiptId = normalizedReceiptId;
    promise.pendingDeliveryAt = beijingIsoLike(now);
    promise.nextAttemptAt = null;
    await writeJsonFile(filePath, store);
    return promise;
  });
}

export async function updateChatPromiseDueAt({
  id,
  dueAt,
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
} = {}, filePath = paths.chatPromises) {
  const normalizedId = String(id || "").trim();
  if (!normalizedId) throw new Error("missing promise id");
  sessionId = resolveSessionId(sessionId);
  const normalizedDueAt = normalizeDueAt(dueAt);
  if (!normalizedDueAt) throw new Error("invalid promise dueAt");
  return withFileLock(filePath, async () => {
    const store = await readPromiseStore(filePath);
    const promise = store.promises.find((item) => (
      item.id === normalizedId
      && item.sessionId === sessionId
      && item.channel === channel
    ));
    if (!promise) throw new Error("promise not found");
    if (!["open", "retry"].includes(promise.status)) throw new Error("only open promise can be rescheduled");
    promise.dueAt = normalizedDueAt;
    promise.updatedAt = beijingIsoLike();
    await writeJsonFile(filePath, store);
    return promise;
  });
}

export function renderPromiseTaskInstruction(promise, { now = new Date() } = {}) {
  if (!promise) return "";
  const triggerType = promiseTriggerType(promise);
  const condition = promise.condition
    ? compact(promise.condition, 300)
    : triggerType === "location"
      ? `发生地点触发 ${promise.locationTrigger}`
      : `到达承诺时间 ${promise.dueAt}`;
  const messageHint = promise.messageHint
    ? compact(promise.messageHint, 300)
    : "兑现之前答应主动联系用户的事。";
  const lines = [
    `当前北京时间：${beijingMinuteStamp(now)}`,
  ];
  if (triggerType === "location") {
    lines.push(`地点触发：${promise.locationTrigger}`);
  } else {
    lines.push(`承诺时间：${promise.dueAt}`);
  }
  lines.push(
    `现在发生了：${condition}`,
    `触发条件：${condition}`,
    `要兑现的话：${messageHint}`,
    `你现在需要：${messageHint}`,
  );
  return lines.filter(Boolean).join("\n");
}

function normalizeDueAt(value) {
  const text = String(value || "").trim();
  const match = text.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})/);
  if (!match) return "";
  const hour = Number.parseInt(match[2], 10);
  const minute = Number.parseInt(match[3], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return "";
  return `${match[1]} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function normalizeLocationTrigger(value) {
  const text = String(value || "").trim();
  return ["enter:home", "leave:home", "enter:work", "leave:work"].includes(text) ? text : "";
}

function promiseTriggerType(promise) {
  return promise?.triggerType === "location" ? "location" : "time";
}

function promiseTriggerKey(promise) {
  return promiseTriggerType(promise) === "location" ? String(promise?.locationTrigger || "") : String(promise?.dueAt || "");
}

function compact(value, maxChars) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maxChars ? text.slice(0, maxChars).trim() : text;
}

function isOutstandingPromiseStatus(status) {
  return ["open", "retry", "claimed", "generating", "pending_delivery"].includes(String(status || ""));
}

function isClaimablePromise(promise, nowMs) {
  if (promise?.status === "open") return true;
  if (promise?.status !== "retry") return false;
  const retryAtMs = Date.parse(String(promise.nextAttemptAt || ""));
  return !Number.isFinite(retryAtMs) || retryAtMs <= nowMs;
}

function retryDelayMs(attempts) {
  return Math.min(30 * 60_000, 60_000 * (2 ** Math.max(0, Number(attempts || 1) - 1)));
}
