import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fetchWithLocalBypass } from "../../core/net/proxy.mjs";
import { JobLogger } from "../../core/runtime/job-logger.mjs";
import { errorDiagnostics, writeDiagnosticJson, writeDiagnosticText } from "../../core/runtime/diagnostics.mjs";
import { userTextMessage } from "../../providers/prompt-messages.mjs";

const GOOGLE_NEWS_RSS = "https://news.google.com/rss/search";
const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 AgentYou-news/1.0";
const ARTICLE_TIMEOUT_MS = 25_000;
const SEARCH_RESULT_LIMIT = 8;
const EXTRACT_URL_LIMIT = 3;
const ARTICLE_TEXT_MAX_CHARS = 700;
const MATERIAL_MAX_CHARS = 1500;
const MATERIAL_FETCH_CONCURRENCY = 10;
const MODEL_SUMMARY_ATTEMPTS = 2;
const MODEL_SUMMARY_RETRY_WAIT_MS = 8_000;
const TIME_ZONE = "Asia/Shanghai";
const NEWS_DEEP_DIVE_HINT = "想看细节，回“热点 3 5”。";
const FOREIGN_EXCLUDE_DOMAINS = [
  "newsweek.com",
  "nypost.com",
  "foxsports.com",
  "tmz.com",
  "yahoo.com",
  "sg.news.yahoo.com",
  "wenxuecity.com",
  "epochtimes.com",
];
const PREFERRED_SOURCE_DOMAINS = [
  "thepaper.cn",
  "chinanews.com.cn",
  "ce.cn",
  "news.cn",
  "xinhuanet.com",
  "people.com.cn",
  "finance.sina.cn",
  "sina.cn",
  "ifeng.com",
  "bjnews.com.cn",
  "cctv.com",
];

let tavilyKeysCache = null;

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

function decodeEntity(entity) {
  const named = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: "\"",
    apos: "'",
    nbsp: " ",
  };
  if (named[entity]) return named[entity];
  if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
  if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
  return `&${entity};`;
}

export function decodeHtml(text = "") {
  return String(text).replace(/&([a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);/g, (_, entity) => {
    try {
      return decodeEntity(entity);
    } catch {
      return "";
    }
  });
}

function stripCdata(text = "") {
  return String(text).replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "");
}

function tagValue(block, tagName) {
  const match = String(block).match(new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "i"));
  return match ? decodeHtml(stripCdata(match[1])).trim() : "";
}

function sourceValue(block) {
  const match = String(block).match(/<source\b([^>]*)>([\s\S]*?)<\/source>/i);
  if (!match) return { sourceName: "", sourceUrl: "" };
  const urlMatch = match[1].match(/\burl="([^"]+)"/i);
  return {
    sourceName: decodeHtml(stripCdata(match[2])).trim(),
    sourceUrl: urlMatch ? decodeHtml(urlMatch[1]).trim() : "",
  };
}

export function parseGoogleNewsRss(xml = "") {
  return Array.from(String(xml).matchAll(/<item\b[\s\S]*?<\/item>/gi)).map((match) => {
    const block = match[0];
    const source = sourceValue(block);
    const rawTitle = tagValue(block, "title");
    const suffix = source.sourceName ? ` - ${source.sourceName}` : "";
    const title = suffix && rawTitle.endsWith(suffix)
      ? rawTitle.slice(0, -suffix.length).trim()
      : rawTitle;
    return {
      title,
      rawTitle,
      link: tagValue(block, "link"),
      pubDate: tagValue(block, "pubDate"),
      description: tagValue(block, "description").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim(),
      ...source,
    };
  });
}

function extractJsonArray(text) {
  const input = String(text || "");
  const first = input.indexOf("[");
  if (first < 0) throw new Error("hotword output did not contain a JSON array");
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let index = first; index < input.length; index += 1) {
    const char = input[index];
    if (escape) {
      escape = false;
      continue;
    }
    if (char === "\\") {
      escape = true;
      continue;
    }
    if (char === "\"") {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (char === "[") depth += 1;
    if (char === "]") {
      depth -= 1;
      if (depth === 0) return input.slice(first, index + 1);
    }
  }
  throw new Error("hotword JSON array was not closed");
}

function parseHotwordPayload(value) {
  if (typeof value !== "string") return value;
  const raw = String(value || "").trim();
  try {
    return JSON.parse(raw);
  } catch {
    return JSON.parse(extractJsonArray(raw));
  }
}

export function parseHotwords(value, limit = 10) {
  const parsed = parseHotwordPayload(value);
  const result = parsed?.result || parsed;
  const sourceItems = Array.isArray(result)
    ? result
    : Array.isArray(result?.items)
      ? result.items
      : [];
  if (!Array.isArray(sourceItems)) throw new Error("hotword JSON payload did not contain an item array");
  return sourceItems
    .map((item, index) => ({
      rank: Number.isFinite(Number(item.rank)) ? Number(item.rank) : index + 1,
      title: String(item.title || "").trim(),
      url: String(item.url || "").trim(),
      heat: String(item.heat || "").trim(),
      label: String(item.label || "").trim(),
    }))
    .filter((item) => item.title)
    .slice(0, limit);
}

