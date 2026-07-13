import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

import { parseJsonPayload } from "../../../core/model-output/message-parser.mjs";
import { userTextMessage } from "../../../providers/prompt-messages.mjs";
import { readRelationshipEventsForDate } from "../../context/transcript-read-model.mjs";
import { appendRunLog } from "../../../core/runtime/run-logger.mjs";
import { paths } from "../../../core/config/project-paths.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../../../core/config/real-session.mjs";
import { readJsonIfExists, readTextIfExists, writeJsonFile, writeTextFile } from "../../../core/storage/text-file.mjs";
import { beijingIsoLike } from "../../../core/time/beijing-time.mjs";

const PROMPT_PATH = path.join(paths.prompts, "memory", "long", "relationships.md");
const MAX_EVENT_TEXT_CHARS = 700;
const MAX_MAJOR_EVENTS = 80;
const GENERIC_PERSON_NAMES = new Set([
  "他",
  "她",
  "ta",
  "TA",
  "他们",
  "她们",
  "对方",
  "别人",
  "某人",
  "有人",
  "朋友",
  "同事",
  "客户",
  "老板",
  "领导",
  "网友",
  "博主",
  "明星",
  "作者",
  "老师",
  "医生",
  "店员",
  "家人",
  "亲戚",
  "艺术学院姐妹",
  "日料店女老板",
]);
const RESERVED_SELF_ENTITY_KEYS = new Set([
  "user",
  "用户",
  "用户本人",
  "助手",
  "助手本人",
  "优",
  "优本人",
  "agentyou",
  "agentyou本人",
]);

export function buildRelationshipExtractionInput({
  dateKey,
  events = [],
  existingTable = null,
} = {}) {
  const sourceEvents = (Array.isArray(events) ? events : [])
    .filter((event) => event?.role === "user" || event?.role === "assistant")
    .map((event) => ({
      id: String(event?.id || "").trim(),
      at: String(event?.at || "").trim(),
      role: event?.role === "assistant" ? "优" : "用户",
      source: String(event?.source || "").trim(),
      text: compact(event?.text, MAX_EVENT_TEXT_CHARS),
    }))
    .filter((event) => event.text);
  return [
    `目标日期：${dateKey || ""}`,
    "",
    "【现有人物关系表摘要】",
    renderExistingPeopleForPrompt(existingTable),
    "",
    "【当天聊天事件】",
    sourceEvents.length ? JSON.stringify(sourceEvents, null, 2) : "[]",
  ].join("\n");
}

export function normalizeRelationshipUpdates(payload) {
  const parsed = typeof payload === "string" ? parseJsonPayload(payload) : payload;
  const warnings = [];
  const rawUpdates = Array.isArray(parsed?.updates) ? parsed.updates : [];
  const updates = [];
  const rejectedUpdates = [];
  for (const raw of rawUpdates) {
    const identity = compact(raw?.identity, 160);
    const name = normalizePersonName(raw?.name || raw?.displayName, identity);
    const rejectReason = relationshipUpdateRejectReason({ name, identity });
    if (rejectReason) {
      rejectedUpdates.push({ name, identity, reason: rejectReason });
      continue;
    }
    const eventSummary = compact(raw?.eventSummary || raw?.summary || raw?.majorEvent, 260);
    const relation = compact(raw?.relation || raw?.relationship || joinRelationshipParts(raw?.relationToUser, raw?.relationToYou), 220);
    if (!relation && !eventSummary) {
      rejectedUpdates.push({ name, reason: "missing relationship details" });
      continue;
    }
    updates.push({
      name,
      identity,
      relation,
      eventSummary,
    });
  }
  if (!Array.isArray(parsed?.updates)) warnings.push("model output missing updates array");
  return {
    updates,
    rejectedUpdates,
    warnings,
  };
}

export function mergeRelationshipTable(existingTable = null, updates = [], { updatedAt = beijingIsoLike(), dateKey = "" } = {}) {
  const people = normalizeExistingPeople(existingTable);

  let createdCount = 0;
  let updatedCount = 0;
  for (const update of Array.isArray(updates) ? updates : []) {
    const identity = compact(update?.identity, 160);
    const name = normalizePersonName(update?.name, identity);
    if (relationshipUpdateRejectReason({ name, identity })) continue;
    let person = findPersonForUpdate(people, { name, identity });
    if (!person) {
      person = emptyPerson(name, identity);
      people.push(person);
      createdCount += 1;
    } else {
      updatedCount += 1;
    }
    applyRelationshipUpdate(person, { ...update, name, identity }, { dateKey });
  }

  people.sort((left, right) => String(right.lastMentionedAt || "").localeCompare(String(left.lastMentionedAt || ""))
    || personLabel(left).localeCompare(personLabel(right)));
  return {
    version: 1,
    updatedAt,
    people,
    stats: {
      peopleCount: people.length,
      createdCount,
      updatedCount,
    },
  };
}

