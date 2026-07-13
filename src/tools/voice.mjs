export const VOICE_CAPABILITY_DESCRIPTORS = [
  {
    id: "voice.generate",
    owner: "voice",
    title: "Generate voice",
    description: "用默认豆包 Seed TTS 2.0 音色把一段文字生成语音 MP3，并返回本地音频路径。",
    visibility: "internal",
    sideEffect: "model-call",
    chat: {
      kind: "simple",
      order: 20,
      brief: "生成语音。用户要求发语音/听听声音等时使用；input.text 写语音的正文内容，input.voiceInstruction 写语气说明。",
      resultMode: "status-only-media",
    },
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: {
        text: { type: "string", minLength: 1 },
        voiceInstruction: { type: "string" },
        voiceId: { type: "string" },
        language: { type: "string" },
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "audioPath"],
      properties: {
        ok: { type: "boolean" },
        audioPath: { type: "string" },
        mediaUrl: { type: "string" },
        mediaType: { type: "string" },
        model: { type: "string" },
        durationMs: { type: "number" },
      },
    },
  },
];

export function registerVoiceCapabilities(registry, { voiceGeneration } = {}) {
  if (voiceGeneration) {
    registry.register({
      ...VOICE_CAPABILITY_DESCRIPTORS[0],
      handler: async ({ input }) => {
        const text = requiredText(input.text, "text");
        const voiceInstruction = optionalText(input.voiceInstruction);
        const result = await voiceGeneration.generate({
          text,
          voiceInstruction,
          voiceId: input.voiceId,
          language: input.language,
        });
        return {
          ...result,
          ok: Boolean(result.ok),
          mediaUrl: result.audioPath || result.mediaUrl || "",
        };
      },
    });
  }
  return registry;
}

function requiredText(value, name) {
  const text = String(value || "").trim();
  if (!text) throw new Error(`${name} is required`);
  return text;
}

function optionalText(value) {
  return String(value || "").trim();
}
