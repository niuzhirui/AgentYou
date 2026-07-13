const COPIED_HISTORY_TIME_LINE_RE = /^\s*时间\s*[:：]\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?\s*$/;

export function stripCopiedHistoryTimeLines(value) {
  const lines = String(value || "").split(/\r?\n/);
  while (lines.length && COPIED_HISTORY_TIME_LINE_RE.test(lines[0])) lines.shift();
  return lines.join("\n").trim();
}

export function normalizeChatOutput(value) {
  if (Array.isArray(value)) {
    return {
      messages: value.map(stripCopiedHistoryTimeLines).filter((item) => item.trim()),
      actions: [],
      stateUpdates: [],
    };
  }

  if (typeof value === "string") {
    return normalizeChatOutput([value]);
  }

  const messages = Array.isArray(value?.messages)
    ? value.messages.map(stripCopiedHistoryTimeLines).filter((item) => item.trim())
    : [];

  return {
    messages,
    actions: Array.isArray(value?.actions) ? value.actions : [],
    mediaUrls: Array.isArray(value?.mediaUrls) ? value.mediaUrls.map(String).filter((item) => item.trim()) : [],
    stateUpdates: Array.isArray(value?.stateUpdates) ? value.stateUpdates : [],
  };
}

export function renderChatOutput(output) {
  const normalized = normalizeChatOutput(output);
  return `${JSON.stringify(normalized, null, 2)}\n`;
}
