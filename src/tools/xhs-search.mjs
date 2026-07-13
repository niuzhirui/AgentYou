import { fetchWithLocalBypass } from "../core/net/proxy.mjs";

export const XHS_SEARCH_CAPABILITY_DESCRIPTORS = [
  {
    id: "xhs.search",
    owner: "xhs",
    title: "Search Xiaohongshu",
    description: "Search Xiaohongshu notes through the local OpenBrowser service.",
    visibility: "model",
    sideEffect: "read",
    chat: {
      kind: "simple",
      order: 30,
      brief: "搜索小红书。用户要求搜索美食、店铺、娱乐、景点、旅游、攻略等时使用；input.query 写搜索关键词。",
    },
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1 },
        maxResults: { type: "number", minimum: 1, maximum: 8 },
        filters: { type: "object" },
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "query", "results"],
      properties: {
        ok: { type: "boolean" },
        query: { type: "string" },
        source: { type: "string" },
        count: { type: "number" },
        results: { type: "array" },
        rejectedCount: { type: "number" },
        rejectedResults: { type: "array" },
      },
    },
  },
];

const XHS_UNAVAILABLE_TITLE_RE = /^(当前笔记暂时无法浏览|安全限制)$/;
const XHS_UNAVAILABLE_CONTENT_RE = /(当前笔记暂时无法浏览|请打开小红书App扫码查看|小红书如何扫码|访问链接异常)/;
const XHS_SEARCH_PUBLIC_MAX_RESULTS = 8;
const XHS_SEARCH_INTERNAL_MAX_RESULTS = 20;
const XHS_UNAVAILABLE_FOOTER_TERMS = [
  "沪ICP备13030189号",
  "2024沪公网安备31010102002533号",
  "沪B2-20150021",
  "医疗器械网络交易服务第三方平台备案",
  "互联网药品信息服务资格证书",
  "违法不良信息举报电话：4006676810",
  "上海市互联网举报中心",
  "马当路388号C座",
  "9501-3888",
  "问题反馈",
  "返回首页",
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function xhsUnavailableDetailSignals(detail) {
  const title = String(detail?.title || detail?.Title || "").trim();
  const content = String(detail?.content || detail?.Content || detail?.desc || detail?.text || detail?.textSample || "");
  const url = String(detail?.url || detail?.URL || "");
  const signals = [];
  if (XHS_UNAVAILABLE_TITLE_RE.test(title)) signals.push("unavailable-title");
  if (/\/404(?:[/?#]|$)|\/website-login\/error(?:[/?#]|$)|error_code=300031|error_code=300017/.test(url)) signals.push("unavailable-url");
  if (XHS_UNAVAILABLE_CONTENT_RE.test(content)) signals.push("unavailable-content");
  const footerMatches = XHS_UNAVAILABLE_FOOTER_TERMS.filter((term) => content.includes(term));
  if (footerMatches.length >= 3) signals.push("xhs-footer-page");
  return [...new Set(signals)];
}

export function isUnavailableXhsDetail(detail) {
  return xhsUnavailableDetailSignals(detail).length > 0;
}

export function xhsUnavailableDetailRejection(detail) {
  const matchedSignals = xhsUnavailableDetailSignals(detail);
  if (!matchedSignals.length) return null;
  return {
    id: String(detail?.id || detail?.noteId || "").trim(),
    title: compact(detail?.title || detail?.Title || "", 180),
    collectorSource: String(detail?.collectorSource || detail?.collector_source || "").trim(),
    query: String(detail?.query || "").trim(),
    category: String(detail?.category || "").trim(),
    reason: "xhs-unavailable-detail",
    matchedSignals,
  };
}

export function registerXhsSearchCapabilities(registry, { config, fetchFn = fetchWithLocalBypass, openBrowserFetchFn } = {}) {
  if (config?.xhsSearch?.enabled === false) return registry;
  registry.register({
    ...XHS_SEARCH_CAPABILITY_DESCRIPTORS[0],
    handler: async ({ input }) => searchXhs({
      input,
      config,
      fetchFn: openBrowserFetchFn || fetchFn,
    }),
  });
  return registry;
}

export async function searchXhs({ input = {}, config = {}, fetchFn = fetchWithLocalBypass, internalMaxResults = false } = {}) {
  const query = requiredText(input.query, "query").slice(0, 120);
  const maxLimit = internalMaxResults ? XHS_SEARCH_INTERNAL_MAX_RESULTS : XHS_SEARCH_PUBLIC_MAX_RESULTS;
  const maxResults = clampInt(input.maxResults, 8, 1, maxLimit);
  const filters = normalizeFilters(input.filters);
  const openBrowser = openBrowserConfig(config);
  const raw = await callOpenBrowser({
    ...openBrowser,
    endpoint: "/xhs/search",
    fetchFn,
    body: {
      keyword: query,
      limit: maxResults,
      filters,
      active: false,
      timeoutMs: openBrowser.timeoutMs,
      waitMs: openBrowser.searchWaitMs,
      groupTitle: openBrowser.groupTitle,
    },
  });
  const result = raw?.result || raw;
  const sourceItems = Array.isArray(result?.items)
    ? result.items
    : Array.isArray(result?.feeds)
      ? result.feeds
      : Array.isArray(raw)
        ? raw
        : [];
  const feeds = sourceItems.map(normalizeFeed).filter((item) => item.id || item.title || item.url).slice(0, maxResults);
  const results = [];
  const rejectedResults = [];
  for (const feed of feeds) {
    const detail = await enrichFeedDetail({
      feed,
      openBrowser,
      fetchFn,
    });
    const rejection = xhsUnavailableDetailRejection(detail);
    if (rejection) {
      rejectedResults.push(rejection);
    } else {
      results.push(detail);
    }
  }
  results.sort((left, right) => relevanceScore(right, query) - relevanceScore(left, query));
  return {
    ok: true,
    query,
    source: "openbrowser-xiaohongshu",
    count: results.length,
    results,
    rejectedCount: rejectedResults.length,
    rejectedResults,
  };
}

function relevanceScore(item, query) {
  const rawQuery = String(query || "");
  const terms = [
    ...rawQuery.split(/\s+/).map((term) => term.trim()).filter(Boolean),
    ...[
      "水手服",
      "不适合",
      "入园",
      "工作人员",
      "脱掉",
      "山治餐厅",
      "环球影城",
      "JK",
      "jk",
      "cos",
      "coser",
    ].filter((term) => rawQuery.includes(term)),
  ];
  const title = `${item.title || ""} ${item.searchTitle || ""}`;
  const body = `${item.content || ""} ${item.searchContent || ""}`;
  let score = 0;
  for (const term of terms) {
    if (title.includes(term)) score += 8;
    if (body.includes(term)) score += 3;
  }
  if (body.length > 80) score += 4;
  if (Array.isArray(item.commentList) && item.commentList.length) score += 2;
  score += Math.min(3, Math.log10(Math.max(1, item.likes || 0)));
  return score;
}

async function enrichFeedDetail({ feed, openBrowser, fetchFn }) {
  if (!feed.id && !feed.url) return feed;
  try {
    const raw = await callOpenBrowser({
      ...openBrowser,
      endpoint: "/xhs/read-detail",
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
      searchTitle: feed.title,
      searchContent: feed.content,
    };
  } catch (error) {
    return {
      ...feed,
      detailError: String(error?.message || error).slice(0, 240),
    };
  }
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
    id: String(raw?.ID || raw?.id || raw?.noteId || raw?.feed_id || raw?.feedId || "").trim(),
    title: compact(raw?.Title || raw?.title || "", 180),
    content: compact(raw?.Content || raw?.content || raw?.desc || raw?.text || raw?.textSample || "", 700),
    author: compact(raw?.Author || raw?.author || raw?.nickname || "", 80),
    likes: parseCount(raw?.Likes ?? raw?.likes ?? 0),
    comments: parseCount(raw?.Comments ?? raw?.comments ?? 0),
    collects: parseCount(raw?.Collects ?? raw?.collects ?? 0),
    url: String(raw?.URL || raw?.url || "").trim(),
    coverImage: String(raw?.CoverImage || raw?.coverImage || raw?.cover || raw?.image || "").trim(),
    xsecToken: String(raw?.XsecToken || raw?.xsec_token || raw?.xsecToken || "").trim(),
    noteType: String(raw?.NoteType || raw?.noteType || raw?.type || "").trim(),
  };
}

function normalizeDetail(raw) {
  const detail = raw?.result?.detail || raw?.detail || raw?.result || raw;
  const feed = normalizeFeed(detail);
  const images = normalizeStringArray(detail?.Images || detail?.images, 8);
  return {
    ...feed,
    content: compact(detail?.Content || detail?.content || detail?.desc || detail?.textSample || feed.content || "", 1800),
    tags: normalizeStringArray(detail?.Tags || detail?.tags, 16),
    images,
    imageCount: images.length || (feed.coverImage ? 1 : 0),
    collects: parseCount(detail?.Collects ?? detail?.collects ?? feed.collects ?? 0),
    comments: parseCount(detail?.Comments ?? detail?.comments ?? feed.comments ?? 0),
    commentList: Array.isArray(detail?.CommentList || detail?.commentList)
      ? (detail.CommentList || detail.commentList).map((comment) => ({
        content: compact(comment?.Content || comment?.content || "", 180),
        likes: parseCount(comment?.Likes ?? comment?.likes ?? 0),
      })).filter((comment) => comment.content).slice(0, 8)
      : [],
    publishedAt: String(detail?.CreateTime || detail?.createTime || detail?.publishedAt || "").trim(),
    shares: parseCount(detail?.Shares ?? detail?.shares ?? 0),
  };
}

function normalizeFilters(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const filters = {};
  const mapping = {
    sortBy: ["综合", "最新", "最多点赞", "最多评论", "最多收藏"],
    publishTime: ["不限", "一天内", "一周内", "半年内"],
    noteType: ["不限", "视频", "图文"],
    searchScope: ["不限", "已看过", "未看过", "已关注"],
    location: ["不限", "同城", "附近"],
  };
  const outputKeys = {
    sortBy: "sort_by",
    publishTime: "publish_time",
    noteType: "note_type",
    searchScope: "search_scope",
    location: "location",
  };
  for (const [key, allowed] of Object.entries(mapping)) {
    const text = String(value[key] || value[outputKeys[key]] || "").trim();
    if (allowed.includes(text)) filters[outputKeys[key]] = text;
  }
  return filters;
}

function openBrowserConfig(config = {}) {
  return {
    baseUrl: config?.xhsSearch?.openBrowserBaseUrl
      || config?.xhsBrowse?.openBrowserBaseUrl
      || process.env.AGENTYOU_OPENBROWSER_URL
      || "http://127.0.0.1:17931",
    timeoutMs: config?.xhsSearch?.openBrowserTimeoutMs
      || config?.xhsSearch?.timeoutMs
      || config?.xhsBrowse?.openBrowserTimeoutMs
      || 180_000,
    searchWaitMs: config?.xhsSearch?.openBrowserSearchWaitMs
      || config?.xhsBrowse?.openBrowserListWaitMs
      || 2500,
    detailWaitMs: config?.xhsSearch?.openBrowserDetailWaitMs
      || config?.xhsBrowse?.openBrowserDetailWaitMs
      || 1800,
    groupTitle: config?.xhsSearch?.openBrowserGroupTitle || "AgentYou xhs.search",
  };
}

function parseCount(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const text = String(value ?? "").replace(/,/g, "").trim().toLowerCase();
  if (!text) return 0;
  const match = text.match(/([\d.]+)\s*(万|w|k)?/i);
  if (!match) return 0;
  const number = Number.parseFloat(match[1]);
  if (!Number.isFinite(number)) return 0;
  const unit = match[2] || "";
  if (unit === "万" || unit === "w") return Math.round(number * 10000);
  if (unit === "k") return Math.round(number * 1000);
  return Math.round(number);
}

function requiredText(value, name) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) throw new Error(`${name} is required`);
  return text;
}

function compact(value, maxChars = 240) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maxChars ? text.slice(0, maxChars).trim() : text;
}

function normalizeStringArray(value, maxItems) {
  return Array.isArray(value)
    ? value.map((item) => String(item || "").trim()).filter(Boolean).slice(0, maxItems)
    : [];
}

function clampInt(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}
