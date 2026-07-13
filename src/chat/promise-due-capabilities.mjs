import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { REAL_WEIXIN_SESSION_ID } from "../core/config/real-session.mjs";
import { createForgePromptProvider } from "../providers/forge-prompt-provider.mjs";
import { createCapabilityRegistry } from "../tools/index.mjs";
import { chatCapabilityResultMode } from "../tools/catalog.mjs";
import { invokeImageGenerateWithRetry } from "../tools/image/image-retry-policy.mjs";
import { normalizeChatOutput } from "./chat-output.mjs";
import { renderToolTaskMessages } from "./tool-task-reply.mjs";
import { normalizeActions } from "./action-runner.mjs";

export async function resolvePromiseDueCapabilityActions({
  output,
  config = null,
  registry = null,
  provider = null,
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
} = {}) {
  const normalized = normalizeChatOutput(output);
  const passthroughActions = (Array.isArray(normalized.actions) ? normalized.actions : [])
    .filter((action) => !isGeneratedMediaCapabilityAction(action));
  const deliveryActions = [];
  let messages = normalized.messages;
  let image = null;
  let voice = null;
  const normalizedActions = normalizeActions(normalized.actions);
  const imageAction = normalizedActions
    .find((action) => action.capabilityId === "image.generate");
  if (imageAction) {
    image = await invokePromiseDueImageAction({
      action: imageAction,
      config,
      registry,
      promptRewriteProvider: provider,
      sessionId,
      channel,
    });
    if (image.ok) deliveryActions.push(image.deliveryAction);
    messages = await renderPromiseDueCapabilityMessages({
      messages,
      action: imageAction,
      capabilityId: "image.generate",
      result: image,
      mediaResult: image.result || null,
      isMedia: true,
      config,
      provider,
      sessionId,
      channel,
    });
  }

  const voiceAction = normalizedActions
    .find((action) => action.capabilityId === "voice.generate");
  if (voiceAction) {
    voice = await invokePromiseDueVoiceAction({
      action: voiceAction,
      config,
      registry,
      sessionId,
      channel,
    });
    if (voice.ok) deliveryActions.push(voice.deliveryAction);
    messages = await renderPromiseDueCapabilityMessages({
      messages,
      action: voiceAction,
      capabilityId: "voice.generate",
      result: voice,
      mediaResult: voice.result || null,
      isMedia: true,
      config,
      provider,
      sessionId,
      channel,
    });
  }
  return {
    output: normalizeChatOutput({
      ...normalized,
      messages,
      actions: [
        ...passthroughActions,
        ...deliveryActions,
      ],
    }),
    image,
    voice,
  };
}

function isGeneratedMediaCapabilityAction(action) {
  return action
    && typeof action === "object"
    && !Array.isArray(action)
    && action.type === "capability"
    && chatCapabilityResultMode(action.capabilityId) === "status-only-media";
}

async function renderPromiseDueCapabilityMessages({
  messages = [],
  action = null,
  capabilityId = "",
  result = null,
  mediaResult = null,
  isMedia = false,
  config = null,
  provider = null,
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
} = {}) {
  const previousMessages = (Array.isArray(messages) ? messages : [])
    .map((message) => String(message || "").trim())
    .filter(Boolean);
  const task = {
    id: `promise-due-${capabilityId}`,
    capabilityId,
    input: action?.input || {},
    reason: action?.reason || "promise-due",
    requestText: previousMessages.join("\n"),
    sessionId,
    channel,
    source: "promise-due",
  };
  const reply = await renderToolTaskMessages({
    task,
    result: {
      id: task.id,
      ok: Boolean(result?.ok),
      task,
      result: result?.result || null,
      error: result?.error || "",
    },
    ok: Boolean(result?.ok),
    mediaResult,
    isMedia,
    config,
    provider,
  });
  return reply.length ? reply : previousMessages;
}

async function invokePromiseDueImageAction({
  action,
  config = null,
  registry = null,
  promptRewriteProvider = null,
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
} = {}) {
  const forgePromptProvider = registry ? null : lazyForgePromptProvider(config);
  const capabilityRegistry = registry || createCapabilityRegistry({
    config,
    logger: { event: (event, payload = {}) => appendRunLog(event, payload) },
    promptProvider: promptRewriteProvider,
    forgePromptProvider,
  });
  const startedAt = Date.now();
  const image = await invokeImageGenerateWithRetry({
    registry: capabilityRegistry,
    input: action.input,
    context: {
      sessionId,
      channel,
      source: "promise-due",
      reason: action.reason || "promise-due-image",
    },
    logger: { event: (event, payload = {}) => appendRunLog(event, payload) },
    promptRewriteProvider,
  });
  if (image.ok) {
    const mediaUrl = String(image.result?.mediaUrl || image.result?.imagePath || "").trim();
    const deliveryAction = {
      type: "media",
      mediaKind: image.result?.deliveryMediaKind || "image",
      mediaUrl,
      sourceCapabilityId: "image.generate",
    };
    return {
      ok: true,
      capabilityAction: action,
      attempt: image.attempt,
      result: image.result,
      mediaUrl,
      mediaType: image.result?.mediaType || "",
      durationMs: Date.now() - startedAt,
      deliveryAction,
      action: deliveryAction,
    };
  }
  return {
    ok: false,
    capabilityAction: action,
    attempt: image.attempts,
    failureKind: image.failureKind,
    error: image.error,
    durationMs: Date.now() - startedAt,
  };
}

async function invokePromiseDueVoiceAction({
  action,
  config = null,
  registry = null,
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
} = {}) {
  const capabilityRegistry = registry || createCapabilityRegistry({
    config,
    logger: { event: (event, payload = {}) => appendRunLog(event, payload) },
  });
  const startedAt = Date.now();
  try {
    const result = await capabilityRegistry.invoke("voice.generate", action.input, {
      sessionId,
      channel,
      source: "promise-due",
      reason: action.reason || "promise-due-voice",
    });
    const mediaUrl = String(result?.mediaUrl || result?.audioPath || "").trim();
    if (!mediaUrl) throw new Error("voice.generate returned no audio path");
    const deliveryAction = {
      type: "media",
      mediaKind: "file",
      mediaUrl,
      sourceCapabilityId: "voice.generate",
    };
    return {
      ok: true,
      capabilityAction: action,
      result,
      mediaUrl,
      mediaType: result?.mediaType || "",
      durationMs: Date.now() - startedAt,
      deliveryAction,
      action: deliveryAction,
    };
  } catch (error) {
    return {
      ok: false,
      capabilityAction: action,
      error: String(error?.message || error),
      durationMs: Date.now() - startedAt,
    };
  }
}

function lazyForgePromptProvider(config) {
  return {
    generateText: async (...args) => {
      const forgeProvider = await createForgePromptProvider(config);
      return forgeProvider.generateText(...args);
    },
  };
}
