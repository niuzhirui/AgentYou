import { readFile } from "node:fs/promises";

import { installProxy } from "../core/net/proxy.mjs";
import { getMimeFromFilename } from "../core/media/media-utils.mjs";
import { readJsonIfExists } from "../core/storage/text-file.mjs";
import { buildContextCompactionPrompt } from "./context-compaction-prompt.mjs";
import {
  credentialSummary,
  ensureOpenAIOAuthCredential,
  extractAccountId,
  isOpenAIOAuthAccountFailure,
  loadOpenAIOAuthCredential,
  markOpenAIOAuthEventError,
  markOpenAIOAuthHttpError,
  openAIOAuthCredentialCandidates,
  refreshOpenAIOAuthCredential,
  saveOpenAIOAuthCredential,
} from "./openai-oauth-auth.mjs";
import { normalizeTextInput, userTextMessage } from "./prompt-messages.mjs";

const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
const OPENAI_TEXT_FALLBACK_PROVIDER = "openai-responses-api";

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || "").trim().replace(/\/+$/, "");
}

async function loadOpenAITextFallbackCredential(authPath) {
  if (!authPath) return null;
  const stored = await readJsonIfExists(authPath, null);
  if (!stored) return null;
  const credential = {
    type: "api",
    provider: OPENAI_TEXT_FALLBACK_PROVIDER,
    label: String(stored.label || "OpenAI text fallback").trim(),
    baseUrl: normalizeBaseUrl(stored.baseUrl),
    apiKey: String(stored.apiKey || "").trim(),
    model: String(stored.model || "").trim(),
  };
  if (!credential.baseUrl || !credential.apiKey || !credential.model) {
    throw new Error("AgentYou OpenAI text fallback credential is incomplete.");
  }
  return credential;
}

function textFallbackCredentialSummary(credential) {
  return {
    type: credential.type,
    provider: credential.provider,
    label: credential.label || null,
    baseUrl: credential.baseUrl,
    model: credential.model,
    hasApiKey: Boolean(credential.apiKey),
  };
}

export {
  credentialSummary,
  ensureOpenAIOAuthCredential,
  extractAccountId,
  isOpenAIOAuthAccountFailure,
  loadOpenAIOAuthCredential,
  refreshOpenAIOAuthCredential,
  saveOpenAIOAuthCredential,
};

function parseJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function parseSse(text) {
  const events = [];
  for (const block of String(text || "").split(/\r?\n\r?\n/)) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) continue;
    const data = dataLines.join("\n");
    if (data === "[DONE]") {
      events.push({ type: "done_marker" });
      continue;
    }
    events.push(parseJsonObject(data) || { type: "unparsed", data });
  }
  return events;
}

function extractText(events) {
  let text = "";
  for (const event of events) {
    if (event.type === "response.output_text.delta" && typeof event.delta === "string") text += event.delta;
    if (event.type === "response.output_text.done" && typeof event.text === "string" && !text) text += event.text;
    if (event.type === "response.completed" && !text) {
      for (const item of event.response?.output || []) {
        if (item.type !== "message") continue;
        for (const part of item.content || []) {
          if (part.type === "output_text" && typeof part.text === "string") text += part.text;
        }
      }
    }
  }
  return text.trim();
}

function usageFromEvents(events) {
  return events.find((event) => event.type === "response.completed")?.response?.usage ?? null;
}

function failureFromEvents(events) {
  return events.find((event) => event.type === "error" || event.type === "response.failed" || event.response?.status === "failed") || null;
}

function failureMessage(event) {
  const error = event?.error || event?.response?.error || {};
  return String(error.message || error.code || event?.type || "unknown failure").trim();
}

async function inputImageFromPath(filePath) {
  const mediaPath = String(filePath || "").trim();
  if (!mediaPath) return null;
  const buffer = await readFile(mediaPath);
  const mime = getMimeFromFilename(mediaPath) || "image/jpeg";
  return {
    type: "input_image",
    image_url: `data:${mime};base64,${buffer.toString("base64")}`,
    detail: "auto",
  };
}

async function inputTextMessage(text, mediaInputs = []) {
  const content = [{ type: "input_text", text: String(text || "") }];
  let imageIndex = 0;
  for (const media of Array.isArray(mediaInputs) ? mediaInputs : []) {
    if (String(media?.kind || "image") !== "image") continue;
    const mediaPath = String(media?.mediaPath || media?.path || "").trim();
    if (!mediaPath) continue;
    imageIndex += 1;
    content.push({ type: "input_text", text: `\n【附加图片 ${imageIndex}】${mediaPath}` });
    content.push(await inputImageFromPath(mediaPath));
  }
  return {
    role: "user",
    content: content.filter(Boolean),
  };
}

