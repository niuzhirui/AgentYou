import path from "node:path";

import { paths } from "../core/config/project-paths.mjs";
import { readTextIfExists } from "../core/storage/text-file.mjs";
import { beijingMinuteStamp } from "../core/time/beijing-time.mjs";
import { userTextMessage } from "../providers/prompt-messages.mjs";
import { parseJsonPayload } from "../core/model-output/message-parser.mjs";
import { renderPersonaInstructions } from "../persona/base/load-persona.mjs";

const ACTIVE_IMAGE_TYPES = [
  { type: "手持手机自拍", weight: 20 },
  { type: "中景/七分身", weight: 50 },
  { type: "全景环境", weight: 20 },
  { type: "细节特写", weight: 10 },
];

export function chooseActiveImageType(random = Math.random) {
  const total = ACTIVE_IMAGE_TYPES.reduce((sum, item) => sum + item.weight, 0);
  let roll = random() * total;
  for (const item of ACTIVE_IMAGE_TYPES) {
    roll -= item.weight;
    if (roll <= 0) return item.type;
  }
  return ACTIVE_IMAGE_TYPES[0].type;
}

export async function judgeActiveImageFit({
  provider,
  body,
  now = new Date(),
} = {}) {
  const instructions = await readTextIfExists(path.join(paths.prompts, "chat", "active_image_gate.md"));
  const result = await provider.generateText({
    purpose: "active-chat-image-gate",
    instructions: [
      "Judge whether AgentYou active chat should include an image. Output only JSON.",
      instructions.trim(),
    ].filter(Boolean).join("\n\n"),
    input: [userTextMessage([
      `当前北京时间：${beijingMinuteStamp(now)}`,
      "",
      "【主动聊天正文】",
      String(body || "").trim(),
    ].join("\n"))],
  });
  if (!result.ok) {
    return {
      allowed: false,
      reason: result.error || "active image gate failed",
      provider: result.provider || provider?.name || "",
      model: result.model || "",
      usage: result.usage || null,
      durationMs: result.durationMs || 0,
      rawText: "",
    };
  }
  const parsed = parseJsonPayload(result.text);
  if (!parsed || typeof parsed !== "object") {
    return {
      allowed: false,
      reason: "active image gate returned non-json",
      provider: result.provider || provider?.name || "",
      model: result.model || "",
      usage: result.usage || null,
      durationMs: result.durationMs || 0,
      rawText: result.text || "",
    };
  }
  return {
    allowed: parsed.allowed === true,
    reason: String(parsed.reason || "").trim(),
    provider: result.provider || provider?.name || "",
    model: result.model || "",
    usage: result.usage || null,
    durationMs: result.durationMs || 0,
    runDir: result.runDir || null,
    rawText: result.text || "",
  };
}

export async function buildActiveImagePrompt({
  provider,
  body,
  imageType = chooseActiveImageType(),
  persona,
  now = new Date(),
} = {}) {
  const instructions = await readTextIfExists(path.join(paths.prompts, "chat", "active_image_prompt.md"));
  const result = await provider.generateText({
    purpose: `active-chat-image-prompt-${imageType}`,
    instructions: [
      "生成 AgentYou 主动聊天图片提示词，只输出 JSON。",
      instructions.trim(),
      renderPersonaInstructions(persona, { provider }),
      "【构图硬规则】",
      activeImageHardRule(imageType),
    ].filter(Boolean).join("\n\n"),
    input: [userTextMessage([
      `当前北京时间：${beijingMinuteStamp(now)}`,
      "",
      "【imageType】",
      imageType,
      "",
      "【主动聊天正文】",
      String(body || "").trim(),
    ].join("\n"))],
  });
  if (!result.ok) throw new Error(result.error || "active image prompt provider failed.");
  const parsed = parseJsonPayload(result.text);
  const prompt = ensureImagePromptPrefix(String(parsed?.prompt || result.text || ""), imageType);
  return {
    ok: true,
    imageType,
    prompt,
    caption: "",
    provider: result.provider,
    model: result.model || "",
    usage: result.usage || null,
    durationMs: result.durationMs,
    runDir: result.runDir,
  };
}

function activeImageHardRule(imageType) {
  if (imageType === "手持手机自拍") {
    return [
      "本次构图硬规则：自拍。",
      "最终提示词里必须明确写入：手持手机自拍视角，画面里只露出持手机的手臂，不要出现手机。",
      "所有构图、动作、镜头描述都要与自拍视角一致。",
    ].join("\n");
  }
  if (imageType === "中景/七分身") {
    return [
      "本次构图硬规则：中景。",
      "最终提示词里必须明确写出半身中景构图。",
    ].join("\n");
  }
  if (imageType === "全景环境") {
    return [
      "本次构图硬规则：全景环境。",
      "最终提示词里必须明确写出构图包含人物完整全身，且环境占比较高。",
    ].join("\n");
  }
  if (imageType === "细节特写") {
    return [
      "本次构图硬规则：细节特写。",
      "最终提示词格式为：（部位名）特写，部位特点。",
      "参考图只用于参考该部位，最终图片不出现完整人脸。",
    ].join("\n");
  }
  throw new Error(`unsupported active image type: ${imageType}`);
}

function ensureImagePromptPrefix(prompt, imageType) {
  const text = String(prompt || "").trim();
  if (!text || imageType === "细节特写") return text;
  const required = "人物与参考图中为同一人，看向镜头";
  const compact = text.replace(/\s+/g, "");
  if (text.includes(required) || compact.includes("人物与参考图中为同一人")) return text;
  return `${required}，${text}`;
}
