import fs from "node:fs/promises";
import path from "node:path";

import { appendRunLog } from "../../../core/runtime/run-logger.mjs";
import { readTextIfExists } from "../../../core/storage/text-file.mjs";
import {
  beijingDateKeyOffset,
  beijingIsoLike,
  beijingMinuteStamp,
  beijingSemanticDateKey,
  isInBeijingSemanticDate,
} from "../../../core/time/beijing-time.mjs";
import { createProvider } from "../../../providers/provider.mjs";
import { createNsfwTextProvider } from "../../../providers/nsfw-text-provider.mjs";
import { userTextMessage } from "../../../providers/prompt-messages.mjs";
import { parseJsonPayload } from "../../../core/model-output/message-parser.mjs";
import {
  readAllSemanticEvents,
  renderSemanticContext,
} from "../../context/semantic-transcript-store.mjs";
import { paths } from "../../../core/config/project-paths.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../../../core/config/real-session.mjs";
import { loadPersona, renderPersonaInstructions } from "../../base/load-persona.mjs";
import { runBaseWriter } from "./base-writer.mjs";
import { runXhsCollector } from "./xhs-collector.mjs";
import { runXhsWriter } from "./xhs-writer.mjs";
import { buildUserPlanScriptCandidates } from "./user-plan-defaults.mjs";
import { normalizePlanMarkdown, parseDailyPlan, readDailyPlan, writeDailyLog, writeDailyPlan } from "./daily-plan-store.mjs";
import { stripPlanActivityMeta } from "./daily-plan-timeline.mjs";
import { buildDatePlanSearch } from "./plan-evidence-search.mjs";

const LIFE_PLAN_MAX_ITEMS = 24;
const USER_PLAN_MAX_ITEMS = 20;
const LIFE_PLAN_WINDOW_START_MINUTE = 8 * 60;
const LIFE_PLAN_WINDOW_END_MINUTE = 25 * 60;
const LIFE_PLAN_MAX_BLANK_MINUTES = 7 * 60;
const LIFE_PLAN_REQUIRED_FITNESS_MINUTES = 60;
const LIFE_PLAN_FITNESS_RE = /(臀腿|瑜伽|普拉提)/;
const LIFE_PLAN_FITNESS_ACTION_RE = /(练|训练|上课|课程|课|做|拉伸|热身|动作|垫上|健身|运动|一小时|1\s*小时|60\s*分钟|臀腿)/;
const LIFE_PLAN_FITNESS_FALSE_POSITIVE_RE = /(瑜伽裤|瑜伽垫|普拉提袜|运动服|健身服|穿搭|买|逛)/;

export async function runDailyPipeline({
  mode = "morning",
  provider = null,
  dailyLogProvider = null,
  config = {},
  now = new Date(),
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "",
  dryRun = false,
  reason = "scheduled",
  fetchFn = fetch,
} = {}) {
  sessionId = resolveSessionId(sessionId || config.activeChat?.sessionId);
  channel = String(channel || config.activeChat?.channel || "weixin").trim() || "weixin";
  const explicitProvider = Boolean(provider);
  provider ||= await createProvider(config);
  dailyLogProvider ||= explicitProvider ? provider : await createNsfwTextProvider(config);
  const today = beijingSemanticDateKey(now);
  const yesterday = beijingDateKeyOffset(today, -1);
  const result = {
    ok: true,
    type: "daily-pipeline",
    mode,
    dryRun,
    reason,
    today,
    yesterday,
    startedAt: beijingMinuteStamp(now),
    sessionId,
    channel,
    stages: {},
  };

  if (mode !== "morning") {
    result.skipped = true;
    result.skippedReason = "daily-pipeline-only-runs-morning";
    return result;
  }

  result.stages.dailyLog = await runDailyLogStage({ provider: dailyLogProvider, dateKey: yesterday, sessionId, dryRun });
  const base = await runBaseWriterSafe({
    provider,
    now,
    targetDate: today,
    targetDay: targetDayLabel(now),
    reason: `${reason}:base`,
    recentLimit: config.life?.base?.recentLimit,
    dryRun,
  });
  result.stages.base = {
    targetDate: base.targetDate,
    candidateCount: base.keeperCandidates.length,
    keeperCandidates: base.keeperCandidates,
    provider: base.provider,
    durationMs: base.durationMs,
    warnings: base.warnings || [],
  };
  result.stages.xhs = await runXhsCandidateStageSafe({
    provider,
    config,
    now,
    targetDate: today,
    targetDay: targetDayLabel(now),
    sessionId,
    channel,
    reason,
    dryRun,
    fetchFn,
  });
  result.stages.planSearch = await runPlanSearchStage({
    targetDate: today,
    now,
    sessionId,
  });
  result.stages.lifePlan = await runLifePlanStage({
    provider,
    targetDate: today,
    now,
    sessionId,
    baseCandidates: base.keeperCandidates,
    xhsCandidates: result.stages.xhs.keeperCandidates || [],
    planSearch: result.stages.planSearch.life,
    dryRun,
  });
  result.stages.userPlan = await runUserPlanStage({
    provider,
    targetDate: today,
    now,
    sessionId,
    planSearch: result.stages.planSearch.user,
    dryRun,
  });
  if (!dryRun) await clearCurrentXhsMaterialPool();
  if (!dryRun) await appendRunLog("daily_pipeline_finished", result);
  return result;
}

