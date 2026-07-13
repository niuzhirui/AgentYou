import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

import { paths } from "../../../core/config/project-paths.mjs";
import { withFileLock } from "../../../core/runtime/file-lock.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../../../core/config/real-session.mjs";
import { appendRunLog } from "../../../core/runtime/run-logger.mjs";
import { readJsonIfExists, readTextIfExists, writeJsonFile } from "../../../core/storage/text-file.mjs";
import { beijingIsoLike, beijingMinuteStamp } from "../../../core/time/beijing-time.mjs";
import { generateTextWithOverloadedRetry } from "../../../providers/overloaded-retry.mjs";
import { userTextMessage } from "../../../providers/prompt-messages.mjs";
import { modelUsageEntries, modelUsageEntry } from "../../../providers/usage-log.mjs";
import { parseJsonPayload } from "../../../core/model-output/message-parser.mjs";
import { createChatPromise, readPromiseStore } from "./promise-store.mjs";
import { readSemanticEventRange, renderSemanticEvent } from "../../context/semantic-transcript-store.mjs";

export const PROMISE_CHECK_TASK_DIR = path.join(paths.runtime, "chat", "promise-check-tasks");

export async function recordPromisesFromReply({
  provider,
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
  userText = "",
  assistantText = "",
  triggerText = "",
  sourceEventIds = [],
  now = new Date(),
  promiseStorePath = undefined,
} = {}) {
  sessionId = resolveSessionId(sessionId);
  const text = String(assistantText || "").trim();
  if (!provider || !text) return { checked: false, created: [] };
  const instructions = await readTextIfExists(path.join(paths.prompts, "memory", "short", "promise_check.md"));
  const existingPromisesText = await renderOpenPromisesForCheck({
    sessionId,
    channel,
    promiseStorePath,
  });
  const result = await generateTextWithOverloadedRetry(provider, {
    purpose: "chat-promise-check",
    instructions: [
      "Extract explicit future proactive contact promises. Output JSON.",
      instructions.trim(),
    ].filter(Boolean).join("\n\n"),
    input: [userTextMessage([
      `当前北京时间：${beijingMinuteStamp(now)}`,
      "",
      "【触发】",
      triggerText || userText || "主动聊天",
      "",
      "【优的回复】",
      text,
      "",
      "【已有未完成 promises】",
      existingPromisesText,
    ].join("\n"))],
  }, {
    onRetry: ({ retryDelayMs, error }) => appendRunLog("promise_check_overloaded_retry", {
      sessionId,
      channel,
      retryDelayMs,
      error,
    }),
  });
  if (!result.ok) {
    return {
      checked: true,
      created: [],
      error: result.error || "promise check failed",
      provider: result.provider || provider?.name || "",
      model: result.model || "",
      usage: result.usage || null,
      usageBreakdown: modelUsageEntries([
        modelUsageEntry("chat-promise-check", result, { provider: result.provider || provider?.name || "" }),
      ]),
      durationMs: result.durationMs || 0,
      runDir: result.runDir || null,
    };
  }
  const parsed = parseJsonPayload(result.text);
  const promises = Array.isArray(parsed?.promises) ? parsed.promises : [];
  const searchResult = await resolveSearchBackedPromises({
    provider,
    instructions,
    parsed,
    sessionId,
    channel,
    userText,
    assistantText: text,
    triggerText,
    now,
    existingPromisesText,
  });
  const searchedPromises = searchResult.promises;
  const usageBreakdown = modelUsageEntries([
    modelUsageEntry("chat-promise-check", result, { provider: result.provider || provider?.name || "" }),
    ...searchResult.usageBreakdown,
  ]);
  const created = [];
  for (const item of [...promises, ...searchedPromises].slice(0, 3)) {
    const creation = await createChatPromise({
      sessionId,
      channel,
      dueAt: item?.due_at || item?.dueAt || "",
      locationTrigger: item?.location_trigger || item?.locationTrigger || "",
      condition: item?.condition || "",
      messageHint: item?.message_hint || item?.messageHint || "",
      sourceEventIds,
      createdAt: beijingIsoLike(now),
    }, promiseStorePath);
    if (creation.created) created.push(creation.promise);
  }
  return {
    checked: true,
    created,
    provider: result.provider,
    model: result.model || "",
    usage: result.usage || null,
    usageBreakdown,
    durationMs: result.durationMs,
    runDir: result.runDir,
  };
}

export async function queuePromisesFromReply({
  providerName = "",
  model = "",
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
  userText = "",
  assistantText = "",
  triggerText = "",
  sourceEventIds = [],
  now = new Date(),
  idempotencyKey = "",
  taskDir = PROMISE_CHECK_TASK_DIR,
} = {}) {
  sessionId = resolveSessionId(sessionId);
  const text = String(assistantText || "").trim();
  const provider = String(providerName || "").trim();
  if (!provider || !text) return { checked: false, queued: false, created: [] };
  const stableKey = String(idempotencyKey || "").trim();
  const id = stableKey
    ? createHash("sha256").update(stableKey).digest("hex")
    : randomUUID();
  const taskPath = path.join(taskDir, `${id}.json`);
  const receiptPath = path.join(taskDir, "receipts", `${id}.json`);
  const task = {
    id,
    status: "pending",
    createdAt: beijingIsoLike(now),
    providerName: provider,
    model: String(model || "").trim(),
    sessionId,
    channel,
    userText,
    assistantText: text,
    triggerText,
    sourceEventIds: Array.isArray(sourceEventIds) ? sourceEventIds : [],
    idempotencyKey: stableKey || null,
  };
  const created = await withFileLock(taskPath, async () => {
    const [existing, receipt] = await Promise.all([
      readJsonIfExists(taskPath, null),
      readJsonIfExists(receiptPath, null),
    ]);
    if (existing || receipt) return false;
    await writeJsonFile(taskPath, task);
    return true;
  });
  if (!created) {
    return { checked: false, queued: false, duplicate: true, taskId: id, created: [] };
  }
  await appendRunLog("promise_check_queued", {
      taskId: id,
      sessionId,
      channel,
      providerName: provider,
      model: String(model || "").trim() || null,
    }).catch(() => undefined);
  return { checked: false, queued: true, taskId: id, created: [] };
}

