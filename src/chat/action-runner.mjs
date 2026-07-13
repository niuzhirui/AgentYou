import { enqueueToolTask } from "../tools/tool-tasks.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../core/config/real-session.mjs";
import { capabilityExecutionInput, isChatCapabilityId } from "../tools/catalog.mjs";
export const ASYNC_IMAGE_WAIT_MARKER = "[[AGENTYOU_ASYNC_IMAGE_WAIT]]";

const PENDING_ACTION_STATUS_BY_CAPABILITY = new Map([
  ["image.generate", "（拍照中……）"],
  ["voice.generate", "（录音中……）"],
  ["xhs.search", "（搜索中……）"],
  ["zhihu.search", "（搜索中……）"],
]);

export function markAsyncImageWaitMessage(message) {
  return `${ASYNC_IMAGE_WAIT_MARKER}\n${String(message || "").trim()}`.trim();
}

export function hasAsyncImageWaitMarker(messages = []) {
  return (Array.isArray(messages) ? messages : [])
    .some((message) => String(message || "").includes(ASYNC_IMAGE_WAIT_MARKER));
}

export function stripAsyncImageWaitMarker(message) {
  return String(message || "").replaceAll(ASYNC_IMAGE_WAIT_MARKER, "").trim();
}

export function pendingActionStatusSuffixes(actionsOrTasks = []) {
  const suffixes = [];
  for (const item of Array.isArray(actionsOrTasks) ? actionsOrTasks : []) {
    const capabilityId = String(item?.capabilityId || item?.action?.capabilityId || item?.task?.capabilityId || "").trim();
    const suffix = PENDING_ACTION_STATUS_BY_CAPABILITY.get(capabilityId);
    if (suffix && !suffixes.includes(suffix)) suffixes.push(suffix);
  }
  return suffixes;
}

export function appendPendingActionStatus(output = {}, actionsOrTasks = []) {
  const suffixes = pendingActionStatusSuffixes(actionsOrTasks);
  if (!suffixes.length) return output;
  const base = output && typeof output === "object" && !Array.isArray(output) ? output : {};
  const messages = Array.isArray(base.messages)
    ? base.messages.map((message) => String(message || "").trim()).filter(Boolean)
    : [];
  const missingSuffixes = suffixes.filter((suffix) => !messages.join("\n").includes(suffix));
  if (!missingSuffixes.length) return { ...base, messages };
  const suffixText = missingSuffixes.join("");
  if (!messages.length) {
    messages.push(suffixText);
  } else {
    messages[messages.length - 1] = `${messages[messages.length - 1]}\n${suffixText}`.trim();
  }
  return {
    ...base,
    messages,
  };
}

export async function runChatActions({
  actions = [],
  config,
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
  userText = "",
  enqueue = enqueueToolTask,
  idempotencyKeyPrefix = "",
} = {}) {
  sessionId = resolveSessionId(sessionId);
  const results = [];
  const deliveryActions = [];
  const immediateMessages = [];
  const asyncTasks = [];
  const normalizedActions = normalizeActions(actions);
  for (let index = 0; index < normalizedActions.length; index += 1) {
    const action = normalizedActions[index];
    const task = await enqueue({
      capabilityId: action.capabilityId,
      input: action.input,
      reason: action.reason,
      requestText: userText,
      sessionId,
      channel,
      source: "passive-chat",
      idempotencyKey: idempotencyKeyPrefix ? `${idempotencyKeyPrefix}:action:${index}` : "",
    });
    asyncTasks.push({
      action,
      task: task.task,
      created: task.created,
    });
  }
  return {
    results,
    deliveryActions,
    immediateMessages,
    asyncTasks,
  };
}

export function normalizeActions(actions = []) {
  const normalized = [];
  for (const raw of Array.isArray(actions) ? actions : []) {
    const action = normalizeAction(raw);
    if (action) normalized.push(action);
  }
  return normalized.slice(0, 3);
}

function normalizeAction(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.type === "capability") {
    const capabilityId = String(raw.capabilityId || "").trim();
    if (!isChatCapabilityId(capabilityId)) return null;
    return {
      capabilityId,
      input: capabilityExecutionInput(raw.input),
      reason: String(raw.reason || "").trim(),
    };
  }
  return null;
}
