import { createProvider } from "./provider.mjs";

const DEFAULT_FORGE_PROMPT_PROVIDER = "grok";

export function forgePromptProviderSelection(config = {}, overrides = {}) {
  const overrideSettings = Object.fromEntries(
    Object.entries(overrides || {}).filter(([, value]) => String(value || "").trim()),
  );
  const settings = {
    providerName: config?.imageGeneration?.forgePromptProvider,
    model: config?.imageGeneration?.forgePromptModel,
    ...overrideSettings,
  };
  return {
    providerName: String(settings.providerName || DEFAULT_FORGE_PROMPT_PROVIDER).trim() || DEFAULT_FORGE_PROMPT_PROVIDER,
    model: String(settings.model || "").trim() || undefined,
    scope: "chat",
  };
}

export function createForgePromptProvider(config = {}, overrides = {}) {
  return createProvider(config, forgePromptProviderSelection(config, overrides));
}
