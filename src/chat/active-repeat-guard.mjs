import path from "node:path";

import { parseJsonPayload } from "../core/model-output/message-parser.mjs";
import { paths } from "../core/config/project-paths.mjs";
import { readTextIfExists } from "../core/storage/text-file.mjs";
import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { readSemanticEvents } from "../persona/context/semantic-transcript-store.mjs";
import { userTextMessage } from "../providers/prompt-messages.mjs";
import { normalizeChatOutput } from "./chat-output.mjs";
import { splitChatBubbles } from "./bubble-splitter.mjs";
import { parseActiveOutput, logModelOutputNormalization } from "./active-provider-turn.mjs";

const ACTIVE_REPEAT_RECENT_LIMIT = 5;
const ACTIVE_REPEAT_EVENT_READ_LIMIT = 120;
const ACTIVE_REPEAT_CONTEXT_CHARS = 4000;

export async function applyActiveRepeatGuard({
  provider,
  context,
  sessionId,
  output,
} = {}) {
  const normalized = normalizeChatOutput(output);
  const recentActiveMessages = await readRecentActiveMessages({ sessionId });
  if (!provider || normalized.messages.length === 0 || recentActiveMessages.length === 0) {
    return {
      output: normalized,
      quality: {
        checked: false,
        skipped: true,
        reason: recentActiveMessages.length === 0 ? "no-recent-active" : "active-repeat-check-unavailable",
        failedReasons: [],
        rewrote: false,
      },
    };
  }

  const firstCheck = await judgeActiveRepeat({
    provider,
    context,
    candidateText: normalized.messages.join("\n"),
    recentActiveMessages,
  });
  if (!firstCheck.repeated) {
    await logActiveRepeatGuard({
      firstCheck,
      candidateText: normalized.messages.join("\n"),
      recentActiveMessages,
      rewrote: false,
      skipped: false,
    });
    return {
      output: normalized,
      quality: {
        checked: firstCheck.checked,
        skipped: false,
        reason: "active-repeat-ok",
        failedReasons: [],
        rewrote: false,
        activeRepeat: firstCheck,
      },
    };
  }

  const rewrite = await rewriteActiveRepeat({
    provider,
    context,
    candidateText: normalized.messages.join("\n"),
    recentActiveMessages,
    reason: firstCheck.reason,
    rewriteHint: firstCheck.rewriteHint,
  });
  if (!rewrite.output.messages.length) {
    const emptyOutput = normalizeChatOutput({ ...normalized, messages: [] });
    await logActiveRepeatGuard({
      firstCheck,
      candidateText: normalized.messages.join("\n"),
      rewrite,
      recentActiveMessages,
      rewrote: false,
      skipped: true,
    });
    return {
      output: emptyOutput,
      quality: {
        checked: true,
        skipped: false,
        reason: "active-repeat-rewrite-empty",
        failedReasons: ["active_repeat"],
        rewrote: false,
        activeRepeat: firstCheck,
        rewrite,
      },
    };
  }

  const rewrittenOutput = splitChatBubbles(normalizeChatOutput({
    ...normalized,
    messages: rewrite.output.messages,
  }));
  const secondCheck = await judgeActiveRepeat({
    provider,
    context,
    candidateText: rewrittenOutput.messages.join("\n"),
    recentActiveMessages,
  });
  const stillRepeated = secondCheck.checked && secondCheck.repeated;
  const finalOutput = stillRepeated
    ? normalizeChatOutput({ ...rewrittenOutput, messages: [] })
    : rewrittenOutput;
  await logActiveRepeatGuard({
    firstCheck,
    secondCheck,
    candidateText: normalized.messages.join("\n"),
    rewrittenText: rewrittenOutput.messages.join("\n"),
    rewrite,
    recentActiveMessages,
    rewrote: true,
    skipped: stillRepeated,
  });
  return {
    output: finalOutput,
    quality: {
      checked: true,
      skipped: false,
      reason: stillRepeated ? "active-repeat-after-rewrite" : "active-repeat-rewritten",
      failedReasons: stillRepeated ? ["active_repeat"] : [],
      rewrote: true,
      activeRepeat: firstCheck,
      rewrite,
      secondActiveRepeat: secondCheck,
    },
  };
}

async function readRecentActiveMessages({ sessionId } = {}) {
  const events = await readSemanticEvents({ sessionId, limit: ACTIVE_REPEAT_EVENT_READ_LIMIT });
  return events
    .filter((event) => event?.role === "assistant" && event?.source === "active-chat")
    .map((event) => ({
      at: event.at || "",
      text: String(event.text || "").trim(),
    }))
    .filter((event) => event.text && !/^active-delivered-\d+/.test(event.text))
    .slice(-ACTIVE_REPEAT_RECENT_LIMIT);
}

