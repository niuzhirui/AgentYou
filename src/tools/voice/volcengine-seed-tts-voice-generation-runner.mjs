import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { fetchWithLocalBypass, installProxy } from "../../core/net/proxy.mjs";

const DEFAULT_BASE_URL = "https://openspeech.bytedance.com/api/v3/tts/unidirectional";
const DEFAULT_RESOURCE_ID = "seed-tts-2.0";
const DEFAULT_MODEL = "seed-tts-2.0-expressive";
const DEFAULT_VOICE_ID = "";
const DEFAULT_ALTERNATE_VOICE_ID = "";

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

function sanitizeErrorText(text) {
  return String(text || "")
    .replace(/(api[_-]?key["']?\s*[:=]\s*["']?)[^"',} ]+/ig, "$1[redacted]")
    .replace(/(X-Api-Key["']?\s*[:=]\s*["']?)[^"',} ]+/ig, "$1[redacted]")
    .replace(/(X-Api-Access-Key["']?\s*[:=]\s*["']?)[^"',} ]+/ig, "$1[redacted]");
}

function mediaTypeFromFormat(format) {
  const normalized = String(format || "").trim().toLowerCase();
  if (normalized === "wav") return "audio/wav";
  if (normalized === "pcm") return "audio/pcm";
  if (normalized === "ogg_opus") return "audio/ogg";
  return "audio/mpeg";
}

function extensionFromFormat(format) {
  const normalized = String(format || "").trim().toLowerCase();
  if (normalized === "wav" || normalized === "pcm") return normalized;
  if (normalized === "ogg_opus") return "ogg";
  return "mp3";
}

function winUserEnv(name) {
  if (process.platform !== "win32") return "";
  try {
    const output = execFileSync("reg.exe", ["query", "HKCU\\Environment", "/v", name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: 3000,
    });
    const line = output.split(/\r?\n/).find((item) => item.includes(name));
    if (!line) return "";
    const parts = line.trim().split(/\s{2,}/);
    return String(parts.slice(2).join(" ") || "").trim();
  } catch {
    return "";
  }
}

function envValue(names) {
  for (const name of names) {
    const value = process.env[name] || winUserEnv(name);
    if (value) return String(value).trim();
  }
  return "";
}

function normalizeEndpoint(value) {
  return String(value || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function normalizeControlText(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => String(item || "").trim())
      .filter(Boolean)
      .join("，");
  }
  return String(value || "").trim();
}

function isResourceSpeakerMismatch(error) {
  return /resource ID is mismatched with speaker related resource/i.test(String(error?.message || error));
}

function parseResponseLines(bodyText) {
  const chunks = [];
  const events = [];
  const lines = String(bodyText || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) throw new Error("Volcengine voice response is empty");

  for (let line of lines) {
    if (line.startsWith("data:")) line = line.slice(5).trim();
    if (!line || line === "[DONE]") continue;

    let event = null;
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error(`Volcengine voice response line is not JSON: ${sanitizeErrorText(line.slice(0, 500))}`);
    }

    events.push(Object.fromEntries(Object.entries(event).filter(([key]) => key !== "data")));
    const code = Number(event?.code ?? 0);
    if (code === 0 && event?.data) {
      chunks.push(Buffer.from(String(event.data), "base64"));
    } else if (code === 20000000 || code === 3000) {
      continue;
    } else if (code !== 0) {
      throw new Error(`Volcengine voice response failed status ${code}: ${sanitizeErrorText(event?.message || event?.error || "")}`);
    } else if (event?.data) {
      chunks.push(Buffer.from(String(event.data), "base64"));
    }
  }

  if (!chunks.length) throw new Error("Volcengine voice response returned no audio data");
  return { buffer: Buffer.concat(chunks), events };
}

