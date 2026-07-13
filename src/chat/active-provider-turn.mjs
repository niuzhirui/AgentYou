import path from "node:path";

import { normalizeModelChatOutput } from "./model-output-normalizer.mjs";
import { splitChatBubbles } from "./bubble-splitter.mjs";
import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { buildAgentContext } from "../model-input/context-reader.mjs";
import { readTextIfExists } from "../core/storage/text-file.mjs";
import { paths } from "../core/config/project-paths.mjs";
import {
  buildChatProviderRequest,
  CHAT_MOTIVATION,
} from "../model-input/chat-injections.mjs";
import { modelUsageEntries, modelUsageEntry } from "../providers/usage-log.mjs";

export function parseActiveOutput(text, { provider = null, purpose = "active-chat" } = {}) {
  return normalizeModelChatOutput(text, {
    provider: provider?.name || provider?.provider || "",
    model: provider?.model || "",
    purpose,
  });
}

export async function logModelOutputNormalization(normalized, { sessionId, channel } = {}) {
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

function activeProviderPurpose(mode = "normal") {
  return mode === "promise_due" ? "active-chat-promise-due" : "active-chat";
}

export async function runActiveProviderTurn({
  provider,
  config = null,
  sessionId,
  channel = "local",
  now = new Date(),
  mode = "normal",
  force = false,
  forcePromptText = "",
  taskInstruction = "",
} = {}) {
  let context = null;
  let instructions = "";
  let injection = null;

  if (mode === "promise_due") {
    const [promiseInstructions, promiseContext] = await Promise.all([
      readTextIfExists(path.join(paths.prompts, "chat", "promise_due.md")),
      buildAgentContext({
        sessionId,
        now,
        careHookOptions: config?.careHooks || {},
        contextStatePath: config?.llm?.context?.statePath,
      }),
    ]);
    context = promiseContext;
    instructions = promiseInstructions;
    injection = buildChatProviderRequest({
      motivation: CHAT_MOTIVATION.promiseDue,
      taskInstructions: instructions,
      context,
      provider,
      taskInstruction,
    });
  } else {
    [instructions, context] = await Promise.all([
      readTextIfExists(path.join(paths.prompts, "chat", "active_unified.md")),
      buildAgentContext({
        sessionId,
        now,
        careHookOptions: config?.careHooks || {},
        contextStatePath: config?.llm?.context?.statePath,
      }),
    ]);
    injection = buildChatProviderRequest({
      motivation: CHAT_MOTIVATION.activeCheck,
      taskInstructions: instructions,
      context,
      provider,
      force,
      forcePrompt: forcePromptText,
    });
  }

  const purpose = activeProviderPurpose(mode);
  const result = await provider.generateText({
    purpose,
    instructions: injection.instructions,
    input: injection.input,
  });
  if (!result.ok) throw new Error(result.error || "active chat provider failed.");

  const usageBreakdown = modelUsageEntries([
    modelUsageEntry(purpose, result, { provider: result?.provider || provider?.name || "" }),
  ]);
  const normalizedResult = parseActiveOutput(result.text, { provider, purpose });
  await logModelOutputNormalization(normalizedResult, { sessionId, channel });

  return {
    result,
    context,
    usageBreakdown,
    output: splitChatBubbles(normalizedResult.output),
  };
}
