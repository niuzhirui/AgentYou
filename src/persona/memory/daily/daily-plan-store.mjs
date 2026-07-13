import path from "node:path";

import { paths } from "../../../core/config/project-paths.mjs";
import { withFileLock } from "../../../core/runtime/file-lock.mjs";
import { readTextIfExists, writeTextFile } from "../../../core/storage/text-file.mjs";
import {
  beijingDateKey,
  beijingDateParts,
  beijingSemanticDateKey,
  SEMANTIC_DAY_ROLLOVER_HOUR,
} from "../../../core/time/beijing-time.mjs";
import { parsePlanActivityMeta, readLifePlanTimelineActivities, stripPlanActivityMeta } from "./daily-plan-timeline.mjs";

const VALID_KINDS = new Set(["life", "user"]);

export function dailyPlanPath(kind, dateKey = beijingDateKey(), { plansDir = paths.dailyPlansDir } = {}) {
  const normalized = normalizePlanKind(kind);
  return path.join(plansDir, `${normalized}plan-${dateKey}.md`);
}

export function dailyLogPath(dateKey = beijingDateKey()) {
  return path.join(paths.dailyLogsDir, `log-${dateKey}.md`);
}

export async function readDailyPlan({ kind, dateKey = beijingDateKey(), plansDir = paths.dailyPlansDir } = {}) {
  return readTextIfExists(dailyPlanPath(kind, dateKey, { plansDir }), "");
}

export async function writeDailyPlan({ kind, dateKey = beijingDateKey(), text, maxLines = 10, plansDir = paths.dailyPlansDir } = {}) {
  const normalized = normalizePlanKind(kind);
  const filePath = dailyPlanPath(normalized, dateKey, { plansDir });
  const nextPlan = normalizePlanMarkdown({
    title: `${normalized}plan ${dateKey}`,
    text,
    maxLines,
  });
  await withFileLock(filePath, async () => {
    let output = nextPlan;
    if (normalized === "life") {
      const [existing, activities] = await Promise.all([
        readTextIfExists(filePath, ""),
        readLifePlanTimelineActivities({ dateKey, plansDir }),
      ]);
      output = preserveTimelineProjection(nextPlan, existing, activities, { title: `${normalized}plan ${dateKey}` });
    }
    await writeTextFile(filePath, output);
  });
}

export async function readDailyLog({ dateKey = beijingDateKey() } = {}) {
  return readTextIfExists(dailyLogPath(dateKey), "");
}

export async function writeDailyLog({ dateKey = beijingDateKey(), text } = {}) {
  await writeTextFile(dailyLogPath(dateKey), normalizeDailyLogMarkdown({ dateKey, text }));
}

export async function readCurrentPlanWindow({ now = new Date(), plansDir = paths.dailyPlansDir } = {}) {
  const calendarDateKey = beijingDateKey(now);
  const dateKey = planDateKeyForWindow(now);
  const [lifeText, userText] = await Promise.all([
    readDailyPlan({ kind: "life", dateKey, plansDir }),
    readDailyPlan({ kind: "user", dateKey, plansDir }),
  ]);
  const lifeSegments = parseDailyPlan(lifeText);
  const userSegments = parseDailyPlan(userText);
  const sidecarActivities = await readLifePlanTimelineActivities({ dateKey, plansDir });
  return {
    dateKey,
    calendarDateKey,
    timeContext: renderPlanTimeContext({ now, dateKey, calendarDateKey }),
    lifePlanExists: Boolean(String(lifeText || "").trim()),
    userPlanExists: Boolean(String(userText || "").trim()),
    life: selectPlanWindow(lifeSegments, now),
    user: selectPlanWindow(userSegments, now),
    lifeActivities: mergeLifeActivities(lifeSegments.map((item) => item.activity).filter(Boolean), sidecarActivities),
  };
}

export function renderPlanWindow(window) {
  if (!window) return "无";
  return [
    `日期：${window.dateKey || ""}`,
    window.timeContext ? `时间语义：${window.timeContext}` : "",
    "",
    "【优的计划】",
    renderOneWindow(window.life),
    "",
    "【用户计划】",
    renderOneWindow(window.user),
  ].join("\n").trim();
}

export function renderLifePlanWindow(window) {
  if (!window) return "无";
  return [
    `日期：${window.dateKey || ""}`,
    window.timeContext ? `时间语义：${window.timeContext}` : "",
    "",
    "【优的计划】",
    renderOneWindow(window.life),
  ].join("\n").trim();
}

export function planDateKeyForWindow(now = new Date()) {
  return beijingSemanticDateKey(now);
}

