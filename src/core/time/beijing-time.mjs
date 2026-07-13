const DEFAULT_TIME_ZONE = "Asia/Shanghai";
export const SEMANTIC_DAY_ROLLOVER_HOUR = 5;

export function beijingDateParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: DEFAULT_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  return Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
}

export function beijingDateKey(date = new Date()) {
  const parts = beijingDateParts(date);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function beijingDateKeyOffset(dateKey, days) {
  const match = String(dateKey || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return beijingDateKey(new Date());
  const [, year, month, day] = match;
  return beijingDateKey(new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) + Number(days), 12, 0, 0)));
}

export function beijingHour(date = new Date()) {
  return normalizeBeijingHour(beijingDateParts(date).hour);
}

export function beijingSemanticDateKey(date = new Date(), { rolloverHour = SEMANTIC_DAY_ROLLOVER_HOUR } = {}) {
  const calendarDateKey = beijingDateKey(date);
  return beijingHour(date) < rolloverHour
    ? beijingDateKeyOffset(calendarDateKey, -1)
    : calendarDateKey;
}

export function beijingSemanticDayRange(dateKey, { rolloverHour = SEMANTIC_DAY_ROLLOVER_HOUR } = {}) {
  const key = String(dateKey || "").trim();
  const nextKey = beijingDateKeyOffset(key, 1);
  const hour = String(Math.max(0, Math.min(23, Number(rolloverHour) || SEMANTIC_DAY_ROLLOVER_HOUR))).padStart(2, "0");
  return {
    startAt: `${key}T${hour}:00:00+08:00`,
    endAt: `${nextKey}T${hour}:00:00+08:00`,
  };
}

export function isInBeijingSemanticDate(value, dateKey, options = {}) {
  const time = Date.parse(String(value || ""));
  if (!Number.isFinite(time)) return false;
  const range = beijingSemanticDayRange(dateKey, options);
  const start = Date.parse(range.startAt);
  const end = Date.parse(range.endAt);
  return Number.isFinite(start) && Number.isFinite(end) && time >= start && time < end;
}

export function beijingMinuteStamp(date = new Date()) {
  const parts = beijingDateParts(date);
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

export function beijingIsoLike(date = new Date()) {
  const parts = beijingDateParts(date);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}+08:00`;
}

export const BEIJING_TIME_ZONE = DEFAULT_TIME_ZONE;

function normalizeBeijingHour(hour) {
  return hour === "24" ? 0 : Number.parseInt(hour, 10);
}
