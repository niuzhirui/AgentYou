import { createHash } from "node:crypto";
import path from "node:path";

import { paths } from "../core/config/project-paths.mjs";
import { withFileLock } from "../core/runtime/file-lock.mjs";
import { readJsonFile, writeJsonFile } from "../core/storage/text-file.mjs";
import { beijingIsoLike } from "../core/time/beijing-time.mjs";
import { appendSemanticEventOnce } from "../persona/context/semantic-transcript-store.mjs";
import { queuePromisesFromReply } from "../persona/memory/short/promise-check.mjs";
import { settleChatPromise } from "../persona/memory/short/promise-store.mjs";
import { settleToolTaskDelivery } from "../tools/tool-tasks.mjs";

const DEFAULT_STORE_PATH = path.join(paths.runtime, "outbox", "outbound-receipts.json");

function defaultStore() {
  return { version: 1, receipts: {} };
}

function normalizeText(value) {
  return String(value ?? "").trim();
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function normalizeStore(value) {
  return {
    version: 1,
    receipts: value?.receipts && typeof value.receipts === "object" && !Array.isArray(value.receipts)
      ? value.receipts
      : {},
  };
}

function receiptIdFromKey(idempotencyKey) {
  return `outbound-${sha256(idempotencyKey)}`;
}

function assistantEventIdFromReceipt(receiptId) {
  return `assistant-${sha256(`outbound-assistant:${receiptId}`)}`;
}

function projectionFingerprint(projection) {
  return sha256(JSON.stringify(projection || {}));
}

function receiptLockPath(storePath, receiptId) {
  return `${storePath}.${sha256(receiptId)}.project`;
}

function deliveredItems(sent) {
  return (Array.isArray(sent) ? sent : []).map((item) => ({
    clientId: normalizeText(item?.clientId),
    type: normalizeText(item?.type),
    text: normalizeText(item?.text),
    mediaUrl: normalizeText(item?.mediaUrl || item?.mediaPath),
  }));
}

export function outboundDeliveryId({ receiptId, sent = [], channel = "weixin" } = {}) {
  const normalizedReceiptId = normalizeText(receiptId);
  if (!normalizedReceiptId) throw new Error("receiptId is required");
  return `${normalizeText(channel) || "outbound"}-${sha256(JSON.stringify({
    receiptId: normalizedReceiptId,
    deliveredItems: deliveredItems(sent),
  }))}`;
}

export async function readOutboundReceiptStore(storePath = DEFAULT_STORE_PATH) {
  return normalizeStore(await readJsonFile(storePath, defaultStore()));
}

export async function readOutboundReceipt(receiptId, storePath = DEFAULT_STORE_PATH) {
  const normalizedReceiptId = normalizeText(receiptId);
  if (!normalizedReceiptId) return null;
  const store = await readOutboundReceiptStore(storePath);
  return store.receipts[normalizedReceiptId] || null;
}

export async function prepareOutboundReceipt({
  idempotencyKey,
  source,
  sessionId,
  channel,
  projection,
  now = new Date(),
} = {}, storePath = DEFAULT_STORE_PATH) {
  const stableKey = normalizeText(idempotencyKey);
  if (!stableKey) throw new Error("outbound receipt idempotencyKey is required");
  const receiptId = receiptIdFromKey(stableKey);
  const fingerprint = projectionFingerprint(projection);
  return withFileLock(storePath, async () => {
    const store = await readOutboundReceiptStore(storePath);
    const existing = store.receipts[receiptId];
    if (existing) {
      if (existing.projectionFingerprint !== fingerprint) {
        const error = new Error(`outbound receipt idempotency conflict: ${receiptId}`);
        error.statusCode = 409;
        error.code = "outbound_receipt_conflict";
        throw error;
      }
      return { created: false, receipt: existing };
    }
    const createdAt = beijingIsoLike(now);
    const receipt = {
      id: receiptId,
      assistantEventId: assistantEventIdFromReceipt(receiptId),
      idempotencyKey: stableKey,
      source: normalizeText(source) || "outbound",
      sessionId: normalizeText(sessionId),
      channel: normalizeText(channel) || "local",
      status: "prepared",
      projection: projection && typeof projection === "object" ? projection : {},
      projectionFingerprint: fingerprint,
      deliveryId: null,
      queuedId: null,
      deliveredAt: null,
      failedAt: null,
      attempts: 0,
      lastError: null,
      createdAt,
      updatedAt: createdAt,
    };
    store.receipts[receiptId] = receipt;
    await writeJsonFile(storePath, store);
    return { created: true, receipt };
  });
}

export async function markOutboundReceiptPendingDelivery({ receiptId, queuedId = "", now = new Date() } = {}, storePath = DEFAULT_STORE_PATH) {
  return withFileLock(storePath, async () => {
    const store = await readOutboundReceiptStore(storePath);
    const receipt = store.receipts[normalizeText(receiptId)];
    if (!receipt) throw receiptNotFound(receiptId);
    if (["delivered", "cancelled"].includes(receipt.status)) return receipt;
    receipt.status = "pending_delivery";
    receipt.queuedId = normalizeText(queuedId) || receipt.queuedId || null;
    receipt.updatedAt = beijingIsoLike(now);
    await writeJsonFile(storePath, store);
    return receipt;
  });
}

export async function commitOutboundReceipt({
  receiptId,
  deliveryId,
  deliveredAt = new Date().toISOString(),
} = {}, storePath = DEFAULT_STORE_PATH) {
  const normalizedReceiptId = normalizeText(receiptId);
  const normalizedDeliveryId = normalizeText(deliveryId);
  if (!normalizedReceiptId) throw new Error("receiptId is required");
  if (!normalizedDeliveryId) throw new Error("deliveryId is required");
  const deliveredDate = new Date(deliveredAt);
  if (!Number.isFinite(deliveredDate.getTime())) throw new Error("deliveredAt must be a valid timestamp");

  return withFileLock(receiptLockPath(storePath, normalizedReceiptId), async () => {
    const current = await readOutboundReceipt(normalizedReceiptId, storePath);
    if (!current) throw receiptNotFound(normalizedReceiptId);
    if (current.status === "delivered") {
      if (current.deliveryId !== normalizedDeliveryId) {
        const error = new Error(`outbound receipt already committed by another delivery: ${normalizedReceiptId}`);
        error.statusCode = 409;
        error.code = "outbound_receipt_delivery_conflict";
        throw error;
      }
      return { status: "delivered", duplicate: true, receipt: current };
    }
    if (current.status === "cancelled") {
      const error = new Error(`outbound receipt is cancelled: ${normalizedReceiptId}`);
      error.statusCode = 409;
      error.code = "outbound_receipt_cancelled";
      throw error;
    }

    try {
      const projection = await projectReceipt(current, {
        deliveryId: normalizedDeliveryId,
        deliveredAt: deliveredDate.toISOString(),
      });
      const receipt = await updateReceipt(normalizedReceiptId, storePath, (entry) => ({
        ...entry,
        status: "delivered",
        deliveryId: normalizedDeliveryId,
        deliveredAt: deliveredDate.toISOString(),
        updatedAt: beijingIsoLike(),
        lastError: null,
      }));
      return { status: "delivered", duplicate: false, receipt, projection };
    } catch (error) {
      await updateReceipt(normalizedReceiptId, storePath, (entry) => ({
        ...entry,
        status: "retry",
        attempts: Number(entry.attempts || 0) + 1,
        lastError: normalizeText(error?.message || error).slice(0, 500),
        updatedAt: beijingIsoLike(),
      }));
      throw error;
    }
  });
}

export async function failOutboundReceipt({
  receiptId,
  reason = "delivery_failed",
  failedAt = new Date().toISOString(),
  retryable = false,
  settlePromise = true,
} = {}, storePath = DEFAULT_STORE_PATH) {
  const normalizedReceiptId = normalizeText(receiptId);
  if (!normalizedReceiptId) throw new Error("receiptId is required");
  const failedDate = normalizeText(failedAt) ? new Date(failedAt) : new Date();
  if (!Number.isFinite(failedDate.getTime())) throw new Error("failedAt must be a valid timestamp");
  return withFileLock(receiptLockPath(storePath, normalizedReceiptId), async () => {
    const current = await readOutboundReceipt(normalizedReceiptId, storePath);
    if (!current) throw receiptNotFound(normalizedReceiptId);
    if (current.status === "delivered") return { status: "delivered", receipt: current };
    if (current.status === "cancelled") return { status: "cancelled", duplicate: true, receipt: current };
    const promiseSettlement = current.projection?.promiseSettlement;
    if (settlePromise && promiseSettlement?.id) {
      await settleChatPromise({
        id: promiseSettlement.id,
        ok: false,
        error: normalizeText(reason) || "delivery failed",
        receiptId: current.id,
      }, promiseSettlement.filePath || undefined);
    }
    const receipt = await updateReceipt(normalizedReceiptId, storePath, (entry) => ({
      ...entry,
      status: retryable ? "retry" : "cancelled",
      failedAt: failedDate.toISOString(),
      attempts: Number(entry.attempts || 0) + 1,
      lastError: normalizeText(reason).slice(0, 500),
      updatedAt: beijingIsoLike(),
    }));
    return { status: receipt.status, duplicate: false, receipt };
  });
}

async function projectReceipt(receipt, { deliveryId, deliveredAt }) {
  const projection = receipt.projection || {};
  const semanticEvent = projection.semanticEvent;
  let assistantEvent = null;
  if (semanticEvent && typeof semanticEvent === "object") {
    assistantEvent = await appendSemanticEventOnce({
      ...semanticEvent,
      id: receipt.assistantEventId,
      at: deliveredAt,
      meta: {
        ...(semanticEvent.meta || {}),
        outboundReceiptId: receipt.id,
        deliveryId,
        deliveredAt,
      },
    });
  }

  let promiseCheck = null;
  if (projection.promiseCheck && assistantEvent) {
    promiseCheck = await queuePromisesFromReply({
      ...projection.promiseCheck,
      sourceEventIds: [assistantEvent.id],
      now: new Date(deliveredAt),
      idempotencyKey: `outbound-receipt:${receipt.id}:promise-check`,
    });
  }

  let promise = null;
  if (projection.promiseSettlement?.id) {
    promise = await settleChatPromise({
      id: projection.promiseSettlement.id,
      ok: true,
      receiptId: receipt.id,
      deliveryId,
      deliveredAt,
    }, projection.promiseSettlement.filePath || undefined);
  }

  let toolTask = null;
  if (projection.toolTaskSettlement?.id) {
    toolTask = await settleToolTaskDelivery({
      ...projection.toolTaskSettlement,
      receiptId: receipt.id,
      deliveryId,
      deliveredAt,
    }, projection.toolTaskSettlement.filePath || undefined);
  }

  return { assistantEvent, promiseCheck, promise, toolTask };
}

async function updateReceipt(receiptId, storePath, update) {
  return withFileLock(storePath, async () => {
    const store = await readOutboundReceiptStore(storePath);
    const current = store.receipts[receiptId];
    if (!current) throw receiptNotFound(receiptId);
    const next = update(current);
    store.receipts[receiptId] = next;
    await writeJsonFile(storePath, store);
    return next;
  });
}

function receiptNotFound(receiptId) {
  const error = new Error(`outbound receipt not found: ${normalizeText(receiptId)}`);
  error.statusCode = 404;
  error.code = "outbound_receipt_not_found";
  return error;
}

export const outboundReceiptPaths = Object.freeze({ store: DEFAULT_STORE_PATH });
