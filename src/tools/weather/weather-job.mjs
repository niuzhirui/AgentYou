import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { JobLogger } from "../../core/runtime/job-logger.mjs";
import { errorDiagnostics, writeDiagnosticJson, writeDiagnosticText } from "../../core/runtime/diagnostics.mjs";
import { userTextMessage } from "../../providers/prompt-messages.mjs";
import { readLastWhereaboutsWeatherLocation } from "../../persona/memory/short/whereabouts.mjs";
import { buildWeatherData, weatherFallbackText, weatherSourceFailureText } from "./weather-data.mjs";

const MODEL_RENDER_ATTEMPTS = 2;
const MODEL_RENDER_RETRY_WAIT_MS = 25_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readText(filePath) {
  try {
    return (await readFile(filePath, "utf8")).trim();
  } catch {
    return "";
  }
}

function removeMarkdownSection(text, heading) {
  const lines = String(text || "").split(/\r?\n/);
  const result = [];
  let skipping = false;
  for (const line of lines) {
    const isHeading = /^##\s+/.test(line);
    if (isHeading && line.trim() === `## ${heading}`) {
      skipping = true;
      continue;
    }
    if (skipping && isHeading) skipping = false;
    if (!skipping) result.push(line);
  }
  return result.join("\n").trim();
}

function weatherPromptText(name, text) {
  if (name !== "STYLE.md") return text;
  return removeMarkdownSection(text, "微信多气泡协议");
}

function weatherBaseSectionHeader(name) {
  const headers = {
    "STYLE.md": "【STYLE：重要语气要求】\n用途：控制天气消息的语气、措辞习惯和亲密度；不要从这里提取天气事实。",
    "IDENTITY.md": "【IDENTITY：人设概览】\n用途：帮助保持优的身份和关系位置；只影响表达方式。",
    "LIFE_TASTE.md": "【LIFE_TASTE：优的生活偏好】\n用途：帮助天气消息贴合优的生活方式；不要覆盖下面的天气数据。",
    "USER.md": "【USER：用户长期信息】\n用途：可参考用户长期习惯、喜好和生活偏好，让天气提醒更贴近用户；不要覆盖下面的天气数据。",
    "USER_TASTE.md": "【USER_TASTE：用户偏好】\n用途：帮助天气消息贴合用户喜好；不要覆盖下面的天气数据。",
  };
  return headers[name] || `【${name}】`;
}

function compareLine(data) {
  if (!data.compare) return "无对比数据";
  return [
    `高温比${data.compareLabel}${formatDelta(data.compare.tempMaxDeltaC)}`,
    `低温比${data.compareLabel}${formatDelta(data.compare.tempMinDeltaC)}`,
  ].join("，");
}

function formatDelta(value) {
  if (value > 0) return `高${value}°C`;
  if (value < 0) return `低${Math.abs(value)}°C`;
  return "持平";
}

function buildWeatherInstructions({ mode, data, basePrompt }) {
  const when = mode === "morning" ? "今天" : "明天";
  const greeting = mode === "morning" ? "自然带一个早安" : "不用说晚安";
  return [
    "你为优生成定时微信天气消息。",
    "你是优。现在只写一条要发到微信的天气消息。",
    "优先级：天气数据是事实依据，必须准确；可用语气资料只用于调整语气和贴近用户，不得覆盖天气数据。",
    basePrompt ? `【底层设定】\n${basePrompt}` : "",
    "",
    "【写法】",
    `- 两段微信短消息，${greeting}，口语、松弛、像顺手发来的。`,
    `- 第一段自然带出${when}${data.condition}、${data.tempMinC}~${data.tempMaxC}°C。`,
    `- 第二段必须带出“${data.windDir}${data.windLevel}”和“${data.aqiText}”；如果有对比，必须写清高温和低温对比。`,
    "- 禁止 markdown、标题、代码块、系统解释。只输出最终正文。",
  ].filter(Boolean).join("\n");
}

function buildWeatherPrompt({ mode, data }) {
  const when = mode === "morning" ? "今天" : "明天";
  return [
    "【天气数据】",
    `- 城市：${data.city}`,
    `- ${when}天气：${data.condition}`,
    `- ${when}气温区间：${data.tempMinC}~${data.tempMaxC}°C`,
    `- 风力：${data.windDir}${data.windLevel}`,
    `- 空气质量：${data.aqiText}`,
    `- 对比：${compareLine(data)}`,
  ].join("\n");
}