export function renderRelationshipTableMarkdown(table = {}) {
  const people = normalizeExistingPeople(table);
  const lines = [
    "# people relationships",
    "",
    `updatedAt: ${String(table?.updatedAt || "").trim() || "unknown"}`,
    "",
  ];
  if (!people.length) {
    lines.push("暂无明确人物关系。", "");
    return lines.join("\n");
  }
  lines.push("| 姓名 | 身份 | 关系 | 最近提及 | 最近事情 |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const person of people) {
    lines.push([
      person.name || "名字未知",
      person.identity,
      person.relation || "未明确",
      person.lastMentionedAt || "未明确",
      renderMajorEventsCell(person.majorEvents),
    ].map(markdownCell).join(" | "));
  }
  lines.push("");
  return lines.join("\n");
}

export async function runDailyRelationshipStage({
  provider = null,
  dateKey,
  events = null,
  existingTable = null,
  sessionId = REAL_WEIXIN_SESSION_ID,
  dryRun = false,
  now = new Date(),
  peoplePath = paths.relationshipPeople,
  markdownPath = paths.relationshipPeopleMarkdown,
  dailyDir = paths.relationshipDailyDir,
} = {}) {
  const effectiveSessionId = resolveSessionId(sessionId);
  const sourceEvents = events || await readRelationshipEventsForDate({ sessionId: effectiveSessionId, dateKey });
  const previousTable = existingTable || await readJsonIfExists(peoplePath, { version: 1, people: [] });
  const resultBase = {
    dateKey,
    eventCount: sourceEvents.length,
    sessionId: effectiveSessionId,
    provider: "",
    durationMs: 0,
    runDir: "",
    updateCount: 0,
    ignoredCount: 0,
    peopleCount: normalizeExistingPeople(previousTable).length,
    warnings: [],
  };
  if (!sourceEvents.length) return { ...resultBase, skipped: true, reason: "no-chat-events" };
  if (!provider?.generateText) {
    return { ...resultBase, failed: true, warnings: ["daily relationship stage requires a provider"] };
  }

  const instructions = await readTextIfExists(PROMPT_PATH, "");
  const inputText = buildRelationshipExtractionInput({ dateKey, events: sourceEvents, existingTable: previousTable });
  let generated;
  try {
    generated = await provider.generateText({
      purpose: "daily-relationship-keeper",
      instructions,
      input: [userTextMessage(inputText)],
    });
  } catch (error) {
    return { ...resultBase, failed: true, warnings: [`daily relationship provider failed: ${errorMessage(error)}`] };
  }
  if (!generated?.ok) {
    return {
      ...resultBase,
      failed: true,
      provider: generated?.provider || "",
      durationMs: generated?.durationMs || 0,
      runDir: generated?.runDir || "",
      warnings: [`daily relationship provider failed: ${generated?.error || "unknown error"}`],
    };
  }

  const normalized = normalizeRelationshipUpdates(generated.text);
  const updatedAt = beijingIsoLike(now);
  const merged = mergeRelationshipTable(previousTable, normalized.updates, { updatedAt, dateKey });
  const artifact = {
    version: 1,
    dateKey,
    generatedAt: updatedAt,
    eventCount: sourceEvents.length,
    updateCount: normalized.updates.length,
    rejectedUpdates: normalized.rejectedUpdates,
    warnings: normalized.warnings,
    updates: normalized.updates,
    rawOutput: generated.text || "",
    provider: generated.provider || provider.name || "",
    model: generated.model || "",
    usage: generated.usage || null,
    durationMs: generated.durationMs || 0,
    runDir: generated.runDir || "",
  };

  if (!dryRun) {
    await writeJsonFile(peoplePath, merged);
    await writeTextFile(markdownPath, renderRelationshipTableMarkdown(merged));
    await fs.mkdir(dailyDir, { recursive: true });
    await writeJsonFile(path.join(dailyDir, `relationships-${dateKey}.json`), artifact);
    await appendRunLog("daily_relationships_finished", {
      dateKey,
      eventCount: sourceEvents.length,
      updateCount: normalized.updates.length,
      rejectedCount: normalized.rejectedUpdates.length,
      peoplePath,
      markdownPath,
      provider: artifact.provider,
      model: artifact.model,
      usage: artifact.usage,
      durationMs: artifact.durationMs,
    });
  }

  return {
    ...resultBase,
    provider: artifact.provider,
    durationMs: artifact.durationMs,
    runDir: artifact.runDir,
    updateCount: normalized.updates.length,
    ignoredCount: normalized.rejectedUpdates.length,
    rejectedCount: normalized.rejectedUpdates.length,
    peopleCount: merged.people.length,
    warnings: normalized.warnings,
    table: merged,
    artifact,
  };
}

function normalizeExistingPeople(table) {
  return (Array.isArray(table?.people) ? table.people : [])
    .map((person) => {
      const identity = compact(person?.identity, 160);
      const name = normalizePersonName(person?.name || person?.displayName, identity);
      if (relationshipUpdateRejectReason({ name, identity })) return null;
      return {
        id: String(person?.id || stablePersonId(name, identity)).trim(),
        name,
        identity,
        relation: compact(person?.relation || person?.relationship || joinRelationshipParts(person?.relationToUser, person?.relationToYou), 220),
        majorEvents: normalizeMajorEvents(person?.majorEvents),
        lastMentionedAt: normalizeDateTime(person?.lastMentionedAt),
      };
    })
    .filter(Boolean);
}