async function runDailyLogStage({ provider, dateKey, sessionId, dryRun }) {
  const events = (await readAllSemanticEvents({ sessionId }))
    .filter((event) => isInBeijingSemanticDate(event.at, dateKey));
  const transcript = renderSemanticContext(events);
  const [persona, instructions, lifePlan, userPlan] = await Promise.all([
    loadPersona(),
    readTextIfExists(path.join(paths.prompts, "memory", "daily", "log.md")),
    readDailyPlan({ kind: "life", dateKey }),
    readDailyPlan({ kind: "user", dateKey }),
  ]);
  const lifeFactSummary = renderLifeFactSummary(lifePlan);
  const generated = await provider.generateText({
    purpose: "daily-log",
    instructions: [
      "Generate AgentYou daily log. Output markdown.",
      instructions.trim(),
      renderPersonaInstructions(persona),
    ].filter(Boolean).join("\n\n"),
    input: [userTextMessage([
      `日期：${dateKey}`,
      "",
      "【当天聊天】",
      transcript || "无",
      "",
      "【用户计划猜测】",
      userPlan.trim() || "无",
      "",
      "【必须写入的优事实摘要】",
      lifeFactSummary || "无",
      "",
      "【优当天事实底稿】",
      stripPlanActivityMeta(lifePlan).trim() || "无",
    ].join("\n"))],
    maxTokens: 3000,
  });
  if (!generated.ok) throw new Error(generated.error || "daily log provider failed.");
  const text = insertLifeFactSummary(generated.text, lifeFactSummary);
  if (!dryRun) await writeDailyLog({ dateKey, text });
  return {
    dateKey,
    eventCount: events.length,
    sourceCounts: countBy(events, (event) => event.source || "unknown"),
    sessionId,
    provider: generated.provider,
    durationMs: generated.durationMs,
    runDir: generated.runDir,
  };
}

function renderLifeFactSummary(lifePlanText) {
  const items = parseDailyPlan(lifePlanText);
  if (!items.length) return "";
  const fragments = items
    .map((item) => compact(item.text, 180).replace(/[。；;]\s*$/, ""))
    .filter(Boolean);
  if (!fragments.length) return "";
  return `优当天事实底稿记录：${fragments.join("；")}。`;
}

