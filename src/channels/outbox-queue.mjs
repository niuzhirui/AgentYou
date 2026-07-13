import { flushWeixinClawQueue, pushToWeixinClaw } from "./weixin-delivery.mjs";
import {
  REAL_WEIXIN_SESSION_ID,
  REAL_WEIXIN_TARGET_ID,
  resolveSessionId,
  resolveTargetId,
} from "../core/config/real-session.mjs";

function normalizeText(value) {
  return String(value ?? "").trim();
}

function normalizeOutput({ bubbles = [], mediaUrls = [], actions = [], items = [] } = {}) {
  const messages = [];
  const mediaActions = [];
  const seenMedia = new Set();
  const pushMessage = (value) => {
    const text = normalizeText(value);
    if (text) messages.push(text);
  };
  const pushMedia = (value) => {
    const mediaUrl = normalizeText(value?.mediaUrl || value?.url || value);
    if (!mediaUrl || seenMedia.has(mediaUrl)) return;
    seenMedia.add(mediaUrl);
    mediaActions.push({
      type: "media",
      mediaUrl,
      mediaKind: normalizeText(value?.mediaKind || value?.kind || ""),
      text: normalizeText(value?.text || value?.caption || ""),
    });
  };
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.type === "text") pushMessage(item.text);
    else if (item?.type === "media") pushMedia(item);
  }
  if (Array.isArray(bubbles)) {
    for (const bubble of bubbles) pushMessage(bubble);
  } else {
    pushMessage(bubbles);
  }
  for (const action of Array.isArray(actions) ? actions : []) {
    if (action?.type === "media") pushMedia(action);
  }
  for (const mediaUrl of Array.isArray(mediaUrls) ? mediaUrls : []) pushMedia(mediaUrl);
  return {
    messages,
    actions: mediaActions,
    mediaUrls: mediaActions.map((action) => action.mediaUrl),
    stateUpdates: [],
  };
}

export function buildWeixinDeliveryMeta({ meta = {}, source, sessionId, channel, target, contextToken, transcriptEntry } = {}) {
  const effectiveTarget = resolveTargetId(target);
  const next = {
    ...meta,
    source,
    sessionId: resolveSessionId(sessionId),
    channel,
    contextToken,
    transcriptEntry,
  };
  if (effectiveTarget) next.target = effectiveTarget;
  else delete next.target;
  return next;
}

export class AgentYouOutboxQueue {
  constructor({
    sessionId = REAL_WEIXIN_SESSION_ID,
    channel = "weixin",
    target = REAL_WEIXIN_TARGET_ID,
    weixinClawRoot = "",
    weixinClawNode = process.execPath,
    weixinClawUrl = "http://127.0.0.1:17942",
    weixinClawToken = "",
    deliveryTimeoutMs = 120000,
    deliveryHttpAttempts = 3,
    deliveryHttpRetryDelayMs = 1500,
  } = {}) {
    this.sessionId = resolveSessionId(sessionId);
    this.channel = channel;
    this.target = resolveTargetId(target);
    this.weixinClawRoot = weixinClawRoot;
    this.weixinClawNode = weixinClawNode;
    this.weixinClawUrl = weixinClawUrl;
    this.weixinClawToken = weixinClawToken;
    this.deliveryTimeoutMs = deliveryTimeoutMs;
    this.deliveryHttpAttempts = deliveryHttpAttempts;
    this.deliveryHttpRetryDelayMs = deliveryHttpRetryDelayMs;
  }

  async sendOrQueue({
    target = "",
    channel = "",
    source = "scheduled",
    bubbles = [],
    mediaUrls = [],
    actions = [],
    items = [],
    sessionId = "",
    contextToken = "",
    transcriptEntry = null,
    meta = {},
  } = {}) {
    const output = normalizeOutput({ bubbles, mediaUrls, actions, items });
    const effectiveChannel = channel || this.channel;
    const effectiveTarget = resolveTargetId(target || this.target);
    const effectiveSessionId = resolveSessionId(sessionId || this.sessionId);
    if (effectiveChannel === "local") {
      return {
        status: "local",
        reason: "local-channel",
        outboxId: null,
        queuedId: null,
        sent: [],
        bubbles: output.messages,
        mediaUrls: output.mediaUrls,
      };
    }
    if (effectiveChannel === "weixin") {
      const result = await pushToWeixinClaw({
        output,
        meta: buildWeixinDeliveryMeta({
          meta,
          source,
          sessionId: effectiveSessionId,
          channel: effectiveChannel,
          target: effectiveTarget,
          contextToken,
          transcriptEntry,
        }),
        options: {
          weixinClawRoot: this.weixinClawRoot,
          nodePath: this.weixinClawNode,
          weixinClawUrl: this.weixinClawUrl,
          weixinClawToken: this.weixinClawToken,
          timeoutMs: this.deliveryTimeoutMs,
          httpAttempts: this.deliveryHttpAttempts,
          httpRetryDelayMs: this.deliveryHttpRetryDelayMs,
        },
      });
      return {
        status: result.status || "sent",
        reason: result.reason || "weixin-delivery",
        outboxId: null,
        queuedId: result.queuedId || null,
        sent: result.sent || [],
        bubbles: result.bubbles || output.messages,
        mediaUrls: result.mediaUrls || output.mediaUrls,
      };
    }
    throw new Error(`Unsupported outbound channel: ${effectiveChannel}`);
  }

  async flush({ target = "", reason = "agentyou-flush" } = {}) {
    const effectiveTarget = resolveTargetId(target || this.target);
    if (this.channel === "weixin") {
      return flushWeixinClawQueue({
        target: effectiveTarget,
        reason,
        options: {
          weixinClawRoot: this.weixinClawRoot,
          nodePath: this.weixinClawNode,
          weixinClawUrl: this.weixinClawUrl,
          weixinClawToken: this.weixinClawToken,
          timeoutMs: this.deliveryTimeoutMs,
          httpAttempts: this.deliveryHttpAttempts,
          httpRetryDelayMs: this.deliveryHttpRetryDelayMs,
        },
      });
    }
    throw new Error(`Unsupported outbound channel: ${this.channel}`);
  }
}
