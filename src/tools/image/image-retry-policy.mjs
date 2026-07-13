import {
  buildSafetyRetryImagePrompt,
  HIGH_RISK_IMAGE_PROMPT_TERMS,
  isImageRetryableEmptyResult,
  isImageSafetyRejection,
} from "./image-generation-runner.mjs";
import { userTextMessage } from "../../providers/prompt-messages.mjs";

export const IMAGE_MAX_ATTEMPTS = 3;
const RETRY_REWRITE_FAILURE_KINDS = new Set(["safety", "empty_result", "prompt_language"]);
const NON_RETRYABLE_FAILURE_KINDS = new Set(["auth_config", "content_moderation"]);

export function classifyImageFailure(error) {
  if (error?.imageProvider === "forge") return "transient";
  const text = imageErrorText(error);
  if (/Image generation is disabled|reference image not found|credential is missing|missing access or refresh token|auth.*missing/i.test(text)) {
    return "auth_config";
  }
  if (error?.code === "IMAGE_PROMPT_LANGUAGE_ENGLISH" || /image prompt must be Chinese/i.test(text)) {
    return "prompt_language";
  }
  if (/Generated image rejected by content moderation|rejected by content moderation/i.test(text)) {
    return "content_moderation";
  }
  if (isImageSafetyRejection(error)) return "safety";
  if (isImageRetryableEmptyResult(error)) return "empty_result";
  if (/fetch failed|timeout|aborted|operation was aborted|processing your request|HTTP 5\d\d|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|network/i.test(text)) {
    return "transient";
  }
  return "transient";
}

export async function nextImageAttemptPrompt({
  originalPrompt,
  currentPrompt,
  failureKind,
  nextAttempt = 2,
  promptRewriteProvider = null,
  logger = null,
  context = {},
} = {}) {
  const sourcePrompt = String(currentPrompt || originalPrompt || "").trim();
  if (!sourcePrompt) return "";
  if (!RETRY_REWRITE_FAILURE_KINDS.has(failureKind)) return sourcePrompt;

  const mode = Number(nextAttempt) >= 3 ? "strong" : "light";
  const modelPrompt = await rewriteImagePromptWithProvider({
    provider: promptRewriteProvider,
    originalPrompt,
    currentPrompt: sourcePrompt,
    failureKind,
    mode,
    logger,
    context,
  });
  if (mode === "light") {
    return buildSafetyRetryImagePrompt(modelPrompt || sourcePrompt);
  }
  return cleanPromptText(modelPrompt || sourcePrompt);
}

export async function invokeImageGenerateWithRetry({
  registry,
  input = {},
  context = {},
  logger = null,
  maxAttempts = IMAGE_MAX_ATTEMPTS,
  promptRewriteProvider = null,
} = {}) {
  const originalPrompt = String(input?.prompt || "").trim();
  let currentPrompt = originalPrompt;
  let lastError = null;
  let lastFailureKind = null;
  let attemptsUsed = 0;
  const startedAt = Date.now();
  const attempts = Math.max(1, Number.parseInt(String(maxAttempts || IMAGE_MAX_ATTEMPTS), 10) || IMAGE_MAX_ATTEMPTS);

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    attemptsUsed = attempt;
    try {
      const result = await registry.invoke("image.generate", {
        ...input,
        ...(currentPrompt ? { prompt: currentPrompt } : {}),
        _imageOriginalPrompt: originalPrompt,
        _imageRetryAttempt: attempt,
      }, context);
      const mediaUrl = String(result?.mediaUrl || result?.imagePath || "").trim();
      if (!mediaUrl) throw new Error("image.generate returned no image path");
      return {
        ok: true,
        result,
        attempt,
        attempts: attempt,
        originalPrompt,
        prompt: currentPrompt,
        failureKind: null,
        error: null,
        durationMs: Date.now() - startedAt,
      };
    } catch (error) {
      lastError = error;
      if (!currentPrompt && error?.imagePrompt && error?.imageProvider !== "forge") {
        currentPrompt = String(error.imagePrompt || "").trim();
      }
      lastFailureKind = classifyImageFailure(error);
      await logger?.event?.("image_generation_attempt_failed", {
        attempt,
        maxAttempts: attempts,
        failureKind: lastFailureKind,
        retryable: !NON_RETRYABLE_FAILURE_KINDS.has(lastFailureKind) && attempt < attempts,
        originalPrompt,
        prompt: currentPrompt,
        caption: String(input?.caption || ""),
        error: String(error?.message || error),
        ...context,
      });
      if (NON_RETRYABLE_FAILURE_KINDS.has(lastFailureKind) || attempt >= attempts) break;
      currentPrompt = await nextImageAttemptPrompt({
        originalPrompt,
        currentPrompt,
        failureKind: lastFailureKind,
        nextAttempt: attempt + 1,
        promptRewriteProvider,
        logger,
        context,
      });
      await logger?.event?.("image_generation_retry_queued", {
        attempt,
        nextAttempt: attempt + 1,
        failureKind: lastFailureKind,
        originalPrompt,
        nextPrompt: currentPrompt,
        caption: String(input?.caption || ""),
        promptChanged: currentPrompt !== originalPrompt,
        ...context,
      });
    }
  }

  return {
    ok: false,
    result: null,
    attempt: attemptsUsed,
    attempts: attemptsUsed,
    maxAttempts: attempts,
    originalPrompt,
    prompt: currentPrompt,
    failureKind: lastFailureKind,
    error: String(lastError?.message || lastError || "image generation failed"),
    durationMs: Date.now() - startedAt,
  };
}

