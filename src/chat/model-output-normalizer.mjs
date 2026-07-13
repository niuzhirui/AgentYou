import { normalizeChatOutput } from "./chat-output.mjs";
import { capabilityExecutionInput, isChatCapabilityId } from "../tools/catalog.mjs";
import { extractMessagesFromText, parseJsonPayload } from "../core/model-output/message-parser.mjs";

const JSON_SCAFFOLD_LINE_RE = /^(?:```(?:json)?|```|[{}\[\],]+|"(?:messages|actions|stateUpdates|type|capabilityId|input|reason|message|caption|task|workingDir|query|prompt|text)"\s*:?.*|(?:messages|actions|stateUpdates)\s*:?\s*\[?\s*)$/i;
const EMPTY_IMAGE_PLACEHOLDER_RE = /\s*\[图片(?::|：)?\s*\]\s*/g;
const CARET_NATURAL_TOKEN_RE = /\p{Script=Han}|[。！？!?，,、；;：:…\.]|\[[^\]\r\n]{1,12}\]/u;
const CARET_DELIMITED_CJK_RE = new RegExp(
  `(?:${CARET_NATURAL_TOKEN_RE.source})\\^\\s*(?:${CARET_NATURAL_TOKEN_RE.source}|$)`,
  "u",
);
const CJK_SPACE_BOUNDARY_RE = /[\p{Script=Han}。！？，、；：…‘’“”（）《》〈〉【】「」『』]/u;
const ASCII_SPACE_RE = /[ \t]/;
const ELLIPSIS_SEPARATOR_RE = /\.{3,}|…+/gu;
const HAN_RE = /\p{Script=Han}/u;
const SHORT_CJK_ELLIPSIS_IGNORABLE_RE = /\[[^\]\r\n]{1,12}\]|[\s\p{P}\p{S}]/gu;

function shouldDecodeCaretOutput({ provider = "", model = "" } = {}) {
  const providerName = String(provider || "").toLowerCase();
  const modelName = String(model || "").toLowerCase();
  return providerName === "gemini-api" || modelName.includes("gemini") || modelName.includes("gemma");
}

function decodeCaretDelimitedText(value, repairs, enabled) {
  const text = String(value || "");
  if (!enabled || !CARET_DELIMITED_CJK_RE.test(text)) return text;
  repairs.add("decode-caret-delimited-output");
  return text.replace(/\^/g, "");
}

function repairSpacedCjkLine(value) {
  const text = String(value || "");
  if (!ASCII_SPACE_RE.test(text) || !CJK_SPACE_BOUNDARY_RE.test(text)) return text;
  const chars = [...text];
  let repaired = "";
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index];
    if (!ASCII_SPACE_RE.test(char)) {
      repaired += char;
      continue;
    }
    let end = index + 1;
    while (end < chars.length && ASCII_SPACE_RE.test(chars[end])) end += 1;
    const prev = index > 0 ? chars[index - 1] : "";
    const next = end < chars.length ? chars[end] : "";
    if (!CJK_SPACE_BOUNDARY_RE.test(prev) && !CJK_SPACE_BOUNDARY_RE.test(next)) {
      repaired += chars.slice(index, end).join("");
    }
    index = end - 1;
  }
  return repaired;
}

function repairSpacedCjkText(value, repairs, enabled) {
  const text = String(value || "");
  if (!enabled || !/[ \t]/.test(text)) return text;
  const lines = text.split(/(\r?\n)/);
  let changed = false;
  const next = lines.map((line) => {
    if (/^\r?\n$/.test(line)) return line;
    const repaired = repairSpacedCjkLine(line);
    if (repaired !== line) changed = true;
    return repaired;
  }).join("");
  if (changed) repairs.add("decode-spaced-cjk-output");
  return next;
}

function isShortCjkEllipsisSegment(value) {
  const compact = String(value || "").replace(SHORT_CJK_ELLIPSIS_IGNORABLE_RE, "");
  if (!compact || !/^\p{Script=Han}+$/u.test(compact)) return false;
  return Array.from(compact).length <= 2;
}