export class WeatherJobRunner {
  constructor({ config, provider = null, providerFactory = null, client, transcript, outboundQueue = null, buildWeatherDataFn = buildWeatherData }) {
    this.config = config;
    this.provider = provider;
    this.providerFactory = providerFactory;
    this.client = client;
    this.transcript = transcript;
    this.outboundQueue = outboundQueue;
    this.buildWeatherDataFn = buildWeatherDataFn;
  }

  async getProvider() {
    return this.provider || await this.providerFactory?.();
  }

  async sendWeatherText({ mode, finalText, jobId }) {
    const transcriptEntry = {
      type: "message",
      direction: "outbound",
      to: this.config.targetId,
      provider: `scheduled-weather-${mode}`,
      text: finalText,
      contextPolicy: "include",
      sourceJobId: jobId,
    };
    if (this.outboundQueue) {
      const result = await this.outboundQueue.sendOrQueue({
        target: this.config.targetId,
        source: `weather-${mode}`,
        bubbles: [finalText],
        transcriptEntry,
      });
      if (result.status === "sent" && this.transcript) {
        await this.transcript.append({
          ...transcriptEntry,
          text: result.bubbles.join("\n"),
          clientId: result.sent[0]?.clientId || null,
        });
      }
      return result;
    }
    const clientId = await this.client.sendText({
      target: this.config.targetId,
      text: finalText,
      windowSource: `weather-${mode}`,
    });
    await this.transcript?.append({ ...transcriptEntry, clientId });
    return { status: "sent", sent: [{ type: "text", text: finalText, clientId }], bubbles: [finalText], mediaUrls: [] };
  }

  async basePrompt() {
    const baseDir = path.join(this.config.repoRoot, "prompts", "base");
    const parts = [];
    for (const name of ["IDENTITY.md", "STYLE.md", "LIFE_TASTE.md", "USER.md", "USER_TASTE.md"]) {
      const text = weatherPromptText(name, await readText(path.join(baseDir, name)));
      if (text) parts.push(`${weatherBaseSectionHeader(name)}\n\n${text}`);
    }
    return parts.join("\n\n---\n\n");
  }

  async resolveScheduledCity() {
    try {
      const location = await readLastWhereaboutsWeatherLocation({ config: this.config.whereabouts });
      if (location?.city) return { city: location.city, source: "whereabouts", location };
    } catch {}
    return { city: "北京", source: "fallback" };
  }

  async render({ mode, data, logger }) {
    const provider = await this.getProvider();
    const credential = await provider.credential();
    const inputText = buildWeatherPrompt({
      mode,
      data,
    });
    const basePrompt = await this.basePrompt();
    const promptPath = path.join(this.config.paths.weatherDir, `weather-${mode}-prompt.txt`);
    await writeDiagnosticText(promptPath, inputText);
    await logger.event("model_request", {
      mode,
      promptChars: inputText.length,
      promptPath,
      model: provider.config.model,
    });
    const result = await provider.requestText({
      credential,
      instructions: [
        buildWeatherInstructions({ mode, data, basePrompt }),
        "天气数据是最高优先级事实来源；底层设定只用于语气、人设和个性化表达。",
        "只输出最终要发给用户的中文微信正文，不输出解释。",
      ].join("\n\n"),
      input: [userTextMessage(inputText)],
      timeoutMs: 120_000,
    });
    const text = result.text.trim();
    if (!text) throw new Error("weather model returned empty text");
    const outputPath = path.join(this.config.paths.weatherDir, `weather-${mode}-model-output.txt`);
    await writeDiagnosticText(outputPath, result.text);
    await logger.event("model_ok", {
      mode,
      provider: provider.name || "",
      model: result.model || credential.model || provider.config?.model || "",
      outputChars: text.length,
      outputPath,
      durationMs: result.durationMs,
      usage: result.usage ?? null,
    });
    return { text, result };
  }

