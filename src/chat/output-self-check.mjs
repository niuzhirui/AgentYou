import { normalizeChatOutput } from "./chat-output.mjs";
import { parseJsonPayload } from "../core/model-output/message-parser.mjs";
import { normalizeModelChatOutput } from "./model-output-normalizer.mjs";
import { userTextMessage } from "../providers/prompt-messages.mjs";
import { appendRunLog } from "../core/runtime/run-logger.mjs";

const RECENT_ASSISTANT_LIMIT = 6;
const RECENT_ASSISTANT_MAX_CHARS = 1600;
const RECENT_DIALOGUE_TAIL_LIMIT = 12;
const DRAFT_MAX_CHARS = 6000;
const MAX_SELF_CHECK_REWRITES = 3;
const REVIEW_ISSUE_TYPES = new Set(["role_mismatch", "reply_target_mismatch", "format_mismatch"]);

export function shouldRunDeepSeekOutputSelfCheck(provider) {
  return String(provider?.name || "").toLowerCase() === "deepseek";
}

export function buildDeepSeekOutputSelfCheckInput({ userText = "", output = null, context = null, conversationMode = "passive" } = {}) {
  const normalized = normalizeChatOutput(output);
  const isActive = conversationMode === "active";
  return [
    isActive ? "【本轮触发事实】" : "【当前用户消息】",
    String(userText || "").trim() || (isActive ? "当前没有新的用户消息；这是主动聊天。" : "无"),
    "",
    "【近期优的回复】",
    renderRecentAssistantMessages(context?.recentEvents) || "无",
    "",
    "【待发送草稿】",
    compactJson({
      messages: normalized.messages,
      actions: normalized.actions,
      stateUpdates: normalized.stateUpdates,
    }, DRAFT_MAX_CHARS),
    "",
    "【发送前自检目标】",
    "1. 检查角色事实：助手与用户的动作、状态和感受不能写反。",
    isActive
      ? "2. 检查发起对象：当前没有新的用户消息；不要把上一轮优说过的话当成用户刚说的话。"
      : "2. 检查回应对象：当前用户消息是本轮唯一直接回应对象；不要把上一轮优说过的话当成用户刚说的话。",
    "3. 检查格式：草稿必须是可直接发送给用户的自然消息；不要包含 JSON、字段名、Markdown 代码块、审查/改写说明、系统提示、标签残片或其它格式错乱内容。",
    "4. 如果草稿命中上面任一风险，丢弃草稿，按当前事实重写；如果没有风险，必须原样返回草稿内容，不要为了润色改写。",
    "",
    "【表达要求】",
    "不要因为自检而缩短、降级或变保守。保持当前场景应有的详略和语气。",
    "不要输出检查过程、标签、Markdown 或解释。",
    "",
    "【输出格式】",
    "只输出 JSON 对象：{\"messages\":[\"...\"],\"actions\":[],\"stateUpdates\":[]}。",
  ].join("\n");
}