function normalizeMajorEvents(events) {
  return (Array.isArray(events) ? events : [])
    .map((event) => {
      const summary = compact(event?.summary || event?.eventSummary || event, 260);
      if (!summary) return null;
      return {
        summary,
        happenedAt: normalizeDateTime(event?.happenedAt || event?.at),
      };
    })
    .filter(Boolean)
    .slice(-MAX_MAJOR_EVENTS);
}

function applyRelationshipUpdate(person, update, { dateKey = "" } = {}) {
  person.name ||= update.name;
  if (update.relation) person.relation = update.relation;
  const happenedAt = normalizeDateTime(update.happenedAt) || normalizeDateTime(dateKey) || person.lastMentionedAt;
  if (happenedAt && String(happenedAt).localeCompare(String(person.lastMentionedAt || "")) > 0) {
    person.lastMentionedAt = happenedAt;
  }
  const summary = compact(update.eventSummary, 260);
  if (summary && !person.majorEvents.some((event) => normalizeEventKey(event) === normalizeEventKey({ summary, happenedAt }))) {
    person.majorEvents.push({
      summary,
      happenedAt,
    });
    person.majorEvents = person.majorEvents.slice(-MAX_MAJOR_EVENTS);
  }
}

function emptyPerson(name, identity) {
  return {
    id: stablePersonId(name, identity),
    name,
    identity,
    relation: "",
    majorEvents: [],
    lastMentionedAt: "",
  };
}

function findPersonForUpdate(people, { name, identity }) {
  const identityKey = normalizePersonKey(identity);
  if (name) {
    const unnamedMatch = people.find((person) => !person.name && normalizePersonKey(person.identity) === identityKey);
    if (unnamedMatch) return unnamedMatch;
    const nameKey = normalizePersonKey(name);
    return people.find((person) => normalizePersonKey(person.name) === nameKey
      && normalizePersonKey(person.identity) === identityKey);
  }
  return people.find((person) => !person.name && normalizePersonKey(person.identity) === identityKey);
}

function stablePersonId(name, identity) {
  const key = `${normalizePersonKey(name)}\n${normalizePersonKey(identity)}`;
  const digest = createHash("sha1").update(key).digest("hex").slice(0, 12);
  return `person_${digest}`;
}

function relationshipUpdateRejectReason({ name, identity }) {
  if (!identity) return "missing identity";
  if (isReservedSelfEntity(name) || isReservedSelfEntity(identity)) return "reserved self entity";
  return "";
}

function isReservedSelfEntity(value) {
  return RESERVED_SELF_ENTITY_KEYS.has(normalizePersonKey(value));
}

function normalizePersonName(value, identity = "") {
  const name = compact(value, 80);
  if (GENERIC_PERSON_NAMES.has(name)) return "";
  if (normalizePersonKey(name) === normalizePersonKey(identity)) return "";
  return name;
}

function joinRelationshipParts(left, right) {
  const parts = uniqueStrings([left, right], 220);
  return parts.join("；");
}

function renderExistingPeopleForPrompt(table) {
  const people = normalizeExistingPeople(table).slice(0, 80);
  if (!people.length) return "无";
  return people.map((person) => [
    `- 姓名：${person.name || "未知"}`,
    `身份：${person.identity}`,
    person.relation ? `关系：${person.relation}` : "",
    person.lastMentionedAt ? `最近提及：${person.lastMentionedAt}` : "",
  ].filter(Boolean).join("；")).join("\n");
}

function personLabel(person) {
  return person?.name || person?.identity || "";
}

function renderMajorEventsCell(events = []) {
  const items = normalizeMajorEvents(events).slice(-1);
  if (!items.length) return "未明确";
  return items.map((event) => event.happenedAt ? `${event.happenedAt}: ${event.summary}` : event.summary).join("; ");
}

function markdownCell(value) {
  return String(value || "未明确").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function normalizePersonKey(value) {
  return String(value || "").replace(/\s+/g, "").trim().toLowerCase();
}

function normalizeEventKey(event) {
  return `${normalizeDateTime(event?.happenedAt)}\n${compact(event?.summary, 260)}`;
}

function normalizeDateTime(value) {
  return String(value || "").trim();
}

function uniqueStrings(value, maxChars = 120) {
  const source = Array.isArray(value) ? value : value ? [value] : [];
  const seen = new Set();
  const result = [];
  for (const item of source) {
    const text = compact(item, maxChars);
    const key = normalizePersonKey(text);
    if (!text || seen.has(key)) continue;
    seen.add(key);
    result.push(text);
  }
  return result;
}

function compact(value, maxChars = 200) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maxChars ? text.slice(0, maxChars).trim() : text;
}

function errorMessage(error) {
  return error?.message || String(error);
}
