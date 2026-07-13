import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fetchWithLocalBypass } from "../../core/net/proxy.mjs";
import { JobLogger } from "../../core/runtime/job-logger.mjs";
import { errorDiagnostics, writeDiagnosticText } from "../../core/runtime/diagnostics.mjs";
import { userTextMessage } from "../../providers/prompt-messages.mjs";

const TIME_ZONE = "Asia/Shanghai";
const DEFAULT_OPENBROWSER_BASE_URL = "http://127.0.0.1:17931";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function localDateKey(date = new Date(), timeZone = TIME_ZONE) {
  const map = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function clampInt(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

async function atomicWriteJson(filePath, payload) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `${path.basename(filePath)}.${Date.now()}.tmp`);
  await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await rename(tmpPath, filePath);
  return JSON.parse(await readFile(filePath, "utf8"));
}

async function removeIfExists(filePath) {
  try {
    await unlink(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function callOpenBrowser({ baseUrl, endpoint, body = {}, timeoutMs = 180_000, fetchFn = fetchWithLocalBypass }) {
  const response = await fetchFn(`${String(baseUrl || DEFAULT_OPENBROWSER_BASE_URL).replace(/\/+$/, "")}${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
    if (typeof payload === "string") payload = JSON.parse(payload);
  } catch {
    payload = null;
  }
  if (!response.ok || payload?.ok === false) {
    const message = payload?.error?.message || text.slice(0, 500) || `OpenBrowser HTTP ${response.status}`;
    throw new Error(`OpenBrowser ${endpoint} failed: ${message}`);
  }
  return payload;
}

export function normalizeEveryoneSearching(value, limit = 10) {
  const result = value?.result || value;
  const sourceItems = Array.isArray(result?.items) ? result.items : Array.isArray(result) ? result : [];
  return sourceItems
    .map((item, index) => ({
      rank: Number.isFinite(Number(item?.rank)) ? Number(item.rank) : index + 1,
      title: String(item?.title || "").trim(),
      heat: String(item?.heat || "").trim(),
      label: String(item?.label || "").trim(),
      url: String(item?.url || "").trim(),
    }))
    .filter((item) => item.title)
    .slice(0, limit);
}

export function normalizeTrendingSearchPageMaterial({ hotword, page, answerLimit = 5, contentLimit = 3000 } = {}) {
  const result = page?.result || page;
  const primaryItems = Array.isArray(result?.primaryItems) ? result.primaryItems : [];
  const items = primaryItems.length ? primaryItems : Array.isArray(result?.items) ? result.items : [];
  const selected = items[0] || {};
  const content = String(result?.contentText || items.map((item) => item?.blockText || item?.excerpt || item?.title || "").join("\n"))
    .replace(/\s+/g, " ")
    .trim();
  if (!content) return null;
  const questionTitle = String(selected?.title || result?.header?.title || result?.query || hotword?.title || "").trim();
  if (!questionTitle) return null;
  return {
    rank: hotword.rank,
    title: hotword.title,
    heat: hotword.heat,
    url: String(selected?.url || result?.url || hotword?.url || "").trim(),
    questionTitle,
    structure: "openbrowser-trending-search-page",
    source: "openbrowser-zhihu-trending-search-page",
    pageDiagnostics: result?.diagnostics || null,
    answers: [{
      rank: 1,
      answerId: String(selected?.answerId || "").trim(),
      author: "知乎热词页",
      votes: 0,
      comments: 0,
      content: content.slice(0, contentLimit),
      url: String(selected?.url || result?.url || hotword?.url || "").trim(),
    }, ...items.slice(0, Math.max(0, answerLimit - 1)).map((item, index) => ({
      rank: index + 2,
      answerId: String(item?.answerId || "").trim(),
      author: "知乎页面条目",
      votes: 0,
      comments: 0,
      content: String(item?.blockText || item?.excerpt || item?.title || "").replace(/\s+/g, " ").trim().slice(0, 1200),
      url: String(item?.url || "").trim(),
    })).filter((answer) => answer.content)],
  };
}

function materialPromptPayload(materials) {
  return materials.map((item) => ({
    rank: item.rank,
    title: item.title,
    heat: item.heat,
    url: item.url,
    questionTitle: item.questionTitle,
    structure: item.structure,
    answers: item.answers.map((answer) => ({
      rank: answer.rank,
      author: answer.author,
      votes: answer.votes,
      comments: answer.comments,
      url: answer.url,
      content: answer.content,
    })),
  }));
}

function buildInstructions() {
  return [
    "你是结构化新闻摘要器，只输出严格 JSON。",
    "你把知乎热词对应的问题/文章材料整理成晨报 JSON。",
    "事实范围只限 questionTitle 和 answers.content。rank、title、heat、url 用于排序和展示。",
    "每条输出 summary 和 deepAnalysis。",
    "summary 写 120-220 字；材料很少时可短写。",
    "deepAnalysis 写 350-600 字；材料不足时可写 220-380 字。",
    "deepAnalysis 覆盖：真正焦点、高赞依据、分歧位置、低价值噪音、后续观察信号。",
    "每条只选一个最高信息密度主轴写透。",
    "输出严格 JSON 对象，格式：{\"items\":[{\"rank\":1,\"summary\":\"...\",\"deepAnalysis\":\"...\"}]}。",
    "依据输入材料写作，保持 rank 对齐。",
    "内容不足时短写，不补充外部事实。",
  ].join("\n");
}

function buildPrompt(materials) {
  return [
    "材料：",
    JSON.stringify(materialPromptPayload(materials), null, 2),
  ].join("\n");
}

function stripFence(text) {
  return String(text || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
}

function extractJsonObject(text) {
  const raw = stripFence(text);
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(raw.slice(start, end + 1));
    throw new Error("model output does not contain JSON object");
  }
}

export function normalizeModelItems(parsed, materials) {
  const sourceItems = Array.isArray(parsed?.items) ? parsed.items : Array.isArray(parsed) ? parsed : [];
  const byRank = new Map(sourceItems.map((item) => [Number(item?.rank), item]));
  return materials.map((material) => {
    const generated = byRank.get(Number(material.rank));
    const summary = String(generated?.summary || "").trim();
    if (!summary) return null;
    return {
      rank: material.rank,
      title: material.title,
      heat: material.heat,
      summary,
      deepAnalysis: String(generated?.deepAnalysis || "").trim(),
      url: material.url,
      questionTitle: material.questionTitle,
    };
  }).filter(Boolean);
}

async function writeSummary(payload, { summaryPath, today = localDateKey() }) {
  if (payload.dateKey !== today) throw new Error(`dateKey must be today: expected ${today}, got ${payload.dateKey}`);
  if (!Array.isArray(payload.items) || !payload.items.some((item) => item?.title && item?.summary)) {
    throw new Error("summary payload must contain at least one item with title and summary");
  }
  const written = await atomicWriteJson(summaryPath, payload);
  if (written.dateKey !== payload.dateKey || !Array.isArray(written.items) || !written.items.length) {
    throw new Error("written summary validation failed");
  }
  return written;
}

async function writeError(errorPath, error, { stage = "unknown" } = {}) {
  return atomicWriteJson(errorPath, {
    generatedAt: new Date().toISOString(),
    dateKey: localDateKey(),
    source: "openbrowser-zhihu",
    stage,
    message: String(error?.message || error || "unknown error"),
  });
}

export class ZhihuSummaryJobRunner {
  constructor({ config, provider = null, providerFactory = null, fetchFn = fetchWithLocalBypass }) {
    this.config = config;
    this.provider = provider;
    this.providerFactory = providerFactory;
    this.fetchFn = fetchFn;
  }

  async getProvider() {
    return this.provider || await this.providerFactory?.();
  }

  async callOpenBrowser(endpoint, body = {}) {
    return callOpenBrowser({
      baseUrl: this.config.zhihuSummary.openBrowserBaseUrl,
      endpoint,
      timeoutMs: this.config.zhihuSummary.openBrowserTimeoutMs,
      fetchFn: this.fetchFn,
      body: {
        groupTitle: this.config.zhihuSummary.openBrowserGroupTitle,
        ...body,
      },
    });
  }

  async collectHotwords(logger, limit) {
    const raw = await this.callOpenBrowser("/zhihu/everyone-searching", {
      limit,
      cache: false,
      waitMs: this.config.zhihuSummary.openBrowserWaitMs,
    });
    const hotwords = normalizeEveryoneSearching(raw, limit);
    await logger.event("zhihu_summary_hotwords_ok", {
      count: hotwords.length,
      source: raw?.result?.source || "",
      cached: Boolean(raw?.cached),
    });
    return hotwords;
  }

  async collectMaterial(hotword, logger) {
    const pageRaw = await this.callOpenBrowser("/zhihu/trending-search-page", {
      url: hotword.url,
      query: hotword.title,
      limit: this.config.zhihuSummary.searchLimit,
      contentLimit: this.config.zhihuSummary.contentLimit,
      cache: false,
      waitMs: this.config.zhihuSummary.openBrowserSearchWaitMs,
    });
    const pageResult = pageRaw?.result || pageRaw;
    const material = normalizeTrendingSearchPageMaterial({
      hotword,
      page: pageRaw,
      answerLimit: this.config.zhihuSummary.answerLimit,
      contentLimit: this.config.zhihuSummary.contentLimit,
    });
    await logger.event("zhihu_summary_material_trending_page", {
      rank: hotword.rank,
      title: hotword.title,
      ok: Boolean(material),
      pageUrl: pageResult?.url || "",
      itemCount: pageResult?.count || 0,
      primaryCount: pageResult?.primaryCount || 0,
      diagnostics: pageResult?.diagnostics || null,
      answerCount: material?.answers?.length || 0,
      questionTitle: material?.questionTitle || "",
    });
    if (material) return material;
    await logger.event("zhihu_summary_material_empty", {
      rank: hotword.rank,
      title: hotword.title,
      pageUrl: pageResult?.url || hotword.url || "",
      itemCount: pageResult?.count || 0,
    });
    return null;
  }

  async collectMaterials(hotwords, logger) {
    const materials = [];
    const diagnostics = [];
    for (const hotword of hotwords) {
      try {
        const material = await this.collectMaterial(hotword, logger);
        diagnostics.push({
          rank: hotword.rank,
          title: hotword.title,
          ok: Boolean(material),
          structure: material?.structure || "",
          answerCount: material?.answers?.length || 0,
        });
        if (material) materials.push(material);
        if (this.config.zhihuSummary.detailDelayMs > 0) await sleep(this.config.zhihuSummary.detailDelayMs);
      } catch (error) {
        diagnostics.push({
          rank: hotword.rank,
          title: hotword.title,
          ok: false,
          error: String(error?.message || error).slice(0, 500),
        });
        await logger.event("zhihu_summary_material_failed", {
          rank: hotword.rank,
          title: hotword.title,
          error: String(error?.message || error).slice(0, 500),
        });
      }
    }
    await logger.event("zhihu_summary_materials_ready", {
      hotwordCount: hotwords.length,
      materialCount: materials.length,
    });
    return { materials, diagnostics };
  }

  async generateItems({ materials, logger }) {
    const provider = await this.getProvider();
    const credential = await provider.credential();
    const inputText = buildPrompt(materials);
    const promptPath = path.join(this.config.paths.newsDir, "zhihu-summary-model-prompt.txt");
    await writeDiagnosticText(promptPath, inputText);
    await logger.event("zhihu_summary_model_request", {
      model: this.config.zhihuSummary.model,
      promptChars: inputText.length,
      itemCount: materials.length,
      promptPath,
    });
    const result = await provider.requestText({
      credential,
      instructions: buildInstructions(),
      input: [userTextMessage(inputText)],
      timeoutMs: this.config.zhihuSummary.modelTimeoutMs,
      model: this.config.zhihuSummary.model,
      promptCacheKey: this.config.zhihuSummary.promptCacheKey,
      reasoningEffort: "low",
    });
    const outputPath = path.join(this.config.paths.newsDir, "zhihu-summary-model-output.txt");
    await writeDiagnosticText(outputPath, result.text);
    const items = normalizeModelItems(extractJsonObject(result.text), materials);
    if (!items.length) throw new Error("model returned no usable items");
    await logger.event("zhihu_summary_model_ok", {
      provider: provider.name || "",
      model: this.config.zhihuSummary.model,
      outputChars: result.text.length,
      outputPath,
      itemCount: items.length,
      deepCount: items.filter((item) => item.deepAnalysis).length,
      durationMs: result.durationMs,
      usage: result.usage ?? null,
    });
    return items;
  }

  async run({ dryRun = false, limit = null, reason = "scheduled", jobId = "zhihu-summary" } = {}) {
    const logger = new JobLogger({ logsDir: this.config.paths.newsLogsDir, jobId });
    const started = performance.now();
    const safeLimit = clampInt(limit ?? this.config.zhihuSummary.limit, this.config.zhihuSummary.limit, 1, 30);
    await logger.event("zhihu_summary_job_start", {
      dryRun,
      reason,
      limit: safeLimit,
      model: this.config.zhihuSummary.model,
    });
    try {
      const hotwords = await this.collectHotwords(logger, safeLimit);
      if (!hotwords.length) throw new Error("empty zhihu hotwords");
      const { materials, diagnostics } = await this.collectMaterials(hotwords, logger);
      if (!materials.length) throw new Error("empty zhihu summary materials");
      const items = await this.generateItems({ materials, logger });
      const payload = {
        dateKey: localDateKey(),
        generatedAt: new Date().toISOString(),
        source: "openbrowser-zhihu",
        items,
      };
      let written = null;
      if (!dryRun) {
        written = await writeSummary(payload, {
          summaryPath: this.config.zhihuSummary.summaryPath,
        });
        await removeIfExists(this.config.zhihuSummary.errorPath);
      }
      const durationMs = Math.round(performance.now() - started);
      await logger.event("zhihu_summary_job_done", {
        dryRun,
        hotwordCount: hotwords.length,
        materialCount: materials.length,
        itemCount: items.length,
        deepCount: items.filter((item) => item.deepAnalysis).length,
        summaryPath: dryRun ? null : this.config.zhihuSummary.summaryPath,
        durationMs,
      });
      return {
        dryRun,
        source: "openbrowser-zhihu",
        hotwordCount: hotwords.length,
        materialCount: materials.length,
        itemCount: items.length,
        deepCount: items.filter((item) => item.deepAnalysis).length,
        summaryPath: dryRun ? null : this.config.zhihuSummary.summaryPath,
        written: Boolean(written),
        diagnostics,
        durationMs,
      };
    } catch (error) {
      if (!dryRun) {
        await writeError(this.config.zhihuSummary.errorPath, error, { stage: "zhihu_summary_job" });
      }
      await logger.event("zhihu_summary_job_failed", {
        dryRun,
        error: errorDiagnostics(error),
      });
      throw error;
    }
  }
}