export function parseDailyPlan(text) {
  const segments = [];
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = line.match(/^[-*]\s*(\d{1,2}:\d{2})(?:\s*[-~—–]\s*(\d{1,2}:\d{2}))?\s*[|：:]\s*(.+)$/);
    if (!match) continue;
    const start = normalizeHm(match[1]);
    const end = match[2] ? normalizeHm(match[2]) : "";
    const rawTextValue = String(match[3] || "").replace(/\s+/g, " ").trim();
    const activity = parsePlanActivityMeta(rawTextValue);
    const textValue = stripPlanActivityMeta(rawTextValue).replace(/\s+/g, " ").trim();
    if (!start || !textValue) continue;
    segments.push({
      index: segments.length,
      start,
      end,
      text: textValue,
      line: end ? `${start}-${end} | ${textValue}` : `${start} | ${textValue}`,
      activity,
    });
  }
  return segments;
}

export function selectPlanWindow(segments, now = new Date()) {
  const items = Array.isArray(segments) ? segments : [];
  if (!items.length) return { previous: null, current: null, next: null };
  const minute = minuteOfDayInBeijing(now);
  const sorted = [...items].sort((left, right) => minuteOf(left.start) - minuteOf(right.start));
  let current = null;
  let next = null;
  let lastStarted = null;
  for (let index = 0; index < sorted.length; index += 1) {
    const segment = sorted[index];
    const start = minuteOf(segment.start);
    const end = segment.end ? minuteOf(segment.end) : null;
    const nextStart = sorted[index + 1] ? minuteOf(sorted[index + 1].start) : null;
    const active = end == null
      ? minute >= start && (nextStart == null || minute < nextStart)
      : start <= end
        ? minute >= start && minute < end
        : minute >= start || minute < end;
    if (active) current = segment;
    if (start <= minute) lastStarted = segment;
    if (start > minute && !next) next = segment;
  }
  const currentIndex = current ? sorted.findIndex((segment) => segment.index === current.index) : -1;
  return {
    previous: currentIndex > 0 ? sorted[currentIndex - 1] : lastStarted && lastStarted.index !== current?.index ? lastStarted : null,
    current,
    next,
  };
}

export function normalizePlanMarkdown({ title, text, maxLines = 10 }) {
  const body = stripCodeFence(text);
  const lines = [];
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    const normalized = normalizePlanLine(line);
    if (normalized) lines.push(normalized);
  }
  return [`# ${title}`, "", ...dedupeLines(lines).slice(0, Math.max(1, Number(maxLines) || 10)), ""].join("\n");
}