export async function runDeepSeekOutputSelfCheck({
  provider = null,
  reviewProvider = null,
  userText = "",
  output = null,
  context = null,
  purpose = "chat-output-self-check",
  conversationMode = "passive",
} = {}) {
  const normalized = normalizeChatOutput(output);
  if (!shouldRunDeepSeekOutputSelfCheck(provider)) {
    return {
      output: normalized,
      providerResult: null,
      quality: skippedQuality("output-self-check-non-deepseek"),
    };
  }
  if (!normalized.messages.length) {
    return {
      output: normalized,
      providerResult: null,
      quality: skippedQuality("output-self-check-empty-output"),
    };
  }
  if (reviewProvider && conversationMode === "passive") {
    return runReviewedDeepSeekOutputSelfCheck({
      provider,
      reviewProvider,
      userText,
      output: normalized,
      context,
      purpose,
      conversationMode,
    });
  }

  let currentOutput = normalized;
  let rewriteCount = 0;
  let round = 0;
  const roundResults = [];
  let aggregateResult = null;

  while (true) {
    round += 1;
    const inputText = buildDeepSeekOutputSelfCheckInput({ userText, output: currentOutput, context, conversationMode });
    let result;
    try {
      result = await provider.generateText({
        purpose,
        instructions: "你是 AgentYou 的发送前自检改写器。只做角色和回应对象检查；必要时丢弃草稿重写。输出 JSON。",
        input: [userTextMessage(inputText)],
      });
    } catch (error) {
      const quality = checkedQuality({
        reason: "output-self-check-error",
        failedReasons: ["output_self_check_error"],
        rewrote: rewriteCount > 0,
        provider: aggregateResult?.provider || provider?.name || "",
        durationMs: aggregateResult?.durationMs || 0,
        error: error?.message || String(error || ""),
        rounds: roundResults,
        rewriteCount,
        exhausted: false,
      });
      await logOutputSelfCheck({
        purpose,
        conversationMode,
        provider,
        userText,
        inputText,
        draftOutput: currentOutput,
        finalOutput: currentOutput,
        quality,
        round,
        rewriteCount,
        maxRewriteCount: MAX_SELF_CHECK_REWRITES,
        stopReason: "error",
        error: error?.message || String(error || ""),
      });
      return {
        output: currentOutput,
        providerResult: aggregateResult,
        quality,
      };
    }
    aggregateResult = mergeSelfCheckResults(aggregateResult, result);

    if (!result?.ok) {
      const quality = checkedQuality({
        reason: "output-self-check-provider-failed",
        failedReasons: ["output_self_check_failed"],
        rewrote: rewriteCount > 0,
        provider: aggregateResult?.provider || result?.provider || provider?.name || "",
        durationMs: aggregateResult?.durationMs || result?.durationMs || 0,
        error: result?.error || "",
        rounds: roundResults,
        rewriteCount,
        exhausted: false,
      });
      await logOutputSelfCheck({
        purpose,
        conversationMode,
        provider,
        userText,
        inputText,
        draftOutput: currentOutput,
        providerResult: result || null,
        finalOutput: currentOutput,
        quality,
        round,
        rewriteCount,
        maxRewriteCount: MAX_SELF_CHECK_REWRITES,
        stopReason: "provider-failed",
      });
      return {
        output: currentOutput,
        providerResult: aggregateResult,
        quality,
      };
    }

    const checkedOutput = parseSelfCheckOutput(result.text);
    if (!checkedOutput.messages.length) {
      const quality = checkedQuality({
        reason: "output-self-check-empty-review",
        failedReasons: ["output_self_check_empty"],
        rewrote: rewriteCount > 0,
        provider: aggregateResult?.provider || result.provider || provider?.name || "",
        durationMs: aggregateResult?.durationMs || result.durationMs || 0,
        rounds: roundResults,
        rewriteCount,
        exhausted: false,
      });
      await logOutputSelfCheck({
        purpose,
        conversationMode,
        provider,
        userText,
        inputText,
        draftOutput: currentOutput,
        providerResult: result,
        checkedOutput,
        finalOutput: currentOutput,
        quality,
        round,
        rewriteCount,
        maxRewriteCount: MAX_SELF_CHECK_REWRITES,
        stopReason: "empty-review",
      });
      return {
        output: currentOutput,
        providerResult: aggregateResult,
        quality,
      };
    }

    const nextOutput = normalizeChatOutput({
      ...currentOutput,
      messages: checkedOutput.messages,
    });
    const rewroteThisRound = !sameMessages(nextOutput, currentOutput);
    const canApplyRewrite = rewriteCount < MAX_SELF_CHECK_REWRITES;
    const appliedOutput = rewroteThisRound && canApplyRewrite ? nextOutput : currentOutput;
    const nextRewriteCount = rewroteThisRound && canApplyRewrite ? rewriteCount + 1 : rewriteCount;
    const exhausted = rewroteThisRound && !canApplyRewrite;
    const roundInfo = {
      round,
      rewrote: rewroteThisRound,
      applied: rewroteThisRound && canApplyRewrite,
      provider: result.provider || provider?.name || "",
      durationMs: result.durationMs || 0,
    };
    roundResults.push(roundInfo);
    const stopReason = !rewroteThisRound
      ? (rewriteCount > 0 ? "ok-after-rewrite" : "ok")
      : exhausted
        ? "max-rewrites"
        : "rewrite-applied";
    const roundQuality = checkedQuality({
      reason: stopReason === "rewrite-applied"
        ? "output-self-check-rewritten"
        : stopReason === "max-rewrites"
          ? "output-self-check-max-rewrites"
          : rewriteCount > 0
            ? "output-self-check-after-rewrite-ok"
            : "output-self-check-ok",
      failedReasons: exhausted ? ["output_self_check_max_rewrites"] : [],
      rewrote: nextRewriteCount > 0,
      provider: aggregateResult?.provider || result.provider || provider?.name || "",
      durationMs: aggregateResult?.durationMs || result.durationMs || 0,
      rounds: roundResults,
      rewriteCount: nextRewriteCount,
      exhausted,
    });
    await logOutputSelfCheck({
      purpose,
      conversationMode,
      provider,
      userText,
      inputText,
      draftOutput: currentOutput,
      providerResult: result,
      checkedOutput,
      finalOutput: appliedOutput,
      quality: roundQuality,
      round,
      rewriteCount: nextRewriteCount,
      maxRewriteCount: MAX_SELF_CHECK_REWRITES,
      stopReason,
    });

    if (!rewroteThisRound || exhausted) {
      return {
        output: appliedOutput,
        providerResult: aggregateResult,
        quality: roundQuality,
      };
    }
    currentOutput = nextOutput;
    rewriteCount = nextRewriteCount;
  }
}

