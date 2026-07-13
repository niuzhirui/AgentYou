import { normalizeChatOutput } from "./chat-output.mjs";
import { splitChatBubbles } from "./bubble-splitter.mjs";
import { createProvider } from "../providers/provider.mjs";
import { resolveProviderSelection } from "../providers/provider-state.mjs";
import { beijingIsoLike } from "../core/time/beijing-time.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../core/config/real-session.mjs";
import { appendSemanticEvent } from "../persona/context/semantic-transcript-store.mjs";
import { chooseActiveImageType } from "./active-image-prompt.mjs";
import { queuePromisesFromReply } from "../persona/memory/short/promise-check.mjs";
import { runActiveProviderTurn } from "./active-provider-turn.mjs";
import { applyActiveRepeatGuard } from "./active-repeat-guard.mjs";
import { resolvePromiseDueCapabilityActions } from "./promise-due-capabilities.mjs";
import { createActiveImageDelivery } from "./active-image-delivery.mjs";
import { modelUsageEntry } from "../providers/usage-log.mjs";
import {
  mergeProviderResultWithSelfCheck,
  runDeepSeekOutputSelfCheck,
} from "./output-self-check.mjs";

function emptyActiveResult({ provider, force, withImage, imageType, reason, now }) {
  return {
    ok: true,
    type: "active-chat",
    provider: provider?.name || "",
    providerName: provider?.name || "",
    durationMs: 0,
    output: normalizeChatOutput({ messages: [], actions: [], stateUpdates: [] }),
    runDir: null,
    image: null,
    quality: {
      checked: false,
      skipped: true,
      reason: "quality-check-not-configured",
      failedReasons: [],
      rewrote: false,
    },
    promiseCheck: null,
    meta: {
      mode: "normal",
      force,
      withImage,
      imageType: imageType || "",
      currentUserMessage: "",
      generatedAt: beijingIsoLike(now),
      skippedReason: reason,
    },
  };
}
function activeSelfCheckTriggerText({ mode = "normal", forcePromptText = "", taskInstruction = "" } = {}) {
  const lines = [
    "当前没有新的用户消息；这是优主动发起的一轮聊天。",
  ];
  if (mode === "promise_due") {
    lines.push("本轮来自约定/提醒触发。");
    if (taskInstruction) lines.push(`触发任务：${taskInstruction}`);
  } else if (forcePromptText) {
    lines.push(`强制触发补充：${forcePromptText}`);
  }
  return lines.join("\n");
}

function mergeQualityWithSelfCheck(baseQuality, selfCheckQuality) {
  const base = baseQuality || {};
  const selfCheck = selfCheckQuality || {};
  if (!selfCheck.checked || selfCheck.skipped) return baseQuality;
  if (base.skipped && base.reason === "quality-check-not-configured") return selfCheckQuality;
  return {
    ...base,
    checked: Boolean(base.checked || selfCheck.checked),
    skipped: false,
    reason: [base.reason, selfCheck.reason].filter(Boolean).join("+"),
    failedReasons: [
      ...(Array.isArray(base.failedReasons) ? base.failedReasons : []),
      ...(Array.isArray(selfCheck.failedReasons) ? selfCheck.failedReasons : []),
    ],
    rewrote: Boolean(base.rewrote || selfCheck.rewrote),
    outputSelfCheck: selfCheck.outputSelfCheck || null,
  };
}
export async function runActiveChat({
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
  provider = null,
  config = null,
  registry = null,
  force = false,
  forcePrompt = "",
  withImage = false,
  imageType = "",
  promiseTask = "",
  now = new Date(),
  random = Math.random,
} = {}) {
  sessionId = resolveSessionId(sessionId);
  provider ||= await createProvider(config, { scope: "chat" });
  const selectedImageType = withImage ? (imageType || chooseActiveImageType(random)) : "";
  const mode = promiseTask ? "promise_due" : "normal";
  const forcePromptText = String(forcePrompt || "").trim();
  let taskInstruction = String(promiseTask || "").trim();
  const providerTurn = await runActiveProviderTurn({
    provider,
    config,
    sessionId,
    channel,
    now,
    mode,
    force,
    forcePromptText,
    taskInstruction,
  });
  let result = providerTurn.result;
  const context = providerTurn.context;
  const usageBreakdown = providerTurn.usageBreakdown;
  let output = providerTurn.output;
  let quality = {
    checked: false,
    skipped: true,
    reason: "quality-check-not-configured",
    failedReasons: [],
    rewrote: false,
  };
  if (mode === "normal" && output.messages.length > 0) {
    const repeatGuard = await applyActiveRepeatGuard({
      provider,
      context,
      sessionId,
      output,
    });
    output = repeatGuard.output;
    quality = repeatGuard.quality;
  }
  if (output.messages.length > 0) {
    const selfCheck = await runDeepSeekOutputSelfCheck({
      provider,
      userText: activeSelfCheckTriggerText({ mode, forcePromptText, taskInstruction }),
      output,
      context,
      purpose: mode === "promise_due" ? "active-chat-promise-output-self-check" : "active-chat-output-self-check",
      conversationMode: "active",
    });
    output = splitChatBubbles(selfCheck.output);
    quality = mergeQualityWithSelfCheck(quality, selfCheck.quality);
    if (selfCheck.providerResult) usageBreakdown.push(modelUsageEntry("active-chat-output-self-check", selfCheck.providerResult, { provider: selfCheck.providerResult?.provider || provider?.name || "" }));
    result = mergeProviderResultWithSelfCheck(result, selfCheck.providerResult);
  }
  let image = null;
  if (mode === "promise_due") {
    const resolved = await resolvePromiseDueCapabilityActions({
      output,
      config,
      registry,
      provider,
      sessionId,
      channel,
    });
    output = resolved.output;
    image = resolved.image;
  }
  if (withImage && output.messages.length > 0 && !image) {
    image = await createActiveImageDelivery({
      provider,
      config,
      registry,
      sessionId,
      channel,
      context,
      body: output.messages.join("\n"),
      imageType: selectedImageType,
      now,
    });
    if (image.ok && image.action) {
      output.actions = [
        ...(Array.isArray(output.actions) ? output.actions : []),
        image.action,
      ];
    }
  }
  if (output.messages.length > 0) {
    return {
      ok: true,
      type: "active-chat",
      provider: result.provider,
      providerName: provider.name,
      model: result.model || "",
      usage: result.usage || null,
      usageBreakdown,
      durationMs: result.durationMs,
      output,
      runDir: result.runDir,
      image,
      quality,
      promiseCheck: null,
      meta: {
        mode,
        force,
        forcePrompt: forcePromptText,
        withImage,
        imageType: selectedImageType || "",
        currentUserMessage: "",
        promiseTask: taskInstruction,
        generatedAt: beijingIsoLike(),
      },
    };
  }
  return {
    ok: true,
    type: "active-chat",
    provider: result.provider,
    providerName: provider.name,
    model: result.model || "",
    usage: result.usage || null,
    usageBreakdown,
    durationMs: result.durationMs,
    output,
    runDir: result.runDir,
    image,
    quality,
    promiseCheck: null,
    meta: {
      mode,
      force,
      forcePrompt: forcePromptText,
      withImage,
      imageType: selectedImageType || "",
      currentUserMessage: "",
      promiseTask: taskInstruction,
      generatedAt: beijingIsoLike(),
    },
  };
}