function insertLifeFactSummary(text, lifeFactSummary) {
  const summary = String(lifeFactSummary || "").trim();
  if (!summary || String(text || "").includes(summary)) return text;
  const body = String(text || "").trim();
  const headingMatch = body.match(/(^|\n)(##\s*当日小记\s*)/);
  if (!headingMatch) return `${body}\n\n## 当日小记\n\n${summary}\n`;
  const insertAt = headingMatch.index + headingMatch[0].length;
  return `${body.slice(0, insertAt).replace(/\s*$/, "")}\n\n${summary}\n\n${body.slice(insertAt).replace(/^\s*/, "")}`;
}

async function runLifePlanStage({ provider, targetDate, now, sessionId, baseCandidates, xhsCandidates, planSearch, dryRun }) {
  const [persona, instructions] = await Promise.all([
    loadPersona(),
    readTextIfExists(path.join(paths.prompts, "memory", "daily", "lifeplan.md")),
  ]);
  const generated = await generateKeeperTextSafe({
    provider,
    purpose: "daily-lifeplan-keeper",
    instructions: [
      "Select AgentYou life plan items. Output strict JSON.",
      instructions.trim(),
      renderPersonaInstructions(persona),
    ].filter(Boolean).join("\n\n"),
    inputText: [
      `目标日期：${targetDate}`,
      `当前北京时间：${beijingMinuteStamp(now)}`,
      "",
      "【BASE候选】",
      JSON.stringify(baseCandidates, null, 2),
      "",
      "【XHS候选】",
      JSON.stringify(xhsCandidates, null, 2),
      "",
      "【计划搜索结果备选】",
      renderSearchSummary(planSearch),
    ].join("\n"),
  });
  const normalized = generated.ok
    ? normalizeKeeperOutput({
      title: `lifeplan ${targetDate}`,
      text: generated.text,
      maxLines: LIFE_PLAN_MAX_ITEMS,
    })
    : emptyKeeperOutput();
  if (!normalized.items.length) {
    normalized.items.push(...fallbackLifePlanItems({ baseCandidates, xhsCandidates }));
    if (normalized.items.length) {
      normalized.text = normalizePlanMarkdown({
        title: `lifeplan ${targetDate}`,
        text: normalized.items.map(renderKeeperPlanLine).join("\n"),
        maxLines: LIFE_PLAN_MAX_ITEMS,
      });
      normalized.warnings.push("used candidate fallback after lifeplan keeper produced no valid plan items");
    }
  }
  const planItems = parseDailyPlan(normalized.text);
  if (!planItems.length) throw new Error("daily lifeplan keeper produced no valid plan items.");
  const warnings = [...normalized.warnings];
  if (!generated.ok) warnings.push(generated.warning);
  const sourceCounts = countBy(normalized.items, (item) => item.source || "unknown");
  const blankMinutes = totalBlankMinutesInLifeWindow(normalized.items);
  if (blankMinutes >= LIFE_PLAN_MAX_BLANK_MINUTES) {
    warnings.push(`lifeplan blank time is ${blankMinutes} minutes from 08:00 to 01:00, expected < ${LIFE_PLAN_MAX_BLANK_MINUTES}`);
  }
  const requiredCoverage = await reviewLifePlanRequiredCoverage({ provider, targetDate, items: normalized.items });
  for (const missing of requiredCoverage.missing) {
    warnings.push(`lifeplan missing required ${missing}`);
  }
  if (requiredCoverage.warning) warnings.push(requiredCoverage.warning);
  if (!dryRun) await writeDailyPlan({
    kind: "life",
    dateKey: targetDate,
    text: normalized.text,
    maxLines: LIFE_PLAN_MAX_ITEMS,
  });
  return {
    targetDate,
    provider: generated.provider,
    durationMs: generated.durationMs,
    runDir: generated.runDir,
    planChars: normalized.text.length,
    selectedCount: planItems.length,
    sourceCounts,
    items: normalized.items,
    blankMinutes,
    requiredCoverage,
    warnings,
  };
}

async function runUserPlanStage({ provider, targetDate, now, sessionId, planSearch, dryRun }) {
  const [persona, instructions] = await Promise.all([
    loadPersona(),
    readTextIfExists(path.join(paths.prompts, "memory", "daily", "userplan.md")),
  ]);
  const scriptCandidates = buildUserPlanScriptCandidates({ targetDate });
  const generated = await generateKeeperTextSafe({
    provider,
    purpose: "daily-userplan-keeper",
    instructions: [
      "Select AgentYou user plan items. Output strict JSON.",
      instructions.trim(),
      renderPersonaInstructions(persona),
    ].filter(Boolean).join("\n\n"),
    inputText: [
      `目标日期：${targetDate}`,
      `当前北京时间：${beijingMinuteStamp(now)}`,
      "",
      "【脚本基础猜测】",
      JSON.stringify(scriptCandidates, null, 2),
      "",
      "【用户计划搜索结果备选】",
      renderSearchSummary(planSearch),
    ].join("\n"),
  });
  const normalized = generated.ok
    ? normalizeKeeperOutput({
      title: `userplan ${targetDate}`,
      text: generated.text,
      maxLines: USER_PLAN_MAX_ITEMS,
    })
    : emptyKeeperOutput();
  if (!normalized.items.length) {
    normalized.items.push(...fallbackUserPlanItemsFromScript(scriptCandidates));
    if (normalized.items.length) {
      normalized.text = normalizePlanMarkdown({
        title: `userplan ${targetDate}`,
        text: normalized.items.map(renderKeeperPlanLine).join("\n"),
        maxLines: USER_PLAN_MAX_ITEMS,
      });
      normalized.warnings.push("used user plan fallback after keeper produced no valid user plan items");
    }
  }
  const planItems = parseDailyPlan(normalized.text);
  if (!planItems.length) throw new Error("daily userplan keeper produced no valid plan items.");
  if (!generated.ok) normalized.warnings.push(generated.warning);
  if (!dryRun) await writeDailyPlan({
    kind: "user",
    dateKey: targetDate,
    text: normalized.text,
    maxLines: USER_PLAN_MAX_ITEMS,
  });
  return {
    targetDate,
    provider: generated.provider,
    durationMs: generated.durationMs,
    runDir: generated.runDir,
    planChars: normalized.text.length,
    selectedCount: planItems.length,
    sourceCounts: countBy(normalized.items, (item) => item.source || "unknown"),
    items: normalized.items,
    warnings: normalized.warnings,
    scriptCandidateCount: scriptCandidates.length,
  };
}

async function runXhsCandidateStage({ provider, config, now, targetDate, targetDay, sessionId, channel, reason, dryRun, fetchFn }) {
  if (config.life?.xhs?.enabled === false) {
    throw new Error("xhs collector disabled.");
  }
  const collector = await runXhsCollector({ provider, config, sessionId, channel, now, reason: `${reason}:xhs`, fetchFn, dryRun });
  if (collector.skipped || collector.details.length === 0) {
    throw new Error(`xhs collector returned no fresh details: ${collector.reason || "empty-details"}`);
  }
  const writer = await runXhsWriter({
    provider,
    details: collector.details,
    now,
    targetDate,
    targetDay,
    reason: `${reason}:xhs`,
    dryRun,
  });
  return {
    mode: "fresh",
    skipped: writer.skipped,
    detailCount: collector.details.length,
    rejectedCount: collector.rejectedDetails?.length || 0,
    rejectedDetails: collector.rejectedDetails || [],
    sourceCount: writer.sourceCount || 0,
    candidateCount: writer.keeperCandidates.length,
    keeperCandidates: writer.keeperCandidates,
    provider: writer.provider,
    durationMs: writer.durationMs,
    warnings: writer.warnings || [],
  };
}

async function runPlanSearchStage({ targetDate, now, sessionId }) {
  const sinceAt = `${beijingDateKeyOffset(targetDate, -1)}T00:00:00+08:00`;
  const evidenceSinceAt = `${beijingDateKeyOffset(targetDate, -30)}T00:00:00+08:00`;
  const untilAt = beijingIsoLike(now);
  const events = await readAllSemanticEvents({ sessionId });
  const lifeDateSearch = buildDatePlanSearch({
    events,
    targetDate,
    role: "assistant",
    sinceAt: evidenceSinceAt,
    untilAt,
    limit: 12,
  });
  const userDateSearch = buildDatePlanSearch({
    events,
    targetDate,
    role: "user",
    subject: "user",
    sinceAt: evidenceSinceAt,
    untilAt,
    limit: 12,
  });
  return {
    targetDate,
    sinceAt,
    evidenceSinceAt,
    untilAt,
    life: lifeDateSearch,
    user: userDateSearch,
  };
}

function targetDayLabel(now) {
  const targetDate = beijingSemanticDateKey(now);
  const [year, month, day] = targetDate.split("-").map(Number);
  const targetNoon = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  const weekday = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    weekday: "short",
  }).format(targetNoon);
  return `${targetDate} ${weekday}`;
}

