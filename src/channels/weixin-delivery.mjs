import { randomUUID } from "node:crypto";

import { paths } from "../core/config/project-paths.mjs";
import { fetchWithLocalBypass } from "../core/net/proxy.mjs";
import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { readJsonIfExists, writeJsonFile } from "../core/storage/text-file.mjs";
import { commitOutboundReceipt, outboundDeliveryId } from "./outbound-receipts.mjs";

const DEFAULT_RETRY_STATE = {
  version: 1,
  items: [],
};

let retryQueueLock = Promise.resolve();

function normalizeText(value) {
  return String(value ?? "").trim();
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeAttempts(value) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function retryDelayMsForAttempt(attempts) {
  const baseMs = 60_000;
  const exponent = Math.max(0, Math.min(5, Number(attempts || 0)));
  return Math.min(30 * 60_000, baseMs * (2 ** exponent));
}

async function withRetryQueueLock(fn) {
  const run = retryQueueLock.then(fn, fn);
  retryQueueLock = run.catch(() => {});
  return run;
}

function normalizeRetryState(value) {
  const state = value && typeof value === "object" ? value : DEFAULT_RETRY_STATE;
  return {
    version: 1,
    items: Array.isArray(state.items) ? state.items : [],
  };
}

async function readRetryState() {
  return normalizeRetryState(await readJsonIfExists(paths.weixinDeliveryRetries, DEFAULT_RETRY_STATE));
}

async function writeRetryState(state) {
  await writeJsonFile(paths.weixinDeliveryRetries, normalizeRetryState(state));
}

async function postJson({ url, payload, token = "", timeoutMs = 120000, attempts = 1, retryDelayMs = 1000 }) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const maxAttempts = sanitizeAttempts(attempts);
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetchWithLocalBypass(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const raw = await response.text();
      const parsed = safeJsonParse(raw.trim());
      if (!response.ok || !parsed?.ok) {
        throw new Error(parsed?.error || raw.trim() || `HTTP ${response.status}`);
      }
      return parsed.result;
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts) break;
      await sleep(Math.max(0, Number(retryDelayMs || 0)) * attempt);
    }
  }
  throw lastError;
}

async function enqueueWeixinDeliveryRetry({ output, meta, options, error }) {
  return withRetryQueueLock(async () => {
    const state = await readRetryState();
    const now = new Date();
    const item = {
      id: randomUUID(),
      output,
      meta,
      options: {
        weixinClawUrl: normalizeText(options.weixinClawUrl) || "http://127.0.0.1:17942",
        weixinClawToken: normalizeText(options.weixinClawToken),
        timeoutMs: Math.max(1, Number(options.timeoutMs || 120000)),
        httpAttempts: sanitizeAttempts(options.httpAttempts || 3),
        httpRetryDelayMs: Math.max(0, Number(options.httpRetryDelayMs || 1500)),
      },
      attempts: 0,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      nextAttemptAt: new Date(now.getTime() + retryDelayMsForAttempt(0)).toISOString(),
      lastError: String(error?.message || error),
    };
    state.items.push(item);
    await writeRetryState(state);
    await appendRunLog("weixin_delivery_retry_queued", {
      retryId: item.id,
      source: item.meta?.source || null,
      target: item.meta?.target || null,
      nextAttemptAt: item.nextAttemptAt,
      error: item.lastError,
    });
    return item;
  });
}

