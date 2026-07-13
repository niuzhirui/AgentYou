import path from "node:path";

import { normalizeChatOutput } from "./chat-output.mjs";
import { paths } from "../core/config/project-paths.mjs";
import { readTextIfExists } from "../core/storage/text-file.mjs";
import { createProvider } from "../providers/provider.mjs";
import { parseProviderSwitchCommand, providerSelectionDisplayName, providerSwitchUsage } from "../providers/provider-switch.mjs";
import { readProviderState, writeProviderState } from "../providers/provider-state.mjs";
import { buildAgentContext } from "../model-input/context-reader.mjs";
import { ContextManager, parseControlCommand } from "../persona/context/context-manager.mjs";
import { buildChatTokenSizeReport } from "../model-input/chat-injections.mjs";

export function passiveCommandOutput({ messages, type = "control", provider = null, meta = {} }) {
  return {
    ok: true,
    type,
    provider,
    durationMs: 0,
    output: normalizeChatOutput({ messages, actions: [], stateUpdates: [] }),
    runDir: null,
    meta,
  };
}

export async function handlePassiveControlLayer({
  userText,
  config,
  sessionId,
  channel,
  mediaInputs = [],
  provider = null,
} = {}) {
  const providerSwitch = parseProviderSwitchCommand(userText);
  if (providerSwitch) {
    const current = await readProviderState();
    if (!providerSwitch.requested) {
      return handledResult(passiveCommandOutput({
        messages: [providerStatusMessage(current)],
        type: "provider-switch",
        provider: current.chat.provider,
        meta: { state: current },
      }));
    }
    if (!providerSwitch.provider || !providerSwitch.selection || !providerSwitch.scope) {
      return handledResult(passiveCommandOutput({
        messages: [providerSwitchUsage()],
        type: "provider-switch",
        provider: current.provider,
      }));
    }
    const next = await writeProviderState(providerSwitch.requested, undefined, {
      all: providerSwitch.all,
      scope: providerSwitch.scope,
    });
    const mainSelection = { provider: next.provider, model: next.model };
    const message = providerSwitch.scope === "all"
      ? `已全局切换到 ${providerSelectionDisplayName(mainSelection)}。`
      : providerSwitch.scope === "main"
        ? `已切换 main 模型到 ${providerSelectionDisplayName(mainSelection)}。`
        : `已切换聊天模型到 ${providerSelectionDisplayName(next.chat)}。`;
    return handledResult(passiveCommandOutput({
      messages: [message],
      type: "provider-switch",
      provider: providerSwitch.scope === "main" ? next.provider : next.chat.provider,
      meta: { state: next, scope: providerSwitch.scope },
    }));
  }

  const control = parseControlCommand(userText);
  if (control) {
    const commandProvider = provider || await createProvider(config, { scope: "chat" });
    if (control === "token") {
      const [instructions, context] = await Promise.all([
        readTextIfExists(path.join(paths.prompts, "chat", "unified.md")),
        buildAgentContext({ sessionId, careHookOptions: config.careHooks }),
      ]);
      const report = buildChatTokenSizeReport({ taskInstructions: instructions, userText, mediaInputs, context, provider: commandProvider });
      return handledResult(passiveCommandOutput({
        messages: report.bubbles,
        type: "context-token",
        provider: commandProvider.name,
        meta: report,
      }));
    }
    const contextManager = new ContextManager({
      sessionId,
      channel,
      statePath: config.llm.context.statePath,
      options: config.llm.context,
    });
    const result = await contextManager.applyControlCommand(control);
    if (result) {
      return handledResult(passiveCommandOutput({
        messages: result.bubbles,
        type: "context-control",
        provider: commandProvider.name,
      }));
    }
  }

  const providerState = await readProviderState();
  if (isSlashCommand(userText)) {
    return handledResult(unknownSlashCommandOutput({ provider: provider?.name || providerState.chat.provider }));
  }

  return { handled: false };
}

function providerStatusMessage(state) {
  const main = { provider: state.provider, model: state.model };
  const lines = [
    `当前聊天模型：${providerSelectionDisplayName(state.chat)}`,
    `当前 main 模型：${providerSelectionDisplayName(main)}`,
  ];
  return `${lines.join("\n")}\n${providerSwitchUsage()}`;
}

function unknownSlashCommandOutput({ provider = "control" } = {}) {
  return passiveCommandOutput({
    messages: ["未知命令。可用：/m、/gpt、/5.5、/sol、/terra、/ds、/token。"],
    type: "command-unknown",
    provider,
  });
}

function isSlashCommand(text) {
  return String(text || "").trim().startsWith("/");
}

function handledResult(result) {
  return { handled: true, result };
}