async function runBaseWriterSafe(options) {
  try {
    return await runBaseWriter(options);
  } catch (error) {
    return {
      targetDate: options?.targetDate || "",
      keeperCandidates: [],
      provider: "",
      durationMs: 0,
      warnings: [`base writer failed: ${errorMessage(error)}`],
      error: errorMessage(error),
    };
  }
}

async function runXhsCandidateStageSafe(options) {
  try {
    return await runXhsCandidateStage(options);
  } catch (error) {
    const message = `xhs stage failed: ${errorMessage(error)}`;
    return {
      mode: "fresh",
      failed: true,
      skipped: true,
      reason: "xhs-stage-failed",
      error: message,
      warnings: [message],
      detailCount: 0,
      sourceCount: 0,
      candidateCount: 0,
      keeperCandidates: [],
    };
  }
}

async function clearCurrentXhsMaterialPool() {
  await Promise.all([
    fs.rm(paths.lifeXhsCollectorPack, { force: true }),
    fs.rm(paths.lifeXhsCandidates, { force: true }),
  ]);
}

async function generateKeeperTextSafe({ provider, purpose, instructions, inputText }) {
  try {
    const result = await provider.generateText({
      purpose,
      instructions,
      input: [userTextMessage(inputText)],
    });
    if (!result.ok) {
      return {
        ok: false,
        provider: result.provider || "",
        durationMs: result.durationMs || 0,
        runDir: result.runDir || "",
        warning: `${purpose} provider failed: ${result.error || "unknown error"}`,
      };
    }
    return {
      ok: true,
      text: result.text || "",
      provider: result.provider || "",
      durationMs: result.durationMs || 0,
      runDir: result.runDir || "",
      warning: "",
    };
  } catch (error) {
    return {
      ok: false,
      provider: "",
      durationMs: 0,
      runDir: "",
      warning: `${purpose} provider failed: ${errorMessage(error)}`,
    };
  }
}

