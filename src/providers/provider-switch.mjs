export const PROVIDER_NAMES = ["gpt", "deepseek", "xai-oauth", "gemini-api"];

export const DEFAULT_MODELS = {
  gpt: "gpt-5.6-terra",
  deepseek: "deepseek-v4-flash",
  "xai-oauth": "grok-4.5",
  "gemini-api": "gemini-3.1-flash-lite",
};

export const GEMINI_FLASH_LITE_MODEL = "gemini-3.1-flash-lite";
export const GEMMA_MODEL = "gemma-4-26b-a4b-it";
export const GEMMA_31B_MODEL = "gemma-4-31b-it";
export const GPT_55_MODEL = "gpt-5.5";
export const GPT_SOL_MODEL = "gpt-5.6-sol";
export const GPT_TERRA_MODEL = "gpt-5.6-terra";
export const GPT_MODELS = [GPT_55_MODEL, GPT_SOL_MODEL, GPT_TERRA_MODEL];

const PROVIDER_ALIASES = new Map([
  ["gpt", "gpt"],
  ["openai", "gpt"],
  ["codex", "gpt"],
  ["ds", "deepseek"],
  ["deepseek", "deepseek"],
  ["grok", "xai-oauth"],
  ["xai", "xai-oauth"],
  ["xai-oauth", "xai-oauth"],
  ["gemini", "gemini-api"],
  ["gemini-api", "gemini-api"],
  ["gem", "gemini-api"],
  ["gemma", "gemini-api"],
]);

const MODEL_PRESETS = new Map([
  ["gpt", { provider: "gpt", model: GPT_55_MODEL }],
  ["openai", { provider: "gpt", model: GPT_55_MODEL }],
  ["codex", { provider: "gpt", model: GPT_55_MODEL }],
  ["5.5", { provider: "gpt", model: GPT_55_MODEL }],
  ["sol", { provider: "gpt", model: GPT_SOL_MODEL }],
  ["terra", { provider: "gpt", model: GPT_TERRA_MODEL }],
  ["ds", { provider: "deepseek", model: "deepseek-v4-flash" }],
  ["dspro", { provider: "deepseek", model: "deepseek-v4-pro" }],
  ["grok", { provider: "xai-oauth", model: "grok-4.5" }],
  ["xai", { provider: "xai-oauth", model: "grok-4.5" }],
  ["gemini", { provider: "gemini-api", model: GEMINI_FLASH_LITE_MODEL }],
  ["gem", { provider: "gemini-api", model: GEMMA_MODEL }],
  ["gemma", { provider: "gemini-api", model: GEMMA_31B_MODEL }],
]);

export function normalizeProviderName(value) {
  const key = String(value || "").trim().toLowerCase();
  return PROVIDER_ALIASES.get(key) || null;
}

export function normalizeMainProviderName(value) {
  const normalized = normalizeProviderName(value);
  return PROVIDER_NAMES.includes(normalized) ? normalized : null;
}

export function resolveProviderPreset(value) {
  const key = String(value || "").trim().toLowerCase();
  const preset = MODEL_PRESETS.get(key);
  return preset ? { ...preset } : null;
}

export function defaultModelForProvider(providerName) {
  return DEFAULT_MODELS[normalizeMainProviderName(providerName)] || "";
}

export function normalizeProviderModel(providerName, model) {
  const provider = normalizeMainProviderName(providerName);
  const value = String(model || "").trim();
  if (!provider) return "";
  if (provider === "gpt" && GPT_MODELS.includes(value)) return value;
  if (provider === "deepseek" && /^deepseek-/i.test(value)) return value;
  if (provider === "xai-oauth" && /^grok-/i.test(value)) return value;
  if (provider === "gemini-api" && [GEMINI_FLASH_LITE_MODEL, GEMMA_MODEL, GEMMA_31B_MODEL].includes(value)) return value;
  return defaultModelForProvider(provider);
}

export function providerSelectionDisplayName(selection) {
  const provider = normalizeMainProviderName(selection?.provider);
  const model = String(selection?.model || "").trim();
  if (!provider) return "";
  if (provider === "gpt") {
    if (model === GPT_55_MODEL) return "GPT 5.5";
    if (model === GPT_SOL_MODEL) return "GPT 5.6 Sol";
    if (model === GPT_TERRA_MODEL) return "GPT 5.6 Terra";
    return `GPT ${model || defaultModelForProvider(provider)}`;
  }
  if (provider === "deepseek") {
    if (model === "deepseek-v4-pro") return "DeepSeek pro";
    if (model === "deepseek-v4-flash") return "DeepSeek flash";
    return `DeepSeek ${model || defaultModelForProvider(provider)}`;
  }
  if (provider === "xai-oauth") {
    if (model === "grok-4.5") return "Grok 4.5";
    return `Grok ${model || defaultModelForProvider(provider)}`;
  }
  if (provider === "gemini-api") {
    if (model === GEMMA_MODEL) return "Gemma 4 26B";
    if (model === GEMMA_31B_MODEL) return "Gemma 4 31B";
    return "Gemini 3.1 Flash Lite";
  }
  return providerDisplayName(provider);
}

export function parseProviderSwitchCommand(text) {
  const raw = String(text || "").trim();
  const modelCommand = raw.match(/^\/m(?:\s+(.+))?$/i);
  if (modelCommand) {
    const parts = String(modelCommand[1] || "").trim().split(/\s+/).filter(Boolean);
    const requested = parts.find((part) => !part.startsWith("-")) || "";
    const flags = parts
      .filter((part) => part.startsWith("-"))
      .map((part) => part.toLowerCase());
    const hasAll = flags.includes("-all");
    const hasMain = flags.includes("-main");
    const invalidScope = hasAll && hasMain;
    const scope = invalidScope ? null : hasAll ? "all" : hasMain ? "main" : "chat";
    const selection = invalidScope ? null : resolveProviderPreset(requested);
    const provider = selection?.provider || null;
    return {
      requested,
      all: scope === "all",
      scope,
      provider,
      selection,
    };
  }
  const directCommand = raw.match(/^\/([^\s/]+)(?:\s+.*)?$/i);
  if (!directCommand) return null;
  const requested = String(directCommand[1] || "").trim();
  const selection = resolveProviderPreset(requested);
  if (!selection) return null;
  const provider = selection?.provider || null;
  return {
    requested,
    all: false,
    scope: "chat",
    provider,
    selection,
  };
}

export function providerSwitchUsage() {
  return "用法：/m gpt|5.5|sol|terra|ds|dspro|grok|xai|gemini|gem|gemma [-all|-main]，或直接 /gpt、/5.5、/sol、/terra、/ds 等；默认只改 chat，-main 只改 main，-all 两者一起改";
}

export function providerDisplayName(providerName) {
  return {
    gpt: "GPT",
    deepseek: "DeepSeek",
    "xai-oauth": "Grok",
    "gemini-api": "Gemini",
  }[providerName] || providerName;
}
