import fs from "node:fs";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ensureOpenAIOAuthCredential,
  extractAccountId,
  isOpenAIOAuthAccountFailure,
  markOpenAIOAuthEventError,
  markOpenAIOAuthHttpError,
  openAIOAuthCredentialCandidates,
} from "../../providers/openai-oauth-auth.mjs";
import { installProxy } from "../../core/net/proxy.mjs";
import { getMimeFromFilename } from "../../core/media/media-utils.mjs";

const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
const DEFAULT_RESPONSE_MODEL = "gpt-5.6-terra";

function nowStamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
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

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, ...options }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function convertToJpegIfNeeded(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return filePath;
  const jpgPath = filePath.replace(/\.[^.]+$/, ".jpg");
  const code = [
    "from PIL import Image",
    "import sys",
    "src, dst = sys.argv[1], sys.argv[2]",
    "img = Image.open(src).convert('RGB')",
    "img.save(dst, format='JPEG', quality=100, optimize=True)",
  ].join("; ");
  await execFileAsync("python", ["-c", code, filePath, jpgPath], { timeout: 120_000 });
  if (!fs.existsSync(jpgPath)) throw new Error(`jpg convert failed: ${filePath}`);
  return jpgPath;
}

function parseSse(text) {
  const events = [];
  for (const block of String(text || "").split(/\r?\n\r?\n/)) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) continue;
    const data = dataLines.join("\n");
    if (data === "[DONE]") continue;
    try {
      events.push(JSON.parse(data));
    } catch {
      events.push({ type: "unparsed", data });
    }
  }
  return events;
}

function errorMessageFromEvent(event) {
  return event?.error?.message
    || event?.response?.error?.message
    || event?.message
    || null;
}

function errorText(error) {
  return [
    error?.message,
    error?.cause?.message,
    error?.details?.error?.message,
    error?.details?.error?.code,
  ].filter(Boolean).join("\n");
}

export function isImageSafetyRejection(error) {
  return /safety_violations|rejected by the safety system|content.?policy|policy violation|sexual|adult|erotic|explicit|nudity|裸露|色情|成人|性暗示/i
    .test(errorText(error));
}

export function isImageRetryableEmptyResult(error) {
  return /\breturned no image\b/i.test(errorText(error));
}

export function shouldRetryImageWithSaferPrompt(error) {
  return isImageSafetyRejection(error) || isImageRetryableEmptyResult(error);
}

const CJK_MOJIBAKE_SEQUENCES = [
  "鍏ㄦ櫙",
  "浜虹墿",
  "涓庡弬",
  "鑰冨浘",
  "鐪嬪悜",
  "闀滃ご",
  "鍖椾含",
  "鏃堕棿",
  "鍦版柟",
  "鐢熸椿",
  "鑷然",
  "绮剧編",
  "鎽勫奖",
];

const CJK_MOJIBAKE_MARKER_RE = /[鍏櫙鐜浜墿弬鑰冨浘烘棩鏃堕棿鍦澶忓偍傛櫄绮編鎽勮〃鎯呭悜闀滅湅]/gu;
const LATIN_MOJIBAKE_RE = /[ÃÂâåæçðÐÑ]/gu;
const BAD_TEXT_RE = /[\uFFFD\u0080-\u009F]/u;
const CJK_RE = /[\u3400-\u9FFF]/gu;
const LATIN_LETTER_RE = /[A-Za-z]/g;
const LATIN_WORD_RE = /[A-Za-z]{2,}/g;

export const HIGH_RISK_IMAGE_PROMPT_TERMS = [
  "微性感",
  "性感",
  "修身",
  "紧身",
  "暧昧",
  "撩人",
  "吊带",
  "嘴唇",
  "锁骨",
];

const SAFETY_RETRY_REPLACEMENTS = [
  ["性感诱人", ""],
  ["精致性感", "精致"],
  ["微性感", ""],
  ["性感", ""],
  ["诱人", ""],
  ["诱惑", ""],
  ["撩人", ""],
  ["暧昧", ""],
  ["妩媚", ""],
  ["热辣", ""],
  ["裸露", ""],
  ["半裸", ""],
  ["全裸", ""],
  ["成人内容", ""],
  ["色情", ""],
  ["性暗示", ""],
  ["显身材", ""],
  ["曲线", "轮廓"],
  ["丰满", ""],
  ["低胸", ""],
  ["吊带", "上衣"],
  ["露肩", ""],
  ["露腰", ""],
  ["露腿", ""],
  ["短裙", "裙装"],
  ["超短", ""],
  ["紧身", ""],
  ["修身", "合身"],
  ["锁骨", "肩颈"],
  ["嘴唇", "表情"],
  ["体态", "姿态"],
];