  async run({ mode, dryRun = false, reason = "scheduled", jobId = `weather-${mode}` }) {
    const logger = new JobLogger({ logsDir: this.config.paths.weatherLogsDir, jobId });
    const started = performance.now();
    const scheduledCity = await this.resolveScheduledCity();
    await logger.event("job_start", { mode, dryRun, reason, city: scheduledCity.city, citySource: scheduledCity.source });
    let source = "model";
    let data;
    try {
      data = await this.buildWeatherDataFn({
        city: scheduledCity.city,
        mode,
        stateDir: this.config.paths.weatherStateDir,
        proxyUrl: this.config.proxyUrl,
        amapKey: this.config.whereabouts?.amapKey || "",
        amapKeyPath: this.config.whereabouts?.amapKeyPath || "",
        location: scheduledCity.location || null,
      });
    } catch (error) {
      const errorPath = path.join(this.config.paths.weatherDir, `weather-${mode}-data-error.json`);
      await writeDiagnosticJson(errorPath, errorDiagnostics(error));
      await logger.event("weather_data_failed", { mode, errorPath, error: errorDiagnostics(error) });
      const finalText = weatherSourceFailureText(mode);
      const finalPath = path.join(this.config.paths.weatherDir, `weather-${mode}-final.txt`);
      await mkdir(this.config.paths.weatherDir, { recursive: true });
      await writeFile(finalPath, finalText, "utf8");
      await logger.event("final_ready", { mode, source: "data-failure-notice", chars: finalText.length, finalPath, preview: finalText.slice(0, 200) });
      if (!dryRun) {
        const sendResult = await this.sendWeatherText({ mode, finalText, jobId });
        await logger.event("outbox_enqueued", {
          mode,
          clientId: sendResult.sent[0]?.clientId || null,
          outboxId: sendResult.outboxId || null,
          chars: finalText.length,
          sendStatus: sendResult.status,
          queueReason: sendResult.reason || null,
        });
      } else {
        await logger.event("dry_run_done", { mode, chars: finalText.length });
      }
      const durationMs = Math.round(performance.now() - started);
      await logger.event("job_done", { mode, dryRun, source: "data-failure-notice", durationMs });
      return { mode, dryRun, source: "data-failure-notice", chars: finalText.length, durationMs };
    }
    await logger.event("weather_data_ok", { mode, data });

    let finalText = "";
    let renderError = null;
    for (let attempt = 1; attempt <= MODEL_RENDER_ATTEMPTS; attempt += 1) {
      try {
        finalText = (await this.render({ mode, data, logger })).text;
        renderError = null;
        break;
      } catch (error) {
        renderError = error;
        await logger.event("model_retry", {
          mode,
          attempt,
          maxAttempts: MODEL_RENDER_ATTEMPTS,
          error: errorDiagnostics(error),
        });
        if (attempt < MODEL_RENDER_ATTEMPTS) await sleep(MODEL_RENDER_RETRY_WAIT_MS);
      }
    }
    if (renderError) {
      source = "fallback";
      finalText = weatherFallbackText(data, mode);
      const errorPath = path.join(this.config.paths.weatherDir, `weather-${mode}-model-error.json`);
      await writeDiagnosticJson(errorPath, errorDiagnostics(renderError));
      await logger.event("model_failed_using_fallback", { mode, errorPath, error: errorDiagnostics(renderError) });
    }

    await mkdir(this.config.paths.weatherDir, { recursive: true });
    const finalPath = path.join(this.config.paths.weatherDir, `weather-${mode}-final.txt`);
    await writeFile(finalPath, finalText, "utf8");
    await logger.event("final_ready", { mode, source, chars: finalText.length, finalPath, preview: finalText.slice(0, 200) });

    if (!dryRun) {
      const sendResult = await this.sendWeatherText({ mode, finalText, jobId });
      await logger.event("outbox_enqueued", {
        mode,
        clientId: sendResult.sent[0]?.clientId || null,
        outboxId: sendResult.outboxId || null,
        chars: finalText.length,
        sendStatus: sendResult.status,
        queueReason: sendResult.reason || null,
      });
    } else {
      await logger.event("dry_run_done", { mode, chars: finalText.length });
    }

    const durationMs = Math.round(performance.now() - started);
    await logger.event("job_done", { mode, dryRun, source, durationMs });
    return { mode, dryRun, source, chars: finalText.length, durationMs };
  }
}
