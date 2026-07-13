import { CapabilityRegistry } from "./registry.mjs";
import { registerDeclaredCapabilities } from "./catalog.mjs";
import { ImageGenerationRunner } from "./image/image-generation-runner.mjs";
import { ImageGenerationService } from "./image/image-generation-service.mjs";
import { ForgeImageGenerationRunner } from "./image/forge-image-generation-runner.mjs";
import { XaiImageGenerationRunner } from "./image/xai-media-generation-runner.mjs";
import { createVoiceGenerationRunner } from "./voice/create-voice-generation-runner.mjs";

export function createCapabilityRegistry({ config, logger = null, imageGeneration = null, voiceGeneration = null, outboundQueue = null, promptProvider = null, forgePromptProvider = null } = {}) {
  const registry = new CapabilityRegistry({
    logger,
    context: { project: "AgentYou" },
  });
  const imageGenerationRunner = imageGeneration || (config?.imageGeneration?.enabled === false ? null : new ImageGenerationService({
    config,
    promptProvider,
    forgePromptProvider,
    logger,
    runners: {
      openai: new ImageGenerationRunner({
        ...config?.imageGeneration,
        logger,
      }),
      xai: new XaiImageGenerationRunner({
        ...config?.imageGeneration,
        model: config?.imageGeneration?.xaiModel || "grok-imagine-image-quality",
        mode: config?.imageGeneration?.xaiMode || config?.imageGeneration?.mode || "spicy",
        xaiOAuth: config?.llm?.xaiOAuth,
      }),
      forge: new ForgeImageGenerationRunner({
        ...(config?.imageGeneration?.forge || {}),
      }),
    },
  }));
  const voiceGenerationRunner = voiceGeneration || createVoiceGenerationRunner({ config });
  registerDeclaredCapabilities(registry, {
    weather: { config },
    xhsSearch: { config },
    zhihuSearch: { config },
    image: { imageGeneration: imageGenerationRunner },
    voice: { voiceGeneration: voiceGenerationRunner },
    message: { outboundQueue },
  });
  return registry;
}