async function addMediaInputsToMessage(message, mediaInputs = []) {
  if (!Array.isArray(mediaInputs) || mediaInputs.length === 0) return message;
  const content = Array.isArray(message?.content) ? [...message.content] : [{ type: "input_text", text: "" }];
  let imageIndex = 0;
  for (const media of mediaInputs) {
    if (String(media?.kind || "image") !== "image") continue;
    const mediaPath = String(media?.mediaPath || media?.path || "").trim();
    if (!mediaPath) continue;
    imageIndex += 1;
    content.push({ type: "input_text", text: `\n【附加图片 ${imageIndex}】${mediaPath}` });
    content.push(await inputImageFromPath(mediaPath));
  }
  return {
    ...message,
    role: message?.role || "user",
    content: content.filter(Boolean),
  };
}

async function responseInput({ input, inputText, mediaInputs = [] }) {
  if (!Array.isArray(input)) return [await inputTextMessage(inputText, mediaInputs)];
  const messages = normalizeTextInput({ input }).map((item) => ({ ...item }));
  if (!Array.isArray(mediaInputs) || mediaInputs.length === 0) return messages;
  let targetIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      targetIndex = index;
      break;
    }
  }
  if (targetIndex < 0) {
    messages.push(await inputTextMessage("", mediaInputs));
  } else {
    messages[targetIndex] = await addMediaInputsToMessage(messages[targetIndex], mediaInputs);
  }
  return messages;
}

export class OpenAICodexProvider {
  constructor(config = {}) {
    this.name = "gpt";
    this.config = config;
    this.model = config.model || "";
  }

  async credential() {
    return ensureOpenAIOAuthCredential({
      authPath: this.config.authPath,
    });
  }

