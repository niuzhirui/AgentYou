import path from "node:path";
import { randomUUID } from "node:crypto";

import { paths } from "../../../core/config/project-paths.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../../../core/config/real-session.mjs";
import { appendRunLog } from "../../../core/runtime/run-logger.mjs";
import { withFileLock } from "../../../core/runtime/file-lock.mjs";
import { readJsonFile, writeJsonFile, readTextIfExists } from "../../../core/storage/text-file.mjs";
import { beijingIsoLike, beijingMinuteStamp } from "../../../core/time/beijing-time.mjs";
import { userTextMessage } from "../../../providers/prompt-messages.mjs";
import { parseJsonPayload } from "../../../core/model-output/message-parser.mjs";
import { readPromiseStore } from "./promise-store.mjs";
import { renderSemanticEvent } from "../../context/semantic-transcript-store.mjs";
import { readCareHookEvents, readCareHookEvidenceEvents } from "../../context/transcript-read-model.mjs";

const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PER_CATEGORY_LIMIT = 5;
const DEFAULT_MAX_ITEMS = 3;

export const CARE_QUERIES = [
  {
    type: "health",
    query: "用户最近身体不舒服 疼 病 累 困 饿 伤",
    keywords: ["身体", "不舒服", "疼", "痛", "病", "累", "困", "饿", "伤", "难受"],
  },
  {
    type: "future_event",
    query: "用户最近说未来要做的事 明天 最近 下周 周末 这几天",
    keywords: ["明天", "后天", "下周", "周末", "这几天", "晚上", "一会", "等会", "到时候", "待会"],
  },
  {
    type: "reminder",
    query: "用户最近说需要记得 提醒 别忘了 到时候",
    keywords: ["记得", "提醒", "别忘", "别忘了", "到时候", "记一下"],
  },
  {
    type: "stress",
    query: "用户最近有压力 烦 焦虑 担心 生气 不开心",
    keywords: ["压力", "烦", "焦虑", "担心", "生气", "不开心", "难过", "崩溃", "累死"],
  },
];

const DEFAULT_STORE = {
  version: 1,
  items: [],
};

export async function readCareHookStore(filePath = paths.careHooks) {
  const raw = await readJsonFile(filePath, DEFAULT_STORE);
  return normalizeStore(raw);
}

export async function writeCareHookStore(store, filePath = paths.careHooks) {
  await writeJsonFile(filePath, normalizeStore(store));
}

export async function buildPossibleCareHooks({
  filePath = paths.careHooks,
  transcriptPath = undefined,
  sessionId = REAL_WEIXIN_SESSION_ID,
  totalLimit = DEFAULT_MAX_ITEMS,
} = {}) {
  sessionId = resolveSessionId(sessionId);
  const store = await readCareHookStore(filePath);
  const activeItems = activeCareHooks(store.items);
  if (!activeItems.length) return activeItems;
  const sourceAtById = await sourceAtByEventId({ sessionId, transcriptPath });
  const candidates = activeItems.map((item) => ({
    ...item,
    sourceAt: latestSourceAt(item.sourceEventIds, sourceAtById),
  }));
  const parsedLimit = Number(totalLimit);
  const limit = Number.isFinite(parsedLimit) ? Math.max(0, Math.floor(parsedLimit)) : DEFAULT_MAX_ITEMS;
  return prioritizeCareHooks(candidates).slice(0, limit);
}

export function prioritizeCareHooks(items) {
  return [...(Array.isArray(items) ? items : [])].sort((left, right) => (
    careHookRelevance(right) - careHookRelevance(left)
    || careHookRecencyMs(right) - careHookRecencyMs(left)
    || String(right?.id || "").localeCompare(String(left?.id || ""))
  ));
}

export function renderPossibleCareHooks(candidates) {
  const items = Array.isArray(candidates) ? candidates : [];
  if (!items.length) return "无";
  return items.map((item) => {
    const lines = [`- ${item.text}`];
    if (item.sourceAt) lines.push(`  sourceAt: ${item.sourceAt}`);
    return lines.join("\n");
  }).join("\n");
}

