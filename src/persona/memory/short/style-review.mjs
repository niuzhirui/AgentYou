import path from "node:path";

import { paths } from "../../../core/config/project-paths.mjs";
import { appendTextFile, readJsonIfExists, readTextIfExists, writeJsonFile } from "../../../core/storage/text-file.mjs";
import { appendRunLog } from "../../../core/runtime/run-logger.mjs";
import { beijingIsoLike, beijingSemanticDateKey } from "../../../core/time/beijing-time.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../../../core/config/real-session.mjs";
import { loadPersona, renderPersonaInstructions } from "../../base/load-persona.mjs";
import { readTodayReviewEvents } from "../../context/transcript-read-model.mjs";
import { parseJsonPayload } from "../../../core/model-output/message-parser.mjs";
import { developerTextMessage, userTextMessage } from "../../../providers/prompt-messages.mjs";

const DEFAULT_MAX_TRANSCRIPT_CHARS = 40 * 1024;
const DEFAULT_VOICE_EXAMPLES_MAX_CHARS = 3 * 1024;
const STATIC_BASE_STYLE_REVIEW_PATH = path.join(paths.prompts, "memory", "long", "base_style_review.md");

function trimText(value, maxChars) {
  const text = String(value || "").trim();
  const max = Number(maxChars);
  if (!max || text.length <= max) return text;
  return text.slice(0, max).trim();
}

function section(title, value) {
  const text = String(value || "").trim();
  return [`【${title}】`, text || "无"].join("\n");
}

function renderRole(event) {
  return event?.role === "assistant" ? "优" : "用户";
}

function renderReviewTranscript(events = [], maxChars = DEFAULT_MAX_TRANSCRIPT_CHARS) {
  const lines = events
    .map((event) => {
      const text = String(event?.text || "").trim();
      if (!text) return "";
      const source = event?.source === "active-chat" ? "主动" : "被动";
      return `${event.at || ""} ${renderRole(event)}(${source}): ${text}`;
    })
    .filter(Boolean);
  const picked = [];
  let total = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    const next = total + line.length + 1;
    if (picked.length && next > maxChars) break;
    picked.unshift(line);
    total = next;
  }
  return picked.join("\n");
}

function latestAssistantEvent(events = []) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.role === "assistant") return events[index];
  }
  return null;
}

function normalizeReviewText(value) {
  const text = String(value || "").trim();
  if (!text || text === "无") return "无";
  if (text.includes("【TODAY_CHAT_REVIEW】")) return text;
  return `【TODAY_CHAT_REVIEW】\n${text}`;
}

function normalizeBaseReviewText(value) {
  const text = String(value || "").trim();
  if (!text || text === "无") return "无";
  if (text.includes("【BASE_CHAT_REVIEW】")) return text;
  return `【BASE_CHAT_REVIEW】\n${text}`;
}

function parseReviewOutput(text) {
  const parsed = parseJsonPayload(text);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return {
      reviewText: normalizeReviewText(parsed.reviewText),
      issueCount: Number.isFinite(Number(parsed.issueCount)) ? Number(parsed.issueCount) : null,
      notes: Array.isArray(parsed.notes) ? parsed.notes.map((note) => String(note || "").trim()).filter(Boolean).slice(0, 6) : [],
      raw: text,
    };
  }
  return {
    reviewText: normalizeReviewText(text),
    issueCount: null,
    notes: [],
    raw: text,
  };
}

async function appendStyleReviewHistory(entry, filePath = paths.chatStyleReviewHistory) {
  await appendTextFile(filePath, `${JSON.stringify({
    version: 1,
    updatedAt: entry.updatedAt,
    dateKey: entry.dateKey,
    sessionId: entry.sessionId,
    latestAssistantEventId: entry.latestAssistantEventId,
    latestAssistantAt: entry.latestAssistantAt,
    reviewText: entry.reviewText,
    issueCount: entry.issueCount,
    notes: entry.notes || [],
  })}\n`);
}

export async function readChatStyleReview({ filePath = paths.chatStyleReview } = {}) {
  return readJsonIfExists(filePath, null);
}

export async function readChatStyleReviewText({ filePath = paths.chatStyleReview, now = null, dateKey = "" } = {}) {
  const review = await readChatStyleReview({ filePath });
  const effectiveDateKey = String(dateKey || (now ? beijingSemanticDateKey(now) : "")).trim();
  if (review?.dateKey && effectiveDateKey && review.dateKey !== effectiveDateKey) return "无";
  return normalizeReviewText(review?.reviewText || "");
}

