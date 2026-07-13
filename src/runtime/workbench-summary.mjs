import { stat } from "node:fs/promises";
import path from "node:path";

import { readProviderState, resolveProviderName } from "../providers/provider-state.mjs";
import { providerSelectionDisplayName } from "../providers/provider-switch.mjs";
import { prioritizeCareHooks, readCareHookStore } from "../persona/memory/short/care-hooks.mjs";
import { ContextManager } from "../persona/context/context-manager.mjs";
import {
  mediaRefsFromEvent,
  readSemanticEvents,
  renderSemanticEvent,
} from "../persona/context/semantic-transcript-store.mjs";
import {
  readChatBaseStyleReviewText,
  readChatStyleReview,
  readChatStyleReviewText,
} from "../persona/memory/short/style-review.mjs";
import { readPromiseStore } from "../persona/memory/short/promise-store.mjs";
import { readToolTaskStore } from "../tools/tool-tasks.mjs";
import { loadConfig } from "../core/config/load-config.mjs";
import { paths } from "../core/config/project-paths.mjs";
import { readJsonIfExists, readTextIfExists } from "../core/storage/text-file.mjs";
import { readRecentRunLogLines } from "../core/runtime/run-log-file.mjs";
import {
  beijingDateKey,
  beijingDateKeyOffset,
  beijingIsoLike,
  beijingSemanticDateKey,
  SEMANTIC_DAY_ROLLOVER_HOUR,
} from "../core/time/beijing-time.mjs";
import { dailyLogPath, dailyPlanPath, normalizeDailyLogMarkdown } from "../persona/memory/daily/daily-plan-store.mjs";

export const WORKBENCH_SEMANTIC_EVENT_LIMIT = 500;

export async function buildWorkbenchSummary({
  config = loadConfig(),
  now = new Date(),
  schedulerState: providedSchedulerState,
  semanticEventReader = readSemanticEvents,
} = {}) {
  const { today, yesterday, calendarDateKey } = workbenchDailyDateKeys(now);
  const sessionId = config.activeChat.sessionId;
  const channel = config.activeChat.channel;
  const schedulerStateSource = providedSchedulerState === undefined
    ? readJsonIfExists(paths.schedulerState, null)
    : Promise.resolve(providedSchedulerState);
  const semanticEventsSource = Promise.resolve().then(async () => {
    const events = await semanticEventReader({
      sessionId,
      channel,
      limit: WORKBENCH_SEMANTIC_EVENT_LIMIT,
    });
    return (Array.isArray(events) ? events : []).slice(-WORKBENCH_SEMANTIC_EVENT_LIMIT);
  });

  const [
    providerState,
    schedulerState,
    artifacts,
    userCurrentStateArtifact,
    runtimeEvents,
    styleReview,
    context,
    promises,
    toolTasks,
    careHooks,
    relationships,
  ] = await Promise.all([
    readProviderState(),
    schedulerStateSource,
    readDailyArtifacts({ today, yesterday }),
    readTextArtifact({
      key: "userCurrentState",
      label: "current-state",
      filePath: config.userCurrentState?.outputPath || paths.userCurrentState,
      timing: "current",
    }),
    readRecentRuntimeEvents(),
    readStyleReviewSummary(),
    readContextSummary({ config, sessionId, channel, semanticEventsSource }),
    readPromiseStore(),
    readToolTaskStore(),
    readCareHookSummary(config, semanticEventsSource),
    readRelationshipSummary(),
  ]);

  const providerName = await resolveProviderName({ configuredProvider: config.llm.provider }).catch(() => providerState.provider);
  const mainSelection = { provider: providerState.provider, model: providerState.model };
  const chatSelection = providerState.chat || mainSelection;
  const styleReviewWithJob = {
    ...styleReview,
    job: summarizeStyleReviewJob(schedulerState?.jobs?.["chat.styleReview.refresh"]),
  };
  return {
    ok: true,
    project: "AgentYou",
    now: beijingIsoLike(now),
    publicEntry: "",
    provider: {
      configured: config.llm.provider,
      runtime: providerState.provider,
      model: providerState.model,
      main: {
        ...mainSelection,
        displayName: providerSelectionDisplayName(mainSelection),
      },
      chat: {
        ...chatSelection,
        displayName: providerSelectionDisplayName(chatSelection),
      },
      effective: providerName,
      passive: chatSelection.provider,
      updatedAt: providerState.updatedAt || null,
    },
    daemon: {
      localApi: {
        enabled: config.server.enabled,
        host: config.server.host,
        port: config.server.port,
        tokenConfigured: Boolean(config.server.token),
      },
      scheduler: summarizeScheduler(schedulerState),
    },
    daily: {
      dateKey: today,
      calendarDateKey,
      boundaryHour: SEMANTIC_DAY_ROLLOVER_HOUR,
      artifacts,
      pipelineJob: summarizeDailyPipelineJob(
        schedulerState?.jobs?.["daily.pipeline.morning"],
        runtimeEvents.latestPipeline,
      ),
      recentPipelineEvents: runtimeEvents.pipeline,
      recentErrors: runtimeEvents.errors,
      recentWarnings: runtimeEvents.warnings,
    },
    userCurrentState: {
      artifact: userCurrentStateArtifact,
      job: summarizeSimpleJob(schedulerState?.jobs?.["user.currentState.refresh"]),
    },
    styleReview: styleReviewWithJob,
    context,
    activeChat: {
      enabled: config.activeChat.enabled,
      intervalMs: config.activeChat.intervalMs,
      sendProbability: config.activeChat.sendProbability,
      recentChatQuietMs: config.activeChat.recentChatQuietMs,
      sessionId,
      channel,
      lastActiveJob: schedulerState?.jobs?.["heartbeat.tick"] || null,
    },
    jobs: summarizeJobs(schedulerState),
    promises: summarizePromiseStore(promises, { sessionId, channel }),
    toolTasks: summarizeToolTasks(toolTasks, { sessionId, channel }),
    careHooks,
    relationships,
  };
}