function repairEllipsisDelimitedCjkLine(value) {
  const text = String(value || "");
  ELLIPSIS_SEPARATOR_RE.lastIndex = 0;
  if (!ELLIPSIS_SEPARATOR_RE.test(text)) return text;

  const segments = [];
  const separators = [];
  ELLIPSIS_SEPARATOR_RE.lastIndex = 0;
  let lastIndex = 0;
  for (const match of text.matchAll(ELLIPSIS_SEPARATOR_RE)) {
    segments.push(text.slice(lastIndex, match.index));
    separators.push(match[0]);
    lastIndex = match.index + match[0].length;
  }
  segments.push(text.slice(lastIndex));

  const shortSegments = segments.map(isShortCjkEllipsisSegment);
  const dropSeparatorIndexes = new Set();
  let runStart = -1;
  for (let index = 0; index <= shortSegments.length; index += 1) {
    if (shortSegments[index]) {
      if (runStart < 0) runStart = index;
      continue;
    }
    if (runStart >= 0 && index - runStart >= 4) {
      for (let separatorIndex = runStart; separatorIndex < index - 1; separatorIndex += 1) {
        dropSeparatorIndexes.add(separatorIndex);
      }
    }
    runStart = -1;
  }
  if (!dropSeparatorIndexes.size) return text;

  let repaired = segments[0] || "";
  for (let index = 0; index < separators.length; index += 1) {
    repaired += dropSeparatorIndexes.has(index) ? "" : separators[index];
    repaired += segments[index + 1] || "";
  }
  return repaired;
}

function repairEllipsisDelimitedCjkText(value, repairs, enabled) {
  const text = String(value || "");
  if (!enabled || !HAN_RE.test(text)) return text;
  const lines = text.split(/(\r?\n)/);
  let changed = false;
  const next = lines.map((line) => {
    if (/^\r?\n$/.test(line)) return line;
    const repaired = repairEllipsisDelimitedCjkLine(line);
    if (repaired !== line) changed = true;
    return repaired;
  }).join("");
  if (changed) repairs.add("decode-ellipsis-delimited-cjk-output");
  return next;
}

function normalizeGeminiTextQuirks(value, repairs, enabled) {
  return repairEllipsisDelimitedCjkText(
    repairSpacedCjkText(decodeCaretDelimitedText(value, repairs, enabled), repairs, enabled),
    repairs,
    enabled,
  );
}

function decodeCaretDelimitedValue(value, repairs, enabled) {
  if (!enabled) return value;
  if (typeof value === "string") return normalizeGeminiTextQuirks(value, repairs, enabled);
  if (Array.isArray(value)) return value.map((item) => decodeCaretDelimitedValue(item, repairs, enabled));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, decodeCaretDelimitedValue(item, repairs, enabled)]),
    );
  }
  return value;
}

function normalizeMessages(messages = [], repairs, { decodeCaret = false } = {}) {
  const normalized = [];
  for (const raw of Array.isArray(messages) ? messages : []) {
    const before = normalizeGeminiTextQuirks(raw, repairs, decodeCaret);
    const withoutImagePlaceholder = before.replace(EMPTY_IMAGE_PLACEHOLDER_RE, "");
    if (withoutImagePlaceholder !== before) repairs.add("drop-empty-image-placeholder");
    const text = withoutImagePlaceholder.trim();
    if (!text) continue;
    if (JSON_SCAFFOLD_LINE_RE.test(text)) {
      repairs.add("drop-json-scaffold-line");
      continue;
    }
    normalized.push(text);
  }
  return normalized;
}

function isCapabilityAction(value) {
  return value
    && typeof value === "object"
    && String(value.type || "").trim() === "capability"
    && String(value.capabilityId || "").trim();
}

function normalizeCapabilityAction(action) {
  return {
    ...action,
    input: capabilityExecutionInput(action?.input),
  };
}

function normalizeCapabilityActions(actions) {
  return (Array.isArray(actions) ? actions : [])
    .map((action) => (isCapabilityAction(action) ? normalizeCapabilityAction(action) : action));
}

