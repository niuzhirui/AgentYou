import { randomUUID } from "node:crypto";

import { paths } from "../core/config/project-paths.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../core/config/real-session.mjs";
import { withFileLock } from "../core/runtime/file-lock.mjs";
import { readJsonIfExists, writeJsonFile } from "../core/storage/text-file.mjs";
import { beijingIsoLike } from "../core/time/beijing-time.mjs";
import { capabilityExecutionInput } from "./catalog.mjs";

const DEFAULT_STORE = {
  version: 1,
  tasks: [],
};

export async function readToolTaskStore(filePath = paths.toolTasks) {
  const raw = await readJsonIfExists(filePath, null);
  return {
    ...DEFAULT_STORE,
    ...(raw && typeof raw === "object" ? raw : {}),
    version: DEFAULT_STORE.version,
    tasks: Array.isArray(raw?.tasks) ? raw.tasks : [],
  };
}

export async function writeToolTaskStore(store, filePath = paths.toolTasks) {
  await writeJsonFile(filePath, {
    ...DEFAULT_STORE,
    ...store,
    version: DEFAULT_STORE.version,
    tasks: Array.isArray(store?.tasks) ? store.tasks : [],
  });
}

export async function enqueueToolTask({
  capabilityId,
  input = {},
  reason = "",
  requestText = "",
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
  source = "unknown",
  idempotencyKey = "",
} = {}, filePath = paths.toolTasks) {
  sessionId = resolveSessionId(sessionId);
  return withFileLock(filePath, async () => {
    const store = await readToolTaskStore(filePath);
    const existing = findPendingToolTask(store, { capabilityId, input, sessionId, channel, idempotencyKey });
    if (existing) {
      return { created: false, task: existing };
    }
    const task = {
      id: randomUUID(),
      status: "pending",
      capabilityId: String(capabilityId || "").trim(),
      input: capabilityExecutionInput(input),
      reason: String(reason || "").trim(),
      requestText: String(requestText || "").trim(),
      sessionId,
      channel,
      source,
      idempotencyKey: String(idempotencyKey || "").trim() || null,
      createdAt: beijingIsoLike(),
      startedAt: null,
      finishedAt: null,
      result: null,
      error: null,
    };
    store.tasks.push(task);
    await writeToolTaskStore(store, filePath);
    return { created: true, task };
  });
}

export async function pendingToolTask({ capabilityId, input = {}, sessionId = REAL_WEIXIN_SESSION_ID, channel = "local" } = {}, filePath = paths.toolTasks) {
  sessionId = resolveSessionId(sessionId);
  const store = await readToolTaskStore(filePath);
  return findPendingToolTask(store, {
    capabilityId: String(capabilityId || "").trim(),
    input,
    sessionId,
    channel,
  });
}

export async function claimPendingToolTasks(filePath = paths.toolTasks, { limit = Infinity } = {}) {
  return withFileLock(filePath, async () => {
    const store = await readToolTaskStore(filePath);
    const claimed = [];
    const now = beijingIsoLike();
    const maxClaims = Number.isFinite(Number(limit)) ? Math.max(0, Number(limit)) : Infinity;
    const tasks = store.tasks.map((task) => {
      if (task?.status !== "pending") return task;
      if (claimed.length >= maxClaims) return task;
      const next = {
        ...task,
        status: "running",
        startedAt: now,
        error: null,
      };
      claimed.push(next);
      return next;
    });
    if (claimed.length > 0) await writeToolTaskStore({ ...store, tasks }, filePath);
    return claimed;
  });
}

export async function resetRunningToolTasks(filePath = paths.toolTasks) {
  return withFileLock(filePath, async () => {
    const store = await readToolTaskStore(filePath);
    const reset = [];
    const tasks = store.tasks.map((task) => {
      if (task?.status !== "running") return task;
      const next = {
        ...task,
        status: "pending",
        startedAt: null,
        finishedAt: null,
        result: null,
        error: null,
      };
      reset.push(next);
      return next;
    });
    if (reset.length > 0) await writeToolTaskStore({ ...store, tasks }, filePath);
    return reset;
  });
}

export async function settleToolTasks(results, filePath = paths.toolTasks) {
  return withFileLock(filePath, async () => {
    const store = await readToolTaskStore(filePath);
    const byId = new Map((Array.isArray(results) ? results : []).map((item) => [item.id, item]));
    const tasks = store.tasks.map((task) => {
      const result = byId.get(task.id);
      if (!result) return task;
      const pendingDelivery = result.deliveryStatus === "pending_delivery";
      if (
        pendingDelivery
        && task.deliveryStatus === "delivered"
        && task.deliveryReceiptId === result.deliveryReceiptId
      ) {
        return task;
      }
      return {
        ...task,
        status: pendingDelivery ? "pending_delivery" : (result.ok ? "succeeded" : "failed"),
        finishedAt: pendingDelivery ? null : beijingIsoLike(),
        executionFinishedAt: beijingIsoLike(),
        result: result.result || null,
        error: result.error || null,
        deliveryReceiptId: result.deliveryReceiptId || null,
        deliveryStatus: result.deliveryStatus || null,
      };
    });
    await writeToolTaskStore({ ...store, tasks }, filePath);
  });
}

export async function settleToolTaskDelivery({
  id,
  receiptId,
  deliveryId,
  deliveredAt = new Date().toISOString(),
  ok,
  result = null,
  error = "",
} = {}, filePath = paths.toolTasks) {
  const normalizedId = String(id || "").trim();
  const normalizedReceiptId = String(receiptId || "").trim();
  if (!normalizedId || !normalizedReceiptId) return null;
  return withFileLock(filePath, async () => {
    const store = await readToolTaskStore(filePath);
    const task = store.tasks.find((item) => item.id === normalizedId);
    if (!task) return null;
    if (task.deliveryReceiptId && task.deliveryReceiptId !== normalizedReceiptId) {
      throw new Error(`tool task already awaits another delivery: ${normalizedId}`);
    }
    task.status = ok ? "succeeded" : "failed";
    task.finishedAt = Number.isFinite(Date.parse(deliveredAt)) ? new Date(deliveredAt).toISOString() : beijingIsoLike();
    task.deliveryReceiptId = normalizedReceiptId;
    task.deliveryId = String(deliveryId || "").trim() || null;
    task.deliveryStatus = "delivered";
    task.result = result ?? task.result ?? null;
    task.error = error || task.error || null;
    await writeToolTaskStore(store, filePath);
    return task;
  });
}

function findPendingToolTask(store, { capabilityId, input = {}, sessionId, channel, idempotencyKey = "" }) {
  const stableKey = String(idempotencyKey || "").trim();
  if (stableKey) {
    return (Array.isArray(store?.tasks) ? store.tasks : []).find((task) => task?.idempotencyKey === stableKey) || null;
  }
  const inputKey = stableInputKey(capabilityExecutionInput(input));
  return (Array.isArray(store?.tasks) ? store.tasks : []).find((task) => (
    task?.status === "pending"
    && task.capabilityId === capabilityId
    && task.sessionId === sessionId
    && task.channel === channel
    && stableInputKey(task.input) === inputKey
  )) || null;
}

function stableInputKey(value) {
  return JSON.stringify(sortJsonValue(value && typeof value === "object" ? value : {}));
}

function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortJsonValue(value[key])]),
  );
}
