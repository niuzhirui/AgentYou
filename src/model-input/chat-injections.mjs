import { renderChatAbilityBriefs, renderChatOutputFormat } from "../tools/catalog.mjs";
import { developerTextMessage, userTextMessage } from "../providers/prompt-messages.mjs";
import { renderPersonaInstructions } from "../persona/base/load-persona.mjs";
import {
  buildContextDeveloperMessages,
  buildVolatileContextDeveloperMessages,
  currentUserProviderMessage,
  formatMediaInputs,
  providerBaseStyleReviewText,
  semanticEventsToProviderMessages,
  shouldIncludeTodayChatReviewForProvider,
} from "./provider-input.mjs";

export const CHAT_MOTIVATION = Object.freeze({
  passiveReply: "passive_reply",
  activeCheck: "active_check",
  promiseDue: "promise_due",
});

function textChars(text) {
  return [...String(text || "")].length;
}

function estimateTokens(chars) {
  return Math.ceil(chars / 2);
}

function percent(part, total) {
  if (!total) return "0.0%";
  return `${((part / total) * 100).toFixed(1)}%`;
}

export function buildChatInstructions({ taskInstructions, context, provider }) {
  return [
    String(taskInstructions || "").trim(),
    renderPersonaInstructions(context.persona, { provider }),
  ].filter(Boolean).join("\n\n");
}

function activeTaskText({ force = false, forcePrompt = "" } = {}) {
  const forcePromptText = String(forcePrompt || "").trim();
  const task = force
    ? "【TASK】\n这次已经决定要主动发消息。根据当前计划、可能话题和真实对话历史，直接生成一条主动消息；不要再判断是否需要主动发。"
    : "【TASK】\n根据当前计划、可能话题和真实对话历史，判断此刻是否需要主动发消息；如果需要，生成输出。";
  return forcePromptText
    ? [task, "", "【强制触发补充】", forcePromptText].join("\n")
    : task;
}

function promiseDueTaskText({ taskInstruction = "" } = {}) {
  return [
    "【TASK】",
    String(taskInstruction || "").trim(),
  ].join("\n");
}

function buildPassiveInput({ userText, mediaInputs = [], context, provider = null, includeStyleReview = true }) {
  return [
    ...buildContextDeveloperMessages(context, { provider }),
    developerTextMessage(["【CHAT_OUTPUT_FORMAT】", renderChatOutputFormat()].join("\n")),
    developerTextMessage(["【AVAILABLE_ABILITIES】", renderChatAbilityBriefs()].join("\n")),
    developerTextMessage(["【ROLLING_SUMMARY】", context.rollingSummary || "无"].join("\n")),
    ...semanticEventsToProviderMessages(context.recentEvents, {
      omitImageOnlyPlaceholderText: true,
    }),
    ...buildVolatileContextDeveloperMessages(context, { includeRollingSummary: false, includeStyleReview, provider }),
    currentUserProviderMessage({ userText, mediaInputs }),
  ];
}

function buildActiveInput({
  context,
  provider = null,
  taskText,
  includeStyleReview = true,
} = {}) {
  return [
    ...buildContextDeveloperMessages(context, { includeMemory: false, provider }),
    developerTextMessage(["【ROLLING_SUMMARY】", context.rollingSummary || "无"].join("\n")),
    ...semanticEventsToProviderMessages(context.recentEvents, {
      includeMediaRefs: false,
      omitImageOnlyPlaceholderText: true,
    }),
    ...buildVolatileContextDeveloperMessages(context, { includeMemory: false, includeRollingSummary: false, includeStyleReview, provider }),
    userTextMessage(taskText),
  ];
}

export function buildChatProviderRequest({
  motivation,
  taskInstructions,
  context,
  provider = null,
  userText = "",
  mediaInputs = [],
  force = false,
  forcePrompt = "",
  taskInstruction = "",
} = {}) {
  const includeStyleReview = shouldIncludeTodayChatReviewForProvider(provider);
  if (motivation === CHAT_MOTIVATION.passiveReply) {
    return {
      instructions: [
        "Generate AgentYou passive chat output. Output only JSON.",
        buildChatInstructions({ taskInstructions, context, provider }),
      ].filter(Boolean).join("\n\n"),
      input: buildPassiveInput({
        userText,
        mediaInputs,
        context,
        provider,
        includeStyleReview,
      }),
    };
  }
  if (motivation === CHAT_MOTIVATION.activeCheck) {
    const personaInstructions = renderPersonaInstructions(context.persona, { provider });
    return {
      instructions: [
        "Generate AgentYou active chat output. Output only JSON.",
        String(taskInstructions || "").trim(),
        personaInstructions,
      ].filter(Boolean).join("\n\n"),
      input: buildActiveInput({
        context,
        provider,
        taskText: activeTaskText({ force, forcePrompt }),
        includeStyleReview,
      }),
    };
  }
  if (motivation === CHAT_MOTIVATION.promiseDue) {
    const personaInstructions = renderPersonaInstructions(context.persona, { provider });
    return {
      instructions: [
        "Generate AgentYou active chat output. Output only JSON.",
        String(taskInstructions || "").trim(),
        personaInstructions,
      ].filter(Boolean).join("\n\n"),
      input: buildActiveInput({
        context,
        provider,
        taskText: promiseDueTaskText({ taskInstruction }),
        includeStyleReview,
      }),
    };
  }
  throw new Error(`Unsupported chat injection motivation: ${motivation}`);
}

export function buildChatTokenSizeReport({ taskInstructions, userText, mediaInputs = [], context, provider }) {
  const bottomText = [
    buildChatInstructions({ taskInstructions, context, provider }),
    "",
    "【VOICE_EXAMPLES】",
    context.voiceExamplesText || "无",
    "",
    "【CHAT_OUTPUT_FORMAT】",
    renderChatOutputFormat(),
    "",
    "【AVAILABLE_ABILITIES】",
    renderChatAbilityBriefs(),
    "",
    "【CURRENT_PLAN】",
    context.planText || "无",
    "",
    "【POSSIBLE_CARE_HOOKS】",
    context.careHookText || "无",
    "",
    "【ROLLING_SUMMARY】",
    context.rollingSummary || "无",
    "",
    "【CURRENT_USER_STATE】",
    context.userCurrentStateText || "无",
    "",
    "【BASE_CHAT_REVIEW】",
    providerBaseStyleReviewText(context.baseStyleReviewText, provider) || "无",
    "",
    "【TODAY_CHAT_REVIEW】",
    context.styleReviewText || "无",
  ].join("\n");
  const contextText = [
    "【RECENT_SEMANTIC_CONTEXT】",
    context.recentText || "无",
    "",
    "【CURRENT_USER_MESSAGE】",
    userText,
    "",
    "【CURRENT_MEDIA_INPUTS】",
    formatMediaInputs(mediaInputs),
  ].join("\n");
  const bottomChars = textChars(bottomText);
  const contextChars = textChars(contextText);
  const totalChars = bottomChars + contextChars;
  return {
    bottomChars,
    contextChars,
    totalChars,
    estimatedTokens: estimateTokens(totalChars),
    bubbles: [[
      `input_tokens：${estimateTokens(totalChars).toLocaleString("en-US")}`,
      `上下文: ${percent(contextChars, totalChars)}`,
      `底层: ${percent(bottomChars, totalChars)}`,
    ].join("\n")],
  };
}