export async function refreshCareHooks({
  config = {},
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "weixin",
  now = new Date(),
  filePath = paths.careHooks,
  transcriptPath = undefined,
  provider = null,
  providerFactory = null,
} = {}) {
  sessionId = resolveSessionId(sessionId);
  const options = normalizeCareHookOptions(config);
  if (!options.enabled) return { ok: true, skipped: true, reason: "disabled" };

  const model = provider || await providerFactory?.();
  if (!model?.generateText) throw new Error("care hook refresh requires a provider.");

  const store = await readCareHookStore(filePath);
  const activeItems = activeCareHooks(store.items);
  const { events: transcriptEvents, sinceAt } = await readCareHookEvidenceEvents({
    sessionId,
    now,
    filePath: transcriptPath,
    windowMs: RECENT_WINDOW_MS,
  });
  const [instructions, categoryEvidence, activeEvidence, reminderText] = await Promise.all([
    readTextIfExists(path.join(paths.prompts, "memory", "short", "care_hook_refresh.md")),
    buildCategoryEvidence({
      events: transcriptEvents,
      sinceAt,
      limit: options.perCategoryLimit,
    }),
    buildActiveItemEvidence({
      events: transcriptEvents,
      sinceAt,
      activeItems,
      limit: options.perCategoryLimit,
    }),
    buildFormalReminderText({ sessionId, channel }),
  ]);

  const operations = await judgeCareHookMaintenance({
    provider: model,
    instructions,
    now,
    activeItems,
    categoryEvidence,
    activeEvidence,
    reminderText,
  });
  const applied = await applyCareHookOperations({
    filePath,
    operations,
    now,
    knownSourceEvidence: collectEvidenceById(categoryEvidence, activeEvidence),
    maxActive: options.maxItems,
  });
  await appendRunLog("care_hooks_refresh_finished", {
    sessionId,
    channel,
    addedCount: applied.added.length,
    closedCount: applied.closed.length,
    activeCount: activeCareHooks(applied.store.items).length,
  });
  return {
    ok: true,
    added: applied.added,
    closed: applied.closed,
    activeCount: activeCareHooks(applied.store.items).length,
  };
}

async function buildCategoryEvidence({ events, sinceAt, limit }) {
  const groups = [];
  for (const category of CARE_QUERIES) {
    groups.push({
      type: category.type,
      query: category.query,
      keywords: category.keywords,
      results: evidenceFromEvents({
        events,
        matches: (event) => event.role === "user" && includesAny(event.text, category.keywords),
        sinceAt,
        limit,
      }),
    });
  }
  return groups;
}

async function buildActiveItemEvidence({ events, sinceAt, activeItems, limit }) {
  const groups = [];
  for (const item of activeItems) {
    const keywords = activeItemKeywords(item.text);
    groups.push({
      careHookId: item.id,
      text: item.text,
      keywords,
      results: evidenceFromEvents({
        events,
        matches: (event) => event.role === "user" && includesAny(event.text, keywords),
        sinceAt,
        limit,
      }),
    });
  }
  return groups;
}

async function judgeCareHookMaintenance({
  provider,
  instructions,
  now,
  activeItems,
  categoryEvidence,
  activeEvidence,
  reminderText,
}) {
  const inputText = [
    `当前北京时间：${beijingMinuteStamp(now)}`,
    "",
    "【CURRENT_ACTIVE_CARE_HOOKS】",
    stringifyJson(activeItems),
    "",
    "【CATEGORY_EVIDENCE_24H】",
    stringifyJson(categoryEvidence),
    "",
    "【ACTIVE_ITEM_EVIDENCE_24H】",
    stringifyJson(activeEvidence),
    "",
    "【FORMAL_REMINDERS_AND_PROMISES】",
    reminderText || "无",
  ].join("\n");
  const result = await provider.generateText({
    purpose: "care-hooks-refresh",
    instructions: [
      "Maintain AgentYou care hook state. Output only JSON.",
      instructions.trim(),
    ].filter(Boolean).join("\n\n"),
    input: [userTextMessage(inputText)],
  });
  if (!result?.ok) throw new Error(result?.error || "care hook provider failed.");
  const parsed = parseJsonPayload(result.text);
  if (!parsed || typeof parsed !== "object") throw new Error("care hook provider returned invalid JSON.");
  return {
    add: Array.isArray(parsed.add) ? parsed.add : [],
    close: Array.isArray(parsed.close) ? parsed.close : [],
  };
}

