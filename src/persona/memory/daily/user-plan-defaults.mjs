const TIME_ZONE = "Asia/Shanghai";

const CHINA_PUBLIC_HOLIDAY_DATES_2026 = new Set([
  "2026-01-01",
  "2026-01-02",
  "2026-01-03",
  "2026-02-15",
  "2026-02-16",
  "2026-02-17",
  "2026-02-18",
  "2026-02-19",
  "2026-02-20",
  "2026-02-21",
  "2026-02-22",
  "2026-02-23",
  "2026-04-04",
  "2026-04-05",
  "2026-04-06",
  "2026-05-01",
  "2026-05-02",
  "2026-05-03",
  "2026-05-04",
  "2026-05-05",
  "2026-06-19",
  "2026-06-20",
  "2026-06-21",
  "2026-09-25",
  "2026-09-26",
  "2026-09-27",
  "2026-10-01",
  "2026-10-02",
  "2026-10-03",
  "2026-10-04",
  "2026-10-05",
  "2026-10-06",
  "2026-10-07",
]);

export function buildUserPlanScriptCandidates({ targetDate }) {
  const local = localParts(new Date(`${targetDate}T00:00:00+08:00`));
  if (isRestDay(local)) return restDayCandidates();
  return [
    ...workdayCommonCandidates(local.weekday),
    ...(isWednesdayFriday(local.weekday) ? workdayWednesdayFridayEveningCandidates() : workdayMondayTuesdayThursdayEveningCandidates()),
  ];
}

function localParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    dateKey: `${map.year}-${map.month}-${map.day}`,
    weekday: map.weekday,
  };
}

function isWeekend(weekday) {
  return weekday === "Sat" || weekday === "Sun";
}

function isRestDay({ dateKey, weekday }) {
  return isWeekend(weekday) || CHINA_PUBLIC_HOLIDAY_DATES_2026.has(dateKey);
}

function isWednesdayFriday(weekday) {
  return weekday === "Wed" || weekday === "Fri";
}

function makeCandidate({ timeRange, label, content, confidence = "medium", dayNote = "" }) {
  return {
    time_range: timeRange,
    label,
    content,
    raw_rule: content,
    confidence,
    source: "script",
    ...(dayNote ? { day_note: dayNote } : {}),
  };
}

function restDayCandidates() {
  const dayNote = "应该不用上班";
  return [
    makeCandidate({ timeRange: "10:30 前", label: "休息日 10:30 前", content: "10:30 前：可能睡觉、刚醒、慢慢启动。", confidence: "low", dayNote }),
    makeCandidate({ timeRange: "10:30-12:30", label: "休息日 10:30-12:30", content: "10:30-12:30：休息、娱乐", confidence: "low", dayNote }),
    makeCandidate({ timeRange: "12:30-14:00", label: "休息日 12:30-14:00", content: "12:30-14:00：午饭", confidence: "low", dayNote }),
    makeCandidate({ timeRange: "14:00-18:00", label: "休息日 14:00-18:00", content: "14:00-18:00：休息、娱乐", confidence: "low", dayNote }),
    makeCandidate({ timeRange: "18:00-20:00", label: "休息日 18:00-20:00", content: "18:00-20:00：晚饭", confidence: "low", dayNote }),
    makeCandidate({ timeRange: "20:00-23:30", label: "休息日 20:00-23:30", content: "20:00-23:30：休息、娱乐", confidence: "low", dayNote }),
    makeCandidate({ timeRange: "23:30 后", label: "休息日 23:30 后", content: "23:30 后：可能没睡，但别催太重。", confidence: "low", dayNote }),
  ];
}

function workdayCommonCandidates(weekday) {
  const afternoonNotes = [
    weekday === "Thu" ? "一般会开周会" : "",
    weekday === "Tue" || weekday === "Thu" ? "公司会有20分钟左右的下午茶" : "",
  ].filter(Boolean).join("。");
  const afternoonWork = ["14:00-17:30：下午工作", afternoonNotes].filter(Boolean).join("。");
  return [
    makeCandidate({ timeRange: "08:00以前", label: "工作日 08:00以前", content: "08:00以前：睡觉", confidence: "low" }),
    makeCandidate({ timeRange: "08:00-08:30", label: "工作日 08:00-08:30", content: "08:00-08:30：起床、洗漱" }),
    makeCandidate({ timeRange: "08:30-09:30", label: "工作日 08:30-09:30", content: "08:30-09:30：通勤" }),
    makeCandidate({ timeRange: "09:30-10:00", label: "工作日 09:30-10:00", content: "09:30-10:00：刚到公司、早饭、刚进入工作状态。" }),
    makeCandidate({ timeRange: "10:00-12:20", label: "工作日 10:00-12:20", content: "10:00-12:20：上午工作" }),
    makeCandidate({ timeRange: "12:20-12:40", label: "工作日 12:20-12:40", content: "12:20-12:40：准备去健身" }),
    makeCandidate({ timeRange: "12:40-14:00", label: "工作日 12:40-14:00", content: "12:40-14:00：健身" }),
    makeCandidate({ timeRange: "14:00-17:30", label: "工作日 14:00-17:30", content: afternoonWork }),
    makeCandidate({ timeRange: "17:30-19:00", label: "工作日 17:30-19:00", content: "17:30-19:00：下午工作，可能犯困，可能饿" }),
  ];
}

function workdayMondayTuesdayThursdayEveningCandidates() {
  return [
    makeCandidate({ timeRange: "19:00-21:00", label: "周一二四 19:00-21:00", content: "19:00-21:00：晚饭+加班" }),
    makeCandidate({ timeRange: "21:00-22:00", label: "周一二四 21:00-22:00", content: "21:00-22:00：大概率在下班回家路上，小概率加班", confidence: "low" }),
    makeCandidate({ timeRange: "22:00-24:00", label: "周一二四 22:00-24:00", content: "22:00-24:00：刷手机，看小红书或抖音或小说，如果晚上没吃饭可能补夜宵", confidence: "low" }),
    makeCandidate({ timeRange: "24:00 后", label: "周一二四 24:00 后", content: "24:00 后：准备睡觉", confidence: "low" }),
  ];
}

function workdayWednesdayFridayEveningCandidates() {
  return [
    makeCandidate({ timeRange: "19:00-20:00", label: "周三五 19:00-20:00", content: "19:00-20:00：下班路上，可能回家，也可能去商场", confidence: "low" }),
    makeCandidate({ timeRange: "20:00-21:00", label: "周三五 20:00-21:00", content: "20:00-21:00：如果回家大概率是吃外卖，如果去商场就是吃饭/逛街", confidence: "low" }),
    makeCandidate({ timeRange: "21:00-24:00", label: "周三五 21:00-24:00", content: "21:00-24:00：刷手机，看小红书或抖音或小说，如果晚上没吃饭可能补夜宵", confidence: "low" }),
    makeCandidate({ timeRange: "24:00 后", label: "周三五 24:00 后", content: "24:00 后：准备睡觉", confidence: "low" }),
  ];
}
