export const IMAGE_CAPABILITY_DESCRIPTORS = [
  {
    id: "image.generate",
    owner: "image",
    title: "Generate image",
    description: "根据提示词生成图片并返回本地图片路径。",
    visibility: "internal",
    sideEffect: "model-call",
    chat: {
      kind: "simple",
      order: 10,
      brief: "生成图片。用户要求拍照/生图等时使用；input.prompt 写图片提示词，重点写清动作和姿态细节。",
      resultMode: "status-only-media",
    },
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: { type: "string", minLength: 1 },
        mode: { type: "string" },
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "imagePath"],
      properties: {
        ok: { type: "boolean" },
        imagePath: { type: "string" },
        mediaUrl: { type: "string" },
        mediaType: { type: "string" },
        deliveryMediaKind: { type: "string" },
        model: { type: "string" },
        durationMs: { type: "number" },
      },
    },
  },
];

export function registerImageCapabilities(registry, { imageGeneration } = {}) {
  if (imageGeneration) {
    registry.register({
      ...IMAGE_CAPABILITY_DESCRIPTORS[0],
      handler: async ({ input }) => {
        const prompt = requiredText(input.prompt, "prompt");
        const result = await imageGeneration.generate({
          ...input,
          prompt,
          mode: input.mode,
        });
        return {
          ...result,
          ok: Boolean(result.ok),
          mediaUrl: result.imagePath || "",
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
