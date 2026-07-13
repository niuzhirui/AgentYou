import { performance } from "node:perf_hooks";

import { createProvider } from "../providers/provider.mjs";
import { appendRunLog } from "../core/runtime/run-logger.mjs";
import {
  buildChatProviderRequest,
  CHAT_MOTIVATION,
} from "../model-input/chat-injections.mjs";

const GEMINI_PASSIVE_FAILURE_THRESHOLD = 3;
const GEMINI_PASSIVE_SLOW_FAILURE_MS = 90_000;
const GEMINI_PASSIVE_RETRY_DELAY_MS = 500;
const GEMINI_PASSIVE_MAX_ATTEMPTS = (GEMINI_PASSIVE_FAILURE_THRESHOLD * 2) - 1;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function providerModelName(provider) {
  return String(provider?.model || provider?.config?.model || "").trim();
}

export function providerResultFinishReasons(result) {
  const reasons = (result?.rawPayload?.candidates || [])
    .map((candidate) => String(candidate?.finishReason || "").trim())
    .filter(Boolean);
  const promptBlockReason = String(result?.rawPayload?.promptFeedback?.blockReason || "").trim();
  if (promptBlockReason) reasons.push(promptBlockReason);
  return [...new Set(reasons)];
}

function isGeminiApiProvider(provider, result = null) {
  const providerName = String(provider?.name || result?.provider || "").toLowerCase();
  return providerName === "gemini-api";
}

function isHttp5xxStatus(status) {
  return Number(status) >= 500 && Number(status) < 600;
}

function isTransientProviderStatus(status) {
  const numeric = Number(status);
  return numeric === 408
    || numeric === 409
    || numeric === 425
    || numeric === 429
    || isHttp5xxStatus(numeric);
}

function isTransientProviderErrorText(value) {
  return /(abort|aborted|timeout|timed out|fetch failed|econnreset|etimedout|econnrefused|socket hang up|network|temporar(?:y|ily)|unavailable|overload|high demand|resource_exhausted)/i.test(String(value || ""));
}

function hasGeminiThoughtOnlyText(result) {
  if (String(result?.text || "").trim()) return false;
  const candidates = Array.isArray(result?.rawPayload?.candidates) ? result.rawPayload.candidates : [];
  return candidates.some((candidate) => {
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    return parts.some((part) => part?.thought === true && String(part?.text || "").trim());
  });
}

export function geminiPassiveFailureKind(result) {
  if (String(result?.text || "").trim()) return "";
  if (hasGeminiThoughtOnlyText(result)) return "empty_thought";
  if (providerResultFinishReasons(result).includes("PROHIBITED_CONTENT")) return "prohibited_content";
  if (isHttp5xxStatus(result?.responseStatus)) return "http_5xx";
  if (isTransientProviderStatus(result?.responseStatus) || isTransientProviderErrorText(result?.error)) return "transient_error";
  return "";
}

function geminiPassiveFallbackReason(kind, { slow = false } = {}) {
  if (slow) return "gemini-slow-failure";
  if (kind === "empty_thought") return "gemini-empty-thought-threshold";
  if (kind === "prohibited_content") return "gemini-prohibited-content-threshold";
  if (kind === "http_5xx") return "gemini-5xx-threshold";
  if (kind === "transient_error") return "gemini-transient-threshold";
  return "gemini-passive-threshold";
}

function summarizeGeminiPassiveAttempt(result, { attempt, kind, retrying = false } = {}) {
  const sourceAttempt = Array.isArray(result?.attempts) && result.attempts.length > 0
    ? result.attempts[result.attempts.length - 1]
    : {};
  return {
    attempt,
    status: result?.responseStatus ?? sourceAttempt.status ?? null,
    kind: kind || sourceAttempt.kind || "",
    finishReasons: providerResultFinishReasons(result),
    retrying,
    error: result?.error || "",
    rawResponse: result?.rawResponse || sourceAttempt.rawResponse || "",
    rawPayload: result?.rawPayload || sourceAttempt.rawPayload || null,
    durationMs: Number(result?.durationMs || sourceAttempt.durationMs || 0),
  };
}

function totalAttemptDurationMs(attempts = []) {
  return attempts.reduce((sum, attempt) => sum + Number(attempt?.durationMs || 0), 0);
}

function providerErrorResult(error, { provider, purpose = "passive-chat", durationMs = 0 } = {}) {
  return {
    ok: false,
    provider: provider?.name || "gemini-api",
    purpose,
    error: String(error?.message || error),
    text: "",
    usage: null,
    durationMs: Math.max(0, Number(error?.durationMs || durationMs || 0)),
    model: providerModelName(provider),
    responseStatus: error?.status || error?.statusCode || null,
    attemptCount: 1,
    rawResponse: "",
    rawPayload: null,
    attempts: [],
    runDir: null,
  };
}

