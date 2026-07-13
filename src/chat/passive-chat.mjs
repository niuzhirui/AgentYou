import path from "node:path";
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import { normalizeChatOutput } from "./chat-output.mjs";
import { splitChatBubbles } from "./bubble-splitter.mjs";
import { normalizeModelChatOutput } from "./model-output-normalizer.mjs";
import { loadConfig } from "../core/config/load-config.mjs";
import { paths } from "../core/config/project-paths.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../core/config/real-session.mjs";
import { readTextIfExists } from "../core/storage/text-file.mjs";
import { createProvider } from "../providers/provider.mjs";
import { modelUsageEntries, modelUsageEntry } from "../providers/usage-log.mjs";
import { resolveProviderSelection } from "../providers/provider-state.mjs";
import { beijingIsoLike } from "../core/time/beijing-time.mjs";
import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { buildAgentContext } from "../model-input/context-reader.mjs";
import { appendSemanticEvent } from "../persona/context/semantic-transcript-store.mjs";
import { providerMediaInputsForTurn } from "../persona/context/media-context.mjs";
import {
  appendPendingActionStatus,
  hasAsyncImageWaitMarker,
  runChatActions,
  stripAsyncImageWaitMarker,
} from "./action-runner.mjs";
import { queuePromisesFromReply, recordPromisesFromReply } from "../persona/memory/short/promise-check.mjs";
import { handleToolCommand } from "../tools/tool-commands.mjs";
import { providerModelName, runPassiveFirstPassWithFallback } from "./passive-provider-turn.mjs";
import { handlePassiveControlLayer, passiveCommandOutput } from "./passive-control-layer.mjs";

function parsePassiveOutput(text, { provider = null, purpose = "passive-chat" } = {}) {
  return normalizeModelChatOutput(text, {
    provider: provider?.name || provider?.provider || "",
    model: provider?.model || "",
    purpose,
  });
}

function createTiming() {
  const startedAt = performance.now();
  const stages = {};
  const timeline = [];
  return {
    stages,
    timeline,
    async measure(name, fn) {
      const stageStarted = performance.now();
      const startOffsetMs = Math.round(stageStarted - startedAt);
      try {
        return await fn();
      } finally {
        const endedAt = performance.now();
        const durationMs = Math.round(endedAt - stageStarted);
        stages[name] = durationMs;
        timeline.push({
          name,
          startOffsetMs,
          endOffsetMs: Math.round(endedAt - startedAt),
          durationMs,
        });
      }
    },
    totalMs() {
      return Math.round(performance.now() - startedAt);
    },
  };
}

export async function runPassiveChat(options = {}) {
  const prepared = await preparePassiveChatDraft(options);
  if (!prepared.commitPayload) return prepared.result;
  return commitPassiveChatDraft({
    commitPayload: prepared.commitPayload,
    provider: options.provider || null,
  });
}

export async function preparePassiveChatDraft({
  text,
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
  mediaInputs = [],
  sourceMessages = [],
  provider = null,
  traceId = "",
  deferEffects = false,
} = {}) {
  sessionId = resolveSessionId(sessionId);
  const timing = createTiming();
  const startedAt = beijingIsoLike();
  const userText = String(text || "").trim();
  if (!userText) throw new Error("passive chat requires non-empty text.");
  const injectedProvider = Boolean(provider);
  const config = loadConfig();

  const controlResult = await handlePassiveControlLayer({
    userText,
    config,
    sessionId,
    channel,
    mediaInputs,
    provider,
  });
  if (controlResult.handled) {
    return {
      result: controlResult.result,
      commitPayload: null,
    };
  }

  provider ||= await createProvider(config, { scope: "chat" });

  const toolCommandResult = await handlePassiveToolCommand({ userText, config });
  if (toolCommandResult) return { result: toolCommandResult, commitPayload: null };

  const turn = await runPassiveModelTurn({
    userText,
    mediaInputs,
    config,
    sessionId,
    channel,
    provider,
    timing,
    traceId,
    sourceMessages,
    deferEffects,
  });

  const commitPayload = {
    ...turn,
    userText,
    mediaInputs,
    config,
    sessionId,
    channel,
    provider,
    injectedProvider,
    timing,
    traceId,
    startedAt,
    effectsDeferred: deferEffects,
    timingSnapshot: {
      totalMs: timing.totalMs(),
      stages: timing.stages,
      timeline: timing.timeline,
    },
    contextStats: contextStats(turn.context),
    context: undefined,
  };
  if (!deferEffects) {
    return {
      result: await commitPassiveChatDraft({ commitPayload, provider }),
      commitPayload: null,
    };
  }
  return {
    result: passiveDraftResult(commitPayload),
    commitPayload: serializableCommitPayload(commitPayload),
  };
}

