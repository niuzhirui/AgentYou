import { createForgePromptProvider } from "../providers/forge-prompt-provider.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../core/config/real-session.mjs";
import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { buildActiveImagePrompt, judgeActiveImageFit } from "./active-image-prompt.mjs";
import { createCapabilityRegistry } from "../tools/index.mjs";
import { invokeImageGenerateWithRetry } from "../tools/image/image-retry-policy.mjs";

export async function createActiveImageDelivery({
  provider,
  config = null,
  registry = null,
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
  context,
  body,
  imageType,
  now = new Date(),
} = {}) {
  sessionId = resolveSessionId(sessionId);
  let promptResult = null;
  const startedAt = Date.now();
  try {
    const bodyText = String(body || "");
    const gate = await judgeActiveImageFit({
      provider,
      body: bodyText,
      now,
    });
    await appendRunLog("active_chat_image_gate", {
      sessionId,
      channel,
      imageType,
      allowed: gate.allowed === true,
      reason: gate.reason || "",
      body: bodyText,
      provider: gate.provider || "",
      model: gate.model || "",
      usage: gate.usage || null,
      durationMs: gate.durationMs || 0,
      runDir: gate.runDir || null,
      rawText: gate.rawText || "",
    });
    if (!gate.allowed) {
      await appendRunLog("active_chat_image_skipped", {
        sessionId,
        channel,
        imageType,
        reason: "image-gate",
        gateReason: gate.reason || "",
        body: bodyText,
        gateProvider: gate.provider || "",
        gateModel: gate.model || "",
        gateUsage: gate.usage || null,
        gateDurationMs: gate.durationMs || 0,
        gateRunDir: gate.runDir || null,
        gateRawText: gate.rawText || "",
        durationMs: Date.now() - startedAt,
      });
      return {
        ok: false,
        skipped: true,
        reason: "image-gate",
        gate,
        imageType,
        prompt: "",
        caption: "",
        promptProvider: null,
        promptDurationMs: 0,
        promptRunDir: null,
        error: "",
        durationMs: Date.now() - startedAt,
        action: null,
      };
    }
    promptResult = await buildActiveImagePrompt({
      provider,
      body,
      imageType,
      persona: context.persona,
      now,
    });
    const forgePromptProvider = registry ? null : lazyForgePromptProvider(config);
    const capabilityRegistry = registry || createCapabilityRegistry({
      config,
      logger: { event: (event, payload = {}) => appendRunLog(event, payload) },
      promptProvider: provider,
      forgePromptProvider,
    });
    const image = await invokeImageGenerateWithRetry({
      registry: capabilityRegistry,
      input: {
        prompt: promptResult.prompt,
      },
      context: {
        sessionId,
        channel,
        source: "active-chat",
        reason: "active-chat-image",
      },
      logger: { event: (event, payload = {}) => appendRunLog(event, payload) },
      promptRewriteProvider: provider,
    });
    if (!image.ok) throw new Error(image.error);
    const mediaUrl = String(image.result?.mediaUrl || image.result?.imagePath || "").trim();
    return {
      ok: true,
      imageType,
      gate,
      prompt: promptResult.prompt,
      caption: promptResult.caption,
      promptProvider: promptResult.provider,
      promptModel: promptResult.model || "",
      promptUsage: promptResult.usage || null,
      promptDurationMs: promptResult.durationMs,
      promptRunDir: promptResult.runDir,
      result: image.result,
      attempt: image.attempt,
      durationMs: Date.now() - startedAt,
      action: {
        type: "media",
        mediaKind: image.result?.deliveryMediaKind || "image",
        mediaUrl,
        sourceCapabilityId: "image.generate",
      },
    };
  } catch (error) {
    const message = String(error?.message || error);
    await appendRunLog("active_chat_image_failed", {
      sessionId,
      channel,
      imageType,
      error: message,
      prompt: promptResult?.prompt || "",
      durationMs: Date.now() - startedAt,
    });
    return {
      ok: false,
      imageType,
      prompt: promptResult?.prompt || "",
      caption: promptResult?.caption || "",
      promptProvider: promptResult?.provider || null,
      promptDurationMs: promptResult?.durationMs || 0,
      promptRunDir: promptResult?.runDir || null,
      error: message,
      durationMs: Date.now() - startedAt,
      action: null,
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