export function passiveGenerateTextRequest({
  instructions,
  context,
  provider,
  userText,
  mediaInputs = [],
  providerMediaInputs = [],
  retryMode,
  returnProviderErrors = false,
} = {}) {
  const injection = buildChatProviderRequest({
    motivation: CHAT_MOTIVATION.passiveReply,
    taskInstructions: instructions,
    context,
    provider,
    userText,
    mediaInputs,
  });
  return {
    purpose: "passive-chat",
    instructions: injection.instructions,
    input: injection.input,
    mediaInputs: providerMediaInputs,
    retryMode,
    returnProviderErrors,
  };
}

async function generatePassiveTextWithProvider({
  provider,
  instructions,
  context,
  userText,
  mediaInputs = [],
  providerMediaInputs = [],
  retryMode,
  returnProviderErrors = false,
} = {}) {
  return provider.generateText(passiveGenerateTextRequest({
    instructions,
    context,
    provider,
    userText,
    mediaInputs,
    providerMediaInputs,
    retryMode,
    returnProviderErrors,
  }));
}

function createPassiveFallbackProvider(config) {
  return createProvider(config, { providerName: "xai-oauth", scope: "chat" });
}

async function runPassiveGrokFallback({
  config,
  instructions,
  context,
  userText,
  mediaInputs = [],
  providerMediaInputs = [],
  timing,
  traceId = "",
  sessionId,
  channel,
  sourceProvider,
  blockedResult,
  attempts = [],
  prohibitedCount = 0,
  serverErrorCount = 0,
  emptyThoughtCount = 0,
  reason,
  fallbackProviderFactory = createPassiveFallbackProvider,
} = {}) {
  const fallbackProvider = await fallbackProviderFactory(config);
  const fromProvider = blockedResult?.provider || sourceProvider?.name || "gemini-api";
  const fromModel = blockedResult?.model || providerModelName(sourceProvider);
  await appendRunLog("passive_chat_provider_fallback", {
    traceId: traceId || null,
    sessionId,
    channel,
    reason,
    fromProvider,
    fromModel,
    fromResponseStatus: blockedResult?.responseStatus || null,
    fromAttemptCount: attempts.length || blockedResult?.attemptCount || null,
    fromFinishReasons: providerResultFinishReasons(blockedResult),
    fromRawPayload: blockedResult?.rawPayload || null,
    fromAttempts: attempts,
    fromProhibitedCount: prohibitedCount,
    fromServerErrorCount: serverErrorCount,
    fromEmptyThoughtCount: emptyThoughtCount,
    toProvider: fallbackProvider.name || "xai-oauth",
    toModel: providerModelName(fallbackProvider),
  });
  let fallbackResult;
  try {
    fallbackResult = await timing.measure("provider_grok_fallback", () => generatePassiveTextWithProvider({
      provider: fallbackProvider,
      instructions,
      context,
      userText,
      mediaInputs,
      providerMediaInputs,
    }));
  } catch (error) {
    await appendRunLog("passive_chat_provider_fallback_failed", {
      traceId: traceId || null,
      sessionId,
      channel,
      reason,
      fromProvider,
      fromModel,
      fromAttempts: attempts,
      toProvider: fallbackProvider.name || "xai-oauth",
      toModel: providerModelName(fallbackProvider),
      error: error?.message || String(error),
    });
    throw error;
  }
  if (!fallbackResult.ok) {
    await appendRunLog("passive_chat_provider_fallback_failed", {
      traceId: traceId || null,
      sessionId,
      channel,
      reason,
      fromProvider,
      fromModel,
      fromAttempts: attempts,
      toProvider: fallbackProvider.name || "xai-oauth",
      toModel: providerModelName(fallbackProvider),
      error: fallbackResult.error || "passive chat Grok fallback failed.",
    });
    throw new Error(fallbackResult.error || "passive chat Grok fallback failed.");
  }
  return {
    activeProvider: fallbackProvider,
    providerResult: {
      ...fallbackResult,
      provider: `${fromProvider}->${fallbackResult.provider || "xai-oauth"}`,
      durationMs: totalAttemptDurationMs(attempts) + Number(fallbackResult.durationMs || 0),
      fallbackFrom: {
        provider: fromProvider,
        model: fromModel,
        reason,
        responseStatus: blockedResult?.responseStatus || null,
        attemptCount: attempts.length || blockedResult?.attemptCount || null,
        finishReasons: providerResultFinishReasons(blockedResult),
        rawPayload: blockedResult?.rawPayload || null,
        attempts,
        prohibitedCount,
        serverErrorCount,
        emptyThoughtCount,
      },
    },
  };
}

