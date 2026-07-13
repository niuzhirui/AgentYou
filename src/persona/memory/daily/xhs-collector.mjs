import path from "node:path";

import { appendTextFile, readJsonIfExists, readTextIfExists, writeJsonFile } from "../../../core/storage/text-file.mjs";
import { paths } from "../../../core/config/project-paths.mjs";
import { fetchWithLocalBypass } from "../../../core/net/proxy.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../../../core/config/real-session.mjs";
import { searchXhs, xhsUnavailableDetailRejection } from "../../../tools/xhs-search.mjs";
import { parseJsonPayload } from "../../../core/model-output/message-parser.mjs";
import { ContextManager } from "../../context/context-manager.mjs";
import { createProvider } from "../../../providers/provider.mjs";
import { userTextMessage } from "../../../providers/prompt-messages.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function compact(value, maxChars = 240) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maxChars ? text.slice(0, maxChars).trim() : text;
}

function parseCount(value) {
  if (value == null || value === "") return 0;
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  const normalized = String(value).replace(/,/g, "").replace(/\+/g, "").trim().toLowerCase();
  const match = normalized.match(/(\d+(?:\.\d+)?)\s*(万|w|k)?/i);
  if (!match) return 0;
  const number = Number(match[1]);
  if (!Number.isFinite(number)) return 0;
  const unit = match[2] || "";
  if (unit === "万" || unit === "w") return Math.round(number * 10000);
  if (unit === "k") return Math.round(number * 1000);
  return Math.round(number);
}

function parseNonNegativeCount(value, fallback) {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.round(parsed));
}