function workbenchDailyDateKeys(now) {
  const calendarDateKey = beijingDateKey(now);
  const today = beijingSemanticDateKey(now);
  return {
    today,
    yesterday: beijingDateKeyOffset(today, -1),
    calendarDateKey,
  };
}

async function readTextArtifact({ key, label, filePath, dateKey = "current", timing = "current" }) {
  const text = await readTextIfExists(filePath, "");
  const fileStat = await safeStat(filePath);
  const trimmed = text.trim();
  return {
    key,
    label,
    dateKey,
    timing,
    path: filePath,
    exists: Boolean(fileStat),
    bytes: fileStat?.size || 0,
    modifiedAt: beijingIsoFrom(fileStat?.mtime),
    chars: trimmed.length,
    lineCount: trimmed ? trimmed.split(/\r?\n/).filter((line) => line.trim()).length : 0,
    ok: Boolean(fileStat && trimmed.length > 0),
    preview: compact(trimmed, 240),
    text: preserveText(trimmed, 12000),
  };
}

async function readDailyArtifacts({ today, yesterday }) {
  const entries = [
    { key: "lifePlan", label: "lifeplan", dateKey: today, filePath: dailyPlanPath("life", today) },
    { key: "userPlan", label: "userplan", dateKey: today, filePath: dailyPlanPath("user", today) },
    { key: "dailyLog", label: "log", dateKey: yesterday, filePath: dailyLogPath(yesterday), timing: "previous-day" },
  ];
  return Promise.all(entries.map(async (entry) => {
    const text = await readTextIfExists(entry.filePath, "");
    const fileStat = await safeStat(entry.filePath);
    const trimmed = text.trim();
    const displayText = entry.key === "dailyLog"
      ? normalizeDailyLogMarkdown({ dateKey: entry.dateKey, text }).trim()
      : trimmed;
    return {
      key: entry.key,
      label: entry.label,
      dateKey: entry.dateKey,
      timing: entry.timing || "today",
      path: entry.filePath,
      exists: Boolean(fileStat),
      bytes: fileStat?.size || 0,
      modifiedAt: beijingIsoFrom(fileStat?.mtime),
      chars: displayText.length,
      lineCount: displayText ? displayText.split(/\r?\n/).filter((line) => line.trim()).length : 0,
      ok: Boolean(fileStat && trimmed.length > 0),
      preview: compact(displayText.replace(/^#.*$/m, "").trim(), 240),
      text: preserveText(displayText, 12000),
    };
  }));
}

async function readRecentRuntimeEvents() {
  const lines = await readRecentRunLogLines(path.join(paths.logs, "events.jsonl"));
  const warnings = [];
  const errors = [];
  const pipeline = [];
  let latestPipeline = null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const event = parseJsonLine(lines[index]);
    if (!event) continue;
    const name = String(event?.event || "");
    const inCurrentWindow = !latestPipeline;
    if (/daily|pipeline|plan/i.test(name) && pipeline.length < 8) {
      pipeline.push(compactEvent(event));
    }
    if (!latestPipeline && name === "daily_pipeline_finished") latestPipeline = event;
    if (inCurrentWindow && warnings.length < 8 && eventWarnings(event).length) warnings.push(compactEvent(event));
    if (inCurrentWindow && errors.length < 8 && (/fail|error/i.test(name) || event?.error || event?.lastError)) errors.push(compactEvent(event));
    if (latestPipeline && pipeline.length >= 8) break;
  }
  return {
    pipeline,
    latestPipeline,
    warnings,
    errors,
  };
}

async function readStyleReviewSummary() {
  const [raw, text, baseText] = await Promise.all([
    readChatStyleReview().catch(() => null),
    readChatStyleReviewText().catch(() => ""),
    readChatBaseStyleReviewText().catch(() => ""),
  ]);
  const baseExists = Boolean(baseText && baseText !== "无");
  return {
    exists: Boolean(raw || text),
    updatedAt: raw?.updatedAt || raw?.at || null,
    latestAssistantAt: raw?.latestAssistantAt || null,
    eventCount: Number(raw?.eventCount || 0),
    assistantEventCount: Number(raw?.assistantEventCount || 0),
    provider: raw?.provider || "",
    chars: text.length,
    text: compact(text, 1600),
    base: {
      exists: baseExists,
      source: "static",
      chars: baseExists ? baseText.length : 0,
      text: baseExists ? compact(baseText, 1600) : "",
    },
  };
}

async function readContextSummary({ config, sessionId, channel, semanticEventsSource }) {
  const manager = new ContextManager({
    sessionId,
    channel,
    statePath: config.llm.context.statePath,
    options: {
      recentMaxChars: config.llm.context.recentMaxChars,
      recentKeepChars: config.llm.context.recentKeepChars,
      rollingSummaryMaxChars: config.llm.context.rollingSummaryMaxChars,
    },
  });
  const [basePrompt, state, events] = await Promise.all([
    manager.loadBasePrompt(),
    manager.loadState(),
    semanticEventsSource,
  ]);
  const recentEvents = events.filter((event) => isEventAfterContextAnchor(event, state));
  const recentText = recentEvents
    .map(renderWorkbenchContextEvent)
    .filter(Boolean)
    .join("\n");
  const baseChars = textChars(basePrompt);
  const recentChars = textChars(recentText);
  const rollingSummaryChars = textChars(state.rollingSummary);
  const totalChars = baseChars + rollingSummaryChars + recentChars;
  const imageCount = events.reduce((count, event) => count + mediaRefsFromEvent(event).filter((item) => item.kind === "image").length, 0);
  const currentContextMessageCount = recentEvents
    .filter((event) => ["user", "assistant"].includes(String(event?.role || "")))
    .filter((event) => String(event?.text || "").trim() || mediaRefsFromEvent(event).length > 0)
    .length;
  return {
    totalChars,
    estimatedTokens: estimateTokens(totalChars),
    baseTokens: estimateTokens(baseChars),
    recentTokens: estimateTokens(recentChars),
    recentChars,
    baseChars,
    rollingSummaryChars,
    rollingSummaryText: preserveTextHeadTail(state.rollingSummary || "", Math.max(12000, Number(config.llm.context.rollingSummaryMaxChars) || 0)),
    rollingSummaryUpdatedAt: state.rollingSummaryUpdatedAt || null,
    eventCount: events.length,
    eventCountIsLowerBound: events.length >= WORKBENCH_SEMANTIC_EVENT_LIMIT,
    eventLimit: WORKBENCH_SEMANTIC_EVENT_LIMIT,
    currentContextMessageCount,
    imageCount,
    recentStartAt: state.recentStartAt || null,
    recentStartSeq: state.recentStartSeq || null,
    segmentId: state.segmentId || null,
  };
}

async function readCareHookSummary(config, semanticEventsSource) {
  const [store, events] = await Promise.all([
    readCareHookStore(),
    semanticEventsSource,
  ]);
  const sourceEventMap = sourceEventsById(events);
  const configuredLimit = Number(config.careHooks?.maxItems);
  const activeLimit = Number.isFinite(configuredLimit) ? Math.max(0, Math.floor(configuredLimit)) : 3;
  const active = prioritizeCareHooks((Array.isArray(store.items) ? store.items : [])
    .filter((item) => item.status === "active")
    .map((item) => ({
      ...item,
      sourceAt: latestSourceAt(item.sourceEventIds, sourceEventMap),
    })))
    .slice(0, activeLimit);
  return {
    activeCount: store.items.filter((item) => item.status === "active").length,
    candidates: active.map((item) => ({
      id: item.id,
      text: item.text,
      status: item.status,
      sourceEventIds: item.sourceEventIds || [],
      sourceCount: Array.isArray(item.sourceEventIds) ? item.sourceEventIds.length : 0,
      sources: careHookSources(item.sourceEventIds, sourceEventMap),
    })),
  };
}

async function readRelationshipSummary() {
  const [table, fileStat] = await Promise.all([
    readJsonIfExists(paths.relationshipPeople, { version: 1, people: [] }),
    safeStat(paths.relationshipPeople),
  ]);
  return summarizeRelationshipTable(table, {
    filePath: paths.relationshipPeople,
    modifiedAt: beijingIsoFrom(fileStat?.mtime),
  });
}

export function summarizeRelationshipTable(table, { filePath = "", modifiedAt = null } = {}) {
  const people = (Array.isArray(table?.people) ? table.people : [])
    .map((person) => {
      const name = compact(person?.name || person?.displayName, 80);
      const identity = compact(person?.identity, 160);
      if (!identity) return null;
      const events = Array.isArray(person?.majorEvents) ? person.majorEvents : [];
      const recent = events[events.length - 1] || null;
      return {
        id: String(person?.id || "").trim(),
        name,
        identity,
        relation: compact(person?.relation, 220),
        lastMentionedAt: String(person?.lastMentionedAt || "").trim(),
        eventCount: events.length,
        recentEvent: recent ? {
          happenedAt: String(recent?.happenedAt || recent?.at || "").trim(),
          summary: compact(recent?.summary || recent?.eventSummary || recent, 360),
        } : null,
      };
    })
    .filter(Boolean);
  return {
    exists: people.length > 0,
    path: filePath,
    updatedAt: String(table?.updatedAt || modifiedAt || "").trim() || null,
    modifiedAt,
    peopleCount: people.length,
    people,
  };
}

function sourceEventsById(events) {
  const byId = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    const id = String(event?.id || "").trim();
    if (id) byId.set(id, event);
  }
  return byId;
}

