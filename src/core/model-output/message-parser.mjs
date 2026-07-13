export function extractMessagesFromText(text) {
  const raw = String(text || "").trim();
  if (!raw) return [];
  const json = parseJsonPayload(raw);
  if (Array.isArray(json?.messages)) {
    return json.messages.map(String).map((item) => item.trim()).filter(Boolean);
  }
  if (Array.isArray(json)) {
    return json.map(String).map((item) => item.trim()).filter(Boolean);
  }
  const malformedJsonMessages = extractMessagesFromMalformedChatJson(raw);
  if (malformedJsonMessages.length) return malformedJsonMessages;
  return raw
    .split(/\r?\n+/)
    .map((line) => line.replace(/^[-*]\s*/, "").trim())
    .filter(Boolean)
    .slice(0, 6);
}

export function parseJsonPayload(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const match = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (match) {
      try {
        return JSON.parse(match[1].trim());
      } catch {
        return parseEmbeddedChatJsonPayload(raw);
      }
    }
    return parseEmbeddedChatJsonPayload(raw);
  }
}

function extractMessagesFromMalformedChatJson(raw) {
  for (const text of malformedChatJsonCandidates(raw)) {
    if (!text.startsWith("{")) continue;
    const keyMatch = text.match(/"messages"\s*:\s*\[/);
    if (!keyMatch) continue;
    let index = keyMatch.index + keyMatch[0].length;
    const messages = [];
    while (index < text.length) {
      while (index < text.length && /[\s,]/.test(text[index])) index += 1;
      if (text[index] === "]") break;
      if (text[index] !== "\"") break;
      const parsed = readPossiblyUnclosedJsonString(text, index);
      if (!parsed) break;
      const value = parsed.value.trim();
      if (value) messages.push(value);
      index = parsed.nextIndex;
      if (!parsed.closed) break;
    }
    if (messages.length) return messages;
  }
  return [];
}

function malformedChatJsonCandidates(raw) {
  const text = String(raw || "").trim();
  if (!text) return [];
  const candidates = [text];
  const unfenced = text
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
  if (unfenced && unfenced !== text) candidates.push(unfenced);
  return candidates;
}

function readPossiblyUnclosedJsonString(text, start) {
  if (text[start] !== "\"") return null;
  let value = "";
  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index];
    if (escaped) {
      const decoded = decodeJsonEscape(text, index, char);
      value += decoded.value;
      index = decoded.index;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === "\"") {
      return { value, nextIndex: index + 1, closed: true };
    }
    value += char;
  }
  return { value, nextIndex: text.length, closed: false };
}

function decodeJsonEscape(text, index, char) {
  if (char === "n") return { value: "\n", index };
  if (char === "r") return { value: "\r", index };
  if (char === "t") return { value: "\t", index };
  if (char === "b") return { value: "\b", index };
  if (char === "f") return { value: "\f", index };
  if (char === "\"" || char === "\\" || char === "/") return { value: char, index };
  if (char === "u") {
    const hex = text.slice(index + 1, index + 5);
    if (/^[0-9a-fA-F]{4}$/.test(hex)) {
      return { value: String.fromCharCode(Number.parseInt(hex, 16)), index: index + 4 };
    }
  }
  return { value: char, index };
}

function parseEmbeddedChatJsonPayload(raw) {
  for (let start = raw.indexOf("{"); start >= 0; start = raw.indexOf("{", start + 1)) {
    const end = findJsonObjectEnd(raw, start);
    if (end < 0) continue;
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1));
      if (isChatJsonPayload(parsed)) return parsed;
    } catch {
      // Keep scanning for the next balanced object.
    }
  }
  return null;
}

function findJsonObjectEnd(raw, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const char = raw[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        inString = false;
      }
      continue;
    }
    if (char === "\"") {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

function isChatJsonPayload(value) {
  return Boolean(
    value
      && typeof value === "object"
      && !Array.isArray(value)
      && (
        Array.isArray(value.messages)
        || Array.isArray(value.actions)
        || Array.isArray(value.stateUpdates)
      ),
  );
}

export function extractLifeLogLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^[-*]\s*/, ""))
    .filter((line) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} \| (?:[a-z][a-z0-9_-]{0,31} \| )?.+/.test(line));
}
