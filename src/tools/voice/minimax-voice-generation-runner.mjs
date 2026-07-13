import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { fetchWithLocalBypass, installProxy } from "../../core/net/proxy.mjs";
import { readJsonIfExists } from "../../core/storage/text-file.mjs";

function nowStamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function normalizeBaseUrl(value) {
  return String(value || "https://api.minimaxi.com/v1").replace(/\/+$/, "");
}

function t2aEndpoint(value) {
  const baseUrl = normalizeBaseUrl(value);
  return /\/t2a_v2$/i.test(baseUrl) ? baseUrl : `${baseUrl}/t2a_v2`;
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
    .replace(/(Authorization:\s*Bearer\s+)[^"',} ]+/ig, "$1[redacted]")
    .replace(/(Bearer\s+)[^"',} ]+/ig, "$1[redacted]");
}

function mediaTypeFromFormat(format) {
  const normalized = String(format || "").trim().toLowerCase();
  if (normalized === "wav") return "audio/wav";
  if (normalized === "flac") return "audio/flac";
  if (normalized === "pcm") return "audio/pcm";
  return "audio/mpeg";
}

function extensionFromFormat(format) {
  const normalized = String(format || "").trim().toLowerCase();
  if (["wav", "flac", "pcm"].includes(normalized)) return normalized;
  return "mp3";
}

function languageBoostFrom(value) {
  const normalized = String(value || "").trim();
  const lower = normalized.toLowerCase();
  if (!normalized || lower === "auto") return "auto";
  if (["zh", "zh-cn", "cn", "chinese", "mandarin", "中文", "普通话"].includes(lower)) return "Chinese";
  if (["yue", "cantonese", "zh-yue", "粤语"].includes(lower)) return "Chinese,Yue";
  if (["en", "en-us", "en-gb", "english"].includes(lower)) return "English";
  return normalized;
}

function parseAudioHex(value) {
  const audioHex = String(value || "").trim();
  if (!audioHex) throw new Error("MiniMax voice response missing data.audio");
  if (audioHex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(audioHex)) {
    throw new Error("MiniMax voice response data.audio is not valid hex");
  }
  return Buffer.from(audioHex, "hex");
}

export class MiniMaxVoiceGenerationRunner {
  constructor({
    enabled = true,
    apiKey = "",
    authPath = "",
    baseUrl = "https://api.minimaxi.com/v1",
    model = "speech-2.8-hd",
    outputDir,
    errorDir,
    voiceId = "Chinese (Mandarin)_Sweet_Lady",
    language = "Chinese",
    codec = "mp3",
    sampleRate = 32000,
    bitRate = 128000,
    speed = 1,
    volume = 1,
    pitch = 0,
    channel = 1,
    timeoutMs = 120_000,
  } = {}) {
    this.enabled = enabled;
    this.apiKey = apiKey;
    this.authPath = authPath;
    this.baseUrl = baseUrl;
    this.model = model;
    this.outputDir = outputDir;
    this.errorDir = errorDir;
    this.voiceId = voiceId;
    this.language = language;
    this.codec = codec;
    this.sampleRate = sampleRate;
    this.bitRate = bitRate;
    this.speed = speed;
    this.volume = volume;
    this.pitch = pitch;
    this.channel = channel;
    this.timeoutMs = timeoutMs;
  }

  async credential() {
    const stored = this.authPath ? await readJsonIfExists(this.authPath, null) : null;
    const apiKey = String(this.apiKey || stored?.apiKey || "").trim();
    if (!apiKey) {
      throw new Error("MiniMax API key missing. Run npm run auth:minimax:set or set AGENTYOU_MINIMAX_API_KEY.");
    }
    return {
      apiKey,
      baseUrl: this.baseUrl || stored?.baseUrl || "https://api.minimaxi.com/v1",
    };
  }

  async requestVoice({ credential, text, voiceId, language, codec, sampleRate, bitRate, speed, volume, pitch, channel }) {
    installProxy();
    const response = await fetchWithLocalBypass(t2aEndpoint(credential.baseUrl), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential.apiKey}`,
        "User-Agent": `AgentYou (${process.platform})`,
        accept: "application/json",
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        model: this.model,
        text,
        stream: false,
        language_boost: languageBoostFrom(language),
        output_format: "hex",
        voice_setting: {
          voice_id: voiceId,
          speed,
          vol: volume,
          pitch,
        },
        audio_setting: {
          sample_rate: sampleRate,
          bitrate: bitRate,
          format: codec,
          channel,
        },
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const bodyText = await response.text();
    if (!response.ok) {
      throw new Error(`MiniMax voice response failed HTTP ${response.status}: ${sanitizeErrorText(bodyText.slice(0, 500))}`);
    }
    let body = null;
    try {
      body = JSON.parse(bodyText);
    } catch {
      throw new Error(`MiniMax voice response is not JSON: ${sanitizeErrorText(bodyText.slice(0, 500))}`);
    }
    const statusCode = Number(body?.base_resp?.status_code ?? 0);
    if (statusCode !== 0) {
      throw new Error(`MiniMax voice response failed status ${statusCode}: ${sanitizeErrorText(body?.base_resp?.status_msg || bodyText.slice(0, 500))}`);
    }
    const buffer = parseAudioHex(body?.data?.audio);
    return {
      buffer,
      mediaType: mediaTypeFromFormat(codec),
      traceId: body?.trace_id || "",
      extraInfo: body?.extra_info || null,
    };
  }

  async generate({ text, voiceId, language, codec, sampleRate, bitRate, speed } = {}) {
    if (!this.enabled) throw new Error("Voice generation is disabled.");
    const cleanText = String(text || "").trim();
    if (!cleanText) throw new Error("voice text is required");
    const requestedVoiceId = String(voiceId || this.voiceId || "Chinese (Mandarin)_Sweet_Lady").trim();
    const requestedLanguage = String(language || this.language || "Chinese").trim();
    const requestedCodec = String(codec || this.codec || "mp3").trim();
    const requestedSampleRate = Number.parseInt(String(sampleRate || this.sampleRate), 10) || this.sampleRate;
    const requestedBitRate = Number.parseInt(String(bitRate || this.bitRate), 10) || this.bitRate;
    const requestedSpeed = Number(speed || this.speed) || this.speed;
    await mkdir(this.outputDir, { recursive: true });
    await mkdir(this.errorDir, { recursive: true });
    const startedAt = new Date().toISOString();
    const started = performance.now();
    const credential = await this.credential();
    try {
      const audio = await this.requestVoice({
        credential,
        text: cleanText,
        voiceId: requestedVoiceId,
        language: requestedLanguage,
        codec: requestedCodec,
        sampleRate: requestedSampleRate,
        bitRate: requestedBitRate,
        speed: requestedSpeed,
        volume: this.volume,
        pitch: this.pitch,
        channel: this.channel,
      });
      const audioPath = path.join(this.outputDir, `minimax-voice-${nowStamp()}.${extensionFromFormat(requestedCodec)}`);
      await writeFile(audioPath, audio.buffer);
      return {
        ok: true,
        provider: "minimax-voice-generation",
        model: this.model,
        text: cleanText,
        audioPath,
        mediaUrl: audioPath,
        mediaType: audio.mediaType,
        durationMs: Math.round(performance.now() - started),
        startedAt,
        metadata: {
          voiceId: requestedVoiceId,
          language: requestedLanguage,
          codec: requestedCodec,
          sampleRate: requestedSampleRate,
          bitRate: requestedBitRate,
          speed: requestedSpeed,
          volume: this.volume,
          pitch: this.pitch,
          channel: this.channel,
          bytes: audio.buffer.length,
          traceId: audio.traceId,
          extraInfo: audio.extraInfo,
        },
      };
    } catch (error) {
      const durationMs = Math.round(performance.now() - started);
      const errorPath = path.join(this.errorDir, `minimax_voice_error_${nowStamp()}-${Date.now() % 1000}.json`);
      const details = {
        ok: false,
        startedAt,
        durationMs,
        model: this.model,
        voiceId: requestedVoiceId,
        language: requestedLanguage,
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
