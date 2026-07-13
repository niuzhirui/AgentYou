import { beijingSemanticDateKey } from "../../../core/time/beijing-time.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOOKBACK_DAYS = 30;
const DEFAULT_LIMIT = 12;
const CONTEXT_NEIGHBOR_COUNT = 2;

const WEEKDAY_INDEX = {
  "一": 1,
  "二": 2,
  "三": 3,
  "四": 4,
  "五": 5,
  "六": 6,
  "日": 0,
  "天": 0,
};

const DATE_WORD_RE = /(今天|今晚|明天|明早|明晚|后天|周末|下周末|这周末|本周末|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|\d{1,2}月\d{1,2}(?:号|日)?|\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2})/;

export function buildDatePlanSearch({
  events = [],
  targetDate,
  role,
  roles = null,
  subject = "",
  sinceAt = null,
  untilAt = null,
  lookbackDays = DEFAULT_LOOKBACK_DAYS,
  limit = DEFAULT_LIMIT,
} = {}) {
  const roleSet = new Set((Array.isArray(roles) && roles.length ? roles : [role])
    .map((item) => String(item || "").trim())
    .filter(Boolean));
  if (!targetDate || roleSet.size === 0) return emptyDateSearch("missing-target-or-role");
  const since = sinceAt || `${dateKeyOffset(targetDate, -Math.max(1, Number(lookbackDays) || DEFAULT_LOOKBACK_DAYS))}T00:00:00+08:00`;
  const until = untilAt || `${targetDate}T23:59:59+08:00`;
  const sinceMs = Date.parse(since);
  const untilMs = Date.parse(until);
  const sourceEvents = Array.isArray(events) ? events : [];
  const results = [];
  for (let index = 0; index < sourceEvents.length; index += 1) {
    const event = sourceEvents[index];
    if (!roleSet.has(event?.role)) continue;
    const eventMs = Date.parse(String(event?.at || ""));
    if (Number.isFinite(sinceMs) && eventMs < sinceMs) continue;
    if (Number.isFinite(untilMs) && eventMs > untilMs) continue;
    const text = compact(event?.text, 700);
    if (!isPlanEvidenceText({ role: event?.role, text, subject })) continue;
    const matches = resolvePlanDates({ text, eventAt: event.at });
    const targetMatches = matches.filter((match) => match.date === targetDate);
    if (!targetMatches.length) continue;
    const best = targetMatches.sort((left, right) => right.score - left.score)[0];
    results.push({
      id: event.id || "",
      at: event.at || "",
      role: event.role || "",
      source: event.source || "",
      text,
      score: best.score,
      vectorScore: 0,
      keywordScore: 0,
      dateMatch: best.label,
      timeHint: extractTimeHint(text),
      context: contextForEvent(sourceEvents, index, { sinceMs, untilMs }),
    });
  }
  results.sort((left, right) => {
    const scoreDelta = Number(right.score || 0) - Number(left.score || 0);
    if (Math.abs(scoreDelta) > 0.001) return scoreDelta;
    return String(right.at || "").localeCompare(String(left.at || ""));
  });
  const limited = results.slice(0, Math.max(1, Number(limit) || DEFAULT_LIMIT));
  return {
    ok: true,
    mode: "date-evidence",
    reason: "",
    query: `date:${targetDate}`,
    count: limited.length,
    results: limited,
  };
}

function contextForEvent(events, index, { sinceMs = NaN, untilMs = NaN } = {}) {
  const event = events[index] || {};
  const sessionId = String(event?.sessionId || "");
  const start = Math.max(0, index - CONTEXT_NEIGHBOR_COUNT);
  const end = Math.min(events.length, index + CONTEXT_NEIGHBOR_COUNT + 1);
  const context = [];
  for (let cursor = start; cursor < end; cursor += 1) {
    const item = events[cursor];
    if (!item) continue;
    if (sessionId && item.sessionId && item.sessionId !== sessionId) continue;
    const itemMs = Date.parse(String(item?.at || ""));
    if (Number.isFinite(sinceMs) && itemMs < sinceMs) continue;
    if (Number.isFinite(untilMs) && itemMs > untilMs) continue;
    context.push({
      id: item.id || "",
      at: item.at || "",
      role: item.role || "",
      source: item.source || "",
      text: compact(item.text, cursor === index ? 700 : 360),
      isMatch: cursor === index,
    });
  }
  return context;
}

