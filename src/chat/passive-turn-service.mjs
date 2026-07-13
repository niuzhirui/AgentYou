import { createHash } from "node:crypto";
import path from "node:path";

import { paths } from "../core/config/project-paths.mjs";
import { importInboundMedia } from "../core/media/inbound-media.mjs";
import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { resolveSessionId } from "../core/config/real-session.mjs";
import { beijingIsoLike } from "../core/time/beijing-time.mjs";
import { commitPassiveChatDraft, preparePassiveChatDraft, runPreparedPassiveChatActions } from "./passive-chat.mjs";
import {
  PassiveTurnError,
  acknowledgePassiveTurnDelivery,
  beginPassiveTurn,
  cancelPassiveTurn,
  completePassiveTurn,
  completePassiveTurnProjection,
  dispatchPassiveTurnActionsIfReady,
  failPassiveTurn,
  getPassiveTurn,
} from "./passive-turn-store.mjs";

const MAX_SOURCE_MESSAGES = 20;
const inflightPreparations = new Map();
const inflightProjections = new Map();

function requireString(value, field, maxLength = 500) {
  const text = String(value || "").trim();
  if (!text) throw new PassiveTurnError(`${field} is required.`, { code: `missing_${field}` });
  if (text.length > maxLength) throw new PassiveTurnError(`${field} is too long.`, { code: `${field}_too_long` });
  return text;
}

function stableAssistantEventId(turnId) {
  return `assistant-${createHash("sha256").update(`passive-turn:${turnId}`).digest("hex")}`;
}

function allowedInboundRoots(config) {
  const configured = config?.server?.allowedInboundMediaRoots;
  if (Array.isArray(configured) && configured.length > 0) return configured;
  const weixinRoot = String(config?.outbox?.weixinClawRoot || "").trim();
  return weixinRoot ? [path.join(weixinRoot, "runtime", "media")] : [];
}

async function normalizeSourceMessages(rawMessages, config) {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new PassiveTurnError("sourceMessages must contain at least one message.", { code: "missing_source_messages" });
  }
  if (rawMessages.length > MAX_SOURCE_MESSAGES) {
    throw new PassiveTurnError(`sourceMessages cannot contain more than ${MAX_SOURCE_MESSAGES} messages.`, { statusCode: 413, code: "too_many_source_messages" });
  }
  const normalized = rawMessages.map((raw) => {
    const id = requireString(raw?.id, "sourceMessageId", 500);
    const receivedAt = requireString(raw?.receivedAt, "receivedAt", 100);
    if (!Number.isFinite(Date.parse(receivedAt))) throw new PassiveTurnError("receivedAt must be an ISO timestamp.", { code: "invalid_received_at" });
    return {
      id,
      receivedAt,
      text: String(raw?.text || "").trim(),
      rawMediaInputs: Array.isArray(raw?.mediaInputs) ? raw.mediaInputs : [],
    };
  });
  if (new Set(normalized.map((item) => item.id)).size !== normalized.length) {
    throw new PassiveTurnError("sourceMessages contains duplicate ids.", { code: "duplicate_source_message_id" });
  }
  const flatMedia = normalized.flatMap((message) => message.rawMediaInputs);
  const imported = await importInboundMedia(flatMedia, {
    allowedRoots: allowedInboundRoots(config),
    destinationRoot: paths.inboundMedia,
  });
  let mediaIndex = 0;
  return normalized.map((message) => {
    const mediaInputs = imported.slice(mediaIndex, mediaIndex + message.rawMediaInputs.length);
    mediaIndex += message.rawMediaInputs.length;
    return {
      id: message.id,
      receivedAt: message.receivedAt,
      text: message.text,
      mediaInputs,
    };
  });
}

async function normalizePreparePayload(payload, config) {
  const requestId = requireString(payload?.requestId, "requestId", 500);
  const channel = requireString(payload?.channel, "channel", 100);
  const sessionId = resolveSessionId(requireString(payload?.sessionId, "sessionId", 500));
  const mergedText = requireString(payload?.mergedText, "mergedText", 200_000);
  const revision = Number(payload?.inputRevision);
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new PassiveTurnError("inputRevision must be a non-negative safe integer.", { code: "invalid_input_revision" });
  }
  const sourceMessages = await normalizeSourceMessages(payload?.sourceMessages, config);
  return {
    requestId,
    sessionId,
    channel,
    revision,
    conversationId: `${channel}:${sessionId}`,
    mergedText,
    sourceMessages,
    sourceMessageIds: sourceMessages.map((message) => message.id),
    mediaInputs: sourceMessages.flatMap((message) => message.mediaInputs),
  };
}

function publicTurn(turn) {
  const result = turn?.draft?.result || {};
  return {
    turnId: turn.id,
    requestId: turn.requestId,
    revision: turn.revision,
    status: turn.status,
    provider: result.provider || "",
    model: result.model || "",
    output: result.output || { messages: [], mediaUrls: [], actions: [] },
  };
}

async function dispatchReadyTurnActions(turn, config) {
  return dispatchPassiveTurnActionsIfReady(turn.id, (commitPayload) => runPreparedPassiveChatActions({
    commitPayload,
    config,
    effectIdempotencyKey: `passive-turn:${turn.id}`,
  }));
}

