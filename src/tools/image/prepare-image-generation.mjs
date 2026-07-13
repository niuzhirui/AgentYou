import { readProviderState } from "../../providers/provider-state.mjs";
import { userTextMessage } from "../../providers/prompt-messages.mjs";

const IMAGE_PROVIDERS = new Set(["openai", "xai", "forge"]);
const FORGE_PROMPT_PROCESSOR_INSTRUCTIONS = `你是 AgentYou 的生图 prompt 处理器。

把输入的中文图片提示词改写成一条英文 Stable Diffusion prompt。只输出最终英文 prompt，不要 JSON，不要解释，不要代码块。

改写目标：
必须保留原始图片构图、镜头角度、取景范围、视觉焦点、身体细节、姿势、场景、光线和氛围等，不要自主省略。
去除原始提示词中的服装要求，不输出服装类型、颜色、材质或款式；如果服装影响姿势或场景，只保留对应姿势或场景信息。
如果是特写则不要求写人数，否则要输出人数。
使用适合作为生图prompt 的英文短语，用逗号分隔。
把抽象动作改成清楚的身体姿势，把复杂动作简化成一个主要姿势。
让画面成为一张完整连续的图片。

输出结构：
镜头构图和视觉焦点，人数（如果需要）, 成熟成人外观, 身体细节, 具体姿势, 场景, 光线, 氛围, clean composition, coherent anatomy, single continuous shot

输出示例：
medium shot focused on the woman, solo, 1girl, adult woman, mature female, natural body proportions, sitting on the edge of a bed, both hands resting on the bed, bedroom, warm soft lighting, intimate calm mood, clean composition, coherent anatomy, single continuous shot
close-up focused on hands, adult woman, delicate fingers, holding a white ceramic cup with both hands, wooden table, soft morning light, quiet relaxed mood, clean composition, coherent anatomy, single continuous shot`;

function normalizeProvider(value) {
  const provider = String(value || "").trim().toLowerCase();
  return IMAGE_PROVIDERS.has(provider) ? provider : "";
}

export async function selectImageProvider({
  config = {},
  stateReader = readProviderState,
} = {}) {
  const configured = normalizeProvider(config?.imageGeneration?.defaultProvider);
  if (configured) return configured;
  const state = await stateReader();
  const mainProvider = String(state?.provider || "").trim().toLowerCase();
  const chatProvider = String(state?.chat?.provider || mainProvider).trim().toLowerCase();
  return mainProvider === "gpt" && chatProvider === "gpt" ? "openai" : "xai";
}

export async function prepareImageGeneration({
  input = {},
  config = {},
  promptProvider = null,
  stateReader = readProviderState,
} = {}) {
  const provider = await selectImageProvider({ config, stateReader });
  const prompt = String(input?.prompt || "").trim();
  const caption = String(input?.caption || "").trim();
  const prepared = {
    provider,
    caption,
    prompt,
    promptProvider: "",
    promptDurationMs: 0,
    promptRunDir: null,
    deliveryMediaKind: provider === "forge" ? "file" : "image",
  };
  if (!prompt) throw new Error("image prompt is required");
  if (provider !== "forge") return prepared;
  if (!promptProvider?.generateText) {
    throw new Error("image prompt provider is required for forge prompt processing");
  }
  const promptResult = await prepareForgePrompt({ provider: promptProvider, prompt });
  return {
    ...prepared,
    prompt: promptResult.prompt,
    promptProvider: promptResult.provider,
    promptDurationMs: promptResult.durationMs,
    promptRunDir: promptResult.runDir,
  };
}

async function prepareForgePrompt({ provider, prompt }) {
  const cleanPrompt = stripReferenceIdentityPrompt(prompt);
  const result = await provider.generateText({
    purpose: "image-prompt-forge",
    instructions: FORGE_PROMPT_PROCESSOR_INSTRUCTIONS,
    input: [userTextMessage([
      "【ORIGINAL_PROMPT】",
      cleanPrompt,
    ].join("\n"))],
  });
  return parsePromptResult(result, "Forge prompt processing failed.");
}

function stripReferenceIdentityPrompt(prompt) {
  return String(prompt || "")
    .replace(/^\s*人物与参考图中为同一人，看向镜头[，,、。；;：:\s]*/u, "")
    .replace(/[，,、。；;：:\s]*人物与参考图中为同一人，看向镜头[，,、。；;：:\s]*/u, "，")
    .replace(/^[，,、。；;：:\s]+/u, "")
    .replace(/[，,、。；;：:\s]+$/u, "")
    .trim();
}

function parsePromptResult(result, failureMessage) {
  if (!result?.ok) throw new Error(result?.error || failureMessage);
  const prompt = String(result.text || "").trim();
  if (!prompt) throw new Error("image prompt provider returned empty prompt");
  return {
    prompt,
    provider: result.provider || "",
    durationMs: result.durationMs || 0,
    runDir: result.runDir || null,
  };
}