export class VolcengineSeedTtsVoiceGenerationRunner {
  constructor({
    enabled = true,
    apiKey = "",
    baseUrl = DEFAULT_BASE_URL,
    resourceId = DEFAULT_RESOURCE_ID,
    model = DEFAULT_MODEL,
    outputDir,
    errorDir,
    voiceId = DEFAULT_VOICE_ID,
    alternateVoiceId = DEFAULT_ALTERNATE_VOICE_ID,
    codec = "mp3",
    sampleRate = 24000,
    speechRate = null,
    speechRatio = null,
    pitchRate = null,
    loudnessRate = null,
    context = "",
    uid = "agentyou",
    timeoutMs = 120_000,
  } = {}) {
    this.enabled = enabled;
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.resourceId = resourceId;
    this.model = model;
    this.outputDir = outputDir;
    this.errorDir = errorDir;
    this.voiceId = voiceId;
    this.alternateVoiceId = alternateVoiceId;
    this.codec = codec;
    this.sampleRate = sampleRate;
    this.speechRate = speechRate;
    this.speechRatio = speechRatio;
    this.pitchRate = pitchRate;
    this.loudnessRate = loudnessRate;
    this.context = context;
    this.uid = uid;
    this.timeoutMs = timeoutMs;
  }

  credential() {
    const apiKey = String(this.apiKey || envValue([
      "AGENTYOU_VOLCENGINE_TTS_API_KEY",
      "VOLCENGINE_TTS_API_KEY",
      "VOLC_TTS_API_KEY",
      "BYTEPLUS_SEED_SPEECH_API_KEY",
      "MODEL_SPEECH_API_KEY",
    ]) || "").trim();
    if (!apiKey) {
      throw new Error("Volcengine TTS API key missing. Set AGENTYOU_VOLCENGINE_TTS_API_KEY or VOLCENGINE_TTS_API_KEY.");
    }
    return {
      apiKey,
      baseUrl: normalizeEndpoint(this.baseUrl),
      resourceId: String(this.resourceId || DEFAULT_RESOURCE_ID).trim(),
    };
  }

