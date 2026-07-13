import { readFile } from "node:fs/promises";

import { readJsonIfExists, writeJsonFile } from "../core/storage/text-file.mjs";
import { fetchWithLocalBypass, installProxy } from "../core/net/proxy.mjs";
import { buildContextCompactionPrompt } from "./context-compaction-prompt.mjs";
import { responsesApiTextInput, userTextMessage } from "./prompt-messages.mjs";
import { getMimeFromFilename } from "../core/media/media-utils.mjs";

export const XAI_OAUTH_DISCOVERY_URL = "https://auth.x.ai/.well-known/openid-configuration";
export const XAI_OAUTH_CLIENT_ID = process.env.XAI_OAUTH_CLIENT_ID || "";

const DEFAULT_BASE_URL = "https://api.x.ai/v1";
const DEFAULT_MODEL = "grok-4.5";
const DEFAULT_MAX_TOKENS = 2048;
const COMPACTION_MAX_OUTPUT_TOKENS = 8192;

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

function decodeJwtPayload(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  try {
    const encoded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "=");
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

export function accessTokenExpiresAt(accessToken, expiresIn) {
  const exp = Number(decodeJwtPayload(accessToken)?.exp);
  if (Number.isFinite(exp) && exp > 0) return exp * 1000;
  const ttl = Number(expiresIn);
  if (Number.isFinite(ttl) && ttl > 0) return Date.now() + ttl * 1000;
  return null;
}

function isExpiringSoon(tokens, skewSeconds = 3600) {
  const expiresAt = Number(tokens?.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return false;
  return expiresAt - Date.now() <= Number(skewSeconds || 0) * 1000;
}

export async function discoverXaiOAuth({ fetchFn = fetchWithLocalBypass, timeoutMs = 30000 } = {}) {
  installProxy();
  const response = await fetchFn(XAI_OAUTH_DISCOVERY_URL, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(`xAI OAuth discovery failed HTTP ${response.status}`);
  return {
    issuer: payload.issuer || "https://auth.x.ai",
    authorizationEndpoint: payload.authorization_endpoint || "https://auth.x.ai/oauth2/authorize",
    deviceAuthorizationEndpoint: payload.device_authorization_endpoint || "https://auth.x.ai/oauth2/device/code",
    tokenEndpoint: payload.token_endpoint || "https://auth.x.ai/oauth2/token",
  };
}

function extractResponsesText(payload) {
  if (typeof payload?.output_text === "string" && payload.output_text.trim()) return payload.output_text.trim();
  const pieces = [];
  for (const item of payload?.output || []) {
    for (const part of item?.content || []) {
      if (typeof part?.text === "string") pieces.push(part.text);
      else if (typeof part?.content === "string") pieces.push(part.content);
    }
  }
  if (pieces.length) return pieces.join("").trim();
  return (payload?.choices || [])
    .map((choice) => choice?.message?.content || "")
    .filter(Boolean)
    .join("\n")
    .trim();
}

function sanitizeErrorText(text) {
  return String(text || "")
    .replace(/(access[_-]?token["']?\s*[:=]\s*["']?)[^"',} ]+/ig, "$1[redacted]")
    .replace(/(refresh[_-]?token["']?\s*[:=]\s*["']?)[^"',} ]+/ig, "$1[redacted]")
    .replace(/(Authorization:\s*Bearer\s+)[^"',} ]+/ig, "$1[redacted]")
    .replace(/(Bearer\s+)[^"',} ]+/ig, "$1[redacted]");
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

async function addMediaInputsToMessage(message, mediaInputs = []) {
  const text = typeof message?.content === "string" ? message.content : "";
  const content = [{ type: "input_text", text }];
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
    ...message,
    role: message?.role || "user",
    content: content.filter(Boolean),
  };
}

async function responseInput({ input, inputText = "", mediaInputs = [] } = {}) {
  const messages = responsesApiTextInput({ input, inputText }).map((item) => ({ ...item }));
  if (!Array.isArray(mediaInputs) || mediaInputs.length === 0) return messages;
  let targetIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      targetIndex = index;
      break;
    }
  }
  if (targetIndex < 0) {
    messages.push(await addMediaInputsToMessage({ role: "user", content: "" }, mediaInputs));
  } else {
    messages[targetIndex] = await addMediaInputsToMessage(messages[targetIndex], mediaInputs);
  }
  return messages;
}

export async function refreshXaiOAuthCredential(config = {}, stored = null) {
  const tokens = stored?.tokens || {};
  if (!tokens.refreshToken) throw new Error("xAI OAuth refresh token missing. Run npm run auth:xai:login.");
  const discovery = stored?.discovery?.tokenEndpoint ? stored.discovery : await discoverXaiOAuth({ timeoutMs: config.timeoutMs || 30000 });
  installProxy();
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: XAI_OAUTH_CLIENT_ID,
    refresh_token: tokens.refreshToken,
  });
  const response = await fetchWithLocalBypass(discovery.tokenEndpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body,
    signal: AbortSignal.timeout(config.timeoutMs || 120000),
  });
  const raw = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(raw || "{}");
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw new Error(`xAI OAuth refresh failed HTTP ${response.status}: ${sanitizeErrorText(raw).slice(0, 500)}`);
  }
  const accessToken = payload?.access_token || payload?.accessToken || "";
  if (!accessToken) throw new Error("xAI OAuth refresh did not return an access token.");
  const next = {
    ...stored,
    provider: "xai-oauth",
    type: "oauth-pkce",
    baseUrl: stored?.baseUrl || config.baseUrl || DEFAULT_BASE_URL,
    model: config.model || stored?.model || DEFAULT_MODEL,
    discovery,
    tokens: {
      ...tokens,
      accessToken,
      refreshToken: payload?.refresh_token || payload?.refreshToken || tokens.refreshToken,
      idToken: payload?.id_token || payload?.idToken || tokens.idToken || "",
      tokenType: payload?.token_type || payload?.tokenType || tokens.tokenType || "Bearer",
      expiresAt: accessTokenExpiresAt(accessToken, payload?.expires_in || payload?.expiresIn),
    },
    updatedAt: new Date().toISOString(),
  };
  if (config.authPath) await writeJsonFile(config.authPath, next);
  return next;
}

export class XaiOAuthProvider {
  constructor(config = {}) {
    this.name = "xai-oauth";
    this.config = config;
    this.model = config.model || DEFAULT_MODEL;
  }

  async credential() {
    let stored = await readJsonIfExists(this.config.authPath, null);
    if (!stored?.tokens?.accessToken || !stored?.tokens?.refreshToken) {
      throw new Error("xAI OAuth credential missing. Run npm run auth:xai:login.");
    }
    if (isExpiringSoon(stored.tokens, this.config.refreshSkewSeconds ?? 3600)) {
      stored = await refreshXaiOAuthCredential(this.config, stored);
    }
    return {
      provider: "xai-oauth",
      accessToken: stored.tokens.accessToken,
      baseUrl: stored.baseUrl || this.config.baseUrl || DEFAULT_BASE_URL,
      model: this.config.model || stored.model || DEFAULT_MODEL,
    };
  }

  async requestText({
    credential,
    instructions = "",
    inputText = "",
    input,
    mediaInputs = [],
    maxTokens,
    timeoutMs,
    promptCacheKey = this.config.promptCacheKey,
    reasoningEffort = this.config.reasoningEffort,
  } = {}) {
    const started = performance.now();
    installProxy();
    const body = {
      model: credential.model || this.config.model || DEFAULT_MODEL,
      instructions,
      input: await responseInput({ input, inputText, mediaInputs }),
      max_output_tokens: maxTokens || this.config.maxTokens || DEFAULT_MAX_TOKENS,
      include: ["reasoning.encrypted_content"],
      store: false,
    };
    if (promptCacheKey) body.prompt_cache_key = promptCacheKey;
    if (reasoningEffort) body.reasoning = { effort: reasoningEffort };
    const response = await fetchWithLocalBypass(`${normalizeUrl(credential.baseUrl || this.config.baseUrl)}/responses`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential.accessToken}`,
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
      throw new Error(`xAI OAuth response failed HTTP ${response.status}: ${sanitizeErrorText(raw).slice(0, 500)}`);
    }
    return {
      text: extractResponsesText(payload),
      usage: normalizeUsage(payload?.usage),
      durationMs: Math.round(performance.now() - started),
    };
  }

  async generateText({ purpose = "unknown", instructions = "", inputText = "", input, mediaInputs = [], maxTokens, timeoutMs } = {}) {
    const credential = await this.credential();
    const result = await this.requestText({ credential, instructions, inputText, input, mediaInputs, maxTokens, timeoutMs });
    return {
      ok: true,
      provider: this.name,
      purpose,
      text: result.text,
      usage: result.usage,
      durationMs: result.durationMs,
      model: credential.model,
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
      maxTokens: Math.max(this.config.maxTokens || DEFAULT_MAX_TOKENS, COMPACTION_MAX_OUTPUT_TOKENS),
      timeoutMs: this.config.timeoutMs || 120000,
    });
    return result.text.trim().slice(0, maxChars).trim();
  }
}
