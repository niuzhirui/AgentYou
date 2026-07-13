import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";

import { fetchWithLocalBypass, installProxy } from "../core/net/proxy.mjs";
import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { getMimeFromFilename } from "../core/media/media-utils.mjs";
import { buildContextCompactionPrompt } from "./context-compaction-prompt.mjs";
import { normalizeTextInput, textFromMessageContent, userTextMessage } from "./prompt-messages.mjs";

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_MODEL = "gemini-3.1-flash-lite";
const DEFAULT_MAX_TOKENS = 4096;
const HTTP_5XX_MAX_ATTEMPTS = 2;
const HTTP_5XX_RETRY_DELAY_MS = 500;
const PROHIBITED_CONTENT_MAX_ATTEMPTS = 2;
const PROHIBITED_CONTENT_RETRY_DELAY_MS = 500;
const CARET_OUTPUT_INSTRUCTIONS = [
  "【GEMINI_OUTPUT_ENCODING】",
  "本轮输出聊天 JSON 时，JSON 结构、字段名、冒号、逗号、括号和引号保持正常。",
  "只在 JSON 字符串值里的自然语言正文中，用 ^ 分隔相邻中文字符，例如 \"酒^来^了\"。",
  "不要在 JSON key 中加入 ^，不要在空字符串中输出 ^。",
].join("\n");
const CARET_NATURAL_TOKEN_RE = /\p{Script=Han}|[。！？!?，,、；;：:…\.]|\[[^\]\r\n]{1,12}\]/u;
const CARET_DELIMITED_CJK_RE = new RegExp(
  `(?:${CARET_NATURAL_TOKEN_RE.source})\\^\\s*(?:${CARET_NATURAL_TOKEN_RE.source}|$)`,
  "u",
);