async function resolveSearchBackedPromises({
  provider,
  instructions,
  parsed,
  sessionId,
  channel,
  userText,
  assistantText,
  triggerText,
  now,
  existingPromisesText = "- 无",
} = {}) {
  const candidates = Array.isArray(parsed?.needs_search) ? parsed.needs_search : [];
  const resolved = [];
  const usageBreakdown = [];
  const recentConversationText = await renderRecentConversationForPromise({ sessionId, channel, now });
  for (const item of candidates.slice(0, 3)) {
    const condition = compact(item?.condition, 300);
    const messageHint = compact(item?.message_hint || item?.messageHint, 300);
    if (!condition && !messageHint) continue;
    const result = await provider.generateText({
      purpose: "chat-promise-check-search-time",
      instructions: [
        "Resolve one AgentYou promise time from current turn and recent search results. Output JSON.",
        instructions.trim(),
        "我现在根据当前轮对话和最近 6 小时内最多 30 条真实对话，为一个已成立的承诺确定可执行时间。",
        "必须输出一个 promises 数组，里面正好一项，并写出 due_at。",
        "due_at 必须晚于当前北京时间；最近对话没有明确时间时，根据承诺语义估算一个未来检查时间。",
      ].filter(Boolean).join("\n\n"),
      input: [userTextMessage([
        `当前北京时间：${beijingMinuteStamp(now)}`,
        "",
        "【触发】",
        triggerText || userText || "主动聊天",
        "",
        "【优的回复】",
        assistantText,
        "",
        "【待定承诺】",
        `condition: ${condition}`,
        `message_hint: ${messageHint}`,
        "",
        "【已有未完成 promises】",
        existingPromisesText,
        "",
        "【最近 6 小时真实对话】",
        recentConversationText,
      ].join("\n"))],
    });
    usageBreakdown.push(modelUsageEntry("chat-promise-check-search-time", result, { provider: result.provider || provider?.name || "" }));
    if (result.ok) {
      const resolvedParsed = parseJsonPayload(result.text);
      const [promise] = Array.isArray(resolvedParsed?.promises) ? resolvedParsed.promises : [];
      resolved.push({
        due_at: promise?.due_at || promise?.dueAt || fallbackDueAt(now),
        condition: promise?.condition || condition,
        message_hint: promise?.message_hint || promise?.messageHint || messageHint,
      });
    } else {
      resolved.push({
        due_at: fallbackDueAt(now),
        condition,
        message_hint: messageHint,
      });
    }
  }
  return { promises: resolved, usageBreakdown: modelUsageEntries(usageBreakdown) };
}

function compact(value, maxChars) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maxChars ? text.slice(0, maxChars).trim() : text;
}

async function renderRecentConversationForPromise({ sessionId, channel, now } = {}) {
  const nowMs = new Date(now).getTime();
  const sinceMs = Number.isFinite(nowMs) ? nowMs - 6 * 60 * 60 * 1000 : Date.now() - 6 * 60 * 60 * 1000;
  const events = await readSemanticEventRange({
    sessionId,
    channel,
    sinceAt: new Date(sinceMs).toISOString(),
  });
  const recent = events
    .filter((event) => event.role === "user" || event.role === "assistant")
    .filter((event) => {
      const ms = Date.parse(String(event?.at || ""));
      return Number.isFinite(ms) && ms >= sinceMs;
    })
    .slice(-30)
    .map((event) => renderSemanticEvent(event))
    .filter(Boolean);
  return recent.length ? recent.join("\n") : "无";
}

async function renderOpenPromisesForCheck({ sessionId, channel, promiseStorePath } = {}) {
  const store = await readPromiseStore(promiseStorePath);
  const lines = store.promises
    .filter((promise) => (
      ["open", "retry", "claimed", "generating", "pending_delivery"].includes(promise?.status)
      && promise.sessionId === sessionId
      && promise.channel === channel
    ))
    .slice(0, 20)
    .map((promise) => {
      const trigger = promise.triggerType === "location"
        ? `location:${compact(promise.locationTrigger, 30)}`
        : compact(promise.dueAt, 30);
      return `- ${trigger} | ${compact(promise.messageHint || promise.condition, 160)}`;
    });
  return lines.length ? lines.join("\n") : "- 无";
}

function fallbackDueAt(now = new Date()) {
  return beijingMinuteStamp(new Date(new Date(now).getTime() + 60 * 60 * 1000));
}
