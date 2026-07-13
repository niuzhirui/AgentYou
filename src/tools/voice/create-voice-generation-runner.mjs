import { MiniMaxVoiceGenerationRunner } from "./minimax-voice-generation-runner.mjs";
import { VolcengineSeedTtsVoiceGenerationRunner } from "./volcengine-seed-tts-voice-generation-runner.mjs";

export function createVoiceGenerationRunner({ config } = {}) {
  const voiceConfig = config?.voiceGeneration || {};
  const provider = String(voiceConfig.provider || "volcengine").trim().toLowerCase();
  const outputDir = voiceConfig.outputDir || config?.imageGeneration?.outputDir;
  const errorDir = voiceConfig.errorDir || config?.imageGeneration?.errorDir;

  if (provider === "minimax") {
    const minimaxConfig = voiceConfig.minimax || {};
    return new MiniMaxVoiceGenerationRunner({
      ...voiceConfig,
      ...minimaxConfig,
      model: voiceConfig.model || minimaxConfig.model || "speech-2.8-hd",
      voiceId: voiceConfig.voiceId || minimaxConfig.voiceId || "Chinese (Mandarin)_Sweet_Lady",
      language: voiceConfig.language || minimaxConfig.language || "Chinese",
      codec: voiceConfig.codec || minimaxConfig.codec || "mp3",
      sampleRate: voiceConfig.sampleRate || minimaxConfig.sampleRate || 32000,
      bitRate: voiceConfig.bitRate || minimaxConfig.bitRate || 128000,
      speed: voiceConfig.speed || minimaxConfig.speed || 1,
      outputDir,
      errorDir,
    });
  }

  if (["volcengine", "volcengine-seed-tts", "seed-tts", "doubao", "bytedance"].includes(provider)) {
    const volcengineConfig = voiceConfig.volcengine || {};
    return new VolcengineSeedTtsVoiceGenerationRunner({
      ...voiceConfig,
      ...volcengineConfig,
      model: voiceConfig.model || volcengineConfig.model || "seed-tts-2.0-expressive",
      voiceId: voiceConfig.voiceId || volcengineConfig.voiceId || "",
      alternateVoiceId: voiceConfig.alternateVoiceId || volcengineConfig.alternateVoiceId || "",
      codec: voiceConfig.codec || volcengineConfig.codec || "mp3",
      sampleRate: voiceConfig.sampleRate || volcengineConfig.sampleRate || 24000,
      speechRate: voiceConfig.speechRate ?? volcengineConfig.speechRate ?? voiceConfig.speed ?? null,
      speechRatio: voiceConfig.speechRatio ?? volcengineConfig.speechRatio ?? null,
      outputDir,
      errorDir,
    });
  }

  throw new Error(`Unsupported voice generation provider: ${voiceConfig.provider}. Supported providers: minimax, volcengine.`);
}