export function normalizeDailyLogMarkdown({ dateKey, text }) {
  const body = stripCodeFence(text).trim().replace(/^#\s*log\b[^\n]*\n+/i, "").trim();
  const note = normalizeDailyLogNote(body);
  return [
    `# log ${dateKey}`,
    "",
    "## 当日小记",
    note || "今天没有形成清楚的小记。",
    "",
  ].join("\n");
}

function renderOneWindow(window) {
  if (!window?.current && !window?.previous && !window?.next) return "无";
  return [
    window.previous ? `上一段：${window.previous.line}` : "",
    window.current ? `当前：${window.current.line}` : "",
    window.next ? `下一段：${window.next.line}` : "",
  ].filter(Boolean).join("\n");
}

function mergeLifeActivities(inlineActivities, sidecarActivities) {
  const byTask = new Map();
  for (const activity of [
    ...(Array.isArray(inlineActivities) ? inlineActivities : []),
    ...(Array.isArray(sidecarActivities) ? sidecarActivities : []),
  ]) {
    const taskId = String(activity?.taskId || "").trim();
    if (!taskId) continue;
    byTask.set(taskId, activity);
  }
  return [...byTask.values()];
}

function preserveTimelineProjection(nextPlan, existingPlan, activities, { title }) {
  const projectedActivities = (Array.isArray(activities) ? activities : [])
    .filter((activity) => !activity?.removedFromPlan)
    .filter((activity) => activity?.start && activity?.thingName);
  if (!projectedActivities.length) return nextPlan;
  const preserved = parseDailyPlan(existingPlan).filter((segment) => projectedActivities.some((activity) => (
    activity.start === segment.start
    && segment.text.startsWith(`${activity.thingName}：`)
  )));
  if (!preserved.length) return nextPlan;
  const byLine = new Map();
  for (const segment of [...parseDailyPlan(nextPlan), ...preserved]) byLine.set(segment.line, segment);
  const lines = [...byLine.values()]
    .sort((left, right) => semanticPlanMinute(left.start) - semanticPlanMinute(right.start) || left.index - right.index)
    .map((segment) => `- ${segment.line}`);
  return [`# ${title}`, "", ...lines, ""].join("\n");
}

function semanticPlanMinute(value) {
  const minute = minuteOf(value);
  const hour = Math.floor(minute / 60);
  return minute + (hour < SEMANTIC_DAY_ROLLOVER_HOUR ? 24 * 60 : 0);
}

function normalizePlanKind(kind) {
  const normalized = String(kind || "").trim().toLowerCase();
  if (!VALID_KINDS.has(normalized)) throw new Error(`Unsupported daily plan kind: ${kind}`);
  return normalized;
}

function normalizeHm(value, { requireTenMinute = false } = {}) {
  const match = String(value || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return "";
  const hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return "";
  if (requireTenMinute && minute % 10 !== 0) return "";
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function minuteOf(hm) {
  const [hour, minute] = String(hm).split(":").map(Number);
  return hour * 60 + minute;
}

function minuteOfDayInBeijing(date) {
  const parts = beijingDateParts(date);
  const hour = normalizeBeijingHour(parts.hour);
  return hour * 60 + Number.parseInt(parts.minute, 10);
}

function renderPlanTimeContext({ now, dateKey, calendarDateKey }) {
  const stamp = beijingMinuteStampForDisplay(now);
  if (dateKey && calendarDateKey && dateKey !== calendarDateKey) {
    return `当前北京时间：${stamp}。${String(SEMANTIC_DAY_ROLLOVER_HOUR).padStart(2, "0")}:00 前沿用 ${dateKey} 夜间生活计划。`;
  }
  return `当前北京时间：${stamp}。当前使用 ${dateKey || calendarDateKey || "当日"} 生活计划。`;
}

function beijingMinuteStampForDisplay(date) {
  const parts = beijingDateParts(date);
  const hour = String(normalizeBeijingHour(parts.hour)).padStart(2, "0");
  return `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}`;
}

function normalizeBeijingHour(hour) {
  return hour === "24" ? 0 : Number.parseInt(hour, 10);
}

function normalizePlanLine(line) {
  const text = String(line || "").trim().replace(/^[-*]\s*/, "");
  const match = text.match(/^(\d{1,2}:\d{2})(?:\s*[-~—–]\s*(\d{1,2}:\d{2}))?(?:\s*(?:[|：:])\s*|\s+)(.+)$/);
  if (!match) return "";
  const start = normalizeHm(match[1], { requireTenMinute: true });
  const end = match[2] ? normalizeHm(match[2], { requireTenMinute: true }) : "";
  const content = String(match[3] || "").replace(/\s+/g, " ").trim();
  if (!start || !content) return "";
  return end ? `- ${start}-${end} | ${content}` : `- ${start} | ${content}`;
}

function stripCodeFence(text) {
  const raw = String(text || "").trim();
  const match = raw.match(/^```(?:\w+)?\s*([\s\S]*?)```$/);
  return match ? match[1].trim() : raw;
}

function normalizeDailyLogNote(body) {
  const text = String(body || "").trim();
  const dailyNote = markdownSection(text, "当日小记");
  if (dailyNote) return cleanDailyLogNote(dailyNote);
  const legacySections = ["优的小记", "用户小记"]
    .map((heading) => markdownSection(text, heading))
    .map(cleanDailyLogNote)
    .filter((section) => section && !/^(今天)?没有形成清楚的小记[。.]?$/.test(section));
  if (legacySections.length) return legacySections.join("\n\n");
  return cleanDailyLogNote(text);
}

function markdownSection(text, heading) {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = String(text || "").match(new RegExp(`(?:^|\\n)##\\s*${escaped}\\s*\\n([\\s\\S]*?)(?=\\n##\\s+|$)`));
  return match ? match[1].trim() : "";
}

function cleanDailyLogNote(text) {
  const cleaned = String(text || "")
    .replace(/^#\s*log\b[^\n]*\n*/gim, "")
    .replace(/^##\s*(当日小记|优的小记|用户小记)\s*\n*/gim, "")
    .trim();
  return removeDraftParagraphs(cleaned);
}

function removeDraftParagraphs(text) {
  return String(text || "")
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .filter((paragraph) => !/底稿|事实底稿|素材底稿/.test(paragraph))
    .join("\n\n");
}

function dedupeLines(lines) {
  const seen = new Set();
  const result = [];
  for (const line of lines) {
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(line);
  }
  return result;
}