async function prepareTurn(payload, config, { provider = null } = {}) {
  const request = await normalizePreparePayload(payload, config);
  const started = await beginPassiveTurn(request);
  if (!started.created) {
    if (started.turn.status === "ready") return publicTurn(await dispatchReadyTurnActions(started.turn, config));
    if (started.turn.status === "delivered") return publicTurn(started.turn);
    if (started.turn.status === "cancelled") {
      throw new PassiveTurnError("passive turn was superseded or cancelled.", { statusCode: 409, code: "turn_cancelled" });
    }
  }
  try {
    const prepared = await preparePassiveChatDraft({
      text: request.mergedText,
      sessionId: request.sessionId,
      channel: request.channel,
      mediaInputs: request.mediaInputs,
      sourceMessages: request.sourceMessages,
      traceId: request.requestId,
      deferEffects: true,
      provider,
    });
    let turn = await completePassiveTurn(started.turn.id, {
      result: prepared.result,
      commitPayload: prepared.commitPayload,
    });
    if (turn.status === "cancelled") {
      throw new PassiveTurnError("passive turn was superseded during generation.", { statusCode: 409, code: "turn_superseded" });
    }
    turn = await dispatchReadyTurnActions(turn, config);
    await appendRunLog("passive_turn_ready", {
      turnId: turn.id,
      requestId: request.requestId,
      conversationId: request.conversationId,
      revision: request.revision,
      sourceMessageCount: request.sourceMessages.length,
      mediaInputCount: request.mediaInputs.length,
    });
    return publicTurn(turn);
  } catch (error) {
    await failPassiveTurn(started.turn.id, error);
    throw error;
  }
}

export async function preparePassiveTurn(payload, config, options = {}) {
  const requestId = requireString(payload?.requestId, "requestId", 500);
  if (inflightPreparations.has(requestId)) return inflightPreparations.get(requestId);
  const promise = prepareTurn(payload, config, options).finally(() => inflightPreparations.delete(requestId));
  inflightPreparations.set(requestId, promise);
  return promise;
}

async function projectDeliveredTurn(turnId) {
  const turn = await getPassiveTurn(turnId);
  if (!turn) throw new PassiveTurnError("passive turn was not found.", { statusCode: 404, code: "turn_not_found" });
  if (turn.projectionStatus === "completed") return turn;
  let projection;
  if (turn.draft?.commitPayload) {
    projection = await commitPassiveChatDraft({
      commitPayload: turn.draft.commitPayload,
      assistantEventId: stableAssistantEventId(turn.id),
      effectIdempotencyKey: `passive-turn:${turn.id}`,
    });
  } else {
    projection = { skipped: true, reason: "non-model-passive-result" };
  }
  const completed = await completePassiveTurnProjection(turn.id, {
    assistantEventId: projection?.promiseCheck?.sourceEventId || stableAssistantEventId(turn.id),
    actionTaskIds: projection?.actions?.asyncTasks?.map((item) => item?.task?.id).filter(Boolean) || [],
    promiseTaskId: projection?.promiseCheck?.taskId || null,
    completedAt: beijingIsoLike(),
  });
  await appendRunLog("passive_turn_delivered", {
    turnId: turn.id,
    requestId: turn.requestId,
    deliveryId: turn.delivery?.id || null,
    revision: turn.revision,
  });
  return completed;
}

export async function commitPassiveTurn(turnId, payload) {
  const deliveryId = requireString(payload?.deliveryId, "deliveryId", 500);
  const deliveredAt = requireString(payload?.deliveredAt, "deliveredAt", 100);
  if (!Number.isFinite(Date.parse(deliveredAt))) throw new PassiveTurnError("deliveredAt must be an ISO timestamp.", { code: "invalid_delivered_at" });
  const turn = await acknowledgePassiveTurnDelivery(turnId, { id: deliveryId, deliveredAt });
  if (turn.projectionStatus === "completed") {
    return { turnId: turn.id, status: turn.status, projectionStatus: turn.projectionStatus };
  }
  if (inflightProjections.has(turnId)) return inflightProjections.get(turnId);
  const promise = projectDeliveredTurn(turnId)
    .then((projected) => ({ turnId: projected.id, status: projected.status, projectionStatus: projected.projectionStatus }))
    .finally(() => inflightProjections.delete(turnId));
  inflightProjections.set(turnId, promise);
  return promise;
}

export async function cancelPreparedPassiveTurn(turnId, payload) {
  const reason = requireString(payload?.reason, "reason", 100);
  if (!["superseded", "send_failed"].includes(reason)) {
    throw new PassiveTurnError("cancel reason must be superseded or send_failed.", { code: "invalid_cancel_reason" });
  }
  const turn = await cancelPassiveTurn(turnId, reason);
  await appendRunLog("passive_turn_cancelled", {
    turnId: turn.id,
    requestId: turn.requestId,
    revision: turn.revision,
    reason,
  });
  return { turnId: turn.id, status: turn.status, reason: turn.cancelReason };
}
