import {
  assistantTextMessage,
  developerTextMessage,
  userTextMessage,
} from "../providers/prompt-messages.mjs";
import { mediaRefsFromEvent } from "../persona/context/semantic-transcript-store.mjs";

function valueOrNone(value) {
  const text = String(value || "").trim();
  return text || "无";
}

function section(title, value) {
  return [`【${title}】`, valueOrNone(value)].join("\n");
}

const TODAY_CHAT_REVIEW_PROVIDER_NAMES = new Set(["gpt", "deepseek", "gemini-api"]);
const XAI_BASE_STYLE_REVIEW_KEEP_RULES = new Set([6, 7]);

function providerName(provider) {
  return String(provider?.name || provider?.provider || provider?.providerName || "").toLowerCase();
}

function filterNumberedRules(text, keepRules) {
  const keep = keepRules instanceof Set ? keepRules : new Set(keepRules || []);
  if (!keep.size) return String(text || "").trim();
  const lines = String(text || "").split(/\r?\n/);
  const filtered = lines.filter((line) => {
    const match = line.match(/^(\d+)\.\s+/);
    return !match || keep.has(Number(match[1]));
  });
  return filtered.join("\n").trim();
}

export function providerBaseStyleReviewText(text, provider) {
  const value = String(text || "").trim();
  if (providerName(provider) !== "xai-oauth") return value;
  return filterNumberedRules(value, XAI_BASE_STYLE_REVIEW_KEEP_RULES);
}

function providerMessageId(event, index) {
  const raw = String(event?.id || index || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return raw ? `msg_agentyou_${raw}` : "";
}

export function formatMediaInputs(mediaInputs = []) {
  const lines = [];
  for (const media of Array.isArray(mediaInputs) ? mediaInputs : []) {
    const kind = String(media?.kind || "media").trim();
    const mediaPath = String(media?.mediaPath || media?.mediaUrl || media?.imagePath || media?.path || media?.url || "").trim();
    const mediaType = String(media?.mediaType || "").trim();
    if (!mediaPath) continue;
    lines.push(`- ${kind}${mediaType ? ` (${mediaType})` : ""}: ${mediaPath}`);
  }
  return lines.length ? lines.join("\n") : "无";
}

export function buildContextDeveloperMessages(context, {
  includeVoiceExamples = true,
  includePlan = false,
  includeCareHooks = false,
  includeBaseStyleReview = false,
  provider = null,
} = {}) {
  const messages = [];
  if (includeVoiceExamples) messages.push(developerTextMessage(section("VOICE_EXAMPLES", context.voiceExamplesText)));
  if (includePlan) messages.push(developerTextMessage(section("CURRENT_PLAN", context.planText)));
  if (includeCareHooks) messages.push(developerTextMessage(section("POSSIBLE_CARE_HOOKS", context.careHookText)));
  if (includeBaseStyleReview) messages.push(developerTextMessage(section("BASE_CHAT_REVIEW", providerBaseStyleReviewText(context.baseStyleReviewText, provider))));
  return messages;
}

export function buildVolatileContextDeveloperMessages(context, {
  includePlan = true,
  includeCareHooks = true,
  includeRollingSummary = true,
  includeWhereabouts = true,
  includeRelationshipTable = true,
  includeBaseStyleReview = true,
  includeStyleReview = true,
  provider = null,
} = {}) {
  const messages = [];
  if (includePlan) messages.push(developerTextMessage(section("CURRENT_PLAN", context.planText)));
  if (includeCareHooks) messages.push(developerTextMessage(section("POSSIBLE_CARE_HOOKS", context.careHookText)));
  if (includeRelationshipTable) messages.push(developerTextMessage(section("RELATIONSHIP_TABLE", context.relationshipTableText)));
  if (includeWhereabouts) messages.push(developerTextMessage(section("CURRENT_USER_STATE", context.userCurrentStateText)));
  if (includeRollingSummary) messages.push(developerTextMessage(section("ROLLING_SUMMARY", context.rollingSummary)));
  if (includeBaseStyleReview) messages.push(developerTextMessage(section("BASE_CHAT_REVIEW", providerBaseStyleReviewText(context.baseStyleReviewText, provider))));
  if (includeStyleReview) messages.push(developerTextMessage(section("TODAY_CHAT_REVIEW", context.styleReviewText)));
  return messages;
}

export function buildActivityContextMessages(context, { provider = null } = {}) {
  return [
    ...buildVolatileContextDeveloperMessages(context, {
      includePlan: true,
      includeCareHooks: true,
      includeRollingSummary: true,
      includeWhereabouts: true,
      includeRelationshipTable: true,
      includeBaseStyleReview: false,
      includeStyleReview: false,
      provider,
    }),
    ...semanticEventsToProviderMessages(context?.recentEvents, {
      omitImageOnlyPlaceholderText: true,
    }),
  ];
}

export function shouldIncludeTodayChatReviewForProvider(provider) {
  return TODAY_CHAT_REVIEW_PROVIDER_NAMES.has(String(provider?.name || "").toLowerCase());
}

function isImageOnlyPlaceholder(text) {
  return /^\[图片(?::|：)?\s*\]$/.test(String(text || "").trim());
}

export function semanticEventToProviderText(event, {
  includeMediaRefs = true,
  omitImageOnlyPlaceholderText = false,
} = {}) {
  const lines = [];
  const at = String(event?.at || "").trim();
  const mediaRefs = mediaRefsFromEvent(event);
  const rawText = String(event?.text || "").trim();
  const text = omitImageOnlyPlaceholderText && mediaRefs.some((media) => media.kind === "image") && isImageOnlyPlaceholder(rawText)
    ? ""
    : rawText;
  if (at) lines.push(`时间：${at}`);
  if (text) lines.push(text);
  if (!includeMediaRefs) return lines.join("\n").trim();
  for (const media of mediaRefs) {
    const label = media.kind === "image" ? "图片" : media.kind;
    lines.push(`[${label}: ${media.mediaPath}]`);
  }
  return lines.join("\n").trim();
}

export function semanticEventsToProviderMessages(events = [], options = {}) {
  const messages = [];
  let index = 0;
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.role !== "user" && event?.role !== "assistant") continue;
    const text = semanticEventToProviderText(event, options);
    if (!text) continue;
    index += 1;
    messages.push(event.role === "assistant"
      ? assistantTextMessage(text, providerMessageId(event, index))
      : userTextMessage(text));
  }
  return messages;
}

export function currentUserProviderMessage({ userText, mediaInputs = [] } = {}) {
  const hasImageInput = (Array.isArray(mediaInputs) ? mediaInputs : [])
    .some((media) => String(media?.kind || "image").trim() === "image");
  const text = hasImageInput && isImageOnlyPlaceholder(userText) ? "" : userText;
  return userTextMessage([
    section("CURRENT_USER_MESSAGE", text),
    section("CURRENT_MEDIA_INPUTS", formatMediaInputs(mediaInputs)),
  ].join("\n\n"));
}