async function handlePassiveToolCommand({ userText, config } = {}) {
  const result = await handleToolCommand({ text: userText, config });
  if (!result) return null;
  return passiveCommandOutput(result);
}

async function runPassiveModelTurn({
  userText,
  mediaInputs = [],
  config,
  sessionId,
  channel,
  provider,
  timing,
  traceId = "",
  sourceMessages = [],
  deferEffects = false,
} = {}) {
  const [instructions, context] = await timing.measure("load_prompt_context", () => Promise.all([
    readTextIfExists(path.join(paths.prompts, "chat", "unified.md")),
    buildAgentContext({ sessionId, careHookOptions: config.careHooks }),
  ]));
  const userEvents = await timing.measure("append_user_event", () => appendPassiveUserEvents({
    sessionId,
    channel,
    userText,
    mediaInputs,
    sourceMessages,
  }));
  const userEvent = userEvents.at(-1);
  const providerMediaInputs = providerMediaInputsForTurn({
    text: userText,
    currentMediaInputs: mediaInputs,
    recentEvents: context.recentEvents,
    limit: 2,
  });
  let { activeProvider, providerResult } = await runPassiveFirstPassWithFallback({
    config,
    instructions,
    context,
    userText,
    mediaInputs,
    providerMediaInputs,
    provider,
    timing,
    traceId,
    sessionId,
    channel,
  });
  const usageBreakdown = modelUsageEntries([
    modelUsageEntry("passive-chat", providerResult, { provider: providerResult?.provider || activeProvider?.name || "" }),
  ]);
  const firstNormalized = await timing.measure("parse_first_output", () => Promise.resolve(parsePassiveOutput(providerResult.text, { provider: activeProvider, purpose: "passive-chat" })));
  const firstOutput = firstNormalized.output;
  await logModelOutputNormalization(firstNormalized, { sessionId, channel });
  let output = firstOutput;
  let actionRun = null;
  let finalResult = null;
  if (firstOutput.actions.length > 0) {
    if (!deferEffects) {
      actionRun = await timing.measure("run_actions", () => runChatActions({
        actions: firstOutput.actions,
        config,
        sessionId,
        channel,
        userText,
      }));
    }
    output = normalizeChatOutput({
      messages: firstOutput.messages,
      actions: [],
      stateUpdates: [],
    });
    output = appendPendingActionStatus(output, actionRun?.asyncTasks || firstOutput.actions);
    providerResult = {
      ...providerResult,
      provider: providerResult.provider + "+async-actions",
    };
  }
  let quality = skippedChatQuality("output-self-check-disabled-for-passive");
  const promiseCheckSkipReason = promiseCheckSkipReasonForTurn({ actionRun, output });
  const beforeCommonOutput = normalizeChatOutput(output);
  output = normalizeChatOutput({
    ...output,
    messages: output.messages.map(stripAsyncImageWaitMarker).filter(Boolean),
  });
  const afterStripOutput = normalizeChatOutput(output);
  output = await timing.measure("split_bubbles", () => Promise.resolve(splitChatBubbles(output)));
  if (output.messages.length === 0) {
    await appendRunLog("passive_chat_empty_output", {
      traceId: traceId || null,
      sessionId,
      channel,
      provider: providerResult.provider,
      model: providerResult.model || providerModelName(activeProvider),
      usage: providerResult.usage || null,
      usageBreakdown,
      messageChars: userText.length,
      providerTextChars: String((finalResult || providerResult)?.text || "").length,
      providerRawText: String((finalResult || providerResult)?.text || ""),
      providerRawResponse: (finalResult || providerResult)?.rawResponse || "",
      providerRawPayload: (finalResult || providerResult)?.rawPayload || null,
      providerResponseStatus: (finalResult || providerResult)?.responseStatus || null,
      providerAttemptCount: (finalResult || providerResult)?.attemptCount || null,
      firstNormalizer: {
        repairs: firstNormalized.repairs || [],
        rawText: firstNormalized.rawText || "",
        normalizedText: firstNormalized.normalizedText || "",
      },
      firstOutput: normalizeChatOutput(firstOutput),
      beforeCommonOutput,
      afterStripOutput,
      afterSplitOutput: normalizeChatOutput(output),
      actionRun: actionRun ? {
        resultCount: actionRun.results.length,
        immediateMessageCount: actionRun.immediateMessages.length,
        deliveryActionCount: actionRun.deliveryActions.length,
      } : null,
      finalNormalizer: finalResult ? {
        rawText: finalResult.text || "",
      } : null,
      fallbackFrom: providerResult.fallbackFrom || null,
    });
  }
  return {
    context,
    userEvent,
    userEvents,
    providerMediaInputs,
    providerResult,
    firstOutput,
    output,
    actionRun,
    finalResult,
    usageBreakdown,
    promiseCheckSkipReason,
    quality,
  };
}