  async requestText({
    credential,
    inputText,
    input,
    instructions,
    mediaInputs = [],
    maxTokens,
    timeoutMs = 120_000,
    model = this.config.model,
    promptCacheKey = this.config.promptCacheKey,
    reasoningEffort = this.config.reasoningEffort,
  } = {}) {
    installProxy();
    const accountId = extractAccountId(credential.access);
    const startedAt = performance.now();
    const requestOnce = async (requestModel) => {
      const body = {
        model: requestModel,
        store: false,
        stream: true,
        instructions,
        input: await responseInput({ input, inputText, mediaInputs }),
        text: { verbosity: "low" },
        include: ["reasoning.encrypted_content"],
        prompt_cache_key: promptCacheKey,
        reasoning: { effort: reasoningEffort, summary: "auto" },
      };
      const response = await fetch(CODEX_RESPONSES_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${credential.access}`,
          "chatgpt-account-id": accountId,
          originator: "pi",
          "User-Agent": `AgentYou (${process.platform})`,
          "OpenAI-Beta": "responses=experimental",
          accept: "text/event-stream",
          "content-type": "application/json",
          session_id: promptCacheKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const raw = await response.text();
      if (!response.ok) throw markOpenAIOAuthHttpError(`OpenAI Codex response failed HTTP ${response.status}: ${raw.slice(0, 500)}`, response.status);
      const events = parseSse(raw);
      const failure = failureFromEvents(events);
      if (failure) {
        const error = new Error(`OpenAI Codex response failed event on ${requestModel}: ${failureMessage(failure)}`);
        error.code = "OPENAI_CODEX_RESPONSE_FAILED";
        error.model = requestModel;
        throw markOpenAIOAuthEventError(error, failureMessage(failure));
      }
      return {
        text: extractText(events),
        usage: usageFromEvents(events),
      };
    };

    const result = await requestOnce(model);
    return {
      ...result,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  async requestApiFallbackText({
    credential,
    inputText,
    input,
    instructions,
    mediaInputs = [],
    maxTokens,
    timeoutMs = 120_000,
    model = credential?.model,
    promptCacheKey = this.config.promptCacheKey,
    reasoningEffort = this.config.reasoningEffort,
  } = {}) {
    installProxy();
    const startedAt = performance.now();
    const body = {
      model,
      store: false,
      stream: true,
      instructions,
      input: await responseInput({ input, inputText, mediaInputs }),
      text: { verbosity: "low" },
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: promptCacheKey,
      reasoning: { effort: reasoningEffort, summary: "auto" },
    };
    const response = await fetch(`${credential.baseUrl}/responses`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential.apiKey}`,
        "User-Agent": `AgentYou (${process.platform})`,
        accept: "text/event-stream",
        "content-type": "application/json",
        session_id: promptCacheKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await response.text();
    if (!response.ok) {
      throw new Error(`OpenAI text fallback response failed HTTP ${response.status}: ${raw.slice(0, 500)}`);
    }
    const events = parseSse(raw);
    const failure = failureFromEvents(events);
    if (failure) {
      const error = new Error(`OpenAI text fallback response failed event on ${model}: ${failureMessage(failure)}`);
      error.code = "OPENAI_TEXT_FALLBACK_RESPONSE_FAILED";
      error.model = model;
      throw error;
    }
    return {
      text: extractText(events),
      usage: usageFromEvents(events),
      durationMs: Math.round(performance.now() - startedAt),
      model,
    };
  }

  async generateText({ purpose = "unknown", instructions = "", inputText = "", input, mediaInputs = [], maxTokens, timeoutMs } = {}) {
    const candidates = await openAIOAuthCredentialCandidates(this.config.authPath);
    let firstAccountId = null;
    let lastError = null;
    let textFallbackAttempted = false;
    const requestTextFallback = async () => {
      const fallbackCredential = await loadOpenAITextFallbackCredential(this.config.textFallbackAuthPath);
      if (!fallbackCredential) return null;
      textFallbackAttempted = true;
      const result = await this.requestApiFallbackText({
        credential: fallbackCredential,
        instructions,
        inputText,
        input,
        mediaInputs,
        maxTokens,
        timeoutMs,
        model: fallbackCredential.model,
      });
      return {
        ok: true,
        provider: this.name,
        purpose,
        text: result.text,
        usage: result.usage,
        durationMs: result.durationMs,
        model: result.model,
        retriedFromModel: null,
        credential: textFallbackCredentialSummary(fallbackCredential),
        fallbackFromAccountId: firstAccountId,
        fallbackProvider: fallbackCredential.provider,
        runDir: null,
      };
    };

    for (const [index, candidate] of candidates.entries()) {
      firstAccountId ||= candidate.accountId;
      try {
        const credential = await ensureOpenAIOAuthCredential({ authPath: this.config.authPath, accountId: candidate.accountId });
        const result = await this.requestText({ credential, instructions, inputText, input, mediaInputs, maxTokens, timeoutMs });
        return {
          ok: true,
          provider: this.name,
          purpose,
          text: result.text,
          usage: result.usage,
          durationMs: result.durationMs,
          model: result.model || this.config.model,
          retriedFromModel: result.retriedFromModel || null,
          credential: credentialSummary(credential),
          fallbackFromAccountId: credential.accountId === firstAccountId ? null : firstAccountId,
          runDir: null,
        };
      } catch (error) {
        lastError = error;
        if (!isOpenAIOAuthAccountFailure(error)) throw error;
        if (index === 0 && !textFallbackAttempted) {
          try {
            const fallbackResult = await requestTextFallback();
            if (fallbackResult) return fallbackResult;
          } catch (fallbackError) {
            lastError = fallbackError;
          }
        }
      }
    }

    if (!textFallbackAttempted) {
      const fallbackResult = await requestTextFallback();
      if (fallbackResult) return fallbackResult;
    }
    throw lastError || new Error("No AgentYou OpenAI OAuth or text fallback credential found.");
  }

  async compactContext({ basePrompt = "", previousSummary = "", transcriptText = "", maxChars = 6000 } = {}) {
    const result = await this.generateText({
      purpose: "context-compact",
      instructions: [
        "你维护一份有上限的聊天滚动摘要。",
        "这份摘要不是聊天回复，不要代入优说话；它只服务后续上下文接续。",
        "压缩时优先保留新原文中仍会影响后续对话的内容，旧摘要只作为更早背景参考。",
        basePrompt ? `【底层设定】\n${basePrompt}` : "",
      ].filter(Boolean).join("\n\n"),
      input: [userTextMessage(buildContextCompactionPrompt({ previousSummary, transcriptText, maxChars }))],
    });
    return result.text.trim().slice(0, maxChars).trim();
  }
}