function normalizeUrl(baseUrl) {
  return String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function sanitizeErrorText(text) {
  return String(text || "")
    .replace(/(x-goog-api-key["']?\s*[:=]\s*["']?)[^"',} ]+/ig, "$1[redacted]")
    .replace(/(GEMINI_API_KEY["']?\s*[:=]\s*["']?)[^"',} ]+/ig, "$1[redacted]")
    .replace(/(GOOGLE_API_KEY["']?\s*[:=]\s*["']?)[^"',} ]+/ig, "$1[redacted]");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withCaretOutputInstructions(instructions = "") {
  const text = String(instructions || "").trim();
  if (text.includes("【GEMINI_OUTPUT_ENCODING】")) return text;
  return [text, CARET_OUTPUT_INSTRUCTIONS].filter(Boolean).join("\n\n");
}

function decodeCaretDelimitedOutput(text) {
  const value = String(text || "");
  if (!CARET_DELIMITED_CJK_RE.test(value)) return value;
  return value.replace(/\^/g, "");
}

async function emitProviderLog(logger, event, payload = {}) {
  if (!logger?.event) return;
  try {
    await logger.event(event, payload);
  } catch {
    // Provider diagnostics must not break the user-visible request path.
  }
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  return {
    ...usage,
    input_tokens: Number.isFinite(Number(usage.promptTokenCount)) ? Number(usage.promptTokenCount) : undefined,
    output_tokens: Number.isFinite(Number(usage.candidatesTokenCount)) ? Number(usage.candidatesTokenCount) : undefined,
    total_tokens: Number.isFinite(Number(usage.totalTokenCount)) ? Number(usage.totalTokenCount) : undefined,
  };
}

function extractGeminiText(payload) {
  return (payload?.candidates || [])
    .flatMap((candidate) => candidate?.content?.parts || [])
    .filter((part) => !part?.thought)
    .map((part) => part?.text || "")
    .filter(Boolean)
    .join("")
    .trim();
}

function geminiFinishReasons(payload) {
  const reasons = (payload?.candidates || [])
    .map((candidate) => String(candidate?.finishReason || "").trim())
    .filter(Boolean);
  const promptBlockReason = String(payload?.promptFeedback?.blockReason || "").trim();
  if (promptBlockReason) reasons.push(promptBlockReason);
  return [...new Set(reasons)];
}

function isProhibitedContentResponse(payload) {
  return geminiFinishReasons(payload).includes("PROHIBITED_CONTENT");
}

function isHttp5xxStatus(status) {
  return Number(status) >= 500 && Number(status) < 600;
}

function geminiAttemptRecord({
  attempt,
  status,
  kind,
  finishReasons = [],
  retrying = false,
  rawResponse = "",
  payload = null,
  durationMs = 0,
} = {}) {
  return {
    attempt,
    status,
    kind,
    finishReasons,
    retrying,
    rawResponse: sanitizeErrorText(rawResponse),
    rawPayload: payload,
    durationMs,
  };
}

function windowsUserEnvValue(name) {
  if (process.platform !== "win32") return "";
  try {
    const output = execFileSync("reg.exe", ["query", "HKCU\\Environment", "/v", name], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const match = output.match(new RegExp(`\\s${name}\\s+REG_(?:SZ|EXPAND_SZ)\\s+(.+)`, "i"));
    return String(match?.[1] || "").trim();
  } catch {
    return "";
  }
}

async function inlineImagePartFromPath(filePath) {
  const mediaPath = String(filePath || "").trim();
  if (!mediaPath) return null;
  const buffer = await readFile(mediaPath);
  const mime = getMimeFromFilename(mediaPath) || "image/jpeg";
  return {
    inlineData: {
      mimeType: mime,
      data: buffer.toString("base64"),
    },
  };
}

async function addMediaInputsToGeminiContent(content, mediaInputs = []) {
  const parts = Array.isArray(content?.parts) ? [...content.parts] : [];
  let imageIndex = 0;
  for (const media of Array.isArray(mediaInputs) ? mediaInputs : []) {
    if (String(media?.kind || "image") !== "image") continue;
    const mediaPath = String(media?.mediaPath || media?.path || "").trim();
    if (!mediaPath) continue;
    imageIndex += 1;
    parts.push({ text: `\n【附加图片 ${imageIndex}】${mediaPath}` });
    parts.push(await inlineImagePartFromPath(mediaPath));
  }
  return { role: content?.role || "user", parts: parts.filter(Boolean) };
}

export async function geminiApiRequestBodyWithMedia(options = {}) {
  const body = geminiApiRequestBody(options);
  const mediaInputs = Array.isArray(options.mediaInputs) ? options.mediaInputs : [];
  if (mediaInputs.length === 0) return body;
  let targetIndex = -1;
  for (let index = body.contents.length - 1; index >= 0; index -= 1) {
    if (body.contents[index]?.role === "user") {
      targetIndex = index;
      break;
    }
  }
  if (targetIndex < 0) {
    body.contents.push(await addMediaInputsToGeminiContent({ role: "user", parts: [{ text: "" }] }, mediaInputs));
  } else {
    body.contents[targetIndex] = await addMediaInputsToGeminiContent(body.contents[targetIndex], mediaInputs);
  }
  return body;
}

function resolveApiKey(config = {}) {
  return String(
    config.apiKey
      || process.env.AGENTYOU_GEMINI_API_KEY
      || process.env.GEMINI_API_KEY
      || process.env.GOOGLE_API_KEY
      || windowsUserEnvValue("GEMINI_API_KEY")
      || windowsUserEnvValue("GOOGLE_API_KEY")
      || "",
  ).trim();
}

export function geminiApiRequestBody({ instructions = "", input, inputText = "", maxTokens, temperature } = {}) {
  const system = [String(instructions || "").trim()];
  const contents = [];
  for (const item of normalizeTextInput({ input, inputText })) {
    const text = textFromMessageContent(item?.content).trim();
    if (!text) continue;
    if (item.role === "developer" || item.role === "system") {
      system.push(text);
      continue;
    }
    const role = item.role === "assistant" ? "model" : "user";
    const effectiveText = item.role === "context" ? ["【CONTEXT_DATA】", text].join("\n") : text;
    const last = contents[contents.length - 1];
    if (last?.role === role) {
      last.parts[0].text += `\n\n${effectiveText}`;
    } else {
      contents.push({ role, parts: [{ text: effectiveText }] });
    }
  }
  if (contents.length === 0) contents.push({ role: "user", parts: [{ text: "" }] });
  const body = {
    systemInstruction: { parts: [{ text: system.filter(Boolean).join("\n\n") }] },
    contents,
    generationConfig: {
      maxOutputTokens: maxTokens || DEFAULT_MAX_TOKENS,
    },
  };
  if (Number.isFinite(Number(temperature))) body.generationConfig.temperature = Number(temperature);
  return body;
}

export class GeminiApiProvider {
  constructor(config = {}) {
    this.name = "gemini-api";
    this.config = config;
    this.model = config.model || DEFAULT_MODEL;
    this.logger = config.logger === false
      ? null
      : config.logger || { event: (event, payload = {}) => appendRunLog(event, payload) };
  }

  async credential() {
    const apiKey = resolveApiKey(this.config);
    if (!apiKey) throw new Error("Gemini API key missing. Set GEMINI_API_KEY or AGENTYOU_GEMINI_API_KEY.");
    return {
      provider: "gemini-api",
      apiKey,
      baseUrl: this.config.baseUrl || DEFAULT_BASE_URL,
      model: this.config.model || DEFAULT_MODEL,
    };
  }

  async requestText({
    credential,
    instructions = "",
    inputText = "",
    input,
    maxTokens,
    mediaInputs,
    timeoutMs,
    purpose = "unknown",
    retryMode = "default",
    returnProviderErrors = false,
  } = {}) {
    const started = performance.now();
    installProxy();
    const body = await geminiApiRequestBodyWithMedia({
      instructions,
      input,
      inputText,
      mediaInputs,
      maxTokens: maxTokens || this.config.maxTokens || DEFAULT_MAX_TOKENS,
      temperature: this.config.temperature,
    });
    const model = credential.model || this.config.model || DEFAULT_MODEL;
    const url = `${normalizeUrl(credential.baseUrl || this.config.baseUrl)}/models/${model}:generateContent`;
    let payload = null;
    let rawResponse = "";
    let responseStatus = null;
    let attemptCount = 0;
    const attempts = [];
    const providerRetry = retryMode !== "none";
    const maxAttempts = providerRetry ? Math.max(HTTP_5XX_MAX_ATTEMPTS, PROHIBITED_CONTENT_MAX_ATTEMPTS) : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attemptCount = attempt;
      const response = await fetchWithLocalBypass(url, {
        method: "POST",
        headers: {
          "x-goog-api-key": credential.apiKey,
          "User-Agent": `AgentYou (${process.platform})`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs || this.config.timeoutMs || 120000),
      });
      const raw = await response.text();
      rawResponse = raw;
      responseStatus = response.status;
      try {
        payload = JSON.parse(raw || "{}");
      } catch {
        payload = null;
      }
      if (response.ok) {
        const text = decodeCaretDelimitedOutput(extractGeminiText(payload));
        const finishReasons = geminiFinishReasons(payload);
        if (isProhibitedContentResponse(payload) && !text) {
          const retrying = providerRetry && attempt < PROHIBITED_CONTENT_MAX_ATTEMPTS;
          attempts.push(geminiAttemptRecord({
            attempt,
            status: response.status,
            kind: "prohibited_content",
            finishReasons,
            retrying,
            rawResponse: raw,
            payload,
            durationMs: Math.round(performance.now() - started),
          }));
          await emitProviderLog(this.logger, "gemini_api_prohibited_content_response", {
            provider: this.name,
            model,
            purpose,
            attempt,
            maxAttempts: PROHIBITED_CONTENT_MAX_ATTEMPTS,
            status: response.status,
            retrying,
            retryDelayMs: retrying ? PROHIBITED_CONTENT_RETRY_DELAY_MS : 0,
            finishReasons,
            rawResponse: sanitizeErrorText(raw),
            payload,
            durationMs: Math.round(performance.now() - started),
          });
          if (retrying) {
            await sleep(PROHIBITED_CONTENT_RETRY_DELAY_MS);
            continue;
          }
        } else {
          attempts.push(geminiAttemptRecord({
            attempt,
            status: response.status,
            kind: text ? "success" : "empty",
            finishReasons,
            retrying: false,
            rawResponse: raw,
            payload,
            durationMs: Math.round(performance.now() - started),
          }));
        }
        break;
      }
      const retrying5xx = providerRetry && isHttp5xxStatus(response.status) && attempt < HTTP_5XX_MAX_ATTEMPTS;
      attempts.push(geminiAttemptRecord({
        attempt,
        status: response.status,
        kind: isHttp5xxStatus(response.status) ? "http_5xx" : "http_error",
        finishReasons: geminiFinishReasons(payload),
        retrying: retrying5xx,
        rawResponse: raw,
        payload,
        durationMs: Math.round(performance.now() - started),
      }));
      if (retrying5xx) {
        await emitProviderLog(this.logger, "gemini_api_5xx_response", {
          provider: this.name,
          model,
          purpose,
          attempt,
          maxAttempts: HTTP_5XX_MAX_ATTEMPTS,
          status: response.status,
          retrying: true,
          retryDelayMs: HTTP_5XX_RETRY_DELAY_MS,
          rawResponse: sanitizeErrorText(raw),
          payload,
          durationMs: Math.round(performance.now() - started),
        });
        await sleep(HTTP_5XX_RETRY_DELAY_MS);
        continue;
      }
      if (isHttp5xxStatus(response.status)) {
        await emitProviderLog(this.logger, "gemini_api_5xx_response", {
          provider: this.name,
          model,
          purpose,
          attempt,
          maxAttempts: HTTP_5XX_MAX_ATTEMPTS,
          status: response.status,
          retrying: false,
          retryDelayMs: 0,
          rawResponse: sanitizeErrorText(raw),
          payload,
          durationMs: Math.round(performance.now() - started),
        });
      }
      const error = `Gemini API response failed HTTP ${response.status}: ${sanitizeErrorText(raw).slice(0, 500)}`;
      if (returnProviderErrors) {
        return {
          ok: false,
          error,
          text: "",
          usage: normalizeUsage(payload?.usageMetadata),
          durationMs: Math.round(performance.now() - started),
          model: payload?.modelVersion || model,
          responseStatus,
          attemptCount,
          rawResponse: sanitizeErrorText(rawResponse),
          rawPayload: payload,
          attempts,
        };
      }
      throw new Error(error);
    }
    return {
      ok: true,
      text: decodeCaretDelimitedOutput(extractGeminiText(payload)),
      usage: normalizeUsage(payload?.usageMetadata),
      durationMs: Math.round(performance.now() - started),
      model: payload?.modelVersion || model,
      responseStatus,
      attemptCount,
      rawResponse: sanitizeErrorText(rawResponse),
      rawPayload: payload,
      attempts,
    };
  }

  async generateText({ purpose = "unknown", instructions = "", inputText = "", input, mediaInputs = [], maxTokens, timeoutMs, retryMode, returnProviderErrors = false } = {}) {
    const credential = await this.credential();
    const result = await this.requestText({
      credential,
      instructions: withCaretOutputInstructions(instructions),
      inputText,
      input,
      mediaInputs,
      maxTokens,
      timeoutMs,
      purpose,
      retryMode,
      returnProviderErrors,
    });
    if (result.ok === false) {
      return {
        ok: false,
        provider: this.name,
        purpose,
        error: result.error || "Gemini API request failed.",
        text: "",
        usage: result.usage,
        durationMs: result.durationMs,
        model: result.model || credential.model,
        responseStatus: result.responseStatus,
        attemptCount: result.attemptCount,
        rawResponse: result.rawResponse,
        rawPayload: result.rawPayload,
        attempts: result.attempts || [],
        runDir: null,
      };
    }
    return {
      ok: true,
      provider: this.name,
      purpose,
      text: result.text,
      usage: result.usage,
      durationMs: result.durationMs,
      model: result.model || credential.model,
      responseStatus: result.responseStatus,
      attemptCount: result.attemptCount,
      rawResponse: result.rawResponse,
      rawPayload: result.rawPayload,
      attempts: result.attempts || [],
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
