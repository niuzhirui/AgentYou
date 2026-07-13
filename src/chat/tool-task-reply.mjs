import path from "node:path";

import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { readTextIfExists } from "../core/storage/text-file.mjs";
import { paths } from "../core/config/project-paths.mjs";
import { buildAgentContext } from "../model-input/context-reader.mjs";
import {
  buildContextDeveloperMessages,
  buildVolatileContextDeveloperMessages,
  semanticEventsToProviderMessages,
} from "../model-input/provider-input.mjs";
import { chatCapabilityResultMode } from "../tools/catalog.mjs";
import { renderPersonaInstructions } from "../persona/base/load-persona.mjs";
import { userTextMessage } from "../providers/prompt-messages.mjs";
import { splitChatBubbles } from "./bubble-splitter.mjs";
import { normalizeModelChatOutput } from "./model-output-normalizer.mjs";

export async function renderToolTaskMessages({ task, result, ok, mediaResult, isMedia, config = {}, provider = null }) {
  const capabilityResult = result?.result || null;
  const body = renderCapabilityFallback({
    capabilityId: task.capabilityId,
    ok,
    result: capabilityResult,
    error: result?.error || capabilityResult?.error || "",
    mediaResult,
    isMedia,
  });
  const modelReply = await generateTextCapabilityReply({
    task,
    result: capabilityResult,
    ok,
    mediaResult,
    isMedia,
    error: result?.error || capabilityResult?.error || "",
    fallbackText: body,
    config,
    provider,
  });
  const messages = (modelReply.length ? modelReply : [body])
    .map((item) => String(item || "").trim())
    .filter(Boolean);
  return splitChatBubbles({ messages }).messages;
}

async function generateTextCapabilityReply({ task, result, ok = false, mediaResult = null, isMedia = false, error = "", fallbackText = "", config = {}, provider = null } = {}) {
  if (!provider?.generateText) return [];
  const startedAt = Date.now();
  try {
    const context = await buildAgentContext({ sessionId: task.sessionId, careHookOptions: config?.careHooks });
    const instructions = await readTextIfExists(path.join(paths.prompts, "chat", "tool_result_reply.md"));
    const response = await provider.generateText({
      purpose: "tool-task-result-reply",
      instructions: [
        "Generate AgentYou tool result reply. Output only JSON.",
        String(instructions || "").trim(),
        renderPersonaInstructions(context.persona, { provider }),
      ].filter(Boolean).join("\n\n"),
      input: [
        ...buildContextDeveloperMessages(context, { provider }),
        ...semanticEventsToProviderMessages(context.recentEvents, { omitImageOnlyPlaceholderText: true }),
        ...buildVolatileContextDeveloperMessages(context, { provider }),
        userTextMessage(renderTextCapabilityReplyInput({ task, result, ok, mediaResult, isMedia, error, fallbackText })),
      ],
    });
    if (!response?.ok) throw new Error(response?.error || "tool result reply failed");
    const normalized = normalizeModelChatOutput(response.text, {
      provider: response.provider || provider.name || "",
      model: response.model || provider.model || "",
      purpose: "tool-task-result-reply",
    });
    await appendRunLog("tool_task_result_reply_generated", {
      toolTaskId: task.id,
      capabilityId: task.capabilityId,
      provider: response.provider || provider.name || "",
      model: response.model || provider.model || "",
      durationMs: Date.now() - startedAt,
      usage: response.usage || null,
      messageCount: normalized.output.messages.length,
    });
    return normalized.output.messages;
  } catch (error) {
    await appendRunLog("tool_task_result_reply_failed", {
      toolTaskId: task?.id || null,
      capabilityId: task?.capabilityId || "",
      error: String(error?.message || error),
      durationMs: Date.now() - startedAt,
    });
    return [];
  }
}

function renderTextCapabilityReplyInput({ task, result, ok, mediaResult, isMedia, error, fallbackText }) {
  const statusOnlyMediaReply = isGeneratedMediaCapability(task?.capabilityId);
  return [
    "【ORIGINAL_USER_MESSAGE】",
    String(task?.requestText || "").trim() || "无",
    "",
    "【CAPABILITY_ID】",
    String(task?.capabilityId || "").trim(),
    "",
    "【CAPABILITY_REASON】",
    statusOnlyMediaReply ? generatedMediaLabel(task?.capabilityId) : String(task?.reason || "").trim() || "无",
    "",
    "【CAPABILITY_INPUT】",
    statusOnlyMediaReply ? "媒体生成参数已由能力执行完成" : compactJson(task?.input || {}, 3000),
    "",
    "【CAPABILITY_STATUS】",
    ok ? "ok" : "failed",
    "",
    "【CAPABILITY_RESULT】",
    statusOnlyMediaReply ? generatedMediaStatusText(task?.capabilityId, ok) : compactJson(result || {}, 8000),
    "",
    "【CAPABILITY_MEDIA】",
    statusOnlyMediaReply ? generatedMediaDeliveryText(task?.capabilityId, ok, mediaResult) : isMedia ? compactJson(mediaResult || {}, 3000) : "无",
    "",
    "【CAPABILITY_ERROR】",
    statusOnlyMediaReply ? ok ? "无" : "生成失败" : String(error || "").trim() || "无",
    "",
    "【FALLBACK_RESULT_TEXT】",
    String(fallbackText || "").trim() || "无",
  ].join("\n");
}

