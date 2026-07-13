import { readJsonIfExists } from "../core/storage/text-file.mjs";
import { installProxy } from "../core/net/proxy.mjs";
import { buildContextCompactionPrompt } from "./context-compaction-prompt.mjs";
import { openAiInputToChatMessages, userTextMessage } from "./prompt-messages.mjs";

const DEFAULT_BASE_URL = "https://api.deepseek.com";
const DEFAULT_MODEL = "deepseek-v4-flash";
const DEFAULT_MAX_TOKENS = 2048;

function normalizeUrl(baseUrl) {
  return String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  return {
    ...usage,
    input_tokens: Number.isFinite(Number(usage.input_tokens))
      ? Number(usage.input_tokens)
      : Number.isFinite(Number(usage.prompt_tokens))
        ? Number(usage.prompt_tokens)
        : undefined,
    output_tokens: Number.isFinite(Number(usage.output_tokens))
      ? Number(usage.output_tokens)
      : Number.isFinite(Number(usage.completion_tokens))
        ? Number(usage.completion_tokens)
        : undefined,
    total_tokens: Number.isFinite(Number(usage.total_tokens)) ? Number(usage.total_tokens) : undefined,
  };
}

function extractChatCompletionText(payload) {
  return (payload?.choices || [])
    .map((choice) => choice?.message?.content || "")
    .filter(Boolean)
    .join("\n")
    .trim();
}

function sanitizeErrorText(text) {
  return String(text || "")
    .replace(/(api key:\s*)[^"',} ]+/ig, "$1[redacted]")
    .replace(/(Authorization:\s*Bearer\s+)[^"',} ]+/ig, "$1[redacted]");
}

export class DeepSeekProvider {
  constructor(config = {}) {
    this.name = "deepseek";
    this.config = config;
  }

  async credential() {
    const stored = await readJsonIfExists(this.config.authPath, null);
    const apiKey = stored?.apiKey || this.config.apiKey || process.env.AGENTYOU_DEEPSEEK_API_KEY || process.env.DEEPSEEK_API_KEY || "";
    if (!apiKey) {
      throw new Error("DeepSeek API key missing. Save runtime/auth/deepseek.json or set AGENTYOU_DEEPSEEK_API_KEY.");
    }
    return {
      provider: "deepseek",
      apiKey,
      baseUrl: stored?.baseUrl || this.config.baseUrl || DEFAULT_BASE_URL,
      model: this.config.model || stored?.model || DEFAULT_MODEL,
    };
  }

  async requestText({ credential, instructions = "", inputText = "", input, maxTokens, timeoutMs } = {}) {
    const started = performance.now();
    installProxy();
    const body = {
      model: credential.model || this.config.model || DEFAULT_MODEL,
      messages: openAiInputToChatMessages({ instructions, input, inputText }),
      max_tokens: maxTokens || this.config.maxTokens || DEFAULT_MAX_TOKENS,
      stream: false,
    };
    if (this.config.thinking === "enabled" || this.config.thinking === "disabled") {
      body.thinking = { type: this.config.thinking };
      if (this.config.thinking === "enabled") body.reasoning_effort = this.config.reasoningEffort || "high";
    }
    const response = await fetch(`${normalizeUrl(credential.baseUrl || this.config.baseUrl)}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential.apiKey}`,
        "User-Agent": `AgentYou (${process.platform})`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs || this.config.timeoutMs || 120000),
    });
    const raw = await response.text();
    let payload = null;
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      payload = null;
    }
    if (!response.ok) {
      throw new Error(`DeepSeek response failed HTTP ${response.status}: ${sanitizeErrorText(raw).slice(0, 500)}`);
    }
    return {
      text: extractChatCompletionText(payload),
      usage: normalizeUsage(payload?.usage),
      durationMs: Math.round(performance.now() - started),
    };
  }

  async generateText({ purpose = "unknown", instructions = "", inputText = "", input, maxTokens, timeoutMs } = {}) {
    const credential = await this.credential();
    const result = await this.requestText({ credential, instructions, inputText, input, maxTokens, timeoutMs });
    return {
      ok: true,
      provider: this.name,
      purpose,
      text: result.text,
      usage: result.usage,
      durationMs: result.durationMs,
      runDir: null,
    };
  }

  async compactContext({ basePrompt = "", previousSummary = "", transcriptText = "", maxChars = 6000 } = {}) {
    const credential = await this.credential();
    const result = await this.requestText({
      credential,
      instructions: [
        "你维护一份有上限的聊天滚动摘要。",
        "这份摘要不是聊天回复，不要代入优说话；它只服务后续上下文接续。",
        "压缩时优先保留新原文中仍会影响后续对话的内容，旧摘要只作为更早背景参考。",
        basePrompt ? `【底层设定】\n${basePrompt}` : "",
      ].filter(Boolean).join("\n\n"),
      input: [userTextMessage(buildContextCompactionPrompt({ previousSummary, transcriptText, maxChars }))],
      timeoutMs: this.config.timeoutMs || 120000,
    });
    return result.text.trim().slice(0, maxChars).trim();
  }
}
