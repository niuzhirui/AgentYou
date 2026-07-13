import path from "node:path";

import { paths } from "../../../core/config/project-paths.mjs";
import { withFileLock } from "../../../core/runtime/file-lock.mjs";
import { readJsonIfExists, readTextIfExists, writeJsonFile, writeTextFile } from "../../../core/storage/text-file.mjs";
import {
  beijingDateParts,
  beijingIsoLike,
  beijingSemanticDateKey,
  SEMANTIC_DAY_ROLLOVER_HOUR,
} from "../../../core/time/beijing-time.mjs";

const PLAN_ACTIVITY_META_RE = /[ \t]*<!--[ \t]*agentyou:activity[ \t]+((?:[a-z]+=[A-Za-z0-9_-]+)(?:[ \t]+[a-z]+=[A-Za-z0-9_-]+)*)[ \t]*-->[ \t]*$/;
const LEGACY_PLAN_ACTIVITY_META_RE = /[ \t]*<!--[ \t]*agentyou:activity[ \t]+([A-Za-z0-9_-]+)[ \t]*-->[ \t]*$/;
const PLAN_ACTIVITY_META_GLOBAL_RE = /[ \t]*<!--[ \t]*agentyou:activity[ \t]+[^<>]+[ \t]*-->[ \t]*/g;
const DEFAULT_ACTIVITY_DURATION_MINUTES = 30;
const ACTIVITY_STATE_VERSION = 1;

