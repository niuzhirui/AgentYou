import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { fetchWithLocalBypass } from "../../core/net/proxy.mjs";

export const DEFAULT_FORGE_NEGATIVE_PROMPT = "(worst quality, low quality:1.4), monochrome, zombie, (interlocked fingers:1.2), child, loli, teen, underage, chibi, baby face, bad anatomy, bad hands, extra fingers, missing fingers, extra limbs, malformed limbs, deformed, blurry, jpeg artifacts, watermark, text, signature, collage, split screen, multiple panels, photomontage, cut and paste, pasted face, pasted body, composite image, disjointed body, disconnected limbs, mismatched face and body, duplicated torso, duplicated person, extra body parts, pose sheet, character sheet, reference sheet, multiple views, multiple poses, action sequence, tutorial image, inset image, picture in picture, split composition";
export const DEFAULT_FORGE_POSITIVE_PROMPT_PREFIX = "Masterpiece, high quality, semi-realistic anime style, painterly shading, glossy skin highlights, detailed skin shading, smooth skin, cinematic lighting";

function nowStamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function normalizeBaseUrl(value) {
  return String(value || "http://127.0.0.1:7860").replace(/\/+$/, "");
}

function numberFrom(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function extensionFromMime(mimeType) {
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  return "png";
}

function mimeFromBuffer(buffer) {
  if (buffer?.[0] === 0xff && buffer?.[1] === 0xd8) return "image/jpeg";
  if (buffer?.[0] === 0x89 && buffer?.[1] === 0x50) return "image/png";
  if (Buffer.isBuffer(buffer) && buffer.subarray(0, 4).toString("ascii") === "RIFF") return "image/webp";
  return "image/png";
}

async function readJsonResponse(response, label) {
  const raw = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(raw || "{}");
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw new Error(`${label} failed HTTP ${response.status}: ${raw.slice(0, 500)}`);
  }
  return payload;
}

export class ForgeImageGenerationRunner {
  constructor({
    enabled = true,
    baseUrl = "http://127.0.0.1:7860",
    checkpoint = "",
    vae = "Automatic",
    clipSkip = 2,
    sampler = "Euler a",
    steps = 32,
    cfgScale = 7,
    width = 512,
    height = 768,
    batchSize = 1,
    positivePromptPrefix = DEFAULT_FORGE_POSITIVE_PROMPT_PREFIX,
    negativePrompt = DEFAULT_FORGE_NEGATIVE_PROMPT,
    outputDir = "runtime/media/generated",
    timeoutMs = 600_000,
  } = {}) {
    this.enabled = enabled;
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.checkpoint = checkpoint;
    this.vae = vae;
    this.clipSkip = numberFrom(clipSkip, 2);
    this.sampler = sampler;
    this.steps = numberFrom(steps, 32);
    this.cfgScale = numberFrom(cfgScale, 7);
    this.width = numberFrom(width, 512);
    this.height = numberFrom(height, 768);
    this.batchSize = numberFrom(batchSize, 1);
    this.positivePromptPrefix = String(positivePromptPrefix || "").trim();
    this.negativePrompt = String(negativePrompt || "").trim();
    this.outputDir = outputDir;
    this.timeoutMs = numberFrom(timeoutMs, 600_000);
  }

  async configure() {
    const body = {};
    if (this.checkpoint) body.sd_model_checkpoint = this.checkpoint;
    if (this.vae) body.sd_vae = this.vae;
    if (this.clipSkip) body.CLIP_stop_at_last_layers = this.clipSkip;
    const response = await fetchWithLocalBypass(`${this.baseUrl}/sdapi/v1/options`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "User-Agent": `AgentYou (${process.platform})`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.min(this.timeoutMs, 60_000)),
    });
    await readJsonResponse(response, "Forge options update");
  }

  async requestImage({ prompt, negativePrompt = this.negativePrompt, seed = -1 } = {}) {
    const cleanNegativePrompt = String(negativePrompt || "").trim();
    const body = {
      prompt,
      negative_prompt: cleanNegativePrompt,
      sampler_name: this.sampler,
      steps: this.steps,
      cfg_scale: this.cfgScale,
      width: this.width,
      height: this.height,
      batch_size: this.batchSize,
      n_iter: 1,
      seed: numberFrom(seed, -1),
      enable_hr: false,
    };
    const response = await fetchWithLocalBypass(`${this.baseUrl}/sdapi/v1/txt2img`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "User-Agent": `AgentYou (${process.platform})`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const payload = await readJsonResponse(response, "Forge txt2img");
    const imageBase64 = String(payload?.images?.[0] || "").trim();
    if (!imageBase64) throw new Error("Forge image response missing image data");
    const cleanBase64 = imageBase64.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "");
    const buffer = Buffer.from(cleanBase64, "base64");
    return {
      buffer,
      mimeType: mimeFromBuffer(buffer),
      seed: payload?.info ? extractSeed(payload.info) : null,
      metadata: {
        info: payload?.info || null,
        parameters: payload?.parameters || null,
      },
    };
  }

  async generate({ prompt, negativePrompt = this.negativePrompt, seed = -1 } = {}) {
    if (!this.enabled) throw new Error("Image generation is disabled.");
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw new Error("image prompt is required");
    const finalPrompt = applyPositivePromptPrefix(cleanPrompt, this.positivePromptPrefix);
    await mkdir(this.outputDir, { recursive: true });
    const startedAt = new Date().toISOString();
    const started = performance.now();
    await this.configure();
    const cleanNegativePrompt = String(negativePrompt || "").trim();
    const image = await this.requestImage({ prompt: finalPrompt, negativePrompt: cleanNegativePrompt, seed });
    const mediaType = image.mimeType || "image/png";
    const outPath = path.join(this.outputDir, `forge-${nowStamp()}.${extensionFromMime(mediaType)}`);
    await writeFile(outPath, image.buffer);
    return {
      ok: true,
      provider: "forge-image-generation",
      model: this.checkpoint,
      prompt: finalPrompt,
      negativePrompt: cleanNegativePrompt,
      imagePath: outPath,
      mediaType,
      deliveryMediaKind: "file",
      durationMs: Math.round(performance.now() - started),
      startedAt,
      metadata: image.metadata,
      seed: image.seed,
    };
  }
}

function applyPositivePromptPrefix(prompt, prefix) {
  const cleanPrompt = String(prompt || "").trim();
  const cleanPrefix = String(prefix || "").trim();
  if (!cleanPrefix) return cleanPrompt;
  if (cleanPrompt.toLowerCase().startsWith(cleanPrefix.toLowerCase())) return cleanPrompt;
  return `${cleanPrefix}, ${cleanPrompt}`;
}

function extractSeed(info) {
  try {
    const parsed = JSON.parse(String(info || "{}"));
    return parsed?.seed ?? null;
  } catch {
    const match = String(info || "").match(/Seed:\s*(\d+)/i);
    return match ? Number(match[1]) : null;
  }
}