function emptyKeeperOutput() {
  return { text: "", items: [], warnings: [] };
}

function normalizeKeeperCandidates(value) {
  return (Array.isArray(value) ? value : [])
    .map((item) => ({
      source: String(item?.source || "").trim() || "xhs",
      source_id: String(item?.source_id || item?.sourceId || item?.id || "").trim(),
      time_hint: String(item?.time_hint || item?.timeHint || "").trim() || "刚才",
      time_options: Array.isArray(item?.time_options) ? item.time_options : Array.isArray(item?.timeOptions) ? item.timeOptions : [],
      life_fragment: compact(item?.life_fragment || item?.lifeFragment || item?.content || "", 500),
    }))
    .filter((item) => item.life_fragment);
}

function renderSearchSummary(search) {
  const results = Array.isArray(search?.results) ? search.results : [];
  if (!results.length) return "无";
  return results
    .map(renderSearchResult)
    .join("\n\n");
}

function renderSearchResult(item) {
  const context = Array.isArray(item?.context) ? item.context : [];
  if (!context.length) return `${item.at} ${roleLabel(item.role)}: ${compact(item.text, 700)}`;
  return context
    .map((entry) => `${entry.isMatch ? "命中" : "上下文"} ${entry.at} ${roleLabel(entry.role)}: ${compact(entry.text, entry.isMatch ? 700 : 360)}`)
    .join("\n");
}

function roleLabel(role) {
  if (role === "assistant") return "优";
  if (role === "user") return "用户";
  return String(role || "未知");
}

export function normalizeKeeperOutput({ title, text, maxLines }) {
  const parsed = parseJsonPayload(text);
  const warnings = [];
  if (Array.isArray(parsed?.items)) {
    const rawItems = parsed.items;
    const items = rawItems
      .map(normalizeKeeperPlanItem)
      .filter(Boolean)
      .slice(0, Math.max(1, Number(maxLines) || 10));
    if (items.length < rawItems.length) warnings.push(`dropped ${rawItems.length - items.length} invalid or overflow plan items`);
    return {
      text: normalizePlanMarkdown({
        title,
        text: items.map(renderKeeperPlanLine).join("\n"),
        maxLines,
      }),
      items,
      warnings,
    };
  }
  const normalized = normalizePlanMarkdown({ title, text, maxLines });
  const items = parseDailyPlan(normalized).map((item) => ({
    start: item.start,
    end: item.end,
    source: "markdown",
    content: item.text,
  }));
  if (!items.length) warnings.push("keeper output was not JSON and no valid markdown plan lines were found");
  return { text: normalized, items, warnings };
}

