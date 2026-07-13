import { createProvider } from "./provider.mjs";

const DEFAULT_NSFW_TEXT_PROVIDER = "dspro";

export function nsfwTextProviderSelection(config = {}, overrides = {}) {
  const overrideSettings = Object.fromEntries(
    Object.entries(overrides || {}).filter(([, value]) => String(value || "").trim()),
  );
  const settings = {
    ...(config?.nsfwTextProcessing || {}),
    ...overrideSettings,
  };
  return {
    providerName: String(settings.providerName || DEFAULT_NSFW_TEXT_PROVIDER).trim() || DEFAULT_NSFW_TEXT_PROVIDER,
    model: String(settings.model || "").trim() || undefined,
    scope: "chat",
  };
}

export function createNsfwTextProvider(config = {}, overrides = {}) {
  return createProvider(config, nsfwTextProviderSelection(config, overrides));
}