  async requestVoice({ credential, text, voiceId, codec, sampleRate, speechRate, pitchRate, loudnessRate, voiceInstruction }) {
    installProxy();
    const audioParams = {
      format: codec,
      sample_rate: sampleRate,
    };
    if (speechRate != null) audioParams.speech_rate = speechRate;
    if (pitchRate != null) audioParams.pitch_rate = pitchRate;
    if (loudnessRate != null) audioParams.loudness_rate = loudnessRate;

    const additions = {};
    if (voiceInstruction) additions.context_texts = [voiceInstruction];

    const reqParams = {
      text,
      speaker: voiceId,
      audio_params: audioParams,
    };
    if (this.model) reqParams.model = this.model;
    if (Object.keys(additions).length) reqParams.additions = JSON.stringify(additions);

    const response = await fetchWithLocalBypass(credential.baseUrl, {
      method: "POST",
      headers: {
        "User-Agent": `AgentYou (${process.platform})`,
        accept: "application/json",
        "content-type": "application/json; charset=utf-8",
        "X-Api-Key": credential.apiKey,
        "X-Api-Resource-Id": credential.resourceId,
      },
      body: JSON.stringify({
        user: { uid: this.uid },
        req_params: reqParams,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const bodyText = await response.text();
    if (!response.ok) {
      throw new Error(`Volcengine voice response failed HTTP ${response.status}: ${sanitizeErrorText(bodyText.slice(0, 500))}`);
    }
    const parsed = parseResponseLines(bodyText);
    return {
      buffer: parsed.buffer,
      mediaType: mediaTypeFromFormat(codec),
      events: parsed.events,
      audioParams,
      additions,
    };
  }

  async generate({ text, voiceId, codec, sampleRate, speed, voiceInstruction: inputVoiceInstruction, context } = {}) {
    if (!this.enabled) throw new Error("Voice generation is disabled.");
    const cleanText = String(text || "").trim();
    if (!cleanText) throw new Error("voice text is required");
    const requestedVoiceId = String(voiceId || this.voiceId || DEFAULT_VOICE_ID).trim();
    const requestedCodec = String(codec || this.codec || "mp3").trim();
    const requestedSampleRate = Number.parseInt(String(sampleRate || this.sampleRate), 10) || this.sampleRate;
    const requestedSpeechRate = speed != null ? Number(speed) : this.speechRate;
    const voiceInstruction = normalizeControlText(inputVoiceInstruction || context || this.context);
    await mkdir(this.outputDir, { recursive: true });
    await mkdir(this.errorDir, { recursive: true });
    const startedAt = new Date().toISOString();
    const started = performance.now();
    const credential = this.credential();
    try {
      let usedVoiceId = requestedVoiceId;
      let fallbackReason = "";
      let audio = null;
      try {
        audio = await this.requestVoice({
          credential,
          text: cleanText,
          voiceId: usedVoiceId,
          codec: requestedCodec,
          sampleRate: requestedSampleRate,
          speechRate: Number.isFinite(requestedSpeechRate) ? requestedSpeechRate : null,
          pitchRate: this.pitchRate,
          loudnessRate: this.loudnessRate,
          voiceInstruction,
        });
      } catch (error) {
        const fallbackVoiceId = String(this.alternateVoiceId || "").trim();
        if (!fallbackVoiceId || fallbackVoiceId === usedVoiceId || !isResourceSpeakerMismatch(error)) throw error;
        usedVoiceId = fallbackVoiceId;
        fallbackReason = "resource-speaker-mismatch";
        audio = await this.requestVoice({
          credential,
          text: cleanText,
          voiceId: usedVoiceId,
          codec: requestedCodec,
          sampleRate: requestedSampleRate,
          speechRate: Number.isFinite(requestedSpeechRate) ? requestedSpeechRate : null,
          pitchRate: this.pitchRate,
          loudnessRate: this.loudnessRate,
          voiceInstruction,
        });
      }
      const audioPath = path.join(this.outputDir, `volcengine-voice-${nowStamp()}.${extensionFromFormat(requestedCodec)}`);
      await writeFile(audioPath, audio.buffer);
      return {
        ok: true,
        provider: "volcengine-seed-tts-voice-generation",
        model: this.model,
        text: cleanText,
        audioPath,
        mediaUrl: audioPath,
        mediaType: audio.mediaType,
        durationMs: Math.round(performance.now() - started),
        startedAt,
        metadata: {
          voiceId: usedVoiceId,
          requestedVoiceId,
          fallbackReason,
          codec: requestedCodec,
          sampleRate: requestedSampleRate,
          speechRate: Number.isFinite(requestedSpeechRate) ? requestedSpeechRate : null,
          pitchRate: this.pitchRate,
          loudnessRate: this.loudnessRate,
          voiceInstruction,
          resourceId: credential.resourceId,
          bytes: audio.buffer.length,
          events: audio.events,
          additions: audio.additions,
        },
      };
    } catch (error) {
      const durationMs = Math.round(performance.now() - started);
      const errorPath = path.join(this.errorDir, `volcengine_voice_error_${nowStamp()}-${Date.now() % 1000}.json`);
      const details = {
        ok: false,
        startedAt,
        durationMs,
        model: this.model,
        voiceId: requestedVoiceId,
        alternateVoiceId: this.alternateVoiceId,
        text: cleanText,
        error: {
          name: error?.name,
          message: sanitizeErrorText(error?.message || String(error)),
          code: error?.code,
          stack: sanitizeErrorText(error?.stack || ""),
        },
      };
      await writeFile(errorPath, safeJson(details), "utf8");
      const wrapped = new Error(`voice generation failed: ${sanitizeErrorText(error?.message || error)}`);
      wrapped.cause = error;
      wrapped.details = { ...details, errorPath };
      throw wrapped;
    }
  }
}