async function runReviewedDeepSeekOutputSelfCheck({
  provider = null,
  reviewProvider = null,
  userText = "",
  output = null,
  context = null,
  purpose = "chat-output-self-check",
  conversationMode = "passive",
} = {}) {
  let currentOutput = normalizeChatOutput(output);
  let rewriteCount = 0;
  let round = 0;
  const roundResults = [];
  let aggregateResult = null;

  while (true) {
    round += 1;
    const reviewInputText = buildOutputReviewInput({ userText, output: currentOutput, context });
    let reviewResult;
    try {
      reviewResult = await reviewProvider.generateText({
        purpose: `${purpose}:review`,
        instructions: "你是 AgentYou 的发送前问题审查器。只列问题，不改写，不给改写方向。必须输出 JSON。",
        input: [userTextMessage(reviewInputText)],
      });
    } catch (error) {
      const quality = checkedQuality({
        reason: "output-self-check-error",
        failedReasons: ["output_self_check_error"],
        rewrote: rewriteCount > 0,
        provider: aggregateResult?.provider || reviewProvider?.name || "",
        durationMs: aggregateResult?.durationMs || 0,
        error: error?.message || String(error || ""),
        rounds: roundResults,
        rewriteCount,
        exhausted: false,
      });
      await logOutputSelfCheck({
        purpose,
        conversationMode,
        provider,
        reviewProvider,
        userText,
        inputText: reviewInputText,
        draftOutput: currentOutput,
        finalOutput: currentOutput,
        quality,
        round,
        rewriteCount,
        maxRewriteCount: MAX_SELF_CHECK_REWRITES,
        stopReason: "review-error",
        error: error?.message || String(error || ""),
      });
      return {
        output: currentOutput,
        providerResult: aggregateResult,
        quality,
      };
    }
    aggregateResult = mergeSelfCheckResults(aggregateResult, reviewResult);

    if (!reviewResult?.ok) {
      const quality = checkedQuality({
        reason: "output-self-check-provider-failed",
        failedReasons: ["output_self_check_failed"],
        rewrote: rewriteCount > 0,
        provider: aggregateResult?.provider || reviewResult?.provider || reviewProvider?.name || "",
        durationMs: aggregateResult?.durationMs || reviewResult?.durationMs || 0,
        error: reviewResult?.error || "",
        rounds: roundResults,
        rewriteCount,
        exhausted: false,
      });
      await logOutputSelfCheck({
        purpose,
        conversationMode,
        provider,
        reviewProvider,
        userText,
        inputText: reviewInputText,
        draftOutput: currentOutput,
        providerResult: reviewResult || null,
        finalOutput: currentOutput,
        quality,
        round,
        rewriteCount,
        maxRewriteCount: MAX_SELF_CHECK_REWRITES,
        stopReason: "review-provider-failed",
      });
      return {
        output: currentOutput,
        providerResult: aggregateResult,
        quality,
      };
    }

    const review = parseOutputReview(reviewResult.text);
    const reviewRoundInfo = {
      round,
      reviewProvider: reviewResult.provider || reviewProvider?.name || "",
      reviewDurationMs: reviewResult.durationMs || 0,
      issueCount: review.details.length,
      otherIssueCount: review.other.length,
    };

    if (!review.details.length) {
      const roundInfo = {
        ...reviewRoundInfo,
        rewrote: false,
        applied: false,
        provider: reviewResult.provider || reviewProvider?.name || "",
        durationMs: reviewResult.durationMs || 0,
      };
      roundResults.push(roundInfo);
      const quality = checkedQuality({
        reason: rewriteCount > 0 ? "output-self-check-after-rewrite-ok" : "output-self-check-ok",
        failedReasons: [],
        rewrote: rewriteCount > 0,
        provider: aggregateResult?.provider || reviewResult.provider || reviewProvider?.name || "",
        durationMs: aggregateResult?.durationMs || reviewResult.durationMs || 0,
        rounds: roundResults,
        rewriteCount,
        exhausted: false,
      });
      await logOutputSelfCheck({
        purpose,
        conversationMode,
        provider,
        reviewProvider,
        userText,
        inputText: reviewInputText,
        draftOutput: currentOutput,
        providerResult: reviewResult,
        review,
        checkedOutput: currentOutput,
        finalOutput: currentOutput,
        quality,
        round,
        rewriteCount,
        maxRewriteCount: MAX_SELF_CHECK_REWRITES,
        stopReason: rewriteCount > 0 ? "ok-after-rewrite" : "ok",
      });
      return {
        output: currentOutput,
        providerResult: aggregateResult,
        quality,
      };
    }

    if (rewriteCount >= MAX_SELF_CHECK_REWRITES) {
      const roundInfo = {
        ...reviewRoundInfo,
        rewrote: false,
        applied: false,
        provider: reviewResult.provider || reviewProvider?.name || "",
        durationMs: reviewResult.durationMs || 0,
      };
      roundResults.push(roundInfo);
      const quality = checkedQuality({
        reason: "output-self-check-max-rewrites",
        failedReasons: ["output_self_check_max_rewrites"],
        rewrote: rewriteCount > 0,
        provider: aggregateResult?.provider || reviewResult.provider || reviewProvider?.name || "",
        durationMs: aggregateResult?.durationMs || reviewResult.durationMs || 0,
        rounds: roundResults,
        rewriteCount,
        exhausted: true,
      });
      await logOutputSelfCheck({
        purpose,
        conversationMode,
        provider,
        reviewProvider,
        userText,
        inputText: reviewInputText,
        draftOutput: currentOutput,
        providerResult: reviewResult,
        review,
        checkedOutput: currentOutput,
        finalOutput: currentOutput,
        quality,
        round,
        rewriteCount,
        maxRewriteCount: MAX_SELF_CHECK_REWRITES,
        stopReason: "max-rewrites",
      });
      return {
        output: currentOutput,
        providerResult: aggregateResult,
        quality,
      };
    }

    const rewriteInputText = buildDetailOnlyRewriteInput({ userText, output: currentOutput, context, details: review.details });
    let rewriteResult;
    try {
      rewriteResult = await provider.generateText({
        purpose: `${purpose}:rewrite`,
        instructions: "你是 AgentYou 的发送前重写器。按给出的几个问题重写原回复。只输出最终消息正文。",
        input: [userTextMessage(rewriteInputText)],
      });
    } catch (error) {
      const quality = checkedQuality({
        reason: "output-self-check-error",
        failedReasons: ["output_self_check_error"],
        rewrote: rewriteCount > 0,
        provider: aggregateResult?.provider || provider?.name || "",
        durationMs: aggregateResult?.durationMs || 0,
        error: error?.message || String(error || ""),
        rounds: roundResults,
        rewriteCount,
        exhausted: false,
      });
      await logOutputSelfCheck({
        purpose,
        conversationMode,
        provider,
        reviewProvider,
        userText,
        inputText: rewriteInputText,
        reviewInputText,
        draftOutput: currentOutput,
        providerResult: rewriteResult || null,
        reviewProviderResult: reviewResult,
        review,
        finalOutput: currentOutput,
        quality,
        round,
        rewriteCount,
        maxRewriteCount: MAX_SELF_CHECK_REWRITES,
        stopReason: "rewrite-error",
        error: error?.message || String(error || ""),
      });
      return {
        output: currentOutput,
        providerResult: aggregateResult,
        quality,
      };
    }
    aggregateResult = mergeSelfCheckResults(aggregateResult, rewriteResult);

    if (!rewriteResult?.ok) {
      const quality = checkedQuality({
        reason: "output-self-check-provider-failed",
        failedReasons: ["output_self_check_failed"],
        rewrote: rewriteCount > 0,
        provider: aggregateResult?.provider || rewriteResult?.provider || provider?.name || "",
        durationMs: aggregateResult?.durationMs || rewriteResult?.durationMs || 0,
        error: rewriteResult?.error || "",
        rounds: roundResults,
        rewriteCount,
        exhausted: false,
      });
      await logOutputSelfCheck({
        purpose,
        conversationMode,
        provider,
        reviewProvider,
        userText,
        inputText: rewriteInputText,
        reviewInputText,
        draftOutput: currentOutput,
        providerResult: rewriteResult || null,
        reviewProviderResult: reviewResult,
        review,
        finalOutput: currentOutput,
        quality,
        round,
        rewriteCount,
        maxRewriteCount: MAX_SELF_CHECK_REWRITES,
        stopReason: "rewrite-provider-failed",
      });
      return {
        output: currentOutput,
        providerResult: aggregateResult,
        quality,
      };
    }

    const checkedOutput = parseSelfCheckOutput(rewriteResult.text);
    if (!checkedOutput.messages.length) {
      const quality = checkedQuality({
        reason: "output-self-check-empty-review",
        failedReasons: ["output_self_check_empty"],
        rewrote: rewriteCount > 0,
        provider: aggregateResult?.provider || rewriteResult.provider || provider?.name || "",
        durationMs: aggregateResult?.durationMs || rewriteResult.durationMs || 0,
        rounds: roundResults,
        rewriteCount,
        exhausted: false,
      });
      await logOutputSelfCheck({
        purpose,
        conversationMode,
        provider,
        reviewProvider,
        userText,
        inputText: rewriteInputText,
        reviewInputText,
        draftOutput: currentOutput,
        providerResult: rewriteResult,
        reviewProviderResult: reviewResult,
        review,
        checkedOutput,
        finalOutput: currentOutput,
        quality,
        round,
        rewriteCount,
        maxRewriteCount: MAX_SELF_CHECK_REWRITES,
        stopReason: "empty-review",
      });
      return {
        output: currentOutput,
        providerResult: aggregateResult,
        quality,
      };
    }

    const nextOutput = normalizeChatOutput({
      ...currentOutput,
      messages: checkedOutput.messages,
    });
    rewriteCount += 1;
    const rewroteThisRound = !sameMessages(nextOutput, currentOutput);
    const roundInfo = {
      ...reviewRoundInfo,
      rewrote: rewroteThisRound,
      applied: true,
      provider: rewriteResult.provider || provider?.name || "",
      durationMs: Number(reviewResult.durationMs || 0) + Number(rewriteResult.durationMs || 0),
      rewriteProvider: rewriteResult.provider || provider?.name || "",
      rewriteDurationMs: rewriteResult.durationMs || 0,
    };
    roundResults.push(roundInfo);
    const quality = checkedQuality({
      reason: "output-self-check-rewritten",
      failedReasons: [],
      rewrote: true,
      provider: aggregateResult?.provider || rewriteResult.provider || provider?.name || "",
      durationMs: aggregateResult?.durationMs || rewriteResult.durationMs || 0,
      rounds: roundResults,
      rewriteCount,
      exhausted: false,
    });
    await logOutputSelfCheck({
      purpose,
      conversationMode,
      provider,
      reviewProvider,
      userText,
      inputText: rewriteInputText,
      reviewInputText,
      draftOutput: currentOutput,
      providerResult: rewriteResult,
      reviewProviderResult: reviewResult,
      review,
      checkedOutput,
      finalOutput: nextOutput,
      quality,
      round,
      rewriteCount,
      maxRewriteCount: MAX_SELF_CHECK_REWRITES,
      stopReason: "rewrite-applied",
    });

    currentOutput = nextOutput;
  }
}

