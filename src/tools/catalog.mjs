import { IMAGE_CAPABILITY_DESCRIPTORS, registerImageCapabilities } from "./image.mjs";
import { MESSAGE_CAPABILITY_DESCRIPTORS, registerMessageCapabilities } from "./message.mjs";
import { MCP_ACTIVITY_CAPABILITY_DESCRIPTORS, registerMcpActivityCapabilities } from "./mcp-activity.mjs";
import { VOICE_CAPABILITY_DESCRIPTORS, registerVoiceCapabilities } from "./voice.mjs";
import { WEATHER_LOOKUP_CAPABILITY_DESCRIPTORS, registerWeatherCapabilities } from "./weather.mjs";
import { XHS_SEARCH_CAPABILITY_DESCRIPTORS, registerXhsSearchCapabilities } from "./xhs-search.mjs";
import { ZHIHU_SEARCH_CAPABILITY_DESCRIPTORS, registerZhihuSearchCapabilities } from "./zhihu-search.mjs";
import { CODEX_RUN_CAPABILITY_DESCRIPTORS } from "./codex-runtime/codex-task-runner.mjs";

const CAPABILITY_MODULES = Object.freeze([
  { owner: "codex", descriptors: CODEX_RUN_CAPABILITY_DESCRIPTORS, register: null },
  { owner: "image", descriptors: IMAGE_CAPABILITY_DESCRIPTORS, register: registerImageCapabilities },
  { owner: "message", descriptors: MESSAGE_CAPABILITY_DESCRIPTORS, register: registerMessageCapabilities },
  { owner: "mcpActivity", descriptors: MCP_ACTIVITY_CAPABILITY_DESCRIPTORS, register: registerMcpActivityCapabilities },
  { owner: "voice", descriptors: VOICE_CAPABILITY_DESCRIPTORS, register: registerVoiceCapabilities },
  { owner: "weather", descriptors: WEATHER_LOOKUP_CAPABILITY_DESCRIPTORS, register: registerWeatherCapabilities },
  { owner: "xhsSearch", descriptors: XHS_SEARCH_CAPABILITY_DESCRIPTORS, register: registerXhsSearchCapabilities },
  { owner: "zhihuSearch", descriptors: ZHIHU_SEARCH_CAPABILITY_DESCRIPTORS, register: registerZhihuSearchCapabilities },
]);

const BLOCKED_CAPABILITY_INPUT_KEYS = new Set(["message", "normalReply", "pendingMessage", "caption"]);

export function declaredCapabilityDescriptors() {
  return CAPABILITY_MODULES
    .flatMap((module) => module.descriptors)
    .map((descriptor) => ({ ...descriptor }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

export function registerDeclaredCapabilities(registry, options = {}) {
  for (const module of CAPABILITY_MODULES) {
    if (!module.register) continue;
    module.register(registry, options[module.owner] || {});
  }
  return registry;
}

export function listChatAbilityNames() {
  return listChatAbilityDescriptors().map((descriptor) => descriptor.id);
}

export function isChatCapabilityId(value) {
  return listChatAbilityNames().includes(String(value || "").trim());
}

export function capabilityExecutionInput(value) {
  const input = value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
  return Object.fromEntries(
    Object.entries(input).filter(([key]) => !BLOCKED_CAPABILITY_INPUT_KEYS.has(key)),
  );
}

export function listChatAbilityDescriptors() {
  return declaredCapabilityDescriptors()
    .filter((descriptor) => descriptor?.chat)
    .map((descriptor) => ({
      ...descriptor,
      chatKind: descriptor.chat.kind || "",
      chatBrief: descriptor.chat.brief || descriptor.description || "",
      chatOrder: Number.isFinite(Number(descriptor.chat.order)) ? Number(descriptor.chat.order) : 1000,
      chatResultMode: descriptor.chat.resultMode || "",
    }))
    .sort((left, right) => left.chatOrder - right.chatOrder || left.id.localeCompare(right.id));
}

export function chatCapabilityResultMode(capabilityId) {
  const id = String(capabilityId || "").trim();
  return listChatAbilityDescriptors().find((descriptor) => descriptor.id === id)?.chatResultMode || "";
}

export function renderChatAbilityBriefs() {
  const lines = [
    "判定需要外部能力时调用对应能力；按每条能力说明填写 input。",
  ];
  for (const ability of listChatAbilityDescriptors()) {
    lines.push(`- ${ability.id}：${ability.chatBrief}`);
  }
  return lines.join("\n");
}

export function renderChatOutputFormat() {
  return [
    "最终只输出 JSON 对象，不要输出解释、Markdown 或代码块。",
    "不需要能力时，messages 写要发给用户的话，actions 写空数组。",
    "需要能力时，messages 写要发给用户的话，actions 数组里放给程序执行的能力调用对象。",
    "各能力 input 只写 AVAILABLE_ABILITIES 里列出的执行参数。",
    "",
    "基础格式：",
    JSON.stringify({
      messages: ["要发给用户的聊天内容"],
      actions: [],
      stateUpdates: [],
    }, null, 2),
    "",
    "能力调用完整示例：",
    JSON.stringify({
      messages: ["要发给用户的聊天内容"],
      actions: [{
        type: "capability",
        capabilityId: "能力名",
        input: { "执行参数名": "执行参数值" },
        reason: "为什么需要这个能力",
      }],
      stateUpdates: [],
    }, null, 2),
  ].join("\n");
}