function normalizeKeeperPlanItem(item) {
  const range = String(item?.time_range || item?.timeRange || item?.range || "").trim();
  const rangeMatch = range.match(/^(\d{1,2}:\d{2})\s*[-~—–]\s*(\d{1,2}:\d{2})$/);
  const start = normalizeTenMinuteHm(item?.start || rangeMatch?.[1]);
  const end = normalizeTenMinuteHm(item?.end || rangeMatch?.[2]);
  const content = compact(item?.content || item?.text || item?.life_fragment || item?.lifeFragment || item?.plan || "", 160);
  if (!start || !end || !content) return null;
  if (start === end) return null;
  return {
    start,
    end,
    source: String(item?.source || "").trim().toLowerCase() || "keeper",
    content,
  };
}

function renderKeeperPlanLine(item) {
  return `- ${item.start}-${item.end} | ${item.content}`;
}

function fallbackLifePlanItems({ baseCandidates = [], xhsCandidates = [] } = {}) {
  const items = [];
  const usedSlots = new Set();
  const add = (item) => {
    if (!item?.start || !item?.end || !item?.content) return;
    const key = `${item.start}-${item.end}`;
    if (usedSlots.has(key)) return;
    usedSlots.add(key);
    items.push(item);
  };

  for (const candidate of Array.isArray(baseCandidates) ? baseCandidates : []) {
    add(fallbackLifeItemFromCandidate(candidate, fallbackSlotForBase(candidate)));
  }
  for (const candidate of Array.isArray(xhsCandidates) ? xhsCandidates.slice(0, 8) : []) {
    add(fallbackLifeItemFromCandidate(candidate, fallbackSlotForLifeHint(candidate)));
  }
  return items.slice(0, LIFE_PLAN_MAX_ITEMS);
}

function fallbackLifeItemFromCandidate(candidate, range) {
  const content = compact(candidate?.life_fragment || candidate?.content || "", 160);
  if (!range || !content) return null;
  return {
    ...range,
    source: String(candidate?.source || "fallback").trim() || "fallback",
    content,
  };
}

function fallbackSlotForBase(candidate) {
  const requirement = String(candidate?.requirement || "").trim();
  if (requirement === "breakfast") return { start: "08:30", end: "09:00" };
  if (requirement === "lunch") return { start: "12:20", end: "13:10" };
  if (requirement === "dinner") return { start: "19:00", end: "20:00" };
  if (requirement === "fitness") return { start: "15:40", end: "16:40" };
  return fallbackSlotForLifeHint(candidate);
}

function fallbackSlotForLifeHint(candidate) {
  const hint = String(candidate?.time_hint || candidate?.timeHint || "");
  const options = Array.isArray(candidate?.time_options) ? candidate.time_options.join("/") : "";
  const text = `${hint}/${options}/${candidate?.life_fragment || candidate?.content || ""}`;
  if (/早餐|早上|上午/.test(text)) return { start: "09:20", end: "10:20" };
  if (/中午|午饭|午餐/.test(text)) return { start: "12:20", end: "13:10" };
  if (/下午/.test(text)) return { start: "14:10", end: "15:10" };
  if (/傍晚/.test(text)) return { start: "17:20", end: "18:00" };
  if (/晚上|晚饭|晚餐/.test(text)) return { start: "19:20", end: "20:20" };
  if (/夜里|深夜|睡前/.test(text)) return { start: "23:20", end: "00:00" };
  return { start: "16:50", end: "17:30" };
}

