import { randomUUID } from "node:crypto";

import { buildActiveChatDeliveryProjection, runActiveChat } from "../../chat/active-chat.mjs";
import {
  commitOutboundReceipt,
  failOutboundReceipt,
  markOutboundReceiptPendingDelivery,
  outboundDeliveryId,
  prepareOutboundReceipt,
  readOutboundReceipt,
} from "../../channels/outbound-receipts.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../../core/config/real-session.mjs";
import { readSemanticEvents } from "../../persona/context/semantic-transcript-store.mjs";
import {
  claimDueChatPromise,
  markChatPromisePendingDelivery,
  renderPromiseTaskInstruction,
  settleChatPromise,
} from "../../persona/memory/short/promise-store.mjs";

const DEFAULT_ACTIVE_CHAT = {
  enabled: true,
  intervalMs: 5 * 60 * 1000,
  sendProbability: 0.2,
  recentChatQuietMs: 2 * 60 * 1000,
  sessionId: REAL_WEIXIN_SESSION_ID,
  channel: "weixin",
};

function clampProbability(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.min(1, parsed));
}

export class ActiveChatJobRunner {
  constructor({
    config,
    provider = null,
    providerFactory = null,
    outboundQueue = null,
    random = Math.random,
  } = {}) {
    this.config = config;
    this.provider = provider;
    this.providerFactory = providerFactory;
    this.outboundQueue = outboundQueue;
    this.random = random;
  }

  async getProvider() {
    return this.provider || await this.providerFactory?.();
  }

  async sendActiveChat({ scheduledAt = new Date(), jobId = "active.chat", force = false, forcePrompt = "", promiseTask = "", promiseId = "", sessionId = "", channel = "", meta = {}, successReason = "sent", emptyReason = "empty-output", withImage = true } = {}) {
    const options = {
      ...DEFAULT_ACTIVE_CHAT,
      ...(this.config?.activeChat || {}),
    };
    options.sessionId = resolveSessionId(sessionId || options.sessionId);
    options.channel = channel || options.channel;
    const result = await runActiveChat({
      sessionId: options.sessionId,
      channel: options.channel,
      provider: await this.getProvider(),
      config: this.config,
      force,
      forcePrompt,
      promiseTask,
      withImage,
      now: scheduledAt,
      random: () => this.random(),
    });
    let receipt = null;
    let outbox = null;
    let commitResult = null;
    const projection = this.outboundQueue
      ? await buildActiveChatDeliveryProjection({
        result,
        sessionId: options.sessionId,
        channel: options.channel,
        now: scheduledAt,
      })
      : null;
    if (projection) {
      const prepared = await prepareOutboundReceipt({
        idempotencyKey: `active-chat:${jobId}:${randomUUID()}`,
        source: "active-chat",
        sessionId: options.sessionId,
        channel: options.channel,
        projection: {
          ...projection,
          promiseSettlement: promiseId ? { id: promiseId } : null,
        },
        now: scheduledAt,
      });
      receipt = prepared.receipt;
      if (promiseId) {
        await markChatPromisePendingDelivery({ id: promiseId, receiptId: receipt.id, now: scheduledAt });
      }
      try {
        outbox = await deliverActiveResult({
          result,
          outboundQueue: this.outboundQueue,
          options,
          jobId,
          receipt,
          meta: {
            ...meta,
            withImage,
            imageOk: result.image?.ok ?? null,
            imageMediaUrl: result.image?.action?.mediaUrl || null,
            imageError: result.image?.error || null,
          },
        });
      } catch (error) {
        await failActiveReceipt({
          receiptId: receipt.id,
          reason: String(error?.message || error),
          retryable: true,
          promiseId,
        });
        tagPromiseFailureReceipt(error, { promiseId, receiptId: receipt.id });
        throw error;
      }
      if (outbox?.status === "queued") {
        await markOutboundReceiptPendingDelivery({ receiptId: receipt.id, queuedId: outbox.queuedId || "" });
      } else if (["sent", "local"].includes(outbox?.status)) {
        try {
          commitResult = await commitOutboundReceipt({
            receiptId: receipt.id,
            deliveryId: outboundDeliveryId({ receiptId: receipt.id, sent: outbox.sent, channel: options.channel }),
            deliveredAt: new Date().toISOString(),
          });
        } catch {
          commitResult = null;
        }
      }
    }
    const receiptState = receipt ? await readOutboundReceipt(receipt.id) : null;
    const sent = ["sent", "local"].includes(outbox?.status);
    const pendingDelivery = Boolean(receipt && ["prepared", "pending_delivery", "retry"].includes(receiptState?.status));
    return {
      sent,
      pendingDelivery,
      reason: sent ? successReason : (pendingDelivery ? "pending-delivery" : (result.meta?.skippedReason || emptyReason)),
      bubbleCount: result.output.messages.length,
      outboxId: outbox?.outboxId || null,
      deliveryStatus: outbox?.status || receiptState?.status || null,
      deliveryReceiptId: receipt?.id || null,
      recorded: receiptState?.status === "delivered",
      promiseCheckQueued: commitResult?.projection?.promiseCheck?.queued || false,
      withImage,
      imageOk: result.image?.ok ?? null,
      imageMediaUrl: result.image?.action?.mediaUrl || null,
      imageError: result.image?.error || null,
      provider: result.provider,
      model: result.model || "",
      usage: result.usage || null,
      usageBreakdown: result.usageBreakdown || [],
      runDir: result.runDir,
    };
  }