export function resolvePlanDates({ text, eventAt } = {}) {
  const eventDate = dateKeyFromAt(eventAt);
  if (!eventDate) return [];
  const value = String(text || "");
  const matches = [];
  const add = (date, label, score) => {
    if (!date) return;
    if (!matches.some((item) => item.date === date && item.label === label)) {
      matches.push({ date, label, score });
    }
  };

  if (/今天|今晚/.test(value)) add(eventDate, "今天", 0.78);
  if (/明天|明早|明晚/.test(value)) add(dateKeyOffset(eventDate, 1), "明天", 0.92);
  if (/后天/.test(value)) add(dateKeyOffset(eventDate, 2), "后天", 0.88);

  if (/下周末/.test(value)) {
    for (const date of weekendDates(eventDate, { nextWeek: true })) add(date, "下周末", 0.84);
  } else if (/(?:这周末|本周末|周末)/.test(value)) {
    for (const date of weekendDates(eventDate)) add(date, "周末", 0.82);
  }

  for (const match of value.matchAll(/(下|这|本)?(?:周|星期|礼拜)([一二三四五六日天])/g)) {
    const prefix = match[1] || "";
    const weekday = WEEKDAY_INDEX[match[2]];
    if (weekday == null) continue;
    if (prefix === "下") add(nextWeekdayInNextWeek(eventDate, weekday), match[0], 0.86);
    else if (prefix === "这" || prefix === "本") add(weekdayInCurrentWeek(eventDate, weekday), match[0], 0.8);
    else add(nextWeekdayOnOrAfter(eventDate, weekday), match[0], 0.8);
  }

  for (const match of value.matchAll(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日|号)?/g)) {
    add(normalizeDateKey(Number(match[1]), Number(match[2]), Number(match[3])), match[0], 0.96);
  }
  for (const match of value.matchAll(/(?<!\d)(\d{1,2})月(\d{1,2})(?:号|日)?/g)) {
    add(resolveMonthDay(eventDate, Number(match[1]), Number(match[2])), match[0], 0.94);
  }

  return matches;
}

export function isPlanEvidenceText({ role, text, subject = "" } = {}) {
  const value = compact(text, 700);
  if (!value || !DATE_WORD_RE.test(value)) return false;
  return true;
}

function weekendDates(dateKey, { nextWeek = false } = {}) {
  const weekday = weekdayOfDateKey(dateKey);
  if (nextWeek) {
    const nextMonday = dateKeyOffset(dateKey, ((8 - weekday) % 7) || 7);
    return [dateKeyOffset(nextMonday, 5), dateKeyOffset(nextMonday, 6)];
  }
  if (weekday === 6) return [dateKey, dateKeyOffset(dateKey, 1)];
  if (weekday === 0) return [dateKey];
  const deltaToSaturday = (6 - weekday + 7) % 7;
  return [dateKeyOffset(dateKey, deltaToSaturday), dateKeyOffset(dateKey, deltaToSaturday + 1)];
}

function nextWeekdayOnOrAfter(dateKey, targetWeekday) {
  const current = weekdayOfDateKey(dateKey);
  const delta = (targetWeekday - current + 7) % 7;
  return dateKeyOffset(dateKey, delta);
}

function weekdayInCurrentWeek(dateKey, targetWeekday) {
  const current = weekdayOfDateKey(dateKey);
  return dateKeyOffset(dateKey, targetWeekday - current);
}

function nextWeekdayInNextWeek(dateKey, targetWeekday) {
  const current = weekdayOfDateKey(dateKey);
  const nextMondayDelta = ((8 - current) % 7) || 7;
  const mondayBasedTarget = targetWeekday === 0 ? 6 : targetWeekday - 1;
  return dateKeyOffset(dateKey, nextMondayDelta + mondayBasedTarget);
}

function resolveMonthDay(eventDate, month, day) {
  const [year] = eventDate.split("-").map(Number);
  const sameYear = normalizeDateKey(year, month, day);
  return sameYear < eventDate ? normalizeDateKey(year + 1, month, day) : sameYear;
}

function extractTimeHint(text) {
  const value = String(text || "");
  if (/明早|早上|上午/.test(value)) return "上午";
  if (/中午|午饭/.test(value)) return "中午";
  if (/下午/.test(value)) return "下午";
  if (/傍晚/.test(value)) return "傍晚";
  if (/今晚|明晚|晚上|晚饭/.test(value)) return "晚上";
  if (/夜里|半夜/.test(value)) return "夜里";
  return "";
}

function dateKeyFromAt(value) {
  const text = String(value || "");
  const time = Date.parse(text);
  if (Number.isFinite(time)) return beijingSemanticDateKey(new Date(time));
  const match = text.match(/\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : "";
}

function weekdayOfDateKey(dateKey) {
  const [year, month, day] = String(dateKey).split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function dateKeyOffset(dateKey, days) {
  const [year, month, day] = String(dateKey).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + Number(days)));
  return normalizeDateKey(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

function normalizeDateKey(year, month, day) {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function emptyDateSearch(reason) {
  return { ok: true, mode: "date-evidence", reason, query: "", count: 0, results: [] };
}

function compact(value, maxChars = 700) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maxChars ? text.slice(0, maxChars).trim() : text;
}