async function logModelOutputNormalization(normalized, { sessionId, channel } = {}) {
  if (!normalized?.repairs?.length) return;
  await appendRunLog("model_output_normalized", {
    sessionId,
    channel,
    provider: normalized.provider || "",
    model: normalized.model || "",
    purpose: normalized.purpose || "",
    repairs: normalized.repairs,
    rawText: normalized.rawText,
    normalizedText: normalized.normalizedText,
  });
}

async function persistPassiveModelTurn({
  userText,
  mediaInputs = [],
  config,
  sessionId,
  channel,
  provider,
  injectedProvider = false,
  timing,
  traceId = "",
  startedAt,
  context,
  contextStats: storedContextStats = null,
  userEvent,
  userEvents = [],
  providerMediaInputs,
  providerResult,
  firstOutput,
  output,
  actionRun,
  finalResult,
  usageBreakdown = [],
  promiseCheckSkipReason,
  quality = skippedChatQuality(),
  timingSnapshot = null,
  assistantEventId = "",
  promiseIdempotencyKey = "",
} = {}) {
  const measure = typeof timing?.measure === "function"
    ? timing.measure.bind(timing)
    : async (_name, fn) => fn();
  const assistantEvent = await measure("append_assistant_event", () => appendSemanticEvent({
    id: assistantEventId || undefined,
    sessionId,
    channel,
    role: "assistant",
    source: "passive-chat",
    text: output.messages.join("\n"),
    meta: {
      provider: providerResult.provider,
      model: providerResult.model || "",
      usage: providerResult.usage || null,
      usageBreakdown,
      durationMs: providerResult.durationMs,
      runDir: providerResult.runDir,
      atGenerated: beijingIsoLike(),
      actionCount: firstOutput.actions.length,
      quality: {
        checked: quality.checked,
        failedReasons: quality.failedReasons || [],
        rewrote: quality.rewrote || false,
      },
    },
  }));
  const sourceEventIds = [
    ...(Array.isArray(userEvents) && userEvents.length > 0 ? userEvents : [userEvent]),
    assistantEvent,
  ].map((event) => event?.id).filter(Boolean);
  const effectivePromiseCheckSkipReason = promiseCheckSkipReason || promiseCheckSkipReasonForTurn({ actionRun, output });
  const promiseCheck = await measure("promise_check", () => (
    effectivePromiseCheckSkipReason
      ? Promise.resolve({ checked: false, queued: false, skipped: true, reason: effectivePromiseCheckSkipReason, created: [] })
      : injectedProvider
        ? recordPromisesFromReply({
          provider,
          sessionId,
          channel,
          userText,
          assistantText: output.messages.join("\n"),
          sourceEventIds,
        })
        : resolveProviderSelection({ configuredProvider: config.llm.provider, scope: "main" }).then((mainProvider) => queuePromisesFromReply({
          providerName: mainProvider.provider,
          model: mainProvider.model,
          sessionId,
          channel,
          userText,
          assistantText: output.messages.join("\n"),
          sourceEventIds,
          idempotencyKey: promiseIdempotencyKey,
        }))
  ));
  const effectiveTiming = timingSnapshot || {
    totalMs: typeof timing?.totalMs === "function" ? timing.totalMs() : providerResult.durationMs || 0,
    stages: timing?.stages || {},
    timeline: timing?.timeline || [],
  };
  const effectiveContextStats = storedContextStats || contextStats(context);
  await appendRunLog("passive_chat_timing", {
    traceId: traceId || null,
    startedAt,
    finishedAt: beijingIsoLike(),
    sessionId,
    channel,
    provider: providerResult.provider,
    model: providerResult.model || "",
    usage: providerResult.usage || null,
    usageBreakdown,
    messageChars: userText.length,
    mediaInputCount: Array.isArray(mediaInputs) ? mediaInputs.length : 0,
    attachedMediaInputCount: providerMediaInputs.length,
    attachedMediaInputs: providerMediaInputs.map((media) => ({
      kind: media.kind,
      mediaPath: media.mediaPath,
      mediaType: media.mediaType || null,
      source: media.source || null,
      role: media.role || null,
      at: media.at || null,
    })),
    actionCount: firstOutput.actions.length,
    outputMessageCount: output.messages.length,
    durationMs: effectiveTiming.totalMs,
    providerDurationMs: providerResult.durationMs,
    stages: effectiveTiming.stages,
    timeline: effectiveTiming.timeline,
    contextStats: effectiveContextStats,
    quality: {
      checked: quality.checked,
      failedReasons: quality.failedReasons || [],
      rewrote: quality.rewrote || false,
    },
    promiseCheck: {
      checked: promiseCheck.checked,
      queued: promiseCheck.queued || false,
      skipped: promiseCheck.skipped || false,
      reason: promiseCheck.reason || null,
      taskId: promiseCheck.taskId || null,
      createdCount: promiseCheck.created?.length || 0,
    },
  });
  return {
    ok: true,
    type: "passive-chat",
    provider: providerResult.provider,
    model: providerResult.model || "",
    usage: providerResult.usage || null,
    usageBreakdown,
    traceId: traceId || null,
    durationMs: providerResult.durationMs,
    output,
    runDir: providerResult.runDir,
    actions: actionRun ? {
      requested: firstOutput.actions,
      results: actionRun.results,
      deliveryActions: actionRun.deliveryActions,
      asyncTasks: actionRun.asyncTasks,
      finalRunDir: finalResult?.runDir || null,
    } : null,
    quality,
    promiseCheck,
  };
}