export async function runPassiveFirstPassWithFallback({
  config,
  instructions,
  context,
  userText,
  mediaInputs = [],
  providerMediaInputs = [],
  provider,
  timing,
  traceId = "",
  sessionId,
  channel,
  retryDelayMs = GEMINI_PASSIVE_RETRY_DELAY_MS,
  fallbackProviderFactory = createPassiveFallbackProvider,
} = {}) {
  let activeProvider = provider;
  if (!isGeminiApiProvider(activeProvider)) {
    const providerResult = await timing.measure("provider_first_pass", () => generatePassiveTextWithProvider({
      provider: activeProvider,
      instructions,
      context,
      userText,
      mediaInputs,
      providerMediaInputs,
    }));
    if (!providerResult.ok) throw new Error(providerResult.error || "passive chat provider failed.");
    return { activeProvider, providerResult };
  }

  const attempts = [];
  let prohibitedCount = 0;
  let serverErrorCount = 0;
  let emptyThoughtCount = 0;
  for (let attemptNumber = 1; attemptNumber <= GEMINI_PASSIVE_MAX_ATTEMPTS; attemptNumber += 1) {
    const stageName = attemptNumber === 1 ? "provider_first_pass" : `provider_gemini_retry_${attemptNumber}`;
    const attemptStarted = performance.now();
    let providerResult;
    try {
      providerResult = await timing.measure(stageName, () => generatePassiveTextWithProvider({
        provider: activeProvider,
        instructions,
        context,
        userText,
        mediaInputs,
        providerMediaInputs,
        retryMode: "none",
        returnProviderErrors: true,
      }));
    } catch (error) {
      const durationMs = Math.round(performance.now() - attemptStarted);
      if (!isTransientProviderErrorText(error?.message || error)) throw error;
      providerResult = providerErrorResult(error, {
        provider: activeProvider,
        purpose: "passive-chat",
        durationMs,
      });
    }
    const failureKind = geminiPassiveFailureKind(providerResult);
    if (!failureKind) {
      if (!providerResult.ok) throw new Error(providerResult.error || "passive chat provider failed.");
      if (attempts.length === 0) return { activeProvider, providerResult };
      const successAttempt = summarizeGeminiPassiveAttempt(providerResult, {
        attempt: attemptNumber,
        kind: String(providerResult.text || "").trim() ? "success" : "empty",
        retrying: false,
      });
      const allAttempts = [...attempts, successAttempt];
      return {
        activeProvider,
        providerResult: {
          ...providerResult,
          durationMs: totalAttemptDurationMs(allAttempts),
          attemptCount: allAttempts.length,
          attempts: allAttempts,
        },
      };
    }

    if (failureKind === "empty_thought") emptyThoughtCount += 1;
    if (failureKind === "prohibited_content") prohibitedCount += 1;
    if (failureKind === "http_5xx" || failureKind === "transient_error") serverErrorCount += 1;
    const slowFailure = Number(providerResult?.durationMs || 0) >= GEMINI_PASSIVE_SLOW_FAILURE_MS;
    const thresholdReached = prohibitedCount >= GEMINI_PASSIVE_FAILURE_THRESHOLD
      || serverErrorCount >= GEMINI_PASSIVE_FAILURE_THRESHOLD
      || emptyThoughtCount >= GEMINI_PASSIVE_FAILURE_THRESHOLD;
    const attempt = summarizeGeminiPassiveAttempt(providerResult, {
      attempt: attemptNumber,
      kind: failureKind,
      retrying: !slowFailure && !thresholdReached,
    });
    attempts.push(attempt);
    if (slowFailure || thresholdReached) {
      return runPassiveGrokFallback({
        config,
        instructions,
        context,
        userText,
        mediaInputs,
        providerMediaInputs,
        timing,
        traceId,
        sessionId,
        channel,
        sourceProvider: activeProvider,
        blockedResult: {
          ...providerResult,
          durationMs: totalAttemptDurationMs(attempts),
          attemptCount: attempts.length,
          attempts,
        },
        attempts,
        prohibitedCount,
        serverErrorCount,
        emptyThoughtCount,
        reason: geminiPassiveFallbackReason(failureKind, { slow: slowFailure }),
        fallbackProviderFactory,
      });
    }
    await sleep(retryDelayMs);
  }

  throw new Error("Gemini passive chat retry loop ended without success or fallback.");
}
