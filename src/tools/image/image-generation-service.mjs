import { prepareImageGeneration } from "./prepare-image-generation.mjs";

export class ImageGenerationService {
  constructor({
    config = {},
    runners = {},
    promptProvider = null,
    forgePromptProvider = null,
    stateReader = null,
    logger = null,
  } = {}) {
    this.config = config;
    this.runners = runners;
    this.promptProvider = promptProvider;
    this.forgePromptProvider = forgePromptProvider || promptProvider;
    this.stateReader = stateReader;
    this.logger = logger;
  }

  async generate(input = {}) {
    const prepared = await prepareImageGeneration({
      input,
      config: this.config,
      promptProvider: this.forgePromptProvider,
      stateReader: this.stateReader || undefined,
    });
    const runner = this.runners[prepared.provider];
    if (!runner) throw new Error(`Image generation provider is disabled: ${prepared.provider}`);
    try {
      const result = await runner.generate({
        ...input,
        prompt: prepared.prompt,
      });
      return {
        ...result,
        prompt: prepared.prompt,
        imageProvider: prepared.provider,
        deliveryMediaKind: result.deliveryMediaKind || prepared.deliveryMediaKind,
        caption: prepared.caption,
        promptProvider: prepared.promptProvider,
        promptDurationMs: prepared.promptDurationMs,
        promptRunDir: prepared.promptRunDir,
      };
    } catch (error) {
      error.imageProvider = prepared.provider;
      error.imagePrompt = prepared.prompt;
      if (prepared.provider === "xai") {
        return this.generateForgeFallback({ input, fromPrepared: prepared, fromError: error });
      }
      throw error;
    }
  }

  async generateForgeFallback({ input = {}, fromPrepared, fromError } = {}) {
    await this.logger?.event?.("image_generation_forge_fallback_started", {
      fromProvider: fromPrepared?.provider || "",
      fromPrompt: fromPrepared?.prompt || "",
      caption: String(input?.caption || ""),
      error: String(fromError?.message || fromError),
    });
    const prepared = await prepareImageGeneration({
      input,
      config: {
        ...this.config,
        imageGeneration: {
          ...(this.config?.imageGeneration || {}),
          defaultProvider: "forge",
        },
      },
      promptProvider: this.forgePromptProvider,
      stateReader: this.stateReader || undefined,
    });
    const runner = this.runners[prepared.provider];
    if (!runner) throw new Error(`Image generation provider is disabled: ${prepared.provider}`);
    try {
      const result = await runner.generate({
        ...input,
        prompt: prepared.prompt,
      });
      await this.logger?.event?.("image_generation_forge_fallback_completed", {
        fromProvider: fromPrepared?.provider || "",
        toProvider: prepared.provider,
        promptProvider: prepared.promptProvider,
        promptDurationMs: prepared.promptDurationMs,
      });
      return {
        ...result,
        prompt: prepared.prompt,
        imageProvider: prepared.provider,
        fallbackFrom: {
          provider: fromPrepared?.provider || "",
          prompt: fromPrepared?.prompt || "",
          error: String(fromError?.message || fromError),
        },
        deliveryMediaKind: result.deliveryMediaKind || prepared.deliveryMediaKind,
        caption: prepared.caption,
        promptProvider: prepared.promptProvider,
        promptDurationMs: prepared.promptDurationMs,
        promptRunDir: prepared.promptRunDir,
      };
    } catch (fallbackError) {
      fallbackError.imageProvider = prepared.provider;
      fallbackError.imagePrompt = prepared.prompt;
      fallbackError.fallbackFrom = {
        provider: fromPrepared?.provider || "",
        prompt: fromPrepared?.prompt || "",
        error: String(fromError?.message || fromError),
      };
      throw fallbackError;
    }
  }
}