function latestSourceAt(sourceEventIds, sourceEventsById) {
  let latest = "";
  for (const id of Array.isArray(sourceEventIds) ? sourceEventIds : []) {
    const at = String(sourceEventsById.get(String(id || "").trim())?.at || "").trim();
    if (eventTimeMs(at) >= eventTimeMs(latest)) latest = at;
  }
  return latest;
}

function careHookSources(sourceEventIds, sourceEventsById) {
  return (Array.isArray(sourceEventIds) ? sourceEventIds : [])
    .map((id) => {
      const event = sourceEventsById.get(String(id || "").trim());
      return {
        id,
        found: Boolean(event),
        at: event?.at || "",
        role: event?.role || "",
        source: event?.source || "",
        text: compact(event?.text || "", 360),
      };
    });
}

function summarizeScheduler(state) {
  if (!state) return { exists: false };
  return {
    exists: true,
    enabled: state.enabled !== false,
    startedAt: beijingIsoFrom(state.startedAt),
    stoppedAt: beijingIsoFrom(state.stoppedAt),
    lastTickAt: beijingIsoFrom(state.lastTickAt),
    tickCount: Number(state.tickCount || 0),
    jobCount: Number(state.jobCount || 0),
    lastError: state.lastError || null,
  };
}

function summarizeDailyPipelineJob(job, latestEvent = null) {
  const jobSummary = summarizeScheduledDailyPipelineJob(job);
  const eventSummary = summarizeDailyPipelineEvent(latestEvent);
  if (!eventSummary) return jobSummary;
  if (!jobSummary) return eventSummary;
  return eventTimeMs(eventSummary.lastFinishedAt) >= eventTimeMs(jobSummary.lastFinishedAt) ? eventSummary : jobSummary;
}