async function callOpenBrowser({ baseUrl, endpoint, body = {}, timeoutMs = 180_000, fetchFn = fetchWithLocalBypass }) {
  const response = await fetchFn(`${String(baseUrl || "http://127.0.0.1:17931").replace(/\/+$/, "")}${endpoint}`, {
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

async function fetchHotwords(limit, logger, config = {}) {
  const safeLimit = clampInt(limit, 10, 1, 30);
  const raw = await callOpenBrowser({
    baseUrl: config?.news?.openBrowserBaseUrl,
    endpoint: "/zhihu/everyone-searching",
    timeoutMs: config?.news?.openBrowserTimeoutMs,
    body: {
      limit: safeLimit,
      waitMs: config?.news?.openBrowserWaitMs,
      groupTitle: "OB-Zhihu-AgentYou-news",
    },
  });
  const result = raw?.result || raw;
  const hotwords = parseHotwords(raw, safeLimit);
  await logger.event("hotwords_ok", {
    source: "openbrowser",
    browserSource: result?.source || "",
    cached: Boolean(raw?.cached),
    count: hotwords.length,
    elapsedMs: result?.elapsedMs ?? null,
  });
  return hotwords;
}

function googleRssUrl(query) {
  const params = new URLSearchParams({
    q: query,
    hl: "zh-CN",
    gl: "CN",
    ceid: "CN:zh-Hans",
  });
  return `${GOOGLE_NEWS_RSS}?${params.toString()}`;
}

function charsetFromContentType(contentType = "") {
  return String(contentType).match(/charset=([^;\s]+)/i)?.[1]?.trim().toLowerCase() || "";
}

function replacementCharCount(text) {
  return (String(text).match(/\uFFFD/g) || []).length;
}

function cjkCharCount(text) {
  return (String(text).match(/[\u4e00-\u9fff]/g) || []).length;
}

function decodeHttpBody(bytes, contentType = "") {
  const charset = charsetFromContentType(contentType);
  const candidates = [];
  if (charset) candidates.push(charset);
  candidates.push("utf-8", "gb18030");
  let best = "";
  let bestScore = -Infinity;
  for (const encoding of [...new Set(candidates)]) {
    try {
      const text = new TextDecoder(encoding).decode(bytes);
      const score = cjkCharCount(text) * 3 - replacementCharCount(text) * 50;
      if (score > bestScore) {
        best = text;
        bestScore = score;
      }
    } catch {
      // Unsupported charset. Try the next candidate.
    }
  }
  return best || new TextDecoder().decode(bytes);
}

async function fetchText(url, timeoutMs = ARTICLE_TIMEOUT_MS) {
  const response = await fetch(url, {
    headers: {
      "User-Agent": USER_AGENT,
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.5",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const contentType = response.headers.get("content-type") || "";
  const bytes = Buffer.from(await response.arrayBuffer());
  const text = decodeHttpBody(bytes, contentType);
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 160)}`);
  return { text, url: response.url, contentType };
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function normalizeUrl(url) {
  const raw = String(url || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    parsed.hash = "";
    parsed.search = "";
    return parsed.toString();
  } catch {
    return raw;
  }
}

function domainMatches(host, domain) {
  const safeHost = String(host || "").toLowerCase().trim();
  const safeDomain = String(domain || "").toLowerCase().trim();
  return Boolean(safeHost && safeDomain && (safeHost === safeDomain || safeHost.endsWith(`.${safeDomain}`)));
}

function googleFreshnessBucket(pubDate) {
  const timestamp = Date.parse(pubDate);
  if (!Number.isFinite(timestamp)) return 99;
  const ageHours = (Date.now() - timestamp) / 3_600_000;
  if (ageHours <= 36) return 0;
  if (ageHours <= 72) return 1;
  return 2;
}

export function selectGoogleNewsCandidates(items = []) {
  const scored = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const sourceUrl = normalizeUrl(item?.sourceUrl || "");
    const host = hostOf(sourceUrl);
    if (!host) continue;
    if (FOREIGN_EXCLUDE_DOMAINS.some((domain) => domainMatches(host, domain))) continue;
    let score = 0;
    if (PREFERRED_SOURCE_DOMAINS.some((domain) => domainMatches(host, domain))) score += 100;
    const rawTitle = String(item.rawTitle || item.title || "");
    if (/讣告|去世|逝世/.test(rawTitle)) score += 20;
    const freshness = googleFreshnessBucket(item.pubDate);
    const freshnessPriority = freshness === 0 ? 2 : freshness === 1 ? 1 : 0;
    scored.push({ freshnessPriority, score, index, item });
  }
  scored.sort((left, right) =>
    right.freshnessPriority - left.freshnessPriority
    || right.score - left.score
    || left.index - right.index);

  const picked = [];
  const seenHosts = new Set();
  for (const entry of scored) {
    const host = hostOf(entry.item.sourceUrl || "");
    if (!host || seenHosts.has(host)) continue;
    picked.push(entry.item);
    seenHosts.add(host);
    if (picked.length >= EXTRACT_URL_LIMIT) break;
  }
  return picked;
}

async function readJsonLoose(filePath) {
  const text = await readFile(filePath, "utf8");
  return JSON.parse(text.replace(/^\uFEFF/, ""));
}

export function projectTavilyKeysFromConfig(data) {
  const seen = new Set();
  const keys = [];
  const appendKey = (name, value) => {
    const raw = String(value || "").trim();
    if (!raw || seen.has(raw)) return;
    seen.add(raw);
    keys.push({ name, key: raw });
  };

  if (Array.isArray(data?.keys)) {
    for (let index = 0; index < data.keys.length; index += 1) {
      const item = data.keys[index];
      if (typeof item === "string") {
        appendKey(`key${index + 1}`, item);
      } else if (item && typeof item === "object") {
        appendKey(item.name || `key${index + 1}`, item.key || item.apiKey || item.api_key || item.token);
      }
    }
  }
  for (const name of ["TAVILY_API_KEY", "TAVILY2_API_KEY", "TAVILY3_API_KEY"]) {
    appendKey(name, data?.[name]);
  }
  return keys;
}

async function findTavilyApiKeys(config = {}) {
  if (Array.isArray(tavilyKeysCache) && tavilyKeysCache.length) return tavilyKeysCache;
  if (tavilyKeysCache === false) throw new Error("tavily api key not found");

  let keys = [];
  const filePath = config?.news?.tavilyKeysPath;
  if (filePath) {
    const data = await readJsonLoose(filePath);
    keys = projectTavilyKeysFromConfig(data);
  }

  if (!keys.length) {
    tavilyKeysCache = false;
    throw new Error("tavily api key not found");
  }
  tavilyKeysCache = keys;
  return keys;
}

function isTavilyUsageLimitError(error) {
  const text = String(error?.message || error || "").toLowerCase();
  return text.includes("432") || text.includes("usage limit") || text.includes("exceeds your plan");
}

async function tavilySearchResults(query, { includeDomains = [], maxResults = 5, config = {}, logger = null } = {}) {
  const keys = await findTavilyApiKeys(config);
  let lastError = null;
  for (let index = 0; index < keys.length; index += 1) {
    const current = keys[index];
    const body = {
      api_key: current.key,
      query,
      search_depth: "advanced",
      topic: "news",
      time_range: "day",
      include_answer: false,
      max_results: maxResults,
    };
    if (includeDomains.length) body.include_domains = includeDomains;
    try {
      const response = await fetch(TAVILY_SEARCH_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(ARTICLE_TIMEOUT_MS),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`Tavily HTTP ${response.status}: ${text.slice(0, 300)}`);
      const payload = JSON.parse(text || "{}");
      if (index > 0) {
        await logger?.event("tavily_key_fallback_ok", {
          keyName: current.name,
          keyIndex: index + 1,
          query: query.slice(0, 120),
        });
      }
      return Array.isArray(payload.results) ? payload.results : [];
    } catch (error) {
      lastError = error;
      if (isTavilyUsageLimitError(error) && index < keys.length - 1) {
        await logger?.event("tavily_key_fallback_next", {
          keyName: current.name,
          keyIndex: index + 1,
          query: query.slice(0, 120),
          error: String(error?.message || error).slice(0, 240),
        });
        continue;
      }
      throw new Error(`tavily exact-title search failed: ${error?.message || error}`);
    }
  }
  throw new Error(`tavily exact-title search failed: ${lastError?.message || lastError}`);
}

function decodeUrlLike(value) {
  let output = decodeHtml(value);
  for (let i = 0; i < 2; i += 1) {
    try {
      output = decodeURIComponent(output);
    } catch {
      break;
    }
  }
  return output;
}

function extractUrls(text) {
  const urls = new Set();
  for (const match of String(text || "").matchAll(/https?:\\?\/\\?\/[^"'<>\\\s]+/g)) {
    const url = decodeUrlLike(match[0].replace(/\\\//g, "/"));
    if (/^https?:\/\//.test(url)) urls.add(url.replace(/[),.;]+$/, ""));
  }
  return [...urls];
}

function pickArticleUrl({ googleHtml, sourceUrl }) {
  const sourceHost = hostOf(sourceUrl);
  const urls = extractUrls(googleHtml);
  const filtered = urls.filter((url) => {
    const host = hostOf(url);
    return host
      && !host.endsWith("google.com")
      && !host.endsWith("gstatic.com")
      && !host.endsWith("googleusercontent.com")
      && !host.includes("google-analytics")
      && !host.includes("schema.org");
  });
  if (sourceHost) {
    const matched = filtered.find((url) => hostOf(url).endsWith(sourceHost));
    if (matched) return matched;
  }
  return filtered[0] || "";
}

function googleNewsBase64Id(url) {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parsed.hostname !== "news.google.com") return "";
    if (!["articles", "read"].includes(parts.at(-2))) return "";
    return parts.at(-1) || "";
  } catch {
    return "";
  }
}

function extractGoogleNewsDecodeParams(html) {
  const signature = String(html || "").match(/data-n-a-sg="([^"]+)"/)?.[1] || "";
  const timestamp = String(html || "").match(/data-n-a-ts="([^"]+)"/)?.[1] || "";
  return { signature, timestamp };
}

async function fetchGoogleNewsDecodeParams(base64Id) {
  for (const prefix of ["articles", "rss/articles"]) {
    const { text } = await fetchText(`https://news.google.com/${prefix}/${base64Id}`, ARTICLE_TIMEOUT_MS);
    const params = extractGoogleNewsDecodeParams(text);
    if (params.signature && params.timestamp) return params;
  }
  return { signature: "", timestamp: "" };
}

function extractDecodedGoogleNewsUrl(text) {
  const payload = String(text || "").split("\n\n")[1] || "";
  if (!payload) return "";
  const parsed = JSON.parse(payload);
  const nested = parsed?.[0]?.[2];
  if (!nested) return "";
  const result = JSON.parse(nested);
  const url = result?.[1];
  return typeof url === "string" && /^https?:\/\//.test(url) ? url : "";
}

async function decodeGoogleNewsArticleUrl(googleUrl) {
  const base64Id = googleNewsBase64Id(googleUrl);
  if (!base64Id) return "";
  const { signature, timestamp } = await fetchGoogleNewsDecodeParams(base64Id);
  if (!signature || !timestamp) return "";
  const payload = [
    "Fbv4je",
    `["garturlreq",[["X","X",["X","X"],null,null,1,1,"US:en",null,1,null,null,null,null,null,0,1],"X","X",1,[1,1,1],1,1,null,0,0,null,0],"${base64Id}",${timestamp},"${signature}"]`,
  ];
  const body = new URLSearchParams({ "f.req": JSON.stringify([[payload]]) });
  const response = await fetch("https://news.google.com/_/DotsSplashUi/data/batchexecute", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      "User-Agent": USER_AGENT,
    },
    body,
    signal: AbortSignal.timeout(ARTICLE_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Google News decode failed HTTP ${response.status}: ${text.slice(0, 160)}`);
  return extractDecodedGoogleNewsUrl(text);
}

async function resolveArticleUrlViaGoogle(candidate, logger, hotword) {
  if (!candidate.link) return "";
  try {
    let url = await decodeGoogleNewsArticleUrl(candidate.link);
    if (!url) {
      const { text } = await fetchText(candidate.link, ARTICLE_TIMEOUT_MS);
      url = pickArticleUrl({ googleHtml: text, sourceUrl: candidate.sourceUrl });
    }
    await logger.event("article_url_resolved", {
      hotword,
      sourceName: candidate.sourceName,
      sourceUrl: candidate.sourceUrl,
      resolved: Boolean(url),
      articleUrl: url.slice(0, 300),
    });
    return url;
  } catch (error) {
    await logger.event("article_url_resolve_failed", {
      hotword,
      sourceName: candidate.sourceName,
      error: String(error?.message || error).slice(0, 500),
    });
    return "";
  }
}

async function resolveArticleUrlViaTavily(candidate, logger, hotword, config) {
  const title = String(candidate.title || "").trim();
  const sourceHost = hostOf(candidate.sourceUrl || "");
  if (!title) return "";
  const results = await tavilySearchResults(`"${title}"`, {
    includeDomains: sourceHost ? [sourceHost] : [],
    maxResults: 5,
    config,
    logger,
  });
  for (const item of results) {
    const url = normalizeUrl(item?.url || "");
    if (!url) continue;
    if (sourceHost && !domainMatches(hostOf(url), sourceHost)) continue;
    await logger.event("article_url_resolved", {
      hotword,
      mode: "tavily-exact-title",
      sourceName: candidate.sourceName,
      sourceUrl: candidate.sourceUrl,
      articleUrl: url.slice(0, 300),
    });
    return url;
  }
  return "";
}

async function resolveArticleUrl(candidate, logger, hotword, config) {
  try {
    const url = await resolveArticleUrlViaTavily(candidate, logger, hotword, config);
    if (url) return url;
    await logger.event("candidate_resolve_empty", {
      hotword,
      mode: "tavily-exact-title",
      sourceName: candidate.sourceName,
      candidateTitle: candidate.title,
    });
    return "";
  } catch (error) {
    if (String(error?.message || error).includes("tavily api key not found")) {
      await logger.event("tavily_unavailable_using_google_decode", {
        hotword,
        sourceName: candidate.sourceName,
      });
      return resolveArticleUrlViaGoogle(candidate, logger, hotword);
    }
    await logger.event("article_url_resolve_failed", {
      hotword,
      mode: "tavily-exact-title",
      sourceName: candidate.sourceName,
      error: String(error?.message || error).slice(0, 500),
    });
    return "";
  }
}

function cleanArticleText(html) {
  const withoutNoise = String(html || "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, " ")
    .replace(/<(p|div|section|article|br|h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeHtml(withoutNoise)
    .replace(/\r/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length >= 24)
    .filter((line) => !/(打开APP|客户端下载|责任编辑|版权声明|登录|注册|分享至|扫描二维码|广告|专题)/.test(line))
    .slice(0, 20)
    .join("\n")
    .slice(0, ARTICLE_TEXT_MAX_CHARS);
}

async function fetchCandidateMaterial(candidate, logger, hotword, config) {
  const articleUrl = await resolveArticleUrl(candidate, logger, hotword, config);
  if (!articleUrl) return "";
  try {
    const { text } = await fetchText(articleUrl, ARTICLE_TIMEOUT_MS);
    const articleText = cleanArticleText(text);
    await logger.event("article_text_ok", {
      hotword,
      sourceName: candidate.sourceName,
      articleUrl: articleUrl.slice(0, 300),
      chars: articleText.length,
    });
    return articleText ? `来源：${candidate.sourceName || hostOf(articleUrl)}\n标题：${candidate.title}\n正文摘录：${articleText}` : "";
  } catch (error) {
    await logger.event("article_text_failed", {
      hotword,
      sourceName: candidate.sourceName,
      articleUrl: articleUrl.slice(0, 300),
      error: String(error?.message || error).slice(0, 500),
    });
    return "";
  }
}

function rssFallbackMaterial(candidates) {
  return candidates
    .map((candidate) => [
      candidate.sourceName ? `来源：${candidate.sourceName}` : "",
      candidate.title ? `标题：${candidate.title}` : "",
      candidate.description ? `摘要：${candidate.description}` : "",
      candidate.pubDate ? `时间：${candidate.pubDate}` : "",
    ].filter(Boolean).join("\n"))
    .filter(Boolean)
    .slice(0, 4)
    .join("\n\n");
}

async function fetchHotwordMaterial(item, logger, options = {}) {
  try {
    const { text } = await fetchText(googleRssUrl(item.title), ARTICLE_TIMEOUT_MS);
    const candidates = selectGoogleNewsCandidates(parseGoogleNewsRss(text).slice(0, SEARCH_RESULT_LIMIT));
    await logger.event("rss_ok", {
      rank: item.rank,
      title: item.title,
      candidateCount: candidates.length,
      candidates: candidates.map((candidate) => ({
        title: candidate.title,
        sourceName: candidate.sourceName,
        sourceUrl: candidate.sourceUrl,
        pubDate: candidate.pubDate,
      })).slice(0, 4),
    });
    const materials = [];
    if (options.fetchArticles) {
      for (const candidate of candidates.slice(0, EXTRACT_URL_LIMIT)) {
        const material = await fetchCandidateMaterial(candidate, logger, item.title, options.config);
        if (material) materials.push(material);
        if (materials.join("\n\n").length > MATERIAL_MAX_CHARS * 0.85) break;
        await sleep(700);
      }
    }
    if (materials.length === 0) materials.push(rssFallbackMaterial(candidates));
    return {
      ...item,
      rssCandidates: candidates.length,
      material: materials.filter(Boolean).join("\n\n").slice(0, MATERIAL_MAX_CHARS),
    };
  } catch (error) {
    await logger.event("rss_failed", {
      rank: item.rank,
      title: item.title,
      error: String(error?.message || error).slice(0, 500),
    });
    return { ...item, rssCandidates: 0, material: "" };
  }
}

async function collectMaterials(hotwords, logger, options = {}) {
  const results = new Array(hotwords.length);
  let nextIndex = 0;
  const workerCount = Math.min(MATERIAL_FETCH_CONCURRENCY, hotwords.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < hotwords.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await fetchHotwordMaterial(hotwords[index], logger, options);
    }
  });
  await Promise.all(workers);
  await logger.event("materials_ready", {
    count: results.length,
    withMaterial: results.filter((item) => item.material).length,
    concurrency: workerCount,
  });
  return results;
}

function buildNewsInstructions() {
  return [
    "你是新闻材料整理器，只把输入材料整理为严格 JSON。",
    "你只负责把知乎热榜词整理成微信晨间新闻。",
    "信息优先级：每条热词对应的 material 是唯一事实来源；rank、title、heat 只用于排序和展示；不要根据常识或外部背景补写。",
    "根据每条热词对应的原料，总结整理核心内容。每条 120-200 字左右。",
    "只写原料里能确认的信息，不要补写原料没有的事实，不要分析上榜原因，不要强行写后续关注。",
    "如果某条原料不足，就用更短文字概括能确认的内容；不要为了凑字数编造。",
    "输出必须是 JSON 数组，每项格式：{\"rank\":1,\"title\":\"热词\",\"summary\":\"核心内容总结\"}。",
    "保持原 rank 和 title，不要增删条目。",
    "不要寒暄，不要输出 JSON 以外的内容。",
    "材料不足时宁可短，不要补事实。",
  ].join("\n");
}

function buildNewsPrompt(materials) {
  const payload = materials.map((item) => ({
    rank: item.rank,
    title: item.title,
    heat: item.heat,
    label: item.label,
    material: String(item.material || "").slice(0, MATERIAL_MAX_CHARS),
  }));
  return [
    "热词材料：",
    JSON.stringify(payload, null, 2),
  ].join("\n");
}

function parseJsonArrayLoose(text) {
  const raw = String(text || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    try {
      const parsed = JSON.parse(extractJsonArray(raw));
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
}

function normalizeSummaries(parsed, materials) {
  const byRank = new Map();
  for (const item of Array.isArray(parsed) ? parsed : []) {
    const rank = Number(item.rank);
    if (!Number.isFinite(rank)) continue;
    byRank.set(rank, {
      title: String(item.title || "").trim(),
      summary: String(item.summary || "").trim(),
    });
  }
  return materials.map((item) => {
    const hit = byRank.get(Number(item.rank));
    return {
      rank: item.rank,
      title: item.title,
      heat: item.heat,
      summary: hit?.summary || "",
    };
  });
}

function codexSummaryDateKey(data) {
  const explicit = String(data?.dateKey || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(explicit)) return explicit;
  const generatedAt = Date.parse(data?.generatedAt || "");
  return Number.isFinite(generatedAt) ? localDateKey(new Date(generatedAt)) : "";
}

export function normalizeCodexChromeSummary(data, { today = localDateKey() } = {}) {
  const dateKey = codexSummaryDateKey(data);
  if (dateKey !== today) return null;
  const sourceItems = Array.isArray(data?.items) ? data.items : [];
  const summaries = sourceItems
    .map((item, index) => ({
      rank: Number.isFinite(Number(item?.rank)) ? Number(item.rank) : index + 1,
      title: String(item?.title || item?.hotword || "").trim(),
      heat: String(item?.heat || "").trim(),
      summary: String(item?.summary || item?.text || "").trim(),
      deepAnalysis: String(item?.deepAnalysis || "").trim(),
      url: String(item?.url || "").trim(),
      questionTitle: String(item?.questionTitle || "").trim(),
    }))
    .filter((item) => item.title);
  if (!summaries.length) return null;
  const hotwords = summaries.map((item) => ({
    rank: item.rank,
    title: item.title,
    url: item.url,
    heat: item.heat,
    label: "",
  }));
  const materials = summaries.map((item) => ({
    ...item,
    rssCandidates: 0,
    material: item.summary,
  }));
  return {
    dateKey,
    generatedAt: String(data?.generatedAt || ""),
    source: String(data?.source || "chrome@openai-bundled"),
    hotwords,
    materials,
    summaries,
  };
}

async function readCodexChromeSummary(config, logger) {
  const summaryPath = config?.news?.codexChromeSummaryPath;
  if (!summaryPath) return null;
  let text = "";
  try {
    text = await readFile(summaryPath, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") {
      await logger.event("codex_chrome_summary_read_failed", {
        summaryPath,
        error: String(error?.message || error).slice(0, 500),
      });
    }
    return null;
  }
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
    const normalized = normalizeCodexChromeSummary(parsed);
    if (!normalized) {
      await logger.event("codex_chrome_summary_ignored", { summaryPath, reason: "not_today_or_empty" });
      return null;
    }
    await logger.event("codex_chrome_summary_ok", {
      summaryPath,
      dateKey: normalized.dateKey,
      generatedAt: normalized.generatedAt || null,
      itemCount: normalized.summaries.length,
    });
    return normalized;
  } catch (error) {
    await logger.event("codex_chrome_summary_parse_failed", {
      summaryPath,
      error: String(error?.message || error).slice(0, 500),
    });
    return null;
  }
}

async function summarizeMaterials({ provider, config, materials, logger }) {
  const credential = await provider.credential();
  const inputText = buildNewsPrompt(materials);
  const promptPath = path.join(config.paths.newsDir, "news-model-prompt.txt");
  await writeDiagnosticText(promptPath, inputText);
  await logger.event("model_request", {
    model: config.news.model,
    promptChars: inputText.length,
    promptPath,
    itemCount: materials.length,
  });
  const result = await provider.requestText({
    credential,
    instructions: buildNewsInstructions(),
    input: [userTextMessage(inputText)],
    timeoutMs: 180_000,
    model: config.news.model,
    promptCacheKey: config.news.promptCacheKey,
    reasoningEffort: "low",
  });
  const parsed = parseJsonArrayLoose(result.text);
  const outputPath = path.join(config.paths.newsDir, "news-model-output.txt");
  await writeDiagnosticText(outputPath, result.text);
  const summaries = normalizeSummaries(parsed, materials);
  await logger.event("model_ok", {
    provider: provider.name || "",
    model: config.news.model,
    outputChars: result.text.length,
    outputPath,
    parsed: Boolean(parsed),
    durationMs: result.durationMs,
    usage: result.usage ?? null,
  });
  return { summaries, result, parsed: Boolean(parsed) };
}

export function composeNewsChunks(summaries, { chunkSize = 5 } = {}) {
  const safeChunkSize = clampInt(chunkSize, 5, 1, 10);
  const hasDeepAnalysis = summaries.some((item) => String(item?.deepAnalysis || "").trim());
  const chunks = [];
  for (let start = 0; start < summaries.length; start += safeChunkSize) {
    const group = summaries.slice(start, start + safeChunkSize);
    const label = summaries.length <= safeChunkSize ? "" : start === 0 ? "（上）" : start + safeChunkSize >= summaries.length ? "（下）" : `（${Math.floor(start / safeChunkSize) + 1}）`;
    const body = group.map((item) => {
      const heat = item.heat ? `｜${item.heat}` : "";
      const summary = item.summary ? `\n${item.summary}` : "";
      return `${item.rank}. ${item.title}${heat}${summary}`;
    }).join("\n\n");
    const footer = hasDeepAnalysis && start + safeChunkSize >= summaries.length ? `\n\n${NEWS_DEEP_DIVE_HINT}` : "";
    chunks.push(`今日知乎热词${label}\n\n${body}${footer}`);
  }
  return chunks.filter((chunk) => chunk.trim());
}

async function writeRuntimeFiles({ config, hotwords, materials, summaries, chunks }) {
  await mkdir(config.paths.newsDir, { recursive: true });
  await mkdir(config.paths.newsStateDir, { recursive: true });
  const finalPath = path.join(config.paths.newsDir, "news-final.txt");
  const materialsPath = path.join(config.paths.newsStateDir, "latest-materials.json");
  await writeFile(finalPath, chunks.join("\n\n---\n\n"), "utf8");
  await writeFile(materialsPath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    hotwords,
    materials,
    summaries,
    chunks,
  }, null, 2), "utf8");
  return { finalPath, materialsPath };
}

async function writeNoReply({ config, reason, logger, hotwords = [], materials = [], summaries = [] }) {
  await mkdir(config.paths.newsDir, { recursive: true });
  await mkdir(config.paths.newsStateDir, { recursive: true });
  const finalPath = path.join(config.paths.newsDir, "news-final.txt");
  const materialsPath = path.join(config.paths.newsStateDir, "latest-materials.json");
  await writeFile(finalPath, "NO_REPLY", "utf8");
  await writeFile(materialsPath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    reason,
    hotwords,
    materials,
    summaries,
    chunks: [],
  }, null, 2), "utf8");
  await logger.event("no_reply", { reason, finalPath, materialsPath });
  return { finalPath, materialsPath };
}

export class NewsJobRunner {
  constructor({ config, provider = null, providerFactory = null, client, transcript, outboundQueue = null }) {
    this.config = config;
    this.provider = provider;
    this.providerFactory = providerFactory;
    this.client = client;
    this.transcript = transcript;
    this.outboundQueue = outboundQueue;
  }

  async getProvider() {
    return this.provider || await this.providerFactory?.();
  }

  async run({ dryRun = false, reason = "scheduled", jobId = "news-daily" } = {}) {
    const logger = new JobLogger({ logsDir: this.config.paths.newsLogsDir, jobId });
    const started = performance.now();
    await logger.event("job_start", {
      dryRun,
      reason,
      limit: this.config.news.limit,
      model: this.config.news.model,
      fetchArticles: this.config.news.fetchArticles,
    });

    const codexSummary = await readCodexChromeSummary(this.config, logger);
    let hotwords = codexSummary?.hotwords || [];
    let materials = codexSummary?.materials || [];
    let summaries = codexSummary?.summaries || [];
    let source = codexSummary ? "codex-chrome-summary" : "title-only";

    if (!codexSummary) {
      hotwords = await fetchHotwords(this.config.news.limit, logger, this.config);
      if (!hotwords.length) {
        await logger.event("no_hotwords", { jobId });
        await writeNoReply({ config: this.config, reason: "no_hotwords", logger });
        const durationMs = Math.round(performance.now() - started);
        await logger.event("job_done", { dryRun, source: "no-reply", durationMs });
        return { dryRun, source: "no-reply", hotwordCount: 0, chunkCount: 0, chars: 0, durationMs };
      }

      materials = await collectMaterials(hotwords, logger, {
        fetchArticles: this.config.news.fetchArticles,
        config: this.config,
      });
      summaries = materials.map((item) => ({
        rank: item.rank,
        title: item.title,
        heat: item.heat,
        summary: "",
      }));
      let modelError = null;
      try {
        let modelResult = null;
        for (let attempt = 1; attempt <= MODEL_SUMMARY_ATTEMPTS; attempt += 1) {
          try {
            const provider = await this.getProvider();
            modelResult = await summarizeMaterials({
              provider,
              config: this.config,
              materials,
              logger,
            });
            modelError = null;
            break;
          } catch (error) {
            modelError = error;
            await logger.event("model_retry", {
              attempt,
              maxAttempts: MODEL_SUMMARY_ATTEMPTS,
              error: errorDiagnostics(error),
            });
            if (attempt < MODEL_SUMMARY_ATTEMPTS) await sleep(MODEL_SUMMARY_RETRY_WAIT_MS);
          }
        }
        if (!modelResult) throw modelError || new Error("news model summary failed");
        summaries = modelResult.summaries;
        source = modelResult.parsed ? "model-json" : "model-unparsed";
      } catch (error) {
        const errorPath = path.join(this.config.paths.newsDir, "news-model-error.json");
        await writeDiagnosticJson(errorPath, errorDiagnostics(error));
        await logger.event("model_failed_using_titles", {
          errorPath,
          error: errorDiagnostics(error),
        });
      }
    }

    const chunks = composeNewsChunks(summaries, { chunkSize: this.config.news.chunkSize });
    if (!chunks.length) {
      await writeNoReply({
        config: this.config,
        reason: "no_chunks",
        logger,
        hotwords,
        materials,
        summaries,
      });
      const durationMs = Math.round(performance.now() - started);
      await logger.event("job_done", { dryRun, source: "no-reply", durationMs });
      return { dryRun, source: "no-reply", hotwordCount: hotwords.length, chunkCount: 0, chars: 0, durationMs };
    }

    const runtimeFiles = await writeRuntimeFiles({ config: this.config, hotwords, materials, summaries, chunks });
    await logger.event("final_ready", {
      source,
      chunkCount: chunks.length,
      chars: chunks.join("\n\n").length,
      finalPath: runtimeFiles.finalPath,
      materialsPath: runtimeFiles.materialsPath,
      preview: chunks.join("\n\n").slice(0, 400),
    });

    if (!dryRun) {
      const transcriptEntry = {
        type: "message",
        direction: "outbound",
        to: this.config.targetId,
        provider: "scheduled-news",
        text: chunks.join("\n\n"),
        chunks,
        contextPolicy: "summary-only",
        contextText: `今天已发送知乎热词晨报，共 ${summaries.length} 条，分 ${chunks.length} 段。`,
        sourceJobId: jobId,
      };
      let sendResult;
      if (this.outboundQueue) {
        sendResult = await this.outboundQueue.sendOrQueue({
          target: this.config.targetId,
          source: "news",
          bubbles: chunks,
          transcriptEntry,
        });
      } else {
        const sent = [];
        for (let index = 0; index < chunks.length; index += 1) {
          const clientId = await this.client.sendText({
            target: this.config.targetId,
            text: chunks[index],
            windowSource: "news",
          });
          sent.push({ type: "text", text: chunks[index], clientId });
          if (index < chunks.length - 1 && this.config.news.chunkDelayMs > 0) await sleep(this.config.news.chunkDelayMs);
        }
        sendResult = { status: "sent", sent, bubbles: chunks, mediaUrls: [] };
      }
      const clientIds = sendResult.sent.map((item) => item.clientId).filter(Boolean);
      for (let index = 0; index < sendResult.sent.length; index += 1) {
        await logger.event("outbox_chunk_enqueued", {
          index,
          clientId: sendResult.sent[index].clientId,
          chars: sendResult.sent[index].text?.length ?? null,
          sendStatus: sendResult.status,
        });
      }
      if (sendResult.status === "sent" && this.transcript) {
        await this.transcript.append({
          ...transcriptEntry,
          text: sendResult.bubbles.join("\n\n"),
          chunks: sendResult.bubbles,
          clientIds,
        });
      }
      await logger.event("outbox_enqueued", {
        clientIds,
        outboxId: sendResult.outboxId || null,
        chunkCount: sendResult.bubbles.length,
        sendStatus: sendResult.status,
        queueReason: sendResult.reason || null,
      });
    } else {
      await logger.event("dry_run_done", { chunkCount: chunks.length });
    }

    const durationMs = Math.round(performance.now() - started);
    await logger.event("job_done", { dryRun, source, durationMs });
    return {
      dryRun,
      source,
      hotwordCount: hotwords.length,
      chunkCount: chunks.length,
      chars: chunks.join("\n\n").length,
      durationMs,
    };
  }
}