function recoverMalformedCapabilityAction(rawText, repairs, { decodeCaret = false } = {}) {
  const text = String(rawText || "");
  if (!/"actions"\s*:\s*\[/i.test(text)) return null;
  if (!/"type"\s*:\s*"capability"/i.test(text)) return null;
  const capabilityId = readJsonStringField(text, "capabilityId")?.value?.trim();
  if (!isChatCapabilityId(capabilityId)) return null;

  const input = {};
  for (const key of ["task", "workingDir", "query", "prompt", "text"]) {
    const parsed = readJsonStringField(text, key);
    if (!parsed?.closed) continue;
    const value = normalizeGeminiTextQuirks(parsed.value, repairs, decodeCaret).trim();
    if (value) input[key] = value;
  }
  if (!Object.keys(input).length) return null;
  const reasonParsed = readJsonStringField(text, "reason");
  const reason = reasonParsed?.closed
    ? normalizeGeminiTextQuirks(reasonParsed.value, repairs, decodeCaret).trim()
    : "";

  repairs.add("recover-malformed-capability-action");
  return {
    type: "capability",
    capabilityId,
    input,
    reason,
  };
}

function readJsonStringField(text, key) {
  const match = new RegExp(`"${escapeRegExp(key)}"\\s*:\\s*"`, "i").exec(String(text || ""));
  if (!match) return null;
  return readPossiblyUnclosedJsonString(text, match.index + match[0].length - 1);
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

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function outputFromParsed(parsed, repairs, { decodeCaret = false } = {}) {
  if (Array.isArray(parsed)) {
    const decoded = decodeCaretDelimitedValue(parsed, repairs, decodeCaret);
    if (decoded.length > 0 && decoded.every(isCapabilityAction)) {
      repairs.add("wrap-bare-capability-actions");
      return normalizeChatOutput({
        messages: [],
        actions: normalizeCapabilityActions(decoded),
        stateUpdates: [],
      });
    }
    repairs.add("parse-json-array");
    return normalizeChatOutput({
      messages: normalizeMessages(decoded, repairs, { decodeCaret: false }),
      actions: [],
      stateUpdates: [],
    });
  }
  if (parsed && typeof parsed === "object") {
    const decoded = decodeCaretDelimitedValue(parsed, repairs, decodeCaret);
    if (isCapabilityAction(decoded)) {
      repairs.add("wrap-bare-capability-action");
      return normalizeChatOutput({
        messages: [],
        actions: [normalizeCapabilityAction(decoded)],
        stateUpdates: [],
      });
    }
    const messages = typeof decoded.messages === "string"
      ? [decoded.messages]
      : Array.isArray(decoded.messages)
        ? decoded.messages
        : [];
    const output = normalizeChatOutput({
      ...decoded,
      messages: normalizeMessages(messages, repairs, { decodeCaret: false }),
    });
    return {
      ...output,
      actions: normalizeCapabilityActions(output.actions),
    };
  }
  return null;
}

export function normalizeModelChatOutput(text, {
  provider = "",
  model = "",
  purpose = "chat-output",
} = {}) {
  const rawText = String(text || "").trim();
  const repairs = new Set();
  const decodeCaret = shouldDecodeCaretOutput({ provider, model });
  let output = null;

  const parsed = parseJsonPayload(rawText);
  output = outputFromParsed(parsed, repairs, { decodeCaret });

  if (!output) {
    const recoveredAction = recoverMalformedCapabilityAction(rawText, repairs, { decodeCaret });
    if (recoveredAction) {
      output = normalizeChatOutput({
        messages: [],
        actions: [recoveredAction],
        stateUpdates: [],
      });
    }
  }

  if (!output) {
    const extracted = extractMessagesFromText(rawText);
    const messages = normalizeMessages(
      extracted.length ? extracted : [rawText],
      repairs,
      { decodeCaret },
    );
    if (messages.length !== extracted.length) repairs.add("drop-json-scaffold-line");
    if (extracted.length && /"?messages"?\s*:/i.test(rawText)) repairs.add("recover-malformed-chat-json");
    output = normalizeChatOutput({
      messages,
      actions: [],
      stateUpdates: [],
    });
  }

  const normalizedText = JSON.stringify(output);
  return {
    ok: true,
    provider: String(provider || ""),
    model: String(model || ""),
    purpose: String(purpose || ""),
    rawText,
    normalizedText,
    output,
    repairs: [...repairs],
  };
}
