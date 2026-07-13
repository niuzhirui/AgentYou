import { loadConfig } from "../core/config/load-config.mjs";
import { DeepSeekProvider } from "./deepseek-provider.mjs";
import { EchoProvider } from "./echo-provider.mjs";
import { GeminiApiProvider } from "./gemini-api-provider.mjs";
import { OpenAICodexProvider } from "./openai-codex-provider.mjs";
import { resolveProviderSelection } from "./provider-state.mjs";
import { XaiOAuthProvider } from "./xai-oauth-provider.mjs";

export async function createProvider(config = loadConfig(), { providerName, model, scope = "main" } = {}) {
  const resolved = providerName === "echo"
    ? "echo"
    : await resolveProviderSelection({
      configuredProvider: config.llm.provider,
      explicitProvider: providerName,
      explicitModel: model,
      scope,
    });
  if (resolved === "echo") return new EchoProvider();
  if (resolved.provider === "gpt") return new OpenAICodexProvider({ ...config.llm.openaiOAuth, model: resolved.model });
  if (resolved.provider === "deepseek") return new DeepSeekProvider({ ...config.llm.deepseek, model: resolved.model });
  if (resolved.provider === "xai-oauth") return new XaiOAuthProvider({ ...config.llm.xaiOAuth, model: resolved.model });
  if (resolved.provider === "gemini-api") return new GeminiApiProvider({ ...config.llm.geminiApi, model: resolved.model });
  throw new Error(`Unsupported AgentYou LLM provider: ${resolved.provider}`);
}