export function detectImagePromptEncodingIssues(prompt) {
  const text = String(prompt || "");
  const issues = [];
  if (BAD_TEXT_RE.test(text)) {
    issues.push("contains replacement or control characters");
  }
  const sequence = CJK_MOJIBAKE_SEQUENCES.find((item) => text.includes(item));
  if (sequence) {
    issues.push(`contains mojibake sequence: ${sequence}`);
  }
  const latinMarkerCount = (text.match(LATIN_MOJIBAKE_RE) || []).length;
  if (latinMarkerCount >= 3) {
    issues.push("contains multiple latin mojibake markers");
  }
  const cjkCount = (text.match(CJK_RE) || []).length;
  const cjkMarkerCount = (text.match(CJK_MOJIBAKE_MARKER_RE) || []).length;
  if (cjkMarkerCount >= 6 && cjkMarkerCount / Math.max(cjkCount, 1) >= 0.12) {
    issues.push("contains dense cjk mojibake markers");
  }
  return [...new Set(issues)];
}

export function detectImagePromptLanguageIssues(prompt) {
  const text = String(prompt || "");
  const cjkCount = (text.match(CJK_RE) || []).length;
  const latinLetterCount = (text.match(LATIN_LETTER_RE) || []).length;
  const latinWordCount = (text.match(LATIN_WORD_RE) || []).length;
  if (latinWordCount >= 4 && latinLetterCount > Math.max(12, cjkCount * 1.2)) {
    return ["image prompt must be Chinese"];
  }
  return [];
}

export function assertReadableImagePrompt(prompt) {
  const text = String(prompt || "");
  const issues = detectImagePromptEncodingIssues(text);
  if (issues.length > 0) {
    const error = new Error(`image prompt appears garbled: ${issues.join("; ")}`);
    error.code = "IMAGE_PROMPT_ENCODING_SUSPECT";
    error.issues = issues;
    error.sample = text.slice(0, 240);
    throw error;
  }
  const languageIssues = detectImagePromptLanguageIssues(text);
  if (languageIssues.length > 0) {
    const error = new Error(languageIssues.join("; "));
    error.code = "IMAGE_PROMPT_LANGUAGE_ENGLISH";
    error.issues = languageIssues;
    error.sample = text.slice(0, 240);
    throw error;
  }
  return text;
}

function cleanPromptPunctuation(prompt) {
  return String(prompt || "")
    .replace(/\s+/g, " ")
    .replace(/\s+([，,。.!?；;:：])/g, "$1")
    .replace(/([，,。；;:：]){2,}/g, "$1")
    .replace(/^[ ，,。；;:：]+|[ ，,。；;:：]+$/g, "")
    .trim();
}

export function filterHighRiskImagePromptTerms(prompt) {
  let text = String(prompt || "").trim();
  for (const [oldText, newText] of SAFETY_RETRY_REPLACEMENTS) {
    text = text.replaceAll(oldText, newText);
  }
  return cleanPromptPunctuation(text);
}

export function buildSafetyRetryImagePrompt(prompt) {
  const text = filterHighRiskImagePromptTerms(prompt);
  return [
    "生成自然日常照片风格。",
    "保留原始请求里的主体、场景、构图、光线和情绪。",
    text,
  ].filter(Boolean).join(" ");
}

function throwIfFailed(events) {
  const failed = events.find((event) => event.type === "response.failed" || event.type === "error");
  if (!failed) return;
  const message = errorMessageFromEvent(failed) || "image generation response failed";
  throw markOpenAIOAuthEventError(new Error(message), message);
}

function extractImageBase64(events) {
  for (const event of events) {
    if (
      event.type === "response.output_item.done"
      && event.item?.type === "image_generation_call"
      && typeof event.item.result === "string"
    ) {
      return event.item.result;
    }
  }
  for (const event of events) {
    if (event.type !== "response.completed") continue;
    for (const item of event.response?.output || []) {
      if (item?.type === "image_generation_call" && typeof item.result === "string") {
        return item.result;
      }
    }
  }
  return "";
}

function mimeFromOutputFormat(outputFormat) {
  const normalized = String(outputFormat || "png").toLowerCase();
  if (normalized === "jpg" || normalized === "jpeg") return "image/jpeg";
  if (normalized === "webp") return "image/webp";
  return "image/png";
}

function extensionFromMime(mimeType) {
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  return "png";
}

async function imageInputFromPath(filePath) {
  const mime = getMimeFromFilename(filePath) || "image/jpeg";
  const buffer = await readFile(filePath);
  return {
    type: "input_image",
    image_url: `data:${mime};base64,${buffer.toString("base64")}`,
    detail: "low",
  };
}

