import { paths } from "../core/config/project-paths.mjs";
import { readJsonIfExists, updateJsonFile } from "../core/storage/text-file.mjs";
import { beijingIsoLike } from "../core/time/beijing-time.mjs";
import {
  defaultModelForProvider,
  normalizeMainProviderName,
  normalizeProviderModel,
  normalizeProviderName,
  resolveProviderPreset,
} from "./provider-switch.mjs";

const DEFAULT_STATE = {
  version: 3,
  provider: "gpt",
  model: "gpt-5.6-terra",
  chat: {
    provider: "gpt",
    model: "gpt-5.6-terra",
  },
  updatedAt: null,
};

function normalizeSelection(value = {}, fallbackProvider = "gpt") {
  const rawProvider = String(value?.provider || "").trim().toLowerCase();
  const provider = rawProvider === "agy"
    ? "gemini-api"
    : normalizeMainProviderName(value?.provider) || normalizeMainProviderName(fallbackProvider) || DEFAULT_STATE.provider;
  return {
    provider,
    model: normalizeProviderModel(provider, value?.model) || defaultModelForProvider(provider),
  };
}

function normalizeProviderState(stored) {
  const main = normalizeSelection({
    provider: normalizeMainProviderName(stored?.provider) || DEFAULT_STATE.provider,
    model: stored?.model,
  });
  const chat = stored?.chat && typeof stored.chat === "object"
    ? normalizeSelection(stored.chat, main.provider)
    : main;
  return {
    version: DEFAULT_STATE.version,
    provider: main.provider,
    model: main.model,
    chat,
    updatedAt: stored?.updatedAt || null,
  };
}

export async function readProviderState(filePath = paths.providerState) {
  return normalizeProviderState(await readJsonIfExists(filePath, DEFAULT_STATE));
}

export async function writeProviderState(provider, filePath = paths.providerState, { all = false, scope } = {}) {
  const preset = resolveProviderPreset(provider);
  if (!preset) throw new Error(`Unsupported AgentYou provider: ${provider}`);
  const normalizedScope = String(scope || (all ? "all" : "chat")).trim().toLowerCase();
  if (!["chat", "main", "all"].includes(normalizedScope)) {
    throw new Error(`Unsupported AgentYou provider scope: ${scope}`);
  }
  const selection = preset;
  const writeMain = normalizedScope === "main" || normalizedScope === "all";
  const writeChat = normalizedScope === "chat" || normalizedScope === "all";
  return updateJsonFile(filePath, (stored) => {
    const current = normalizeProviderState(stored);
    return {
      version: DEFAULT_STATE.version,
      provider: writeMain ? selection.provider : current.provider,
      model: writeMain ? selection.model : current.model,
      chat: writeChat ? selection : current.chat,
      updatedAt: beijingIsoLike(),
    };
  }, DEFAULT_STATE);
}

export async function writeProviderSelection({ scope = "chat", provider, model } = {}, filePath = paths.providerState) {
  const normalizedScope = String(scope || "").trim().toLowerCase();
  if (!["chat", "main"].includes(normalizedScope)) throw new Error(`Unsupported AgentYou provider scope: ${scope}`);
  const normalizedProvider = normalizeMainProviderName(provider);
  if (!normalizedProvider) throw new Error(`Unsupported AgentYou provider: ${provider}`);
  const requestedModel = String(model || "").trim();
  const normalizedModel = normalizeProviderModel(normalizedProvider, requestedModel);
  if (normalizedModel !== requestedModel) throw new Error(`Unsupported AgentYou provider model: ${model}`);
  if (!normalizedModel) throw new Error(`Unsupported AgentYou provider model: ${model}`);
  const selection = {
    provider: normalizedProvider,
    model: normalizedModel,
  };
  return updateJsonFile(filePath, (stored) => {
    const current = normalizeProviderState(stored);
    return {
      version: DEFAULT_STATE.version,
      provider: normalizedScope === "main" ? selection.provider : current.provider,
      model: normalizedScope === "main" ? selection.model : current.model,
      chat: normalizedScope === "chat" ? selection : current.chat,
      updatedAt: beijingIsoLike(),
    };
  }, DEFAULT_STATE);
}

export async function resolveProviderSelection({ configuredProvider = "gpt", explicitProvider, explicitModel, scope = "main" } = {}) {
  const envProvider = explicitProvider || process.env.AGENTYOU_LLM_PROVIDER || "";
  if (String(envProvider).trim().toLowerCase() === "echo") return "echo";
  const envPreset = resolveProviderPreset(envProvider);
  if (envPreset) return {
    ...envPreset,
    model: explicitModel || envPreset.model,
  };
  const envNormalized = normalizeMainProviderName(envProvider);
  if (envNormalized) return normalizeSelection({ provider: envNormalized, model: explicitModel });
  const state = await readProviderState();
  const selected = scope === "chat" ? state.chat : { provider: state.provider, model: state.model };
  return normalizeSelection(selected, configuredProvider);
}

export async function resolveProviderName(options = {}) {
  const selection = await resolveProviderSelection(options);
  return selection === "echo" ? "echo" : selection.provider;
}