async function applyCareHookOperations({
  filePath,
  operations,
  now,
  knownSourceEvidence,
  maxActive,
}) {
  return withFileLock(filePath, async () => {
    const store = await readCareHookStore(filePath);
    const knownEvidence = knownSourceEvidence instanceof Map ? knownSourceEvidence : new Map();
    const knownIds = new Set(knownEvidence.keys());
    const closed = [];
    const activeIds = new Set(activeCareHooks(store.items).map((item) => item.id));
    const closeById = new Map();
    for (const item of Array.isArray(operations.close) ? operations.close : []) {
      const id = String(item?.id || "").trim();
      const closeReason = compact(item?.closeReason, 240);
      if (!activeIds.has(id) || !closeReason || closeById.has(id)) continue;
      closeById.set(id, closeReason);
    }
    const closedAt = beijingIsoLike(now);
    const nextItems = store.items.map((item) => {
      const closeReason = closeById.get(item.id);
      if (!closeReason) return item;
      const next = {
        ...item,
        status: "closed",
        closedAt,
        closeReason,
      };
      closed.push(next);
      return next;
    });

    const added = [];
    for (const item of Array.isArray(operations.add) ? operations.add : []) {
      const text = compact(item?.text, 240);
      const sourceEventIds = arrayOfStrings(item?.sourceEventIds || item?.source_event_ids)
        .filter((id) => knownIds.has(id));
      if (!text || sourceEventIds.length === 0) continue;
      const next = {
        id: randomUUID(),
        status: "active",
        text,
        sourceEventIds,
        relevance: Math.min(1, sourceEventIds.length / 3),
        lastEvidenceAt: latestSourceAt(sourceEventIds, new Map([...knownEvidence].map(([id, evidence]) => [id, evidence?.at || ""]))),
        createdAt: beijingIsoLike(now),
        closedAt: null,
        closeReason: "",
      };
      nextItems.push(next);
      added.push(next);
    }

    const normalizedItems = normalizeStoredItems(nextItems);
    const prioritizedActive = prioritizeCareHooks(normalizedItems.filter((item) => item.status === "active"));
    const activeLimit = positiveInt(maxActive, DEFAULT_MAX_ITEMS);
    const keepActiveIds = new Set(prioritizedActive.slice(0, activeLimit).map((item) => item.id));
    const cappedItems = normalizedItems.map((item) => {
      if (item.status !== "active" || keepActiveIds.has(item.id)) return item;
      const next = {
        ...item,
        status: "closed",
        closedAt,
        closeReason: "active-cap",
      };
      closed.push(next);
      return next;
    });
    const nextStore = normalizeStore({ items: cappedItems });
    await writeCareHookStore(nextStore, filePath);
    const activeIdsAfterCap = new Set(activeCareHooks(nextStore.items).map((item) => item.id));
    return {
      store: nextStore,
      added: added.filter((item) => activeIdsAfterCap.has(item.id)),
      closed,
    };
  });
}

async function buildFormalReminderText({ sessionId, channel }) {
  const promiseStore = await readPromiseStore();
  const promiseLines = promiseStore.promises
    .filter((item) => item.sessionId === sessionId && item.channel === channel)
    .filter((item) => ["open", "claimed"].includes(String(item.status || "")))
    .slice(-12)
    .map((item) => `- promise | ${item.status} | ${item.dueAt || ""} | ${item.messageHint || item.condition || ""}`);
  return promiseLines.length ? promiseLines.join("\n") : "无";
}

function evidenceFromEvents({ events, matches, sinceAt, limit }) {
  const sinceMs = eventAtMs({ at: sinceAt });
  const sourceEvents = Array.isArray(events) ? events : [];
  const selected = [];
  for (let index = sourceEvents.length - 1; index >= 0; index -= 1) {
    const event = sourceEvents[index];
    if (sinceMs != null && (eventAtMs(event) ?? -Infinity) < sinceMs) continue;
    if (!matches(event)) continue;
    const id = String(event?.id || "").trim();
    const text = normalizeEvidenceText(event?.text);
    if (!id || !text) continue;
    selected.push({
      id,
      at: String(event?.at || "").trim(),
      text,
      context: contextAround(sourceEvents, index),
    });
    if (selected.length >= Math.max(0, Number(limit) || DEFAULT_PER_CATEGORY_LIMIT)) break;
  }
  return selected.reverse();
}

function collectEvidenceById(categoryEvidence, activeEvidence) {
  const evidenceById = new Map();
  for (const group of [...(categoryEvidence || []), ...(activeEvidence || [])]) {
    for (const item of Array.isArray(group?.results) ? group.results : []) {
      const id = String(item?.id || "").trim();
      if (id) evidenceById.set(id, item);
    }
  }
  return evidenceById;
}

async function sourceAtByEventId({ sessionId, transcriptPath }) {
  const events = await readCareHookEvents({ sessionId, filePath: transcriptPath });
  const sourceAt = new Map();
  for (const event of events) {
    const id = String(event?.id || "").trim();
    const at = String(event?.at || "").trim();
    if (id && at) sourceAt.set(id, at);
  }
  return sourceAt;
}