export function buildOutputReviewInput({ userText = "", output = null, context = null } = {}) {
  const normalized = normalizeChatOutput(output);
  return [
    "【当前用户消息】",
    String(userText || "").trim() || "无",
    "",
    "【近期优的回复】",
    renderRecentAssistantMessages(context?.recentEvents) || "无",
    "",
    "【待发送草稿】",
    compactJson({
      messages: normalized.messages,
    }, DRAFT_MAX_CHARS),
    "",
    "【审查任务】",
    "只判断三类会影响发送的问题：",
    "1. role_mismatch：把优和用户的动作、身份、感受、位置、计划写反了。",
    "2. reply_target_mismatch：没有回应当前用户消息，或把上一轮优说过的话当成用户刚说的话。",
    "3. format_mismatch：草稿不是可直接发送给用户的自然消息，包含 JSON、字段名、Markdown 代码块、审查/改写说明、系统提示、标签残片、空消息或其它格式错乱内容。",
    "重复、风格、亲密程度、尺度、是否露骨、是否够含蓄、是否够礼貌，都只能写成 other，不能归到上面三类。",
    "每个问题的 detail 必须是一句能直接给改写器看的明确问题，不写证据、不写改写方向。",
    "",
    "【输出格式】",
    "只输出 JSON：{\"ok\":true,\"issues\":[]} 或 {\"ok\":false,\"issues\":[{\"type\":\"role_mismatch|reply_target_mismatch|format_mismatch|other\",\"detail\":\"明确问题\"}]}。",
  ].join("\n");
}