function imageErrorText(error) {
  return [
    error?.message,
    error?.cause?.message,
    error?.details?.error?.message,
    error?.details?.error?.code,
    error?.code,
  ].filter(Boolean).join("\n");
}

async function rewriteImagePromptWithProvider({
  provider,
  originalPrompt,
  currentPrompt,
  failureKind,
  mode,
  logger = null,
  context = {},
} = {}) {
  if (!provider?.generateText) return "";
  const startedAt = Date.now();
  try {
    const result = await provider.generateText({
      purpose: `image-prompt-retry-${mode}`,
      instructions: imagePromptRewriteInstructions(mode),
      input: [userTextMessage([
        `失败类型：${failureKind || ""}`,
        "",
        "【原始图片提示词】",
        String(originalPrompt || "").trim(),
        "",
        "【本次失败使用的图片提示词】",
        String(currentPrompt || "").trim(),
      ].join("\n"))],
    });
    if (!result?.ok) throw new Error(result?.error || "image prompt rewrite provider failed");
    const prompt = extractPromptFromRewriteText(result.text);
    await logger?.event?.("image_prompt_rewrite_completed", {
      mode,
      failureKind,
      provider: result.provider || provider.name || "",
      durationMs: Date.now() - startedAt,
      promptChanged: cleanPromptText(prompt) !== cleanPromptText(currentPrompt),
      ...context,
    });
    return prompt;
  } catch (error) {
    await logger?.event?.("image_prompt_rewrite_failed", {
      mode,
      failureKind,
      durationMs: Date.now() - startedAt,
      error: String(error?.message || error),
      ...context,
    });
    return "";
  }
}

function imagePromptRewriteInstructions(mode) {
  const base = [
    "你只负责把图片生成提示词改写成中文。",
    "只输出 JSON：{\"prompt\":\"改写后的中文图片提示词\"}。",
    "不要输出解释、代码块或多余字段。",
    "改写后的 prompt 不能是英文，不能夹带英文长句。",
  ];
  if (mode === "strong") {
    return [
      ...base,
      "这次要彻底去除你判断可能触发安全审查的词、服装细节、身体部位强调或暧昧表达。",
      "保留主体、自然生活场景、构图、光线和基本情绪即可；必要时把服装改成普通日常穿着。",
    ].join("\n");
  }
  return [
    ...base,
    "这次尽量保持原意不变，只替换或改写这些高危词。",
    `高危词：${HIGH_RISK_IMAGE_PROMPT_TERMS.join("、")}`,
    "改写后仍要保留主体、场景、构图、光线和情绪。",
  ].join("\n");
}

function extractPromptFromRewriteText(text) {
  const raw = String(text || "").trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    return cleanPromptText(parsed?.prompt || "");
  } catch {
    return cleanPromptText(raw);
  }
}

function cleanPromptText(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/\s+([，,。.!?；;:：])/g, "$1")
    .replace(/([，,。；;:：]){2,}/g, "$1")
    .replace(/^[ ，,。；;:：]+|[ ，,。；;:：]+$/g, "")
    .trim();
}