export class ImageGenerationRunner {
  constructor({
    enabled = true,
    model = "gpt-image-2",
    responseModel = DEFAULT_RESPONSE_MODEL,
    size = "1024x1536",
    outputFormat = "png",
    outputDir,
    errorDir,
    referenceImagePath,
    authPath,
    timeoutMs = 600_000,
    logger = null,
  } = {}) {
    this.enabled = enabled;
    this.model = model;
    this.responseModel = responseModel;
    this.size = size;
    this.outputFormat = outputFormat;
    this.outputDir = outputDir;
    this.errorDir = errorDir;
    this.referenceImagePath = referenceImagePath;
    this.authPath = authPath;
    this.timeoutMs = timeoutMs;
    this.logger = logger;
  }

  async credential() {
    return ensureOpenAIOAuthCredential({
      authPath: this.authPath,
    });
  }

  async requestImage({ credential, prompt }) {
    installProxy();
    const promptText = assertReadableImagePrompt(prompt);
    const accountId = extractAccountId(credential.access);
    const content = [
      { type: "input_text", text: promptText },
      await imageInputFromPath(this.referenceImagePath),
    ];
    const body = {
      model: this.responseModel,
      store: false,
      stream: true,
      instructions: "You are an image generation assistant. Generate the requested image directly.",
      input: [{ role: "user", content }],
      tools: [{
        type: "image_generation",
        model: this.model,
        size: this.size,
        output_format: this.outputFormat,
      }],
      tool_choice: { type: "image_generation" },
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
        session_id: "agentyou-image-generation",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const raw = await response.text();
    if (!response.ok) throw markOpenAIOAuthHttpError(`OpenAI image response failed HTTP ${response.status}: ${raw.slice(0, 500)}`, response.status);
    const events = parseSse(raw);
    throwIfFailed(events);
    const imageBase64 = extractImageBase64(events);
    if (!imageBase64) throw new Error(`${this.model} returned no image`);
    return {
      buffer: Buffer.from(imageBase64, "base64"),
      mimeType: mimeFromOutputFormat(this.outputFormat),
      metadata: {
        responseModel: this.responseModel,
        eventCount: events.length,
      },
    };
  }

  async generate({ prompt }) {
    if (!this.enabled) throw new Error("Image generation is disabled.");
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw new Error("image prompt is required");
    if (!fs.existsSync(this.referenceImagePath)) {
      throw new Error(`reference image not found: ${this.referenceImagePath}`);
    }

    await mkdir(this.outputDir, { recursive: true });
    await mkdir(this.errorDir, { recursive: true });
    const startedAt = new Date().toISOString();
    const started = performance.now();
    try {
      const candidates = await openAIOAuthCredentialCandidates(this.authPath);
      if (!candidates.length) await this.credential();
      let image = null;
      let usedAccountId = null;
      let firstAccountId = null;
      let lastError = null;
      for (const candidate of candidates) {
        firstAccountId ||= candidate.accountId;
        try {
          const credential = await ensureOpenAIOAuthCredential({ authPath: this.authPath, accountId: candidate.accountId });
          image = await this.requestImage({ credential, prompt: cleanPrompt });
          usedAccountId = credential.accountId;
          break;
        } catch (error) {
          lastError = error;
          if (!isOpenAIOAuthAccountFailure(error)) throw error;
        }
      }
      if (!image) throw lastError || new Error("No AgentYou OpenAI OAuth credential found.");
      const outPath = path.join(this.outputDir, `openai-${nowStamp()}.${extensionFromMime(image.mimeType)}`);
      await writeFile(outPath, image.buffer);
      const finalPath = await convertToJpegIfNeeded(outPath);
      const durationMs = Math.round(performance.now() - started);
      return {
        ok: true,
        provider: "agentyou-codex-image-generation",
        model: this.model,
        prompt: cleanPrompt,
        imagePath: finalPath,
        originalImagePath: outPath,
        mediaType: getMimeFromFilename(finalPath),
        durationMs,
        startedAt,
        metadata: {
          ...(image.metadata || {}),
          accountId: usedAccountId,
          fallbackFromAccountId: usedAccountId === firstAccountId ? null : firstAccountId,
        },
      };
    } catch (error) {
      const durationMs = Math.round(performance.now() - started);
      const errorPath = path.join(this.errorDir, `image_error_${nowStamp()}-${Date.now() % 1000}.json`);
      const details = {
        ok: false,
        startedAt,
        durationMs,
        model: this.model,
        responseModel: this.responseModel,
        size: this.size,
        prompt: cleanPrompt,
        retryPrompt: null,
        retryReason: null,
        referenceImagePath: this.referenceImagePath,
        error: {
          name: error?.name,
          message: error?.message || String(error),
          code: error?.code,
          status: error?.status,
          statusCode: error?.statusCode,
          issues: error?.issues,
          sample: error?.sample,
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