export async function buildActiveChatDeliveryProjection({
  result,
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
  now = new Date(),
} = {}) {
  sessionId = resolveSessionId(sessionId);
  const output = normalizeChatOutput(result?.output);
  const mediaRefs = output.actions
    .filter((action) => action?.type === "media" && action.mediaUrl)
    .map((action) => ({
      kind: action.mediaKind || "image",
      mediaPath: action.mediaUrl,
      mediaType: action.mediaType || result.image?.result?.mediaType || "",
      source: action.sourceCapabilityId || "",
    }));
  if (output.messages.length === 0) {
    return null;
  }
  const semanticEvent = {
    sessionId,
    channel,
    role: "assistant",
    source: "active-chat",
    text: output.messages.join("\n"),
    meta: {
      provider: result.provider || "",
      model: result.model || "",
      usage: result.usage || null,
      usageBreakdown: result.usageBreakdown || [],
      durationMs: result.durationMs || 0,
      runDir: result.runDir || null,
      atGenerated: result.meta?.generatedAt || beijingIsoLike(now),
      activeMode: result.meta?.mode || "normal",
      force: result.meta?.force === true,
      withImage: result.meta?.withImage === true,
      imageType: result.meta?.imageType || null,
      currentUserMessage: result.meta?.currentUserMessage || "",
      forcePrompt: result.meta?.forcePrompt || "",
      promiseTask: result.meta?.promiseTask || "",
      imageOk: result.image?.ok ?? null,
      imageMediaUrl: result.image?.action?.mediaUrl || null,
      imageError: result.image?.error || null,
      quality: activeQualityMeta(result.quality),
      mediaRefs,
    },
  };
  const promiseCheck = result.meta?.mode === "promise_due"
    ? null
    : {
      ...await resolveProviderSelection({ scope: "main" }).then((mainProvider) => ({
        providerName: mainProvider.provider,
        model: mainProvider.model,
      })),
      sessionId,
      channel,
      triggerText: result.meta?.promiseTask || result.meta?.currentUserMessage || "",
      assistantText: output.messages.join("\n"),
    };
  return { semanticEvent, promiseCheck };
}

export async function recordDeliveredActiveChat({
  result,
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
  now = new Date(),
  assistantEventId = "",
  promiseCheckIdempotencyKey = "",
} = {}) {
  const projection = await buildActiveChatDeliveryProjection({ result, sessionId, channel, now });
  if (!projection) {
    return { recorded: false, promiseCheck: { checked: false, queued: false, created: [] } };
  }
  const assistantEvent = await appendSemanticEvent({
    ...projection.semanticEvent,
    id: assistantEventId || undefined,
  });
  const promiseCheck = projection.promiseCheck
    ? await queuePromisesFromReply({
      ...projection.promiseCheck,
      sourceEventIds: [assistantEvent.id],
      now,
      idempotencyKey: promiseCheckIdempotencyKey,
    })
    : { checked: false, queued: false, skipped: true, reason: "promise-due-response", created: [] };
  return { recorded: true, assistantEvent, promiseCheck };
}

function activeQualityMeta(quality = null) {
  if (!quality || typeof quality !== "object") return null;
  return {
    checked: quality.checked === true,
    skipped: quality.skipped === true,
    reason: String(quality.reason || ""),
    failedReasons: Array.isArray(quality.failedReasons) ? quality.failedReasons : [],
    rewrote: quality.rewrote === true,
    outputSelfCheck: quality.outputSelfCheck || null,
    activeRepeat: quality.activeRepeat || null,
    secondActiveRepeat: quality.secondActiveRepeat || null,
  };
}
