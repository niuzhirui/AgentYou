import fs from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { fetchWithLocalBypass, installProxy } from "../../core/net/proxy.mjs";
import { XaiOAuthProvider } from "../../providers/xai-oauth-provider.mjs";
import { getMimeFromFilename } from "../../core/media/media-utils.mjs";

function nowStamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function normalizeBaseUrl(value) {
  return String(value || "https://api.x.ai/v1").replace(/\/+$/, "");
}

function safeJson(value) {
  const seen = new WeakSet();
  return JSON.stringify(value, (key, val) => {
    if (typeof val === "bigint") return val.toString();
    if (typeof val === "object" && val !== null) {
      if (seen.has(val)) return "[Circular]";
      seen.add(val);
    }
    return val;
  }, 2);
}

function sanitizeErrorText(text) {
  return String(text || "")
    .replace(/(access[_-]?token["']?\s*[:=]\s*["']?)[^"',} ]+/ig, "$1[redacted]")
    .replace(/(refresh[_-]?token["']?\s*[:=]\s*["']?)[^"',} ]+/ig, "$1[redacted]")
    .replace(/(Authorization:\s*Bearer\s+)[^"',} ]+/ig, "$1[redacted]")
    .replace(/(Bearer\s+)[^"',} ]+/ig, "$1[redacted]");
}

function parseJsonOrNull(text) {
  try {
    return JSON.parse(String(text || "{}"));
  } catch {
    return null;
  }
}

function mimeFromBuffer(buffer, fallback = "image/jpeg") {
  if (buffer?.[0] === 0xff && buffer?.[1] === 0xd8) return "image/jpeg";
  if (buffer?.[0] === 0x89 && buffer?.[1] === 0x50) return "image/png";
  if (Buffer.isBuffer(buffer) && buffer.subarray(0, 4).toString("ascii") === "RIFF") return "image/webp";
  return fallback;
}

function extensionFromMime(mimeType) {
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/webp") return "webp";
  if (mimeType === "video/mp4") return "mp4";
  if (mimeType === "audio/mpeg") return "mp3";
  if (mimeType === "audio/wav") return "wav";
  if (mimeType === "audio/pcm") return "pcm";
  if (mimeType === "audio/basic") return "mulaw";
  if (mimeType === "audio/alaw") return "alaw";
  return "jpg";
}

function dataUriFromPath(filePath) {
  const mime = getMimeFromFilename(filePath) || "image/jpeg";
  return readFile(filePath).then((buffer) => `data:${mime};base64,${buffer.toString("base64")}`);
}

async function downloadToFile(url, filePath, { timeoutMs = 180_000 } = {}) {
  const response = await fetchWithLocalBypass(url, {
    headers: { "User-Agent": `AgentYou (${process.platform})` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!response.ok) {
    throw new Error(`xAI media download failed HTTP ${response.status}: ${sanitizeErrorText(buffer.toString("utf8", 0, Math.min(buffer.length, 500)))}`);
  }
  await writeFile(filePath, buffer);
  return {
    filePath,
    bytes: buffer.length,
    mediaType: response.headers.get("content-type") || "",
  };
}

export class XaiImageGenerationRunner {
  constructor({
    enabled = true,
    model = "grok-imagine-image-quality",
    mode = "spicy",
    outputDir,
    errorDir,
    referenceImagePath,
    timeoutMs = 600_000,
    xaiOAuth = {},
  } = {}) {
    this.enabled = enabled;
    this.model = model;
    this.mode = mode;
    this.outputDir = outputDir;
    this.errorDir = errorDir;
    this.referenceImagePath = referenceImagePath;
    this.timeoutMs = timeoutMs;
    this.xaiOAuth = xaiOAuth;
  }

  async credential() {
    return new XaiOAuthProvider(this.xaiOAuth).credential();
  }

  async requestImage({ credential, prompt, mode }) {
    installProxy();
    const hasReference = this.referenceImagePath && fs.existsSync(this.referenceImagePath);
    const body = {
      model: this.model,
      prompt,
      response_format: "b64_json",
    };
    const requestedMode = String(mode || this.mode || "").trim();
    if (requestedMode) body.mode = requestedMode;
    if (hasReference) {
      body.image = {
        url: await dataUriFromPath(this.referenceImagePath),
        type: "image_url",
      };
    } else {
      body.aspect_ratio = "3:4";
      body.resolution = "1k";
    }
    const endpoint = hasReference ? "images/edits" : "images/generations";
    const response = await fetchWithLocalBypass(`${normalizeBaseUrl(credential.baseUrl)}/${endpoint}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential.accessToken}`,
        "User-Agent": `AgentYou (${process.platform})`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const raw = await response.text();
    const payload = parseJsonOrNull(raw);
    if (!response.ok) {
      throw new Error(`xAI image response failed HTTP ${response.status}: ${sanitizeErrorText(raw).slice(0, 500)}`);
    }
    const item = payload?.data?.[0] || payload;
    if (item?.b64_json) {
      const buffer = Buffer.from(item.b64_json, "base64");
      return {
        buffer,
        mimeType: mimeFromBuffer(buffer),
        metadata: {
          endpoint,
          hasReference,
          revisedPrompt: item.revised_prompt || null,
        },
      };
    }
    if (item?.url) {
      return {
        url: item.url,
        mimeType: "image/jpeg",
        metadata: {
          endpoint,
          hasReference,
          revisedPrompt: item.revised_prompt || null,
        },
      };
    }
    throw new Error(`${this.model} returned no image`);
  }

  async generate({ prompt, mode } = {}) {
    if (!this.enabled) throw new Error("Image generation is disabled.");
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw new Error("image prompt is required");
    const requestedMode = String(mode || this.mode || "").trim();
    await mkdir(this.outputDir, { recursive: true });
    await mkdir(this.errorDir, { recursive: true });
    const startedAt = new Date().toISOString();
    const started = performance.now();
    const credential = await this.credential();
    try {
      const image = await this.requestImage({ credential, prompt: cleanPrompt, mode: requestedMode });
      let finalPath = "";
      let mediaType = image.mimeType || "image/jpeg";
      if (image.buffer) {
        finalPath = path.join(this.outputDir, `xai-${nowStamp()}.${extensionFromMime(mediaType)}`);
        await writeFile(finalPath, image.buffer);
      } else if (image.url) {
        finalPath = path.join(this.outputDir, `xai-${nowStamp()}.jpg`);
        const downloaded = await downloadToFile(image.url, finalPath, { timeoutMs: this.timeoutMs });
        mediaType = downloaded.mediaType || mediaType;
      }
      return {
        ok: true,
        provider: "xai-oauth-image-generation",
        model: this.model,
        mode: requestedMode || null,
        prompt: cleanPrompt,
        imagePath: finalPath,
        mediaType,
        durationMs: Math.round(performance.now() - started),
        startedAt,
        metadata: image.metadata ?? null,
      };
    } catch (error) {
      const durationMs = Math.round(performance.now() - started);
      const errorPath = path.join(this.errorDir, `xai_image_error_${nowStamp()}-${Date.now() % 1000}.json`);
      const details = {
        ok: false,
        startedAt,
        durationMs,
        model: this.model,
        mode: requestedMode || null,
        prompt: cleanPrompt,
        referenceImagePath: this.referenceImagePath,
        error: {
          name: error?.name,
          message: error?.message || String(error),
          code: error?.code,
          stack: error?.stack,
        },
      };
      await writeFile(errorPath, safeJson(details), "utf8");
      const wrapped = new Error(`image generation failed: ${error?.message || error}`);
      wrapped.cause = error;
      wrapped.details = { ...details, errorPath };
      throw wrapped;
    }
  }
}

export class XaiVideoGenerationRunner {
  constructor({
    enabled = true,
    model = "grok-imagine-video",
    mode = "spicy",
    outputDir,
    errorDir,
    duration = 5,
    aspectRatio = "16:9",
    resolution = "480p",
    timeoutMs = 600_000,
    pollIntervalMs = 5000,
    xaiOAuth = {},
  } = {}) {
    this.enabled = enabled;
    this.model = model;
    this.mode = mode;
    this.outputDir = outputDir;
    this.errorDir = errorDir;
    this.duration = duration;
    this.aspectRatio = aspectRatio;
    this.resolution = resolution;
    this.timeoutMs = timeoutMs;
    this.pollIntervalMs = pollIntervalMs;
    this.xaiOAuth = xaiOAuth;
  }

  async credential() {
    return new XaiOAuthProvider(this.xaiOAuth).credential();
  }

  async startVideo({ credential, prompt, duration, aspectRatio, resolution, mode }) {
    installProxy();
    const body = {
      model: this.model,
      prompt,
      duration,
      aspect_ratio: aspectRatio,
      resolution,
    };
    const requestedMode = String(mode || this.mode || "").trim();
    if (requestedMode) body.mode = requestedMode;
    const response = await fetchWithLocalBypass(`${normalizeBaseUrl(credential.baseUrl)}/videos/generations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential.accessToken}`,
        "User-Agent": `AgentYou (${process.platform})`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const raw = await response.text();
    const payload = parseJsonOrNull(raw);
    if (!response.ok) {
      throw new Error(`xAI video start failed HTTP ${response.status}: ${sanitizeErrorText(raw).slice(0, 500)}`);
    }
    const requestId = payload?.request_id || payload?.id || "";
    if (!requestId) throw new Error("xAI video start did not return request_id");
    return requestId;
  }

  async pollVideo({ credential, requestId }) {
    const deadline = Date.now() + this.timeoutMs;
    let lastPayload = null;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
      const response = await fetchWithLocalBypass(`${normalizeBaseUrl(credential.baseUrl)}/videos/${encodeURIComponent(requestId)}`, {
        headers: {
          Authorization: `Bearer ${credential.accessToken}`,
          "User-Agent": `AgentYou (${process.platform})`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(Math.min(60_000, this.timeoutMs)),
      });
      const raw = await response.text();
      const payload = parseJsonOrNull(raw);
      lastPayload = payload || { raw: sanitizeErrorText(raw).slice(0, 1000) };
      if (!response.ok) {
        throw new Error(`xAI video poll failed HTTP ${response.status}: ${sanitizeErrorText(raw).slice(0, 500)}`);
      }
      if (payload?.status === "done") return payload;
      if (payload?.status === "failed" || payload?.status === "expired") {
        throw new Error(`xAI video generation ${payload.status}`);
      }
    }
    throw new Error(`xAI video generation timed out: ${safeJson(lastPayload).slice(0, 500)}`);
  }

  async generate({ prompt, duration, aspectRatio, resolution, mode } = {}) {
    if (!this.enabled) throw new Error("Video generation is disabled.");
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw new Error("video prompt is required");
    const requestedDuration = Math.min(15, Math.max(1, Number.parseInt(String(duration || this.duration), 10) || this.duration));
    const requestedAspectRatio = String(aspectRatio || this.aspectRatio || "16:9").trim();
    const requestedResolution = String(resolution || this.resolution || "480p").trim();
    const requestedMode = String(mode || this.mode || "").trim();
    await mkdir(this.outputDir, { recursive: true });
    await mkdir(this.errorDir, { recursive: true });
    const startedAt = new Date().toISOString();
    const started = performance.now();
    const credential = await this.credential();
    try {
      const requestId = await this.startVideo({
        credential,
        prompt: cleanPrompt,
        duration: requestedDuration,
        aspectRatio: requestedAspectRatio,
        resolution: requestedResolution,
        mode: requestedMode,
      });
      const payload = await this.pollVideo({ credential, requestId });
      const url = payload?.video?.url || payload?.url || "";
      if (!url) throw new Error("xAI video response did not include a video URL");
      const outPath = path.join(this.outputDir, `xai-video-${nowStamp()}.mp4`);
      const downloaded = await downloadToFile(url, outPath, { timeoutMs: this.timeoutMs });
      return {
        ok: true,
        provider: "xai-oauth-video-generation",
        model: this.model,
        prompt: cleanPrompt,
        videoPath: outPath,
        mediaUrl: outPath,
        mediaType: downloaded.mediaType || "video/mp4",
        durationMs: Math.round(performance.now() - started),
        startedAt,
        metadata: {
          requestId,
          duration: payload?.video?.duration || requestedDuration,
          mode: requestedMode || null,
          respectModeration: payload?.video?.respect_moderation ?? null,
          sourceUrl: url,
        },
      };
    } catch (error) {
      const durationMs = Math.round(performance.now() - started);
      const errorPath = path.join(this.errorDir, `xai_video_error_${nowStamp()}-${Date.now() % 1000}.json`);
      const details = {
        ok: false,
        startedAt,
        durationMs,
        model: this.model,
        mode: requestedMode || null,
        prompt: cleanPrompt,
        error: {
          name: error?.name,
          message: error?.message || String(error),
          code: error?.code,
          stack: error?.stack,
        },
      };
      await writeFile(errorPath, safeJson(details), "utf8");
      const wrapped = new Error(`video generation failed: ${error?.message || error}`);
      wrapped.cause = error;
      wrapped.details = { ...details, errorPath };
      throw wrapped;
    }
  }
}