  async run({ scheduledAt = new Date(), jobId = "active.chat.manual", force = false, forcePrompt = "", sessionId = "", channel = "", meta = {}, successReason = "forced-sent" } = {}) {
    const options = {
      ...DEFAULT_ACTIVE_CHAT,
      ...(this.config?.activeChat || {}),
    };
    options.sessionId = resolveSessionId(sessionId || options.sessionId);
    options.channel = channel || options.channel;
    if (force) {
      return await this.sendActiveChat({
        scheduledAt,
        jobId,
        force: true,
        forcePrompt,
        sessionId: options.sessionId,
        channel: options.channel,
        meta,
        successReason,
        withImage: true,
      });
    }
    const duePromise = await claimDueChatPromise({
      now: scheduledAt,
      sessionId: options.sessionId,
      channel: options.channel,
    });
    if (duePromise) {
      return await this.fulfillPromise({
        promise: duePromise,
        scheduledAt,
        jobId,
        meta: { mandatory: true, promiseId: duePromise.id },
        successReason: "promise-due",
      });
    }

    if (await hasRecentChat({ sessionId: options.sessionId, channel: options.channel, now: scheduledAt, quietMs: options.recentChatQuietMs })) {
      return {
        sent: false,
        reason: "recent-chat",
        quietMs: options.recentChatQuietMs,
      };
    }

    const sendProbability = clampProbability(options.sendProbability, DEFAULT_ACTIVE_CHAT.sendProbability);
    const sendRoll = this.random();
    if (sendRoll >= sendProbability) {
      return {
        sent: false,
        reason: "probability-skip",
        sendProbability,
        sendRoll,
      };
    }

    const result = await this.sendActiveChat({
      scheduledAt,
      jobId,
      force: false,
      sessionId: options.sessionId,
      channel: options.channel,
      meta: {
        sendProbability,
        sendRoll,
      },
      successReason: "sent",
      withImage: true,
    });
    return {
      ...result,
      sendProbability,
      sendRoll,
    };
  }

  async fulfillPromise({ promise, scheduledAt = new Date(), jobId = "active.chat.promise", meta = {}, successReason = "promise-due" } = {}) {
    if (!promise?.id) return { sent: false, reason: "missing-promise" };
    const options = {
      ...DEFAULT_ACTIVE_CHAT,
      ...(this.config?.activeChat || {}),
    };
    options.sessionId = resolveSessionId(options.sessionId);
    try {
      const result = await this.sendActiveChat({
        scheduledAt,
        jobId,
        force: true,
        sessionId: promise.sessionId || options.sessionId,
        channel: promise.channel || options.channel,
        withImage: true,
        promiseTask: renderPromiseTaskInstruction(promise, { now: scheduledAt }),
        promiseId: promise.id,
        meta,
        successReason,
        emptyReason: "promise-empty-output",
      });
      if (!result.sent && !result.pendingDelivery) {
        await settleChatPromise({
          id: promise.id,
          ok: false,
          error: result.reason || "promise delivery failed",
          receiptId: result.deliveryReceiptId || "",
        });
      }
      return {
        ...result,
        promiseId: promise.id,
      };
    } catch (error) {
      await settleChatPromise({
        id: promise.id,
        ok: false,
        error: String(error?.message || error),
        receiptId: error?.promiseFailureReceiptId || "",
      });
      throw error;
    }
  }
}

async function hasRecentChat({ sessionId, channel, now, quietMs }) {
  const events = await readSemanticEvents({ sessionId, channel, limit: 12 });
  const threshold = (now instanceof Date ? now.getTime() : Date.parse(now)) - Math.max(0, Number(quietMs) || 0);
  return events.some((event) => {
    if (event.role !== "user") return false;
    const atMs = Date.parse(String(event.at || "").replace("+08:00", "+08:00"));
    return Number.isFinite(atMs) && atMs >= threshold;
  });
}

async function failActiveReceipt({ receiptId, reason, retryable, promiseId }) {
  try {
    return await failOutboundReceipt({
      receiptId,
      reason,
      retryable,
      settlePromise: Boolean(promiseId),
    });
  } catch (error) {
    tagPromiseFailureReceipt(error, { promiseId, receiptId });
    throw error;
  }
}

function tagPromiseFailureReceipt(error, { promiseId, receiptId }) {
  if (promiseId && error && typeof error === "object") error.promiseFailureReceiptId = receiptId;
}

async function deliverActiveResult({ result, outboundQueue, options, jobId, receipt, meta = {} }) {
  if (!result.output.messages.length) return null;
  return outboundQueue?.sendOrQueue({
    source: "active-chat",
    bubbles: result.output.messages,
    mediaUrls: result.output.mediaUrls || [],
    actions: result.output.actions || [],
    sessionId: options.sessionId,
    channel: options.channel,
    meta: {
      jobId,
      ...meta,
      outboundReceipt: receipt ? {
        receiptId: receipt.id,
        assistantEventId: receipt.assistantEventId,
      } : null,
    },
  });
}