export function totalBlankMinutesInLifeWindow(items) {
  const ranges = (Array.isArray(items) ? items : [])
    .map(lifeWindowRangeMinutes)
    .filter((range) => range.start != null && range.end != null && range.end > LIFE_PLAN_WINDOW_START_MINUTE && range.start < LIFE_PLAN_WINDOW_END_MINUTE)
    .map((range) => ({
      start: Math.max(LIFE_PLAN_WINDOW_START_MINUTE, range.start),
      end: Math.min(LIFE_PLAN_WINDOW_END_MINUTE, range.end),
    }))
    .sort((left, right) => left.start - right.start);
  let covered = 0;
  let cursor = LIFE_PLAN_WINDOW_START_MINUTE;
  for (const range of ranges) {
    if (range.end <= cursor) continue;
    const start = Math.max(cursor, range.start);
    if (range.end > start) covered += range.end - start;
    cursor = Math.max(cursor, range.end);
  }
  return Math.max(0, LIFE_PLAN_WINDOW_END_MINUTE - LIFE_PLAN_WINDOW_START_MINUTE - covered);
}

export function inspectLifePlanRequiredCoverage(items) {
  const coverage = {
    breakfast: false,
    lunch: false,
    dinner: false,
    fitness: false,
    fitnessMinutes: 0,
    fitnessTypes: [],
    missing: [],
  };
  const fitnessTypes = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    const content = String(item?.content || "");
    if (isRequiredFitnessItem(content)) {
      coverage.fitnessMinutes += itemDurationMinutes(item);
      for (const match of content.matchAll(new RegExp(LIFE_PLAN_FITNESS_RE, "g"))) {
        fitnessTypes.add(match[1]);
      }
    }
  }
  coverage.fitnessTypes = Array.from(fitnessTypes);
  coverage.fitness = coverage.fitnessMinutes >= LIFE_PLAN_REQUIRED_FITNESS_MINUTES;
  if (!coverage.breakfast) coverage.missing.push("breakfast");
  if (!coverage.lunch) coverage.missing.push("lunch");
  if (!coverage.dinner) coverage.missing.push("dinner");
  if (!coverage.fitness) coverage.missing.push("fitness");
  return coverage;
}

export async function reviewLifePlanRequiredCoverage({ provider, targetDate, items }) {
  const coverage = inspectLifePlanRequiredCoverage(items);
  const mealReview = await reviewLifePlanMealCoverageSafe({ provider, targetDate, items });
  coverage.breakfast = mealReview.breakfast;
  coverage.lunch = mealReview.lunch;
  coverage.dinner = mealReview.dinner;
  coverage.missing = [];
  if (!coverage.breakfast) coverage.missing.push("breakfast");
  if (!coverage.lunch) coverage.missing.push("lunch");
  if (!coverage.dinner) coverage.missing.push("dinner");
  if (!coverage.fitness) coverage.missing.push("fitness");
  coverage.mealReview = {
    ok: mealReview.ok,
    provider: mealReview.provider,
    durationMs: mealReview.durationMs,
    runDir: mealReview.runDir,
  };
  if (mealReview.warning) coverage.warning = mealReview.warning;
  return coverage;
}

async function reviewLifePlanMealCoverageSafe({ provider, targetDate, items }) {
  try {
    const result = await provider.generateText({
      purpose: "daily-lifeplan-coverage-review",
      instructions: [
        "Review AgentYou lifeplan meal coverage. Output strict JSON.",
        "只判断早餐、午饭、晚饭是否被目标日期 lifeplan 覆盖。",
        "咖啡、奶茶、饮料、甜品、蛋糕、点心、零食、冰淇淋或下午茶本身不算午饭/晚饭。",
        "不确定就判 false。",
        "输出严格 JSON：{\"breakfast\":true,\"lunch\":true,\"dinner\":true}",
      ].join("\n"),
      input: [userTextMessage([
        `目标日期：${targetDate}`,
        "",
        "【lifeplan items】",
        JSON.stringify(Array.isArray(items) ? items : [], null, 2),
      ].join("\n"))],
    });
    if (!result.ok) {
      return {
        ok: false,
        provider: result.provider || "",
        durationMs: result.durationMs || 0,
        runDir: result.runDir || "",
        breakfast: false,
        lunch: false,
        dinner: false,
        warning: `lifeplan meal coverage review failed: ${result.error || "unknown error"}`,
      };
    }
    const parsed = parseJsonPayload(result.text);
    return {
      ok: true,
      provider: result.provider || "",
      durationMs: result.durationMs || 0,
      runDir: result.runDir || "",
      breakfast: parsed?.breakfast === true,
      lunch: parsed?.lunch === true,
      dinner: parsed?.dinner === true,
      warning: "",
    };
  } catch (error) {
    return {
      ok: false,
      provider: "",
      durationMs: 0,
      runDir: "",
      breakfast: false,
      lunch: false,
      dinner: false,
      warning: `lifeplan meal coverage review failed: ${errorMessage(error)}`,
    };
  }
}

