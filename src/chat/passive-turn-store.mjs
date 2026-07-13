import { randomUUID } from "node:crypto";

import { paths } from "../core/config/project-paths.mjs";
import { withFileLock } from "../core/runtime/file-lock.mjs";
import { readJsonIfExists, writeJsonFile } from "../core/storage/text-file.mjs";
import { beijingIsoLike } from "../core/time/beijing-time.mjs";

const STORE_VERSION = 1;
const TERMINAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const TERMINAL_MAX_COUNT = 1000;

export class PassiveTurnError extends Error {
  constructor(message, { statusCode = 400, code = "invalid_passive_turn" } = {}) {
    super(message);
    this.name = "PassiveTurnError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

function normalizeStore(raw) {
  return {
    version: STORE_VERSION,
    conversations: raw?.conversations && typeof raw.conversations === "object" && !Array.isArray(raw.conversations)
      ? raw.conversations
      : {},
    turns: Array.isArray(raw?.turns) ? raw.turns : [],
  };
}

function isTerminal(turn) {
  return ["cancelled", "delivered", "failed"].includes(turn?.status);
}

function pruneTurns(turns, now = Date.now()) {
  const active = [];
  const terminal = [];
  for (const turn of turns) {
    if (!isTerminal(turn)) {
      active.push(turn);
      continue;
    }
    const updatedMs = Date.parse(turn.updatedAt || turn.createdAt || "");
    if (Number.isFinite(updatedMs) && now - updatedMs <= TERMINAL_RETENTION_MS) terminal.push(turn);
  }
  terminal.sort((left, right) => String(left.updatedAt || "").localeCompare(String(right.updatedAt || "")));
  return [...active, ...terminal.slice(-TERMINAL_MAX_COUNT)];
}

export async function readPassiveTurnStore(filePath = paths.passiveTurns) {
  return normalizeStore(await readJsonIfExists(filePath, null));
}

async function mutateStore(filePath, mutate) {
  return withFileLock(filePath, async () => {
    const store = await readPassiveTurnStore(filePath);
    const result = await mutate(store);
    store.turns = pruneTurns(store.turns);
    await writeJsonFile(filePath, store);
    return result;
  });
}

function requestShapeMatches(turn, request) {
  return turn.conversationId === request.conversationId
    && turn.sessionId === request.sessionId
    && turn.channel === request.channel
    && Number(turn.revision) === Number(request.revision);
}

export async function beginPassiveTurn(request, filePath = paths.passiveTurns) {
  return mutateStore(filePath, async (store) => {
    const existing = store.turns.find((turn) => turn.requestId === request.requestId);
    if (existing) {
      if (!requestShapeMatches(existing, request)) {
        throw new PassiveTurnError("requestId was already used for a different passive turn.", { statusCode: 409, code: "request_id_conflict" });
      }
      return { created: false, turn: existing };
    }
    const conversation = store.conversations[request.conversationId] || { latestRevision: -1 };
    const latestRevision = Number(conversation.latestRevision ?? -1);
    if (request.revision < latestRevision) {
      throw new PassiveTurnError("inputRevision is older than the current conversation revision.", { statusCode: 409, code: "stale_input_revision" });
    }
    if (request.revision === latestRevision) {
      throw new PassiveTurnError("inputRevision must advance when request content changes.", { statusCode: 409, code: "input_revision_conflict" });
    }
    const now = beijingIsoLike();
    for (const turn of store.turns) {
      if (turn.conversationId !== request.conversationId || Number(turn.revision) >= request.revision) continue;
      if (!["generating", "ready"].includes(turn.status)) continue;
      turn.status = "cancelled";
      turn.cancelReason = "superseded";
      turn.updatedAt = now;
    }
    const turn = {
      id: randomUUID(),
      requestId: request.requestId,
      conversationId: request.conversationId,
      sessionId: request.sessionId,
      channel: request.channel,
      revision: request.revision,
      sourceMessageIds: Array.isArray(request.sourceMessageIds) ? request.sourceMessageIds : [],
      status: "generating",
      draft: null,
      delivery: null,
      projectionStatus: null,
      projection: null,
      cancelReason: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    store.turns.push(turn);
    store.conversations[request.conversationId] = {
      latestRevision: request.revision,
      updatedAt: now,
    };
    return { created: true, turn };
  });
}

export async function completePassiveTurn(turnId, draft, filePath = paths.passiveTurns) {
  return mutateStore(filePath, async (store) => {
    const turn = store.turns.find((item) => item.id === turnId);
    if (!turn) throw new PassiveTurnError("passive turn was not found.", { statusCode: 404, code: "turn_not_found" });
    if (turn.status === "cancelled") return turn;
    if (turn.status === "ready" || turn.status === "delivered") return turn;
    if (turn.status !== "generating" && turn.status !== "failed") {
      throw new PassiveTurnError(`passive turn cannot become ready from ${turn.status}.`, { statusCode: 409, code: "invalid_turn_transition" });
    }
    turn.status = "ready";
    turn.draft = draft;
    turn.error = null;
    turn.updatedAt = beijingIsoLike();
    return turn;
  });
}

export async function dispatchPassiveTurnActionsIfReady(turnId, dispatch, filePath = paths.passiveTurns) {
  if (typeof dispatch !== "function") throw new TypeError("passive turn action dispatcher is required.");
  return mutateStore(filePath, async (store) => {
    const turn = store.turns.find((item) => item.id === turnId);
    if (!turn) throw new PassiveTurnError("passive turn was not found.", { statusCode: 404, code: "turn_not_found" });
    if (turn.status !== "ready") return turn;
    const commitPayload = turn.draft?.commitPayload;
    const actions = commitPayload?.firstOutput?.actions;
    if (!commitPayload || commitPayload.actionRun || !Array.isArray(actions) || actions.length === 0) return turn;
    commitPayload.actionRun = await dispatch(commitPayload);
    turn.updatedAt = beijingIsoLike();
    return turn;
  });
}

export async function failPassiveTurn(turnId, error, filePath = paths.passiveTurns) {
  return mutateStore(filePath, async (store) => {
    const turn = store.turns.find((item) => item.id === turnId);
    if (!turn || turn.status === "cancelled" || turn.status === "delivered") return turn || null;
    turn.status = "failed";
    turn.error = String(error?.message || error || "passive turn generation failed");
    turn.updatedAt = beijingIsoLike();
    return turn;
  });
}

export async function cancelPassiveTurn(turnId, reason, filePath = paths.passiveTurns) {
  return mutateStore(filePath, async (store) => {
    const turn = store.turns.find((item) => item.id === turnId);
    if (!turn) throw new PassiveTurnError("passive turn was not found.", { statusCode: 404, code: "turn_not_found" });
    if (turn.status === "delivered") {
      throw new PassiveTurnError("a delivered passive turn cannot be cancelled.", { statusCode: 409, code: "turn_already_delivered" });
    }
    if (turn.status === "cancelled") return turn;
    turn.status = "cancelled";
    turn.cancelReason = reason;
    turn.updatedAt = beijingIsoLike();
    return turn;
  });
}

export async function acknowledgePassiveTurnDelivery(turnId, delivery, filePath = paths.passiveTurns) {
  return mutateStore(filePath, async (store) => {
    const turn = store.turns.find((item) => item.id === turnId);
    if (!turn) throw new PassiveTurnError("passive turn was not found.", { statusCode: 404, code: "turn_not_found" });
    if (turn.status === "cancelled") {
      throw new PassiveTurnError("a cancelled passive turn cannot be committed.", { statusCode: 409, code: "turn_cancelled" });
    }
    if (turn.status === "delivered") {
      if (turn.delivery?.id !== delivery.id) {
        throw new PassiveTurnError("passive turn was committed with a different deliveryId.", { statusCode: 409, code: "delivery_id_conflict" });
      }
      return turn;
    }
    if (turn.status !== "ready") {
      throw new PassiveTurnError(`passive turn cannot be committed from ${turn.status}.`, { statusCode: 409, code: "turn_not_ready" });
    }
    turn.status = "delivered";
    turn.delivery = delivery;
    turn.projectionStatus = "pending";
    turn.updatedAt = beijingIsoLike();
    return turn;
  });
}

export async function completePassiveTurnProjection(turnId, projection, filePath = paths.passiveTurns) {
  return mutateStore(filePath, async (store) => {
    const turn = store.turns.find((item) => item.id === turnId);
    if (!turn) throw new PassiveTurnError("passive turn was not found.", { statusCode: 404, code: "turn_not_found" });
    if (turn.status !== "delivered") {
      throw new PassiveTurnError("only a delivered passive turn can be projected.", { statusCode: 409, code: "turn_not_delivered" });
    }
    turn.projectionStatus = "completed";
    turn.projection = projection;
    turn.updatedAt = beijingIsoLike();
    return turn;
  });
}

export async function getPassiveTurn(turnId, filePath = paths.passiveTurns) {
  const store = await readPassiveTurnStore(filePath);
  return store.turns.find((turn) => turn.id === turnId) || null;
}