function skippedChatQuality(reason = "quality-check-not-configured") {
  return {
    checked: false,
    skipped: true,
    reason,
    failedReasons: [],
    rewrote: false,
  };
}

function promiseCheckSkipReasonForTurn({ actionRun = null, output = null } = {}) {
  if (shouldSkipPromiseCheckForAsyncImageWait({ actionRun, output })) return "async-tool-waiting";
  return "";
}

function contextStats(context) {
  return {
    recentEventCount: Array.isArray(context?.recentEvents) ? context.recentEvents.length : 0,
    recentTextChars: String(context?.recentText || "").length,
    rollingSummaryChars: String(context?.rollingSummary || "").length,
    personaChars: JSON.stringify(context?.persona || {}).length,
    planChars: String(context?.planText || "").length,
    careHookCount: Array.isArray(context?.careHooks) ? context.careHooks.length : 0,
    recentStartAt: context?.contextState?.recentStartAt || null,
    rollingSummaryUpdatedAt: context?.contextState?.rollingSummaryUpdatedAt || null,
  };
}

function passiveDraftResult(commitPayload) {
  return {
    ok: true,
    type: "passive-chat-draft",
    provider: commitPayload.providerResult?.provider || "",
    model: commitPayload.providerResult?.model || "",
    usage: commitPayload.providerResult?.usage || null,
    usageBreakdown: commitPayload.usageBreakdown || [],
    traceId: commitPayload.traceId || null,
    durationMs: commitPayload.providerResult?.durationMs || 0,
    output: commitPayload.output,
    quality: commitPayload.quality,
  };
}