async function judgeActiveRepeat({
  provider,
  context,
  candidateText,
  recentActiveMessages,
} = {}) {
  const instructions = await readTextIfExists(path.join(paths.prompts, "chat", "active_repeat_check.md"));
  const result = await provider.generateText({
    purpose: "active-chat-repeat-check",
    instructions: [
      "Judge AgentYou active chat repetition. Output JSON.",
      instructions.trim(),
    ].filter(Boolean).join("\n\n"),
    input: [userTextMessage(activeRepeatJudgeInput({
      context,
      candidateText,
      recentActiveMessages,
    }))],
  });
  if (!result.ok) {
    return {
      checked: true,
      repeated: false,
      reason: result.error || "active repeat judge failed",
      provider: result.provider || provider?.name || "",
      model: result.model || "",
      usage: result.usage || null,
      durationMs: result.durationMs || 0,
    };
  }
  const parsed = parseJsonPayload(result.text);
  if (!parsed || typeof parsed !== "object") {
    return {
      checked: true,
      repeated: false,
      reason: "active repeat judge returned non-json",
      provider: result.provider || provider?.name || "",
      model: result.model || "",
      usage: result.usage || null,
      durationMs: result.durationMs || 0,
    };
  }
  return {
    checked: true,
    repeated: parsed.repeated === true,
    reason: String(parsed.reason || "").trim(),
    rewriteHint: String(parsed.rewrite_hint || parsed.rewriteHint || "").trim(),
    provider: result.provider || provider?.name || "",
    model: result.model || "",
    usage: result.usage || null,
    durationMs: result.durationMs || 0,
  };
}

async function rewriteActiveRepeat({
  provider,
  context,
  candidateText,
  recentActiveMessages,
  reason = "",
  rewriteHint = "",
} = {}) {
  const instructions = await readTextIfExists(path.join(paths.prompts, "chat", "active_repeat_rewrite.md"));
  const result = await provider.generateText({
    purpose: "active-chat-repeat-rewrite",
    instructions: [
      "Rewrite AgentYou active chat output. Output JSON.",
      instructions.trim(),
    ].filter(Boolean).join("\n\n"),
    input: [userTextMessage([
      activeRepeatRewriteInput({ context, candidateText, recentActiveMessages }),
      "",
      "【重复原因】",
      reason || "无",
      "",
      "【调整方向】",
      rewriteHint || "换一个不重复的具体内容。",
    ].join("\n"))],
  });
  if (!result.ok) {
    return {
      rewrote: false,
      output: normalizeChatOutput({ messages: [] }),
      error: result.error || "active repeat rewrite failed",
      provider: result.provider || provider?.name || "",
      model: result.model || "",
      usage: result.usage || null,
      durationMs: result.durationMs || 0,
    };
  }
  const normalizedResult = parseActiveOutput(result.text, { provider, purpose: "active-chat-repeat-rewrite" });
  await logModelOutputNormalization(normalizedResult, {});
  const output = normalizeChatOutput(normalizedResult.output);
  return {
    rewrote: output.messages.length > 0,
    output,
    provider: result.provider || provider?.name || "",
    model: result.model || "",
    usage: result.usage || null,
    durationMs: result.durationMs || 0,
    runDir: result.runDir || null,
  };
}

function activeRepeatJudgeInput({ context, candidateText, recentActiveMessages }) {
  return [
    "【RECENT_SEMANTIC_CONTEXT】",
    tailText(String(context?.recentText || "").trim(), ACTIVE_REPEAT_CONTEXT_CHARS) || "无",
    "",
    "【RECENT_ACTIVE_MESSAGES】",
    JSON.stringify(recentActiveMessages, null, 2),
    "",
    "【CANDIDATE_ACTIVE_MESSAGE】",
    String(candidateText || "").trim(),
  ].join("\n");
}

function activeRepeatRewriteInput({ context, candidateText, recentActiveMessages }) {
  return [
    "【CURRENT_PLAN】",
    String(context?.planText || "").trim() || "无",
    "",
    "【CURRENT_USER_STATE】",
    String(context?.userCurrentStateText || "").trim() || "无",
    "",
    activeRepeatJudgeInput({ context, candidateText, recentActiveMessages }),
  ].join("\n");
}

function tailText(text, maxChars) {
  const value = String(text || "");
  const limit = Math.max(0, Number(maxChars) || 0);
  return limit > 0 && value.length > limit ? value.slice(-limit) : value;
}

async function logActiveRepeatGuard({
  firstCheck,
  secondCheck = null,
  candidateText = "",
  rewrittenText = "",
  rewrite = null,
  recentActiveMessages,
  rewrote,
  skipped,
} = {}) {
  await appendRunLog("active_chat_repeat_guard", {
    checked: Boolean(firstCheck?.checked),
    repeated: Boolean(firstCheck?.repeated),
    reason: firstCheck?.reason || "",
    rewriteHint: firstCheck?.rewriteHint || "",
    firstProvider: firstCheck?.provider || "",
    firstModel: firstCheck?.model || "",
    firstUsage: firstCheck?.usage || null,
    firstDurationMs: firstCheck?.durationMs || 0,
    rewrote: Boolean(rewrote),
    skipped: Boolean(skipped),
    secondRepeated: secondCheck ? Boolean(secondCheck.repeated) : null,
    secondReason: secondCheck?.reason || "",
    secondProvider: secondCheck?.provider || "",
    secondModel: secondCheck?.model || "",
    secondUsage: secondCheck?.usage || null,
    secondDurationMs: secondCheck?.durationMs || 0,
    rewriteProvider: rewrite?.provider || "",
    rewriteModel: rewrite?.model || "",
    rewriteUsage: rewrite?.usage || null,
    rewriteDurationMs: rewrite?.durationMs || 0,
    candidateText: String(candidateText || ""),
    rewrittenText: String(rewrittenText || rewrite?.output?.messages?.join("\n") || ""),
    rewriteError: rewrite?.error || null,
    recentActiveMessages: Array.isArray(recentActiveMessages) ? recentActiveMessages : [],
    recentActiveCount: Array.isArray(recentActiveMessages) ? recentActiveMessages.length : 0,
  });
}