function isRequiredFitnessItem(content) {
  const text = String(content || "");
  if (!LIFE_PLAN_FITNESS_RE.test(text)) return false;
  return !LIFE_PLAN_FITNESS_FALSE_POSITIVE_RE.test(text) || LIFE_PLAN_FITNESS_ACTION_RE.test(text);
}

function itemDurationMinutes(item) {
  const range = lifeWindowRangeMinutes(item);
  if (!range || range.end <= range.start) return 0;
  return range.end - range.start;
}

function lifeWindowRangeMinutes(item) {
  const start = minuteOfDay(item?.start);
  const end = minuteOfDay(item?.end);
  if (start == null || end == null) return null;
  const earlyNextDayCutoff = LIFE_PLAN_WINDOW_END_MINUTE - 24 * 60;
  let normalizedStart = start;
  let normalizedEnd = end;
  if (normalizedStart < earlyNextDayCutoff) normalizedStart += 24 * 60;
  if (normalizedEnd <= normalizedStart) normalizedEnd += 24 * 60;
  return { start: normalizedStart, end: normalizedEnd };
}

function minuteOfDay(value) {
  const match = String(value || "").match(/^(\d{2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return hour * 60 + minute;
}

function normalizeTenMinuteHm(value) {
  const match = String(value || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return "";
  const hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || minute % 10 !== 0) return "";
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function countBy(items, getKey) {
  const counts = {};
  for (const item of Array.isArray(items) ? items : []) {
    const key = String(getKey(item) || "unknown");
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function compact(value, maxChars = 1200) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maxChars ? text.slice(0, maxChars).trim() : text;
}

function fallbackUserPlanItemsFromScript(scriptCandidates) {
  return (Array.isArray(scriptCandidates) ? scriptCandidates : [])
    .map(fallbackUserPlanItemFromScript)
    .filter(Boolean)
    .slice(0, USER_PLAN_MAX_ITEMS);
}

function fallbackUserPlanItemFromScript(candidate) {
  const range = normalizeScriptTimeRange(candidate?.time_range || candidate?.timeRange || candidate?.content);
  const content = compact(String(candidate?.content || "").replace(/^\s*[^：:]+[：:]\s*/, ""), 160);
  if (!range || !content) return null;
  return {
    ...range,
    source: "script",
    content,
  };
}

function normalizeScriptTimeRange(value) {
  const text = String(value || "").trim();
  let match = text.match(/(\d{1,2}:\d{2})\s*[-~—–]\s*(\d{1,2}:\d{2})/);
  if (match) {
    const start = normalizeScriptHm(match[1], { forStart: true });
    const end = normalizeScriptHm(match[2], { forEnd: true });
    if (start && end && start !== end) return { start, end };
  }
  match = text.match(/(\d{1,2}:\d{2})\s*(?:以前|之前|前)/);
  if (match) {
    const end = normalizeScriptHm(match[1], { forEnd: true });
    if (end && end !== "00:00") return { start: "00:00", end };
  }
  match = text.match(/(\d{1,2}:\d{2})\s*(?:以后|之后|后)/);
  if (match) {
    const start = normalizeScriptHm(match[1], { forStart: true });
    if (start && start !== "00:00") return { start, end: "00:00" };
    return { start: "23:50", end: "00:00" };
  }
  return null;
}

function normalizeScriptHm(value, { forStart = false, forEnd = false } = {}) {
  const match = String(value || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return "";
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59 || minute % 10 !== 0) return "";
  if (hour === 24 && minute === 0 && forEnd) return "00:00";
  if (hour === 24 && minute === 0 && forStart) return "23:50";
  if (hour < 0 || hour > 23) return "";
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error || "unknown error");
}

function roundScore(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 10000) / 10000 : 0;
}