function summarizeScheduledDailyPipelineJob(job) {
  if (!job) return null;
  const stages = job.lastResult?.stages || {};
  const stageError = stageErrors(stages)[0]?.error || "";
  return {
    id: job.id,
    name: job.name,
    source: "scheduler-state",
    lastStatus: job.lastStatus || null,
    lastStartedAt: beijingIsoFrom(job.lastStartedAt),
    lastFinishedAt: beijingIsoFrom(job.lastFinishedAt),
    lastError: compact(job.lastError || stageError, 500) || null,
    warnings: stageWarnings(stages).slice(0, 8),
    today: job.lastResult?.today || null,
    yesterday: job.lastResult?.yesterday || null,
    reason: job.lastResult?.reason || null,
  };
}

function summarizeDailyPipelineEvent(event) {
  if (!event) return null;
  const stageError = stageErrors(event.stages || {})[0]?.error || "";
  return {
    id: event.jobId || event.reason || "daily_pipeline_finished",
    name: "优和用户的每日计划与小记",
    source: "runtime-event",
    lastStatus: event.ok === false ? "failed" : "ok",
    lastStartedAt: event.startedAt || null,
    lastFinishedAt: beijingIsoFrom(event.at),
    lastError: compact(event.error || stageError, 500) || null,
    warnings: stageWarnings(event.stages || {}).slice(0, 8),
    today: event.today || null,
    yesterday: event.yesterday || null,
    reason: event.reason || null,
  };
}

function summarizeStyleReviewJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    lastStatus: job.lastStatus || null,
    lastStartedAt: beijingIsoFrom(job.lastStartedAt),
    lastFinishedAt: beijingIsoFrom(job.lastFinishedAt),
    lastError: job.lastError ? compact(job.lastError, 500) : null,
    skipped: Boolean(job.lastResult?.skipped),
    reason: job.lastResult?.reason || null,
  };
}

function summarizeSimpleJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    name: job.name,
    enabled: job.enabled !== false,
    lastStatus: job.lastStatus || null,
    lastStartedAt: beijingIsoFrom(job.lastStartedAt),
    lastFinishedAt: beijingIsoFrom(job.lastFinishedAt),
    nextRunAt: beijingIsoFrom(job.nextRunAt),
    lastError: job.lastError ? compact(job.lastError, 500) : null,
  };
}

function summarizeJobs(state) {
  const jobs = Object.values(state?.jobs || {});
  return jobs
    .map((job) => ({
      id: job.id,
      name: job.name,
      category: categorizeJob(job.id),
      enabled: job.enabled !== false,
      schedule: job.schedule || null,
      lastStartedAt: beijingIsoFrom(job.lastStartedAt),
      lastFinishedAt: beijingIsoFrom(job.lastFinishedAt),
      nextRunAt: beijingIsoFrom(job.nextRunAt),
      lastStatus: job.lastStatus || null,
      lastError: job.lastError ? compact(job.lastError, 500) : null,
      lastResult: job.lastResult || null,
    }))
    .sort((left, right) => String(left.id).localeCompare(String(right.id)));
}

function categorizeJob(id) {
  const value = String(id || "");
  if (["outbox.weixin.retry", "tool.tasks"].includes(value)) return "background";
  if (["daily.pipeline.morning", "chat.styleReview.refresh", "chat.careHooks.refresh"].includes(value)) return "foundation";
  if (value === "heartbeat.tick") return "behavior";
  return "behavior";
}