async function callOpenBrowser({ baseUrl, endpoint, body = {}, timeoutMs = 180_000, fetchFn = fetchWithLocalBypass, attempts = 2, retryDelayMs = 1500 }) {
  let lastError = null;
  const maxAttempts = Math.max(1, Number(attempts) || 1);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetchFn(`${String(baseUrl || "http://127.0.0.1:17931").replace(/\/+$/, "")}${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      let payload = null;
      try {
        payload = JSON.parse(text || "{}");
        if (typeof payload === "string") payload = JSON.parse(payload);
      } catch {
        payload = null;
      }
      if (!response.ok || payload?.ok === false) {
        const message = payload?.error?.message || payload?.message || text.slice(0, 500) || `OpenBrowser HTTP ${response.status}`;
        throw new Error(`OpenBrowser ${endpoint} failed: ${message}`);
      }
      return payload;
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isTransientOpenBrowserError(error)) throw error;
      await sleep(retryDelayMs);
    }
  }
  throw lastError || new Error(`OpenBrowser ${endpoint} failed`);
}

function isTransientOpenBrowserError(error) {
  const message = String(error?.message || error || "");
  return /(tab load timed out|operation was aborted due to timeout|AbortError|fetch failed|ECONN|ETIMEDOUT|ECONNRESET|socket hang up)/i.test(message);
}

function normalizeFeed(raw) {
  return {
    id: String(raw?.ID || raw?.id || raw?.noteId || raw?.feedId || raw?.feed_id || "").trim(),
    title: compact(raw?.Title || raw?.title || "", 180),
    content: compact(raw?.Content || raw?.content || raw?.desc || raw?.text || raw?.textSample || "", 700),
    author: compact(raw?.Author || raw?.author || raw?.nickname || "", 80),
    likes: parseCount(raw?.Likes ?? raw?.likes ?? 0),
    comments: parseCount(raw?.Comments ?? raw?.comments ?? 0),
    collects: parseCount(raw?.Collects ?? raw?.collects ?? 0),
    coverImage: String(raw?.CoverImage || raw?.coverImage || raw?.cover || raw?.image || "").trim(),
    url: String(raw?.URL || raw?.url || "").trim(),
    xsecToken: String(raw?.XsecToken || raw?.xsec_token || raw?.xsecToken || "").trim(),
    noteType: String(raw?.NoteType || raw?.noteType || raw?.type || "").trim(),
    publishedAt: String(raw?.CreateTime || raw?.createTime || raw?.publishedAt || "").trim(),
  };
}

function normalizeDetail(raw) {
  const detail = raw?.result?.detail || raw?.detail || raw?.result || raw;
  const feed = normalizeFeed(detail);
  return {
    ...feed,
    content: compact(detail?.Content || detail?.content || detail?.desc || detail?.textSample || feed.content || "", 1800),
    tags: Array.isArray(detail?.Tags || detail?.tags) ? (detail.Tags || detail.tags).map(String).filter(Boolean).slice(0, 16) : [],
    images: Array.isArray(detail?.Images || detail?.images) ? (detail.Images || detail.images).map(String).filter(Boolean).slice(0, 8) : [],
    collects: parseCount(detail?.Collects ?? detail?.collects ?? feed.collects ?? 0),
    comments: parseCount(detail?.Comments ?? detail?.comments ?? feed.comments ?? 0),
    commentList: Array.isArray(detail?.CommentList || detail?.commentList)
      ? (detail.CommentList || detail.commentList).map((comment) => ({
        content: compact(comment?.Content || comment?.content || "", 180),
        likes: parseCount(comment?.Likes ?? comment?.likes ?? 0),
      })).filter((comment) => comment.content).slice(0, 8)
      : [],
    publishedAt: String(detail?.CreateTime || detail?.createTime || detail?.publishedAt || feed.publishedAt || "").trim(),
  };
}

const CONTENT_CREATOR_WORK_TERMS = [
  "穿搭",
  "ootd",
  "OOTD",
  "拍照",
  "拍摄",
  "写真",
  "出片",
  "镜头",
  "机位",
  "视频",
  "剪辑",
  "素材",
  "调色",
  "修图",
  "封面",
  "妆容照",
  "探店拍摄",
  "vlog",
  "Vlog",
  "博主",
  "运营",
  "起号",
  "涨粉",
  "账号",
  "帐号",
  "数据",
  "流量",
  "爆款",
  "选题",
  "脚本",
  "商单",
  "品牌合作",
  "广告文案",
  "内容创作",
  "内容运营",
  "小红书运营",
  "扶持计划",
  "万粉",
];

const MEAL_SEARCH_SPECS = [
  { mealSlot: "breakfast", query: "早餐", count: 1 },
  { mealSlot: "lunch", query: "午餐", count: 1 },
  { mealSlot: "dinner", query: "晚餐", count: 1 },
  { mealSlot: "food", query: "美食", count: 2 },
];
const MEAL_DETAIL_COOLDOWN_MS = 72 * 60 * 60 * 1000;

function detailFilterText(detail) {
  return [
    detail?.title,
    detail?.content,
    ...(Array.isArray(detail?.tags) ? detail.tags : []),
    ...(Array.isArray(detail?.commentList) ? detail.commentList.map((comment) => comment?.content) : []),
  ].map((item) => String(item || "")).join(" ");
}

function contentCreatorWorkMatches(detail) {
  const text = detailFilterText(detail);
  return CONTENT_CREATOR_WORK_TERMS.filter((term) => text.includes(term));
}

function contentCreatorWorkRejection(detail) {
  const matchedTerms = contentCreatorWorkMatches(detail);
  if (!matchedTerms.length) return null;
  return {
    id: String(detail?.id || "").trim(),
    title: compact(detail?.title || "", 180),
    collectorSource: String(detail?.collectorSource || "").trim(),
    query: String(detail?.query || "").trim(),
    category: String(detail?.category || "").trim(),
    reason: "content-creator-work-domain",
    matchedTerms,
  };
}

function collectorDetailRejection(detail) {
  return xhsUnavailableDetailRejection(detail) || contentCreatorWorkRejection(detail);
}

function noteIdFromUrl(url) {
  const text = String(url || "").trim();
  const match = text.match(/xiaohongshu\.com\/(?:explore|discovery\/item)\/([^/?#]+)/i);
  return match ? decodeURIComponent(match[1]) : "";
}

function detailIdentityKeys(detail) {
  const keys = [
    String(detail?.id || detail?.noteId || "").trim(),
    noteIdFromUrl(detail?.url || detail?.URL || ""),
    String(detail?.title || detail?.Title || "").trim(),
  ].filter(Boolean);
  return [...new Set(keys)];
}

function isMealDetail(detail) {
  return String(detail?.collectorSource || "").trim() === "meal";
}

function recentMealDetailRejection(detail, { cooldownHours } = {}) {
  return {
    id: String(detail?.id || "").trim(),
    title: compact(detail?.title || "", 180),
    collectorSource: String(detail?.collectorSource || "").trim(),
    query: String(detail?.query || "").trim(),
    category: String(detail?.category || "").trim(),
    reason: "recent-meal-detail",
    meal_slot: String(detail?.meal_slot || "").trim(),
    cooldownHours,
  };
}

export function recentMealDetailKeysFromHistoryText(historyText, { now = new Date(), windowMs = MEAL_DETAIL_COOLDOWN_MS } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const thresholdMs = Number.isFinite(nowMs) ? nowMs - Math.max(0, Number(windowMs) || 0) : 0;
  const keys = new Set();
  for (const line of String(historyText || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record = null;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const generatedAtMs = Date.parse(record?.generatedAt || "");
    if (!Number.isFinite(generatedAtMs)) continue;
    if (Number.isFinite(nowMs) && generatedAtMs > nowMs) continue;
    if (generatedAtMs < thresholdMs) continue;
    for (const detail of record?.details || []) {
      if (!isMealDetail(detail)) continue;
      for (const key of detailIdentityKeys(detail)) keys.add(key);
    }
  }
  return keys;
}

async function readRecentMealDetailKeys({ now } = {}) {
  const history = await readTextIfExists(paths.lifeXhsCollectorHistory, "");
  return recentMealDetailKeysFromHistoryText(history, { now });
}

function feedScore(feed) {
  let score = Math.min(30, Math.log10(Math.max(1, feed.likes)) * 8);
  if (!feed.title) score -= 8;
  return score;
}

export function selectFeedsForDetail(feeds, { count = 6, random = Math.random } = {}) {
  return (Array.isArray(feeds) ? feeds : [])
    .filter((feed) => feed.id && feed.xsecToken)
    .map((feed) => ({ feed, score: feedScore(feed) + random() * 10 }))
    .sort((left, right) => right.score - left.score)
    .map((item) => item.feed)
    .slice(0, Math.max(0, Number(count) || 0));
}

function openBrowserConfig(config = {}) {
  return {
    baseUrl: config?.xhsSearch?.openBrowserBaseUrl || "http://127.0.0.1:17931",
    timeoutMs: config?.xhsSearch?.openBrowserTimeoutMs || config?.xhsSearch?.timeoutMs || 180_000,
    listWaitMs: config?.xhsSearch?.openBrowserSearchWaitMs || 2500,
    detailWaitMs: config?.xhsSearch?.openBrowserDetailWaitMs || 1800,
    groupTitle: config?.xhsSearch?.openBrowserGroupTitle || "AgentYou xhs.collector",
  };
}

async function listHomeFeeds({ count = 0, config, fetchFn }) {
  const openBrowser = openBrowserConfig(config);
  const listLimit = Math.max(
    parseNonNegativeCount(config.life?.xhs?.listLimit, 35),
    Math.max(35, count * 3),
  );
  const raw = await callOpenBrowser({
    baseUrl: openBrowser.baseUrl,
    endpoint: "/xhs/list-feeds",
    timeoutMs: openBrowser.timeoutMs,
    fetchFn,
    body: {
      limit: listLimit,
      refresh: true,
      active: false,
      timeoutMs: openBrowser.timeoutMs,
      waitMs: openBrowser.listWaitMs,
      groupTitle: openBrowser.groupTitle,
    },
  });
  const result = raw?.result || raw;
  const source = Array.isArray(result?.feeds) ? result.feeds : Array.isArray(result?.items) ? result.items : [];
  return source.map(normalizeFeed).filter((feed) => feed.id && feed.xsecToken);
}

async function readHomeDetail({ feed, config, fetchFn }) {
  const openBrowser = openBrowserConfig(config);
  const raw = await callOpenBrowser({
    baseUrl: openBrowser.baseUrl,
    endpoint: "/xhs/read-detail",
    timeoutMs: openBrowser.timeoutMs,
    fetchFn,
    body: {
      noteId: feed.id,
      xsecToken: feed.xsecToken,
      url: feed.url,
      includeComments: true,
      loadAllComments: false,
      active: false,
      timeoutMs: openBrowser.timeoutMs,
      waitMs: openBrowser.detailWaitMs,
      groupTitle: openBrowser.groupTitle,
    },
  });
  const detail = normalizeDetail(raw);
  return {
    ...feed,
    ...detail,
    id: detail.id || feed.id,
    title: detail.title || feed.title,
    content: detail.content || feed.content,
    author: detail.author || feed.author,
    likes: detail.likes || feed.likes,
    comments: detail.comments || feed.comments,
    collects: detail.collects || feed.collects,
    url: detail.url || feed.url,
    coverImage: detail.coverImage || feed.coverImage,
    xsecToken: detail.xsecToken || feed.xsecToken,
    noteType: detail.noteType || feed.noteType,
    publishedAt: detail.publishedAt || feed.publishedAt || "",
  };
}

function pushUnique(target, detail, seen) {
  const key = String(detail?.id || detail?.url || detail?.title || "").trim();
  if (!key || seen.has(key)) return false;
  seen.add(key);
  target.push(detail);
  return true;
}

function countDetailsBySource(details) {
  const counts = { home: 0, interest: 0, context: 0, meal: 0 };
  for (const detail of details || []) {
    const source = String(detail?.collectorSource || "").trim();
    if (!source) continue;
    counts[source] = (counts[source] || 0) + 1;
  }
  return counts;
}

function parseLifeTasteKeywordGroups(text) {
  const groups = [];
  let tier = "normal";
  let current = null;
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^##\s*高信号/.test(trimmed)) tier = "high";
    if (/^##\s*一般信号/.test(trimmed)) tier = "normal";
    const categoryMatch = trimmed.match(/^-\s*类别[:：]\s*(.+)$/);
    if (categoryMatch) {
      current = { category: categoryMatch[1].trim(), tier, keywords: [] };
      groups.push(current);
      continue;
    }
    const keywordMatch = trimmed.match(/^关键词[:：]\s*(.+)$/);
    if (!keywordMatch || !current) continue;
    for (const item of keywordMatch[1].split(/[、,，]/)) {
      const keyword = item.trim();
      if (keyword && !current.keywords.includes(keyword)) current.keywords.push(keyword);
    }
  }
  return groups.filter((group) => group.category && group.keywords.length);
}

function shuffle(items, random = Math.random) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap], copy[index]];
  }
  return copy;
}

function recencyPenalty(value, recentItems = []) {
  const index = recentItems.indexOf(value);
  return index < 0 ? 0 : recentItems.length - index;
}

function pickKeywordFromGroup(group, recentQueries = [], random = Math.random) {
  const fresh = group.keywords.filter((keyword) => !recentQueries.includes(keyword));
  const candidates = fresh.length ? fresh : group.keywords;
  return shuffle(candidates, random)[0] || "";
}

function pickInterestQueries(groups, count, { state = {}, random = Math.random } = {}) {
  const selected = [];
  const recentCategories = Array.isArray(state.recentCategories) ? state.recentCategories : [];
  const recentQueries = Array.isArray(state.recentQueries) ? state.recentQueries : [];
  const ranked = shuffle(groups, random)
    .map((group) => ({
      group,
      score: random()
        - recencyPenalty(group.category, recentCategories)
        - (group.tier === "high" ? 0 : 0.15),
    }))
    .sort((left, right) => right.score - left.score)
    .map((item) => item.group);
  for (const group of ranked) {
    if (selected.length >= count) break;
    const query = pickKeywordFromGroup(group, recentQueries, random);
    if (!query || selected.some((item) => item.query === query)) continue;
    selected.push({ category: group.category, query });
  }
  return selected;
}

async function extractContextKeywords({ provider, sessionId, channel, recentTurns }) {
  const context = await new ContextManager({ sessionId, channel }).buildContext({ recentLimit: recentTurns });
  const recentText = String(context.recentText || "").trim();
  if (!recentText) return [];
  provider ||= await createProvider();
  const result = await provider.generateText({
    purpose: "life-xhs-context-keywords",
    instructions: [
      "Extract Xiaohongshu search keywords for AgentYou life input. Output only JSON.",
      "从最近 10 轮对话里提取 0-4 个适合小红书搜索的关键词。",
      "关键词只服务优后续把外部内容自然变成自己的生活输入。",
      "输出严格 JSON：",
      "{\"keywords\":[\"...\"]}",
    ].join("\n"),
    input: [userTextMessage([
      "【最近对话】",
      recentText,
    ].join("\n"))],
  });
  if (!result.ok) throw new Error(result.error || "xhs context keyword extraction failed.");
  const parsed = parseJsonPayload(result.text);
  return Array.isArray(parsed?.keywords)
    ? parsed.keywords.map((item) => compact(item, 40)).filter(Boolean).slice(0, 4)
    : [];
}

async function collectHomeDetails({ count, config, fetchFn, random }) {
  if (count <= 0) return { details: [], rejectedDetails: [] };
  const feeds = await listHomeFeeds({ count, config, fetchFn });
  const selected = selectFeedsForDetail(feeds, { count: feeds.length, random });
  const details = [];
  const rejectedDetails = [];
  for (const feed of selected) {
    if (details.length >= count) break;
    try {
      const detail = normalizeCollectorDetail({ ...(await readHomeDetail({ feed, config, fetchFn })), collectorSource: "home" });
      const rejection = collectorDetailRejection(detail);
      if (rejection) {
        rejectedDetails.push(rejection);
      } else {
        details.push(detail);
      }
      const delayMs = Number(config.life?.xhs?.detailDelayMs) || 0;
      if (delayMs > 0) await sleep(delayMs);
    } catch {
      // A single unreadable note should not cancel the whole collection batch.
    }
  }
  return { details, rejectedDetails };
}

async function collectSearchDetails({ queries, count, config, fetchFn, excludedKeys = null }) {
  const details = [];
  const rejectedDetails = [];
  const seen = new Set();
  const cooldownHours = Math.round(MEAL_DETAIL_COOLDOWN_MS / 60 / 60 / 1000);
  for (const item of queries) {
    if (details.length >= count) break;
    const query = typeof item === "string" ? item : item?.query;
    const collectorSource = typeof item === "string" ? "search" : item?.collectorSource || "search";
    const category = typeof item === "string" ? "" : item?.category || "";
    const mealSlot = typeof item === "string" ? "" : item?.mealSlot || item?.meal_slot || "";
    if (!query) continue;
    const result = await searchXhs({
      input: { query, maxResults: 20 },
      config,
      fetchFn,
      internalMaxResults: true,
    });
    for (const rejection of result.rejectedResults || []) {
      rejectedDetails.push({
        ...rejection,
        collectorSource: String(rejection.collectorSource || collectorSource || "").trim(),
        query: String(rejection.query || query || "").trim(),
        category: String(rejection.category || category || "").trim(),
        meal_slot: String(rejection.meal_slot || mealSlot || "").trim(),
      });
    }
    for (const detail of result.results || []) {
      const normalized = normalizeCollectorDetail({ ...detail, collectorSource, query, category, mealSlot });
      const key = String(normalized?.id || normalized?.url || normalized?.title || "").trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const identityKeys = detailIdentityKeys(normalized);
      if (excludedKeys && identityKeys.some((identityKey) => excludedKeys.has(identityKey))) {
        rejectedDetails.push(recentMealDetailRejection(normalized, { cooldownHours }));
        continue;
      }
      const rejection = collectorDetailRejection(normalized);
      if (rejection) {
        rejectedDetails.push(rejection);
      } else {
        details.push(normalized);
      }
      if (details.length >= count) break;
    }
  }
  return { details, rejectedDetails };
}

async function collectMealDetails({ config, fetchFn, now }) {
  const details = [];
  const rejectedDetails = [];
  const recentMealDetailKeys = await readRecentMealDetailKeys({ now });
  for (const spec of MEAL_SEARCH_SPECS) {
    const collection = await collectSearchDetails({
      queries: [{ ...spec, collectorSource: "meal", category: "餐食" }],
      count: spec.count,
      config,
      fetchFn,
      excludedKeys: recentMealDetailKeys,
    });
    details.push(...collection.details);
    rejectedDetails.push(...collection.rejectedDetails);
    for (const detail of collection.details) {
      for (const key of detailIdentityKeys(detail)) recentMealDetailKeys.add(key);
    }
  }
  return { details, rejectedDetails };
}

function normalizeCollectorDetail(detail) {
  const normalized = normalizeDetail(detail);
  return {
    ...normalized,
    collectorSource: String(detail?.collectorSource || "").trim(),
    query: String(detail?.query || "").trim(),
    category: String(detail?.category || "").trim(),
    meal_slot: String(detail?.mealSlot || detail?.meal_slot || "").trim(),
  };
}

async function readKeywordState() {
  return readJsonIfExists(paths.lifeXhsKeywordState, { version: 1, recentCategories: [], recentQueries: [] });
}

async function writeKeywordState({ picks }) {
  const state = await readKeywordState();
  const categories = picks.map((item) => item.category).filter(Boolean);
  const queries = picks.map((item) => item.query).filter(Boolean);
  await writeJsonFile(paths.lifeXhsKeywordState, {
    version: 1,
    updatedAt: new Date().toISOString(),
    recentCategories: [...(state.recentCategories || []), ...categories].slice(-12),
    recentQueries: [...(state.recentQueries || []), ...queries].slice(-20),
  });
}

export async function runXhsCollector({
  provider = null,
  config = {},
  sessionId = REAL_WEIXIN_SESSION_ID,
  channel = "local",
  fetchFn = fetchWithLocalBypass,
  now = new Date(),
  reason = "manual",
  random = Math.random,
  dryRun = false,
} = {}) {
  sessionId = resolveSessionId(sessionId);
  const xhsConfig = config.life?.xhs || {};
  if (xhsConfig.enabled === false) {
    return { ok: true, type: "xhs-collector", skipped: true, reason: "disabled", details: [] };
  }
  const homeCount = parseNonNegativeCount(xhsConfig.homeCount, 10);
  const interestCount = parseNonNegativeCount(xhsConfig.interestCount, 10);
  const contextCount = parseNonNegativeCount(xhsConfig.contextCount, 0);
  const mealEnabled = homeCount + interestCount + contextCount > 0;
  const [lifeTaste, contextKeywords] = await Promise.all([
    readTextIfExists(path.join(paths.prompts, "base", "LIFE_TASTE.md"), ""),
    contextCount > 0
      ? extractContextKeywords({
        provider,
        sessionId,
        channel,
        recentTurns: xhsConfig.contextRecentTurns || 10,
      })
      : [],
  ]);
  const keywordState = await readKeywordState();
  const interestPicks = pickInterestQueries(parseLifeTasteKeywordGroups(lifeTaste), Math.max(4, Math.ceil(interestCount / 2)), {
    state: keywordState,
    random,
  });
  const contextQueries = contextKeywords.slice(0, contextCount).map((query) => ({ collectorSource: "context", query }));
  const seen = new Set();
  const details = [];
  const rejectedDetails = [];
  const homeCollection = await collectHomeDetails({ count: homeCount, config, fetchFn, random });
  rejectedDetails.push(...homeCollection.rejectedDetails);
  for (const detail of homeCollection.details) {
    pushUnique(details, detail, seen);
  }
  const interestCollection = await collectSearchDetails({
    queries: interestPicks.map((item) => ({ ...item, collectorSource: "interest" })),
    count: interestCount,
    config,
    fetchFn,
  });
  rejectedDetails.push(...interestCollection.rejectedDetails);
  for (const detail of interestCollection.details) {
    pushUnique(details, detail, seen);
  }
  const contextCollection = await collectSearchDetails({ queries: contextQueries, count: contextCount, config, fetchFn });
  rejectedDetails.push(...contextCollection.rejectedDetails);
  for (const detail of contextCollection.details) {
    pushUnique(details, detail, seen);
  }
  const mealCollection = mealEnabled
    ? await collectMealDetails({ config, fetchFn, now })
    : { details: [], rejectedDetails: [] };
  rejectedDetails.push(...mealCollection.rejectedDetails);
  for (const detail of mealCollection.details) {
    pushUnique(details, detail, seen);
  }
  const record = {
    version: 2,
    generatedAt: new Date().toISOString(),
    reason,
    targetCount: { home: homeCount, interest: interestCount, context: contextCount, meal: mealEnabled ? 5 : 0 },
    queries: {
      interest: interestPicks,
      context: contextQueries,
      meal: mealEnabled
        ? MEAL_SEARCH_SPECS.map((item) => ({ collectorSource: "meal", category: "餐食", query: item.query, mealSlot: item.mealSlot, count: item.count }))
        : [],
    },
    actualCount: details.length,
    actualCountBySource: countDetailsBySource(details),
    rejectedCount: rejectedDetails.length,
    rejectedDetails,
    details,
  };
  if (!dryRun) {
    await writeJsonFile(paths.lifeXhsCollectorPack, record);
    await appendTextFile(paths.lifeXhsCollectorHistory, `${JSON.stringify(record)}\n`);
    await writeKeywordState({ picks: interestPicks });
  }
  return {
    ok: true,
    type: "xhs-collector",
    dryRun,
    skipped: false,
    reason,
    now: now.toISOString(),
    queries: record.queries,
    actualCount: record.actualCount,
    actualCountBySource: record.actualCountBySource,
    details,
    rejectedDetails,
    output: { messages: [`xhs collector: ${details.length} details`], actions: [], stateUpdates: [] },
  };
}
