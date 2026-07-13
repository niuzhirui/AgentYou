import { loadConfig } from "../core/config/load-config.mjs";
import { createVoiceGenerationRunner } from "../tools/voice/create-voice-generation-runner.mjs";

function parseArgs(argv) {
  const args = {
    text: "",
    provider: "",
    model: "",
    voiceId: "",
    language: "",
    voiceInstruction: "",
  };
  const positional = [];
  for (let index = 2; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--text") args.text = argv[++index] || "";
    else if (item.startsWith("--text=")) args.text = item.slice("--text=".length);
    else if (item === "--provider") args.provider = argv[++index] || "";
    else if (item.startsWith("--provider=")) args.provider = item.slice("--provider=".length);
    else if (item === "--model") args.model = argv[++index] || "";
    else if (item.startsWith("--model=")) args.model = item.slice("--model=".length);
    else if (item === "--voice-id") args.voiceId = argv[++index] || "";
    else if (item.startsWith("--voice-id=")) args.voiceId = item.slice("--voice-id=".length);
    else if (item === "--language") args.language = argv[++index] || "";
    else if (item.startsWith("--language=")) args.language = item.slice("--language=".length);
    else if (item === "--context" || item === "--voice-instruction") args.voiceInstruction = argv[++index] || "";
    else if (item.startsWith("--context=")) args.voiceInstruction = item.slice("--context=".length);
    else if (item.startsWith("--voice-instruction=")) args.voiceInstruction = item.slice("--voice-instruction=".length);
    else positional.push(item);
  }
  if (!args.text && positional.length) args.text = positional.join(" ");
  if (!args.text) args.text = "你好，这是一段中文语音测试。";
  return args;
}

function applyCliOverrides(config, args) {
  const provider = args.provider || config.voiceGeneration.provider || "volcengine";
  const providerChanged = args.provider
    && String(args.provider).trim().toLowerCase() !== String(config.voiceGeneration.provider || "volcengine").trim().toLowerCase();
  const voiceGeneration = {
    ...config.voiceGeneration,
    provider,
    model: args.model || (providerChanged ? "" : config.voiceGeneration.model),
    voiceId: args.voiceId || (providerChanged ? "" : config.voiceGeneration.voiceId),
    language: args.language || (providerChanged ? "" : config.voiceGeneration.language),
    codec: providerChanged ? "" : config.voiceGeneration.codec,
    sampleRate: providerChanged ? undefined : config.voiceGeneration.sampleRate,
    bitRate: providerChanged ? undefined : config.voiceGeneration.bitRate,
    speed: providerChanged ? undefined : config.voiceGeneration.speed,
  };
  return { ...config, voiceGeneration };
}

const args = parseArgs(process.argv);
const config = applyCliOverrides(loadConfig(), args);
const runner = createVoiceGenerationRunner({ config });
const result = await runner.generate({
  text: args.text,
  voiceInstruction: args.voiceInstruction || undefined,
  voiceId: args.voiceId || undefined,
  language: args.language || undefined,
});

console.log(JSON.stringify({
  ok: Boolean(result.ok),
  provider: result.provider,
  model: result.model,
  audioPath: result.audioPath,
  mediaType: result.mediaType,
  durationMs: result.durationMs,
  metadata: result.metadata,
}, null, 2));