export function buildDetailOnlyRewriteInput({ userText = "", output = null, context = null, details = [] } = {}) {
  const normalized = normalizeChatOutput(output);
  const dialogueTail = renderRecentDialogueTail({ events: context?.recentEvents, userText });
  const issueLines = (Array.isArray(details) ? details : [])
    .map((detail) => String(detail || "").trim())
    .filter(Boolean)
    .map((detail) => `- ${detail}`);
  return [
    "最近对话片段，供你理解当前话题，不要复读：",
    dialogueTail || "无",
    "",
    "当前用户消息：",
    String(userText || "").trim() || "无",
    "",
    "原回复：",
    normalized.messages.join("\n"),
    "",
    "这次只改下面这些问题：",
    ...(issueLines.length ? issueLines : ["- 无"]),
    "",
    "按这些问题重写原回复。只输出改写后的消息正文；如果分多条消息，就每条一行。",
    "不要解释，不要提“问题/草稿/修改/重写”。保持当前角色、称呼、语气、亲密程度和原回复信息量，不要明显缩短。",
  ].join("\n");
}

export function parseOutputReview(text) {
  const parsed = parseJsonPayload(text);
  const issues = Array.isArray(parsed?.issues) ? parsed.issues : [];
  const details = [];
  const other = [];
  for (const issue of issues) {
    const type = String(issue?.type || "").trim();
    const detail = String(issue?.detail || "").trim();
    if (!detail) continue;
    if (REVIEW_ISSUE_TYPES.has(type)) {
      details.push(detail);
    } else {
      other.push({ type, detail });
    }
  }
  return { details, other };
}