function summarizePromiseStore(store, { sessionId, channel }) {
  const items = (store.promises || [])
    .filter((item) => item.sessionId === sessionId && item.channel === channel)
    .filter((item) => ["open", "claimed"].includes(String(item.status || "")))
    .slice(-20)
    .reverse();
  return {
    activeCount: items.length,
    items: items.map((item) => ({
      id: item.id,
      status: item.status,
      triggerType: item.triggerType === "location" ? "location" : "time",
      dueAt: item.dueAt || null,
      locationTrigger: item.locationTrigger || null,
      createdAt: item.createdAt || null,
      condition: item.condition || "",
      messageHint: item.messageHint || "",
      lastError: item.lastError || null,
    })),
  };
}

function beijingIsoFrom(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return beijingIsoLike(date);
}

function summarizeToolTasks(store, { sessionId, channel }) {
  const items = (store.tasks || [])
    .filter((item) => item.sessionId === sessionId && item.channel === channel)
    .filter((item) => ["pending", "running"].includes(String(item.status || "")))
    .slice(-20)
    .reverse();
  return {
    activeCount: items.length,
    items: items.map((item) => ({
      id: item.id,
      status: item.status,
      capabilityId: item.capabilityId,
      reason: item.reason || "",
      source: item.source || "",
      createdAt: item.createdAt || null,
      startedAt: item.startedAt || null,
      error: item.error || null,
    })),
  };
}

async function safeStat(filePath) {
  try {
    return await stat(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function parseJsonLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function compactEvent(event) {
  return {
    at: event?.at || null,
    event: event?.event || "",
    jobId: event?.jobId || null,
    name: event?.name || null,
    capabilityId: event?.capabilityId || null,
    error: event?.error ? compact(event.error, 500) : null,
    warning: event?.warning ? compact(event.warning, 500) : null,
    warnings: eventWarnings(event).slice(0, 8),
    reason: event?.reason || null,
    result: event?.result || event?.lastResult || null,
  };
}

function eventWarnings(event) {
  const warnings = [];
  if (event?.warning) warnings.push({ stage: "", warning: compact(event.warning, 500) });
  warnings.push(...stageWarnings(event?.stages || {}));
  const result = event?.result || event?.lastResult || null;
  warnings.push(...stageWarnings(result?.stages || {}));
  return warnings;
}

function stageWarnings(stages) {
  return Object.entries(stages || {})
    .flatMap(([stage, result]) => (Array.isArray(result?.warnings)
      ? result.warnings.filter(Boolean).map((warning) => ({ stage, warning: compact(warning, 500) }))
      : []));
}

function stageErrors(stages) {
  return Object.entries(stages || {})
    .flatMap(([stage, result]) => (result?.error
      ? [{ stage, error: compact(result.error, 500) }]
      : []));
}

function eventTimeMs(value) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.getTime() : 0;
}

function compact(value, maxChars) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maxChars ? `${text.slice(0, maxChars).trim()}...` : text;
}

function preserveText(value, maxChars) {
  const text = String(value || "").trim();
  return text.length > maxChars ? `${text.slice(0, maxChars).trim()}...` : text;
}

function preserveTextHeadTail(value, maxChars) {
  const text = String(value || "").trim();
  const max = Math.max(1, Number(maxChars) || 0);
  if (text.length <= max) return text;
  const marker = "\n\n...省略中间内容...\n\n";
  const available = Math.max(1, max - marker.length);
  const headChars = Math.ceil(available / 2);
  const tailChars = Math.floor(available / 2);
  return `${text.slice(0, headChars).trim()}${marker}${text.slice(-tailChars).trim()}`;
}

function estimateTokens(chars) {
  return Math.ceil(Number(chars || 0) / 2);
}

function textChars(text) {
  return [...String(text || "")].length;
}

function isEventAfterContextAnchor(event, state) {
  const anchorSeq = Number(state?.recentStartSeq);
  const eventSeq = Number(event?.eventSeq);
  if (Number.isFinite(anchorSeq) && anchorSeq > 0 && Number.isFinite(eventSeq)) return eventSeq >= anchorSeq;
  return !state?.recentStartAt || String(event?.at || "") >= String(state.recentStartAt);
}

function renderWorkbenchContextEvent(event) {
  if (event?.meta?.contextPolicy === "exclude" || event?.source === "control") return "";
  const text = String(event?.text || "").trim().toLowerCase();
  if (event?.role === "user" && (text === "/token" || text.startsWith("/m "))) return "";
  return renderSemanticEvent(event);
}