export async function readChatBaseStyleReviewText({ filePath = STATIC_BASE_STYLE_REVIEW_PATH } = {}) {
  return normalizeBaseReviewText(await readTextIfExists(filePath, ""));
}

export async function refreshChatStyleReview({
  sessionId = REAL_WEIXIN_SESSION_ID,
  provider,
  now = new Date(),
  outputPath = paths.chatStyleReview,
  transcriptPath = undefined,
  maxTranscriptChars = DEFAULT_MAX_TRANSCRIPT_CHARS,
  voiceExamplesMaxChars = DEFAULT_VOICE_EXAMPLES_MAX_CHARS,
  historyPath = paths.chatStyleReviewHistory,
  baseReviewPath = STATIC_BASE_STYLE_REVIEW_PATH,
} = {}) {
  if (!provider) throw new Error("refreshChatStyleReview requires provider.");
  const effectiveSessionId = resolveSessionId(sessionId);
  const dateKey = beijingSemanticDateKey(now);
  const previous = await readChatStyleReview({ filePath: outputPath });
  const previousForToday = previous?.dateKey === dateKey ? previous : null;
  const todayEvents = await readTodayReviewEvents({ sessionId: effectiveSessionId, now, filePath: transcriptPath });
  const latestAssistant = latestAssistantEvent(todayEvents);
  if (!latestAssistant) {
    return { ok: true, skipped: true, reason: "no-assistant-events", eventCount: todayEvents.length };
  }
  if (previousForToday?.latestAssistantEventId && previousForToday.latestAssistantEventId === latestAssistant.id) {
    return { ok: true, skipped: true, reason: "no-new-assistant-events", latestAssistantEventId: latestAssistant.id };
  }

  const [prompt, persona, voiceExamplesText, baseReviewText] = await Promise.all([
    readTextIfExists(path.join(paths.prompts, "memory", "short", "style_review.md")),
    loadPersona(),
    readTextIfExists(path.join(paths.prompts, "memory", "long", "voice_examples.md"), ""),
    readChatBaseStyleReviewText({ filePath: baseReviewPath }),
  ]);
  const transcript = renderReviewTranscript(todayEvents, maxTranscriptChars);
  const input = [
    developerTextMessage(section("IDENTITY_AND_STYLE", renderPersonaInstructions(persona, ["identity", "style"]))),
    developerTextMessage(section("VOICE_EXAMPLES", trimText(voiceExamplesText, voiceExamplesMaxChars))),
    userTextMessage(section("BASE_CHAT_REVIEW", baseReviewText)),
    userTextMessage(section("PREVIOUS_REVIEW", previousForToday?.reviewText || "无")),
    userTextMessage(section("TODAY_CHAT_TRANSCRIPT", transcript || "无")),
  ];
  const startedAt = Date.now();
  const result = await provider.generateText({
    purpose: "chat-style-review",
    instructions: [
      "Review AgentYou chat style drift. Output only JSON.",
      prompt.trim(),
    ].filter(Boolean).join("\n\n"),
    input,
  });
  if (!result.ok) throw new Error(result.error || "chat style review provider failed.");
  const parsed = parseReviewOutput(result.text);
  const entry = {
    version: 1,
    updatedAt: beijingIsoLike(now),
    dateKey,
    sessionId: effectiveSessionId,
    provider: result.provider || provider.name || "",
    durationMs: result.durationMs ?? Date.now() - startedAt,
    eventCount: todayEvents.length,
    assistantEventCount: todayEvents.filter((event) => event.role === "assistant").length,
    latestAssistantEventId: latestAssistant.id,
    latestAssistantAt: latestAssistant.at || "",
    transcriptChars: transcript.length,
    reviewText: parsed.reviewText,
    issueCount: parsed.issueCount,
    notes: parsed.notes,
    runDir: result.runDir || null,
  };
  await writeJsonFile(outputPath, entry);
  await appendStyleReviewHistory(entry, historyPath);
  await appendRunLog("chat_style_review_refreshed", {
    sessionId: effectiveSessionId,
    dateKey,
    eventCount: entry.eventCount,
    assistantEventCount: entry.assistantEventCount,
    latestAssistantAt: entry.latestAssistantAt,
    issueCount: entry.issueCount,
    durationMs: entry.durationMs,
  });
  return { ok: true, skipped: false, ...entry };
}