export async function appendLifePlanTimelineActivity({
  now = new Date(),
  task = null,
  thing = null,
  source = "heartbeat",
  goal = "",
  durationMinutes = DEFAULT_ACTIVITY_DURATION_MINUTES,
  plansDir = paths.dailyPlansDir,
} = {}) {
  const taskId = String(task?.id || "").trim();
  if (!taskId) return { written: false, reason: "missing-task-id" };
  const dateKey = beijingSemanticDateKey(now);
  const filePath = lifePlanPath(dateKey, { plansDir });
  return withFileLock(filePath, async () => {
    const existing = await readTextIfExists(filePath, "");
    const lines = ensureLifePlanText(existing, dateKey).trimEnd().split(/\r?\n/);
    if (lines.length === 1 && /^#\s+/.test(lines[0])) lines.push("");
    const state = await readPlanActivityState({ plansDir });
    const existingIndex = lines.findIndex((line) => parsePlanActivityMeta(line)?.taskId === taskId);
    const existingState = state.activities.find((activity) => activity.taskId === taskId);
    if (existingIndex >= 0 || existingState) {
      return { written: false, reason: "already-exists", dateKey, filePath };
    }
    const startedAt = beijingIsoLike(now);
    const start = hmForBeijing(now);
    const end = hmForBeijing(addMinutes(now, durationMinutes));
    const meta = {
      type: "activity",
      source: String(source || "").trim() || "heartbeat",
      taskId,
      thingId: String(thing?.id || task?.input?.thingId || "").trim(),
      thingName: String(thing?.name || task?.input?.thingName || "").trim(),
      status: "running",
      goal: compactPlanText(goal || task?.input?.goal || task?.requestText || "", 300),
      dateKey,
      start,
      end,
      lineIndex: lines.length,
      startedAt,
      updatedAt: startedAt,
    };
    const content = renderActivityContent({ thingName: meta.thingName, goal: meta.goal, status: "running" });
    lines.push(`- ${start}-${end} | ${content}`);
    const sortedLines = sortPlanLinesByStart(lines);
    meta.lineIndex = sortedLines.findIndex((line) => line.startsWith(`- ${start}-${end} | ${meta.thingName}：`));
    await writeTextFile(filePath, `${sortedLines.join("\n")}\n`);
    await upsertPlanActivity(meta, { plansDir });
    return { written: true, reason: "appended", dateKey, filePath, meta };
  });
}

export async function finishLifePlanTimelineActivity({
  task = null,
  ok = false,
  result = null,
  error = "",
  now = new Date(),
  plansDir = paths.dailyPlansDir,
} = {}) {
  const taskId = String(task?.id || "").trim();
  if (!taskId) return { written: false, reason: "missing-task-id" };
  const startedAt = parseDateOrNull(task?.createdAt) || now;
  const dateKey = beijingSemanticDateKey(startedAt);
  const filePath = lifePlanPath(dateKey, { plansDir });
  return withFileLock(filePath, async () => {
    const existing = await readTextIfExists(filePath, "");
    if (!existing.trim()) return { written: false, reason: "missing-plan", dateKey, filePath };
    const lines = existing.trimEnd().split(/\r?\n/);
    const state = await readPlanActivityState({ plansDir });
    const storedActivity = state.activities.find((activity) => activity.taskId === taskId) || null;
    let updatedMeta = null;
    const nextLines = [];
    lines.forEach((line, index) => {
      const parsed = parsePlanLine(line);
      const parsedActivity = parsed?.activity || null;
      if (!parsed || !planLineMatchesActivity({ parsed, parsedActivity, storedActivity, task, taskId, index })) {
        nextLines.push(stripPlanActivityMeta(line));
        return;
      }
      const status = planActivityStatus({ ok, result });
      const finishedAt = beijingIsoLike(now);
      const resultText = planActivityResultText({ ok, result, error });
      updatedMeta = {
        ...storedActivity,
        ...parsedActivity,
        type: "activity",
        source: parsedActivity?.source || storedActivity?.source || String(task?.source || "").trim() || "heartbeat",
        taskId,
        thingId: parsedActivity?.thingId || storedActivity?.thingId || String(task?.input?.thingId || "").trim(),
        thingName: parsedActivity?.thingName || storedActivity?.thingName || String(task?.input?.thingName || "").trim(),
        goal: parsedActivity?.goal || storedActivity?.goal || compactPlanText(task?.input?.goal || task?.requestText || "", 300),
        dateKey,
        start: parsed.start,
        end: hmForBeijing(now),
        lineIndex: index,
        status,
        finishedAt,
        updatedAt: finishedAt,
        result: resultText,
        error: ["failed", "blocked"].includes(status) ? compactPlanText(error || result?.error || "", 500) : "",
        loopReason: String(result?.loop?.reason || "").trim(),
        stepCount: Number(result?.loop?.stepCount) || 0,
        removedFromPlan: ["failed", "blocked"].includes(status),
      };
      if (!["failed", "blocked"].includes(status)) {
        nextLines.push(`${parsed.prefix}${parsed.start}-${hmForBeijing(now)} | ${renderActivityContent({
          thingName: updatedMeta.thingName,
          goal: updatedMeta.goal,
          status,
          resultText,
        })}`);
      }
    });
    if (!updatedMeta) return { written: false, reason: "not-found", dateKey, filePath };
    const sortedLines = sortPlanLinesByStart(nextLines);
    updatedMeta.lineIndex = sortedLines.findIndex((line) => line.startsWith(`- ${updatedMeta.start}-${updatedMeta.end} | ${updatedMeta.thingName}：`));
    await writeTextFile(filePath, `${sortedLines.join("\n")}\n`);
    await upsertPlanActivity(updatedMeta, { plansDir });
    return { written: true, reason: "updated", dateKey, filePath, meta: updatedMeta };
  });
}

export async function readLifePlanTimelineActivities({ dateKey = "", plansDir = paths.dailyPlansDir } = {}) {
  const state = await readPlanActivityState({ plansDir });
  return state.activities
    .filter((activity) => !dateKey || activity.dateKey === dateKey)
    .map(normalizeStoredActivity)
    .filter(Boolean);
}

export function countLifePlanTimelineActivities(planWindow, { source = "heartbeat", thingId = "" } = {}) {
  const targetSource = String(source || "").trim();
  const targetThingId = String(thingId || "").trim();
  return (Array.isArray(planWindow?.lifeActivities) ? planWindow.lifeActivities : []).filter((activity) => (
    activity?.type === "activity"
    && !["failed", "blocked"].includes(activity.status)
    && (!targetSource || activity.source === targetSource)
    && (!targetThingId || activity.thingId === targetThingId)
  )).length;
}

export function stripPlanActivityMeta(text) {
  return String(text || "").replace(PLAN_ACTIVITY_META_GLOBAL_RE, "").trim();
}

export function parsePlanActivityMeta(text) {
  const value = String(text || "");
  const readableMatch = value.match(PLAN_ACTIVITY_META_RE);
  if (readableMatch) {
    const attributes = Object.fromEntries(
      [...readableMatch[1].matchAll(/([a-z]+)=([A-Za-z0-9_-]+)/g)]
        .map((match) => [match[1], match[2]]),
    );
    if (!attributes.task) return null;
    return {
      type: "activity",
      source: String(attributes.source || "").trim(),
      taskId: String(attributes.task || "").trim(),
      thingId: String(attributes.thing || "").trim(),
      thingName: "",
      status: String(attributes.status || "").trim(),
      goal: "",
      startedAt: "",
      finishedAt: "",
      updatedAt: "",
      result: "",
      loopReason: "",
      stepCount: 0,
    };
  }

  const match = value.match(LEGACY_PLAN_ACTIVITY_META_RE);
  if (!match) return null;
  try {
    const decoded = Buffer.from(match[1], "base64url").toString("utf8");
    const parsed = JSON.parse(decoded);
    if (!parsed || typeof parsed !== "object" || parsed.type !== "activity") return null;
    return {
      type: "activity",
      source: String(parsed.source || "").trim(),
      taskId: String(parsed.taskId || "").trim(),
      thingId: String(parsed.thingId || "").trim(),
      thingName: String(parsed.thingName || "").trim(),
      status: String(parsed.status || "").trim(),
      goal: String(parsed.goal || "").trim(),
      startedAt: String(parsed.startedAt || "").trim(),
      finishedAt: String(parsed.finishedAt || "").trim(),
      updatedAt: String(parsed.updatedAt || "").trim(),
      result: String(parsed.result || "").trim(),
      loopReason: String(parsed.loopReason || "").trim(),
      stepCount: Number(parsed.stepCount) || 0,
    };
  } catch {
    return null;
  }
}

function parsePlanLine(line) {
  const match = String(line || "").match(/^(\s*[-*]\s*)(\d{1,2}:\d{2})(?:\s*[-~—–]\s*(\d{1,2}:\d{2}))?\s*([|：:])\s*(.+)$/);
  if (!match) return null;
  const activity = parsePlanActivityMeta(match[5]);
  return {
    prefix: match[1],
    start: normalizeHm(match[2]) || match[2],
    end: match[3] ? normalizeHm(match[3]) || match[3] : "",
    separator: match[4],
    text: stripPlanActivityMeta(match[5]),
    activity,
  };
}

function lifePlanPath(dateKey, { plansDir = paths.dailyPlansDir } = {}) {
  return path.join(plansDir, `lifeplan-${dateKey}.md`);
}

function planActivityStatePath({ plansDir = paths.dailyPlansDir } = {}) {
  if (path.resolve(plansDir) === path.resolve(paths.dailyPlansDir)) return paths.dailyPlanActivityState;
  return path.join(plansDir, ".activity-state.json");
}

function ensureLifePlanText(text, dateKey) {
  const raw = String(text || "").trimEnd();
  return raw.trim() ? raw : `# lifeplan ${dateKey}\n`;
}

function renderActivityContent({ thingName = "", goal = "", status = "", resultText = "" } = {}) {
  const name = compactPlanText(thingName || "日常活动", 40);
  if (status === "running") {
    return `${name}：${compactPlanText(goal || "进行中", 120)}（进行中）`;
  }
  if (status === "failed") return `${name}：没玩成`;
  if (status === "blocked") return `${name}：暂时无法继续`;
  if (status === "stopped") return `${name}：${compactPlanText(resultText || "先做到这里", 120)}`;
  return `${name}：${compactPlanText(resultText || "完成了一段", 1200)}`;
}

function planActivityStatus({ ok, result } = {}) {
  const outcome = String(result?.outcome || "").trim().toLowerCase();
  if (outcome === "blocked") return "blocked";
  if (!ok || outcome === "failed") return "failed";
  if (outcome === "stopped" || result?.loop?.completed === false) return "stopped";
  return "done";
}

function planActivityResultText({ ok, result, error } = {}) {
  if (!ok) return compactPlanText(error || result?.error || "执行失败", 160);
  return compactPlanText(
    (Array.isArray(result?.messages) ? result.messages.join(" ") : "")
    || result?.text
    || result?.result?.text
    || "完成了一段",
    160,
  );
}

async function readPlanActivityState({ plansDir = paths.dailyPlansDir } = {}) {
  const raw = await readJsonIfExists(planActivityStatePath({ plansDir }), null);
  return {
    version: ACTIVITY_STATE_VERSION,
    activities: Array.isArray(raw?.activities) ? raw.activities.map(normalizeStoredActivity).filter(Boolean) : [],
  };
}

async function upsertPlanActivity(activity, { plansDir = paths.dailyPlansDir } = {}) {
  const filePath = planActivityStatePath({ plansDir });
  return withFileLock(filePath, async () => {
    const state = await readPlanActivityState({ plansDir });
    const normalized = normalizeStoredActivity(activity);
    if (!normalized?.taskId) return { written: false, reason: "missing-task-id" };
    const activities = state.activities.filter((item) => item.taskId !== normalized.taskId);
    activities.push(normalized);
    await writeJsonFile(filePath, { version: ACTIVITY_STATE_VERSION, activities });
    return { written: true, reason: "upserted", filePath, activity: normalized };
  });
}

function normalizeStoredActivity(activity) {
  if (!activity || typeof activity !== "object") return null;
  const taskId = String(activity.taskId || activity.task || "").trim();
  if (!taskId) return null;
  return {
    type: "activity",
    source: String(activity.source || "").trim(),
    taskId,
    thingId: String(activity.thingId || activity.thing || "").trim(),
    thingName: String(activity.thingName || "").trim(),
    status: String(activity.status || "").trim(),
    goal: String(activity.goal || "").trim(),
    dateKey: String(activity.dateKey || "").trim(),
    start: String(activity.start || "").trim(),
    end: String(activity.end || "").trim(),
    lineIndex: Number.isFinite(Number(activity.lineIndex)) ? Number(activity.lineIndex) : null,
    startedAt: String(activity.startedAt || "").trim(),
    finishedAt: String(activity.finishedAt || "").trim(),
    updatedAt: String(activity.updatedAt || "").trim(),
    result: String(activity.result || "").trim(),
    error: String(activity.error || "").trim(),
    loopReason: String(activity.loopReason || "").trim(),
    stepCount: Number(activity.stepCount) || 0,
    removedFromPlan: Boolean(activity.removedFromPlan),
  };
}

function planLineMatchesActivity({ parsed, parsedActivity, storedActivity, task, taskId, index } = {}) {
  if (parsedActivity?.taskId === taskId) return true;
  if (!storedActivity) return false;
  const thingName = String(storedActivity.thingName || task?.input?.thingName || "").trim();
  if (storedActivity.lineIndex === index && storedActivity.start === parsed.start && parsed.text.startsWith(`${thingName}：`)) return true;
  return Boolean(storedActivity.start && storedActivity.start === parsed.start && thingName && parsed.text.startsWith(`${thingName}：`));
}

function sortPlanLinesByStart(lines) {
  const timed = lines
    .map((line, index) => ({ line, index, parsed: parsePlanLine(line) }))
    .filter((item) => item.parsed)
    .sort((left, right) => planStartSortKey(left.parsed.start) - planStartSortKey(right.parsed.start) || left.index - right.index);
  let timedIndex = 0;
  return lines.map((line) => (parsePlanLine(line) ? timed[timedIndex++].line : line));
}

function planStartSortKey(value) {
  const normalized = normalizeHm(value);
  if (!normalized) return Number.MAX_SAFE_INTEGER;
  const [hour, minute] = normalized.split(":").map(Number);
  return (hour < SEMANTIC_DAY_ROLLOVER_HOUR ? hour + 24 : hour) * 60 + minute;
}

function hmForBeijing(date) {
  const parts = beijingDateParts(date);
  const hour = String(normalizeBeijingHour(parts.hour)).padStart(2, "0");
  return `${hour}:${parts.minute}`;
}

function addMinutes(date, minutes) {
  const time = date instanceof Date ? date.getTime() : Date.parse(date);
  const base = Number.isFinite(time) ? time : Date.now();
  return new Date(base + Math.max(1, Number(minutes) || DEFAULT_ACTIVITY_DURATION_MINUTES) * 60 * 1000);
}

function parseDateOrNull(value) {
  const time = Date.parse(String(value || ""));
  return Number.isFinite(time) ? new Date(time) : null;
}

function normalizeHm(value) {
  const match = String(value || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return "";
  const hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return "";
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function normalizeBeijingHour(hour) {
  return hour === "24" ? 0 : Number.parseInt(hour, 10);
}

function compactPlanText(value, maxChars) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  const max = Math.max(1, Number(maxChars) || 100);
  return text.length > max ? `${text.slice(0, max).trim()}...` : text;
}