function isGeneratedMediaCapability(capabilityId) {
  return chatCapabilityResultMode(capabilityId) === "status-only-media";
}

function generatedMediaLabel(capabilityId) {
  if (capabilityId === "voice.generate") return "生成语音";
  return "生成图片";
}

function generatedMediaStatusText(capabilityId, ok) {
  return `${generatedMediaLabel(capabilityId)}${ok ? "成功" : "失败"}。`;
}

function generatedMediaDeliveryText(capabilityId, ok, mediaResult = null) {
  if (!ok) return "无";
  const mediaPath = String(mediaResult?.mediaUrl || mediaResult?.imagePath || mediaResult?.audioPath || "").trim();
  return capabilityId === "voice.generate"
    ? compactJson({ kind: "voice", mediaPath, mediaType: mediaResult?.mediaType || "" }, 1000)
    : compactJson({ kind: "image", mediaPath, mediaType: mediaResult?.mediaType || "" }, 1000);
}

function renderCapabilityFallback({ capabilityId, ok, result, error, mediaResult, isMedia }) {
  if (!ok) {
    if (capabilityId === "mcp_activity" && result?.outcome === "blocked") {
      return renderCapabilityTextResult(capabilityId, result);
    }
    return defaultCapabilityFailureMessage(capabilityId, error);
  }
  if (isMedia) return defaultMediaSuccessMessage(capabilityId, mediaResult);
  return renderCapabilityTextResult(capabilityId, result);
}

function renderCapabilityTextResult(capabilityId, value) {
  if (capabilityId === "mcp_activity") return compactMessages(value?.messages, 2400) || compactText(value?.text || "", 2400) || "玩到这里了。";
  if (capabilityId === "weather.lookup") return compactText(value?.summary || "", 1000) || compactJson(value, 1200);
  if (capabilityId === "xhs.search") return renderSearchResults(value, "小红书");
  if (capabilityId === "zhihu.search") return renderSearchResults(value, "知乎");
  if (capabilityId === "codex.run") return compactMessages(value?.messages, 3000) || compactText(value?.text || "", 3000) || compactJson(value, 3000);
  return compactText(value?.text || value?.summary || "", 1200) || compactJson(value, 1200) || "处理好了。";
}

function renderSearchResults(value, label) {
  const query = String(value?.query || "").trim();
  const items = Array.isArray(value?.results) ? value.results : [];
  if (!items.length) return query ? `${label}没查到太有用的结果：${query}` : `${label}没查到太有用的结果。`;
  const lines = [];
  if (query) lines.push(`${label}查到这些：${query}`);
  for (const item of items.slice(0, 5)) {
    const title = compactText(item?.title || item?.searchTitle || item?.questionTitle || item?.author || "无标题", 80);
    const content = compactText(item?.content || item?.searchContent || item?.summary || item?.text || "", 140);
    const url = compactText(item?.url || "", 180);
    lines.push([`- ${title}`, content, url].filter(Boolean).join("\n  "));
  }
  return lines.join("\n");
}

function compactText(value, maxChars) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  const max = Math.max(1, Number(maxChars) || 1000);
  return text.length > max ? `${text.slice(0, max).trim()}...` : text;
}

function compactMessages(messages, maxChars) {
  const text = (Array.isArray(messages) ? messages : [])
    .map((item) => String(item || "").trim())
    .filter(Boolean)
    .join("\n");
  return compactText(text, maxChars);
}

function compactJson(value, maxChars) {
  try {
    return compactText(JSON.stringify(value), maxChars);
  } catch {
    return "";
  }
}

function defaultMediaSuccessMessage(capabilityId) {
  if (capabilityId === "voice.generate") return "录好了。";
  return "拍好了。";
}

function defaultMediaFailureMessage(capabilityId) {
  if (capabilityId === "voice.generate") return "刚才那段语音还是没出来，我先跟你说一声。";
  return "刚才那张还是没出来，我先跟你说一声。";
}

function defaultCapabilityFailureMessage(capabilityId) {
  if (capabilityId === "weather.lookup") return "刚才天气没查出来，我先跟你说一声。";
  if (capabilityId === "xhs.search") return "刚才小红书没查出来，我先跟你说一声。";
  if (capabilityId === "zhihu.search") return "刚才知乎没查出来，我先跟你说一声。";
  if (capabilityId === "mcp_activity") return "刚才那个 MCP 活动没跑出来，我先跟你说一声。";
  if (capabilityId === "codex.run") return "刚才那个复杂任务没跑出来，我先跟你说一声。";
  return defaultMediaFailureMessage(capabilityId);
}