function serializableCommitPayload(commitPayload) {
  return {
    userText: commitPayload.userText,
    mediaInputs: commitPayload.mediaInputs,
    sessionId: commitPayload.sessionId,
    channel: commitPayload.channel,
    injectedProvider: false,
    traceId: commitPayload.traceId,
    startedAt: commitPayload.startedAt,
    userEvent: commitPayload.userEvent,
    userEvents: commitPayload.userEvents,
    providerMediaInputs: commitPayload.providerMediaInputs,
    providerResult: commitPayload.providerResult,
    firstOutput: commitPayload.firstOutput,
    output: commitPayload.output,
    actionRun: commitPayload.actionRun,
    finalResult: commitPayload.finalResult,
    usageBreakdown: commitPayload.usageBreakdown,
    promiseCheckSkipReason: commitPayload.promiseCheckSkipReason,
    quality: commitPayload.quality,
    effectsDeferred: commitPayload.effectsDeferred,
    timingSnapshot: commitPayload.timingSnapshot,
    contextStats: commitPayload.contextStats,
  };
}

function deterministicUserEventId({ sessionId, channel, sourceMessageId }) {
  const hash = createHash("sha256")
    .update(`${channel}\n${sessionId}\n${sourceMessageId}`)
    .digest("hex");
  return `user-${hash}`;
}

async function appendPassiveUserEvents({ sessionId, channel, userText, mediaInputs, sourceMessages }) {
  const normalized = Array.isArray(sourceMessages) && sourceMessages.length > 0
    ? sourceMessages
    : [{ id: "", receivedAt: "", text: userText, mediaInputs }];
  const events = [];
  for (const sourceMessage of normalized) {
    const sourceMessageId = String(sourceMessage?.id || "").trim();
    const event = await appendSemanticEvent({
      id: sourceMessageId ? deterministicUserEventId({ sessionId, channel, sourceMessageId }) : undefined,
      at: String(sourceMessage?.receivedAt || "").trim() || undefined,
      sessionId,
      channel,
      role: "user",
      source: "passive-chat",
      text: String(sourceMessage?.text || "").trim(),
      meta: {
        sourceMessageId: sourceMessageId || null,
        mediaInputs: Array.isArray(sourceMessage?.mediaInputs) ? sourceMessage.mediaInputs : [],
      },
    });
    events.push(event);
  }
  return events;
}

export async function commitPassiveChatDraft({
  commitPayload,
  provider = null,
  assistantEventId = "",
  effectIdempotencyKey = "",
} = {}) {
  if (!commitPayload || typeof commitPayload !== "object") throw new Error("passive chat commit payload is required.");
  const config = loadConfig();
  let actionRun = commitPayload.actionRun || null;
  if (commitPayload.effectsDeferred && !actionRun && commitPayload.firstOutput?.actions?.length > 0) {
    actionRun = await runPreparedPassiveChatActions({ commitPayload, config, effectIdempotencyKey });
  }
  return persistPassiveModelTurn({
    ...commitPayload,
    config,
    provider,
    actionRun,
    assistantEventId,
    promiseIdempotencyKey: effectIdempotencyKey,
  });
}

export async function runPreparedPassiveChatActions({
  commitPayload,
  config = loadConfig(),
  effectIdempotencyKey = "",
} = {}) {
  if (!commitPayload || typeof commitPayload !== "object") throw new Error("passive chat commit payload is required.");
  if (commitPayload.actionRun) return commitPayload.actionRun;
  if (!Array.isArray(commitPayload.firstOutput?.actions) || commitPayload.firstOutput.actions.length === 0) return null;
  return runChatActions({
    actions: commitPayload.firstOutput.actions,
    config,
    sessionId: commitPayload.sessionId,
    channel: commitPayload.channel,
    userText: commitPayload.userText,
    idempotencyKeyPrefix: effectIdempotencyKey,
  });
}

export function shouldSkipPromiseCheckForAsyncImageWait({ actionRun = null, output = null } = {}) {
  return Boolean(Array.isArray(actionRun?.asyncTasks) && actionRun.asyncTasks.length > 0)
    || hasAsyncImageWaitMarker(output?.messages);
}