export async function pushToWeixinClaw({ output, meta = {}, options = {} } = {}) {
  const baseUrl = normalizeText(options.weixinClawUrl) || "http://127.0.0.1:17942";
  const token = normalizeText(options.weixinClawToken);
  const timeoutMs = Math.max(1, Number(options.timeoutMs || 120000));
  const httpAttempts = sanitizeAttempts(options.httpAttempts || 3);
  const httpRetryDelayMs = Math.max(0, Number(options.httpRetryDelayMs || 1500));
  const enqueueOnFailure = options.enqueueOnFailure !== false;
  const payload = {
    output,
    meta,
    target: meta.target || "",
    source: meta.source || "agentyou",
    provider: meta.provider || "agentyou",
  };
  await appendRunLog("weixin_delivery_requested", {
    source: payload.source,
    target: payload.target || null,
    messageCount: Array.isArray(output?.messages) ? output.messages.length : 0,
    actionCount: Array.isArray(output?.actions) ? output.actions.length : 0,
  });

  try {
    const result = await postJson({
      url: `${baseUrl.replace(/\/+$/, "")}/deliver`,
      payload,
      token,
      timeoutMs,
      attempts: httpAttempts,
      retryDelayMs: httpRetryDelayMs,
    });
    await appendRunLog("weixin_delivery_completed", {
      source: payload.source,
      target: payload.target || null,
      status: result?.status || null,
      reason: result?.reason || null,
      sentCount: result?.sent?.length || 0,
      queuedId: result?.queuedId || null,
    });
    return result;
  } catch (error) {
    await appendRunLog("weixin_delivery_failed", {
      source: payload.source,
      target: payload.target || null,
      error: String(error?.message || error),
    });
    if (enqueueOnFailure) {
      const retryItem = await enqueueWeixinDeliveryRetry({ output, meta, options, error });
      return {
        status: "queued",
        reason: "weixin-http-retry",
        queuedId: retryItem.id,
        sent: [],
        bubbles: output?.messages || [],
        mediaUrls: output?.mediaUrls || [],
      };
    }
    throw error;
  }
}

export async function flushWeixinClawQueue({ target, reason = "agentyou-flush", options = {} } = {}) {
  const baseUrl = normalizeText(options.weixinClawUrl) || "http://127.0.0.1:17942";
  const token = normalizeText(options.weixinClawToken);
  const timeoutMs = Math.max(1, Number(options.timeoutMs || 120000));
  const payload = { target, reason };
  return postJson({
    url: `${baseUrl.replace(/\/+$/, "")}/flush`,
    payload,
    token,
    timeoutMs,
    attempts: sanitizeAttempts(options.httpAttempts || 3),
    retryDelayMs: Math.max(0, Number(options.httpRetryDelayMs || 1500)),
  });
}

export async function retryDueWeixinDeliveries({ now = new Date(), limit = 5 } = {}) {
  return withRetryQueueLock(async () => {
    const state = await readRetryState();
    const nowMs = now.getTime();
    const due = state.items
      .filter((item) => new Date(item.nextAttemptAt || item.createdAt || 0).getTime() <= nowMs)
      .slice(0, Math.max(1, Number(limit || 5)));
    if (!due.length) return { dueCount: 0, sentCount: 0, failedCount: 0, remaining: state.items.length };

    let sentCount = 0;
    let failedCount = 0;
    const sentIds = new Set();
    for (const item of due) {
      const attempts = Number(item.attempts || 0) + 1;
      item.attempts = attempts;
      item.updatedAt = now.toISOString();
      try {
        const result = await pushToWeixinClaw({
          output: item.output,
          meta: item.meta,
          options: {
            ...(item.options || {}),
            enqueueOnFailure: false,
          },
        });
        const receiptId = normalizeText(item.meta?.outboundReceipt?.receiptId);
        if (receiptId && result?.status === "sent") {
          try {
            await commitOutboundReceipt({
              receiptId,
              deliveryId: outboundDeliveryId({
                receiptId,
                sent: result.sent,
                channel: item.meta?.channel || "weixin",
              }),
              deliveredAt: new Date().toISOString(),
            });
          } catch (error) {
            await appendRunLog("weixin_delivery_retry_receipt_pending", {
              retryId: item.id,
              receiptId,
              error: String(error?.message || error),
            });
          }
        }
        sentCount += 1;
        sentIds.add(item.id);
        await appendRunLog("weixin_delivery_retry_sent", {
          retryId: item.id,
          attempts,
          status: result?.status || null,
          sentCount: result?.sent?.length || 0,
        });
      } catch (error) {
        failedCount += 1;
        item.lastError = String(error?.message || error);
        item.nextAttemptAt = new Date(now.getTime() + retryDelayMsForAttempt(attempts)).toISOString();
        await appendRunLog("weixin_delivery_retry_failed", {
          retryId: item.id,
          attempts,
          nextAttemptAt: item.nextAttemptAt,
          error: item.lastError,
        });
      }
    }
    state.items = state.items.filter((item) => !sentIds.has(item.id));
    await writeRetryState(state);
    return {
      dueCount: due.length,
      sentCount,
      failedCount,
      remaining: state.items.length,
    };
  });
}
