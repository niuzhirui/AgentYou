import { renderToolTaskMessages } from "../chat/tool-task-reply.mjs";
import {
  commitOutboundReceipt,
  markOutboundReceiptPendingDelivery,
  outboundDeliveryId,
  prepareOutboundReceipt,
} from "../channels/outbound-receipts.mjs";
import { chatCapabilityResultMode } from "./catalog.mjs";

export async function deliverToolTaskResult(result, outboundQueue, { config = {}, provider = null, taskPath = undefined } = {}) {
  const task = result.task;
  if (!task?.capabilityId) return null;
  const mediaResult = result.result?.result || result.result || null;
  const isMedia = isMediaCapability(task.capabilityId);
  const mediaKind = task.capabilityId === "voice.generate"
    ? "file"
    : mediaResult?.deliveryMediaKind || "image";
  const mediaPath = mediaResult?.mediaUrl || mediaResult?.imagePath || mediaResult?.audioPath || "";
  const ok = isMedia ? Boolean(result.ok && mediaPath) : Boolean(result.ok);
  const messages = await renderToolTaskMessages({ task, result, ok, mediaResult, isMedia, config, provider });
  const actions = ok && isMedia
    ? [{
      type: "media",
      mediaKind,
      mediaUrl: mediaPath,
      sourceCapabilityId: task.capabilityId,
      toolTaskId: task.id,
    }]
    : [];
  if (!outboundQueue) return null;
  const semanticEvent = {
    sessionId: task.sessionId,
    channel: task.channel,
    role: "assistant",
    source: "tool-task",
    text: messages.join("\n"),
    meta: {
      toolTaskId: task.id,
      capabilityId: task.capabilityId,
      ok,
      mediaRefs: ok && isMedia ? [{
        kind: mediaKind,
        mediaPath,
        mediaType: mediaResult?.mediaType || "",
        source: task.capabilityId,
      }] : [],
    },
  };
  const prepared = await prepareOutboundReceipt({
    idempotencyKey: `tool-task:${task.id}`,
    source: "tool-task",
    sessionId: task.sessionId,
    channel: task.channel,
    projection: {
      semanticEvent,
      toolTaskSettlement: {
        id: task.id,
        filePath: taskPath || null,
        ok: Boolean(result.ok),
        result: result.result || null,
        error: result.error || null,
      },
    },
  });
  const receipt = prepared.receipt;
  const delivery = await outboundQueue?.sendOrQueue({
    source: "tool-task",
    bubbles: messages,
    actions,
    sessionId: task.sessionId,
    channel: task.channel,
    meta: {
      toolTaskId: task.id,
      capabilityId: task.capabilityId,
      ok,
      error: result.error || result.result?.error || null,
      attempts: result.result?.attempts || result.result?.attempt || null,
      failureKind: result.result?.failureKind || null,
      outboundReceipt: {
        receiptId: receipt.id,
        assistantEventId: receipt.assistantEventId,
      },
    },
  });
  let receiptStatus = receipt.status;
  let receiptError = null;
  if (delivery?.status === "queued") {
    const pending = await markOutboundReceiptPendingDelivery({
      receiptId: receipt.id,
      queuedId: delivery.queuedId || "",
    });
    receiptStatus = pending.status;
  } else if (["sent", "local"].includes(delivery?.status)) {
    try {
      const committed = await commitOutboundReceipt({
        receiptId: receipt.id,
        deliveryId: outboundDeliveryId({ receiptId: receipt.id, sent: delivery.sent, channel: task.channel }),
        deliveredAt: new Date().toISOString(),
      });
      receiptStatus = committed.status;
    } catch (error) {
      receiptStatus = "retry";
      receiptError = String(error?.message || error);
    }
  }
  return {
    ...(delivery || {}),
    receiptId: receipt.id,
    assistantEventId: receipt.assistantEventId,
    receiptStatus,
    receiptError,
  };
}

export async function safeDeliverToolTaskResult(result, outboundQueue, options) {
  try {
    return {
      ok: true,
      delivery: await deliverToolTaskResult(result, outboundQueue, options),
    };
  } catch (error) {
    return {
      ok: false,
      error: String(error?.message || error),
    };
  }
}

export function applyToolTaskDelivery(result, delivery) {
  if (delivery?.ok === false) {
    const feedbackError = `feedback failed: ${delivery.error || "unknown error"}`;
    return {
      ...result,
      ok: false,
      error: [result.error, feedbackError].filter(Boolean).join("; "),
    };
  }
  const outbound = delivery?.delivery;
  if (!outbound?.receiptId) return result;
  const pendingDelivery = outbound.status === "queued" || outbound.receiptStatus !== "delivered";
  return {
    ...result,
    deliveryStatus: pendingDelivery ? "pending_delivery" : "delivered",
    deliveryReceiptId: outbound.receiptId,
  };
}

function isMediaCapability(capabilityId) {
  return chatCapabilityResultMode(capabilityId) === "status-only-media";
}
