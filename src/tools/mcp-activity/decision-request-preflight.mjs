import { createHash } from "node:crypto";

const NORMAL_MAX_INSTRUCTIONS_CHARS = 24_000;
const COMPACT_MAX_INSTRUCTIONS_CHARS = 14_000;
const NORMAL_MAX_MESSAGE_CHARS = 32_000;
const COMPACT_MAX_MESSAGE_CHARS = 16_000;
const NORMAL_MAX_TOTAL_CHARS = 72_000;
const COMPACT_MAX_TOTAL_CHARS = 42_000;

const ALLOWED_ROLES = new Set(["user", "assistant", "developer", "system"]);
const TEXT_PART_TYPES = new Set(["input_text", "output_text", "text"]);

function cleanText(value) {
  return String(value || "")
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, "")
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
}

function truncateText(text, maxChars) {
  const value = cleanText(text);
  const max = Math.max(1, Number(maxChars) || 1);
  if (value.length <= max) return { text: value, truncated: false };
  return {
    text: `${value.slice(0, max).trim()}\n\n[内容过长，已由 mcp_activity 预检截断]`,
    truncated: true,
  };
}

function textFingerprint(text) {
  return createHash("sha256").update(String(text || "")).digest("hex").slice(0, 16);
}

function textLengthFromContent(content) {
  return (Array.isArray(content) ? content : [])
    .filter((part) => TEXT_PART_TYPES.has(part?.type))
    .reduce((sum, part) => sum + String(part.text || "").length, 0);
}

export function summarizeMcpActivityDecisionRequest(request = {}) {
  const input = Array.isArray(request.input) ? request.input : [];
  const messages = input.map((message, index) => {
    const content = Array.isArray(message?.content) ? message.content : [];
    const text = content
      .filter((part) => TEXT_PART_TYPES.has(part?.type))
      .map((part) => String(part.text || ""))
      .join("\n");
    return {
      index,
      role: String(message?.role || ""),
      contentPartCount: content.length,
      textChars: text.length,
      imagePartCount: content.filter((part) => part?.type === "input_image").length,
      textSha256: textFingerprint(text),
    };
  });
  const instructions = String(request.instructions || "");
  return {
    purpose: String(request.purpose || ""),
    instructionsChars: instructions.length,
    instructionsSha256: textFingerprint(instructions),
    inputMessageCount: messages.length,
    inputTextChars: messages.reduce((sum, item) => sum + item.textChars, 0),
    totalTextChars: instructions.length + messages.reduce((sum, item) => sum + item.textChars, 0),
    messages,
  };
}

export function prepareMcpActivityDecisionRequest(request = {}, { compact = false } = {}) {
  const fixes = [];
  const maxInstructionsChars = compact ? COMPACT_MAX_INSTRUCTIONS_CHARS : NORMAL_MAX_INSTRUCTIONS_CHARS;
  const maxMessageChars = compact ? COMPACT_MAX_MESSAGE_CHARS : NORMAL_MAX_MESSAGE_CHARS;
  const maxTotalChars = compact ? COMPACT_MAX_TOTAL_CHARS : NORMAL_MAX_TOTAL_CHARS;

  const prepared = {
    ...request,
    purpose: cleanText(request.purpose) || "mcp-activity-loop",
  };
  if (prepared.purpose !== request.purpose) fixes.push("normalize-purpose");

  const instructions = truncateText(request.instructions, maxInstructionsChars);
  prepared.instructions = instructions.text;
  if (instructions.truncated) fixes.push("trim-instructions");
  if (prepared.instructions !== String(request.instructions || "").trim()) fixes.push("clean-instructions");

  const rawInput = Array.isArray(request.input) ? request.input : [];
  if (!Array.isArray(request.input)) fixes.push("coerce-input-array");
  prepared.input = rawInput.map((message) => {
    const role = ALLOWED_ROLES.has(String(message?.role || "").trim())
      ? String(message.role).trim()
      : "user";
    if (role !== String(message?.role || "")) fixes.push("normalize-message-role");
    const rawContent = Array.isArray(message?.content)
      ? message.content
      : [{ type: "input_text", text: String(message?.content || "") }];
    if (!Array.isArray(message?.content)) fixes.push("coerce-message-content");
    const content = rawContent.map((part) => {
      if (TEXT_PART_TYPES.has(part?.type)) {
        const truncated = truncateText(part.text, maxMessageChars);
        if (truncated.truncated) fixes.push("trim-message-text");
        if (truncated.text !== String(part.text || "").trim()) fixes.push("clean-message-text");
        return {
          ...part,
          type: part.type === "text" ? "input_text" : part.type,
          text: truncated.text,
        };
      }
      if (part?.type === "input_image") return part;
      fixes.push("drop-unsupported-content-part");
      return null;
    }).filter(Boolean);
    return { ...message, role, content };
  }).filter((message) => {
    const keep = textLengthFromContent(message.content) > 0 || message.content.some((part) => part?.type === "input_image");
    if (!keep) fixes.push("drop-empty-message");
    return keep;
  });

  if (!prepared.input.length) {
    fixes.push("add-empty-user-message");
    prepared.input.push({ role: "user", content: [{ type: "input_text", text: "无" }] });
  }

  let totalChars = summarizeMcpActivityDecisionRequest(prepared).totalTextChars;
  if (totalChars > maxTotalChars) {
    fixes.push("trim-total-text");
    for (let index = prepared.input.length - 1; index >= 0 && totalChars > maxTotalChars; index -= 1) {
      const message = prepared.input[index];
      for (const part of message.content) {
        if (!TEXT_PART_TYPES.has(part?.type)) continue;
        const overBy = totalChars - maxTotalChars;
        const target = Math.max(1000, String(part.text || "").length - overBy - 500);
        const truncated = truncateText(part.text, target);
        part.text = truncated.text;
        totalChars = summarizeMcpActivityDecisionRequest(prepared).totalTextChars;
        if (totalChars <= maxTotalChars) break;
      }
    }
  }

  return {
    request: prepared,
    fixes: [...new Set(fixes)],
    compact,
    summary: summarizeMcpActivityDecisionRequest(prepared),
  };
}