function latestSourceAt(sourceEventIds, sourceAtById) {
  let latest = "";
  for (const id of arrayOfStrings(sourceEventIds)) {
    const at = sourceAtById.get(id);
    if (at && eventAtMs({ at }) >= eventAtMs({ at: latest })) latest = at;
  }
  return latest;
}

function activeCareHooks(items) {
  return (Array.isArray(items) ? items : []).filter((item) => item.status === "active");
}

function normalizeCareHookOptions(config) {
  const careHooks = config?.careHooks || {};
  return {
    enabled: careHooks.enabled !== false,
    perCategoryLimit: positiveInt(careHooks.perCategoryLimit, DEFAULT_PER_CATEGORY_LIMIT),
    maxItems: positiveInt(careHooks.maxItems, DEFAULT_MAX_ITEMS),
  };
}

function normalizeStore(raw) {
  const store = raw && typeof raw === "object" ? raw : {};
  return {
    ...DEFAULT_STORE,
    version: DEFAULT_STORE.version,
    items: normalizeStoredItems(store.items),
  };
}

function normalizeStoredItems(items) {
  return (Array.isArray(items) ? items : [])
    .map((item) => {
      const status = item?.status === "closed" ? "closed" : "active";
      return {
        id: String(item?.id || randomUUID()),
        status,
        text: compact(item?.text, 240),
        sourceEventIds: arrayOfStrings(item?.sourceEventIds || item?.evidenceIds).slice(0, 12),
        relevance: normalizeRelevance(item?.relevance),
        lastEvidenceAt: compact(item?.lastEvidenceAt || item?.sourceAt, 40),
        createdAt: compact(item?.createdAt, 40),
        closedAt: status === "closed" ? compact(item?.closedAt, 40) : null,
        closeReason: status === "closed" ? compact(item?.closeReason, 240) : "",
      };
    })
    .filter((item) => item.text);
}

function normalizeEvidenceText(text) {
  return compact(String(text || "")
    .replace(/^\S+\s+用户:\s*/, ""), 700);
}

function contextAround(events, index) {
  return [index - 1, index, index + 1]
    .filter((itemIndex) => itemIndex >= 0 && itemIndex < events.length)
    .map((itemIndex) => ({
      role: String(events[itemIndex]?.role || ""),
      source: String(events[itemIndex]?.source || ""),
      at: String(events[itemIndex]?.at || ""),
      text: compact(renderSemanticEvent(events[itemIndex]), 700),
    }))
    .filter((item) => item.text);
}

function includesAny(text, keywords) {
  const value = String(text || "");
  return arrayOfStrings(keywords).some((keyword) => value.includes(keyword));
}

function activeItemKeywords(text) {
  const stopWords = new Set(["用户", "最近", "说", "后续", "已经", "没有", "需要", "可以", "事项"]);
  const matches = String(text || "").match(/[A-Za-z0-9]+|[\u4e00-\u9fff]{2,}/g) || [];
  return [...new Set(matches
    .map((item) => item.trim())
    .filter((item) => item.length >= 2 && !stopWords.has(item))
    .slice(0, 12))];
}

function eventAtMs(event) {
  const ms = event?.at instanceof Date ? event.at.getTime() : Date.parse(String(event?.at || ""));
  return Number.isFinite(ms) ? ms : null;
}

function careHookRelevance(item) {
  const explicit = item?.relevance == null || item?.relevance === "" ? Number.NaN : Number(item.relevance);
  if (Number.isFinite(explicit)) return explicit;
  return Math.min(1, arrayOfStrings(item?.sourceEventIds).length / 3);
}

function careHookRecencyMs(item) {
  const values = [item?.sourceAt, item?.lastEvidenceAt, item?.createdAt]
    .map((at) => eventAtMs({ at }))
    .filter(Number.isFinite);
  return values.length ? Math.max(...values) : 0;
}

function normalizeRelevance(value) {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : null;
}

function arrayOfStrings(value) {
  return (Array.isArray(value) ? value : [])
    .map((item) => String(item || "").trim())
    .filter(Boolean);
}

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function stringifyJson(value, maxChars = 16000) {
  const text = JSON.stringify(value ?? null, null, 2);
  return text.length > maxChars ? `${text.slice(0, maxChars).trim()}\n...[truncated]` : text;
}

function compact(value, maxChars) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maxChars ? text.slice(0, maxChars).trim() : text;
}