export function parseSelfCheckOutput(text) {
  return normalizeModelChatOutput(text, { purpose: "output-self-check" }).output;
}

export function mergeProviderResultWithSelfCheck(providerResult, selfCheckResult) {
  if (!selfCheckResult) return providerResult;
  const providerName = [
    String(providerResult?.provider || "").trim(),
    "self-check",
  ].filter(Boolean).join("+");
  return {
    ...providerResult,
    provider: providerName,
    durationMs: Number(providerResult?.durationMs || 0) + Number(selfCheckResult.durationMs || 0),
  };
}

function mergeSelfCheckResults(current, next) {
  if (!next) return current;
  if (!current) {
    return {
      ...next,
      durationMs: Number(next.durationMs || 0),
    };
  }
  return {
    ...next,
    provider: next.provider || current.provider || "",
    durationMs: Number(current.durationMs || 0) + Number(next.durationMs || 0),
  };
}

function sameMessages(left, right) {
  const leftText = normalizeChatOutput(left).messages.join("\n").trim();
  const rightText = normalizeChatOutput(right).messages.join("\n").trim();
  return leftText === rightText;
}

function renderRecentAssistantMessages(events = []) {
  const recent = (Array.isArray(events) ? events : [])
    .filter((event) => event?.role === "assistant")
    .map((event) => ({
      at: event.at || "",
      text: String(event.text || "").trim(),
    }))
    .filter((event) => event.text)
    .slice(-RECENT_ASSISTANT_LIMIT);
  const text = recent.map((event) => `${event.at ? `${event.at} ` : ""}优：${event.text}`.trim()).join("\n");
  return tailText(text, RECENT_ASSISTANT_MAX_CHARS);
}

function renderRecentDialogueTail({ events = [], userText = "", limit = RECENT_DIALOGUE_TAIL_LIMIT } = {}) {
  const recent = (Array.isArray(events) ? events : [])
    .filter((event) => event?.role === "user" || event?.role === "assistant")
    .slice(-Math.max(0, limit - 1))
    .map((event) => ({
      role: event.role === "assistant" ? "优" : "用户",
      at: event.at || "",
      text: String(event.text || "").trim(),
    }))
    .filter((event) => event.text);
  const currentText = String(userText || "").trim();
  if (currentText) {
    recent.push({
      role: "用户",
      at: "",
      text: currentText,
    });
  }
  return recent
    .slice(-limit)
    .map((event) => `${event.at ? `${event.at} ` : ""}${event.role}：${event.text}`.trim())
    .join("\n");
}

function compactJson(value, maxChars) {
  const text = JSON.stringify(value ?? null, null, 2);
  return text.length > maxChars ? `${text.slice(0, maxChars).trim()}\n...[truncated]` : text;
}

function tailText(text, maxChars) {
  const value = String(text || "");
  const limit = Math.max(0, Number(maxChars) || 0);
  return limit > 0 && value.length > limit ? value.slice(-limit) : value;
}

async function logOutputSelfCheck({
  purpose,
  conversationMode,
  provider,
  reviewProvider = null,
  userText,
  inputText,
  reviewInputText = "",
  draftOutput,
  providerResult = null,
  reviewProviderResult = null,
  review = null,
  checkedOutput = null,
  finalOutput = null,
  quality = null,
  round = 0,
  rewriteCount = 0,
  maxRewriteCount = MAX_SELF_CHECK_REWRITES,
  stopReason = "",
  error = "",
} = {}) {
  try {
    await appendRunLog("chat_output_self_check", {
      purpose,
      conversationMode,
      providerName: provider?.name || "",
      reviewProviderName: reviewProvider?.name || "",
      requestUserText: String(userText || ""),
      round,
      rewriteCount,
      maxRewriteCount,
      stopReason,
      inputText: String(inputText || ""),
      reviewInputText: String(reviewInputText || ""),
      draftOutput: normalizeChatOutput(draftOutput),
      providerResult: providerResult ? {
        ok: providerResult.ok === true,
        provider: providerResult.provider || "",
        durationMs: providerResult.durationMs || 0,
        runDir: providerResult.runDir || null,
        error: providerResult.error || "",
        text: String(providerResult.text || ""),
      } : null,
      reviewProviderResult: reviewProviderResult ? {
        ok: reviewProviderResult.ok === true,
        provider: reviewProviderResult.provider || "",
        durationMs: reviewProviderResult.durationMs || 0,
        runDir: reviewProviderResult.runDir || null,
        error: reviewProviderResult.error || "",
        text: String(reviewProviderResult.text || ""),
      } : null,
      review: review ? {
        details: Array.isArray(review.details) ? review.details.map(String) : [],
        other: Array.isArray(review.other) ? review.other.map((item) => ({ ...item })) : [],
      } : null,
      checkedOutput: checkedOutput ? normalizeChatOutput(checkedOutput) : null,
      finalOutput: finalOutput ? normalizeChatOutput(finalOutput) : null,
      quality,
      error,
    });
  } catch {
    // Logging must not change chat behavior.
  }
}

function skippedQuality(reason) {
  return {
    checked: false,
    skipped: true,
    reason,
    failedReasons: [],
    rewrote: false,
  };
}

function checkedQuality({
  reason,
  failedReasons = [],
  rewrote = false,
  provider = "",
  durationMs = 0,
  error = "",
  rounds = [],
  rewriteCount = 0,
  maxRewriteCount = MAX_SELF_CHECK_REWRITES,
  exhausted = false,
} = {}) {
  return {
    checked: true,
    skipped: false,
    reason,
    failedReasons,
    rewrote,
    outputSelfCheck: {
      provider,
      durationMs,
      error,
      rounds: Array.isArray(rounds) ? rounds.map((item) => ({ ...item })) : [],
      rewriteCount,
      maxRewriteCount,
      exhausted,
    },
  };
}
