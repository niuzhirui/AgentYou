import { fetchWithLocalBypass } from "../core/net/proxy.mjs";

export const ZHIHU_SEARCH_CAPABILITY_DESCRIPTORS = [
  {
    id: "zhihu.search",
    owner: "zhihu",
    title: "Search Zhihu",
    description: "Search Zhihu through the official API, with local OpenBrowser as a fallback.",
    visibility: "model",
    sideEffect: "read",
    chat: {
      kind: "simple",
      order: 40,
      brief: "搜索知乎。用户要求搜索新闻、科技、技术问题等时使用；input.query 写搜索关键词。",
    },
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1 },
        maxResults: { type: "number", minimum: 1, maximum: 8 },
        detailLimit: { type: "number", minimum: 0, maximum: 2 },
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
      },
    },
  },
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function registerZhihuSearchCapabilities(registry, { config, fetchFn = fetchWithLocalBypass, openBrowserFetchFn } = {}) {
  if (config?.zhihuSearch?.enabled === false) return registry;
  registry.register({
    ...ZHIHU_SEARCH_CAPABILITY_DESCRIPTORS[0],
    handler: async ({ input }) => searchZhihu({
      input,
      config,
      fetchFn,
      openBrowserFetchFn: openBrowserFetchFn || fetchFn,
    }),
  });
  return registry;
}

export async function searchZhihu({
  input = {},
  config = {},
  fetchFn = fetchWithLocalBypass,
  openBrowserFetchFn = fetchFn,
} = {}) {
  const query = requiredText(input.query, "query").slice(0, 100);
  const maxResults = clampInt(input.maxResults, 8, 1, 8);

  // Try official API first if accessSecret is configured
  const accessSecret = config?.zhihu?.accessSecret || "";
  let officialApiError = "";
  if (accessSecret) {
    try {
      const { searchZhihuApi } = await import("./zhihu-api.mjs");
      const apiItems = await searchZhihuApi({
        query,
        accessSecret,
        limit: maxResults,
        timeoutMs: config?.zhihuSearch?.timeoutMs,
        fetchFn,
      });
      if (apiItems.length > 0) {
        return {
          ok: true,
          query,
          source: "zhihu-api",
          count: apiItems.length,
          results: apiItems.map((item) => ({
            id: item.id,
            type: item.type,
            title: item.title,
            content: item.content.slice(0, 2000),
            author: item.author,
            url: item.url,
            voteupCount: item.voteupCount,
            commentCount: item.commentCount,
          })),
        };
      }
    } catch (error) {
      officialApiError = String(error?.message || error).slice(0, 300);
    }
  }

  // OpenBrowser fallback
  const detailLimit = clampInt(input.detailLimit ?? config?.zhihuSearch?.detailLimit, 2, 0, 2);
  const detailContentMaxChars = clampInt(input.detailContentMaxChars ?? config?.zhihuSearch?.detailContentMaxChars, 2500, 500, 6000);
  const openBrowser = openBrowserConfig(config);
  const raw = await callOpenBrowser({
    ...openBrowser,
    endpoint: "/zhihu/search",
    fetchFn: openBrowserFetchFn,
    body: {
      query,
      limit: maxResults,
      active: false,
      timeoutMs: openBrowser.timeoutMs,
      waitMs: openBrowser.searchWaitMs,
      groupTitle: openBrowser.groupTitle,
    },
  });
  const result = raw?.result || raw;
  const sourceItems = Array.isArray(result?.items)
    ? result.items
    : Array.isArray(result?.results)
      ? result.results
      : Array.isArray(raw)
        ? raw
        : [];
  const results = sourceItems.map(normalizeZhihuItem)
    .filter((item) => item.title || item.content || item.url)
    .slice(0, maxResults);
  const detailedResults = await enrichTopDetails({
    results,
    detailLimit,
    detailContentMaxChars,
    openBrowser,
    fetchFn: openBrowserFetchFn,
  });
  return {
    ok: true,
    query,
    source: "openbrowser-zhihu",
    fallbackFrom: officialApiError ? "zhihu-api" : null,
    officialApiError: officialApiError || null,
    count: detailedResults.length,
    results: detailedResults,
  };
}

async function enrichTopDetails({ results, detailLimit, detailContentMaxChars, openBrowser, fetchFn }) {
  if (!detailLimit) return results;
  const top = results.slice(0, detailLimit);
  const enriched = await Promise.all(top.map((item) => enrichZhihuDetail({
    item,
    detailContentMaxChars,
    openBrowser,
    fetchFn,
  })));
  return [
    ...enriched,
    ...results.slice(detailLimit),
  ];
}

async function enrichZhihuDetail({ item, detailContentMaxChars, openBrowser, fetchFn }) {
  const target = parseZhihuTarget(item.url);
  if (!target) return item;
  try {
    if (target.type === "article") {
      const raw = await callOpenBrowser({
        ...openBrowser,
        endpoint: "/zhihu/article",
        fetchFn,
        body: {
          url: item.url,
          active: false,
          timeoutMs: openBrowser.timeoutMs,
          groupTitle: openBrowser.groupTitle,
        },
      });
      return {
        ...item,
        ...normalizeArticleDetail(raw, detailContentMaxChars),
      };
    }
    if (target.type === "question") {
      const raw = await callOpenBrowser({
        ...openBrowser,
        endpoint: "/zhihu/question",
        fetchFn,
        body: {
          id: target.questionId,
          limit: 2,
          active: false,
          timeoutMs: openBrowser.timeoutMs,
          groupTitle: openBrowser.groupTitle,
        },
      });
      return {
        ...item,
        ...normalizeQuestionDetail(raw, {
          answerId: target.answerId,
          detailContentMaxChars,
        }),
      };
    }
  } catch (error) {
    return {
      ...item,
      detailError: String(error?.message || error).slice(0, 300),
    };
  }
  return item;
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

function normalizeZhihuItem(raw) {
  const target = raw?.target || raw?.object || raw;
  const excerpt = raw?.excerpt || raw?.highlight || target?.excerpt || target?.content || target?.summary || "";
  return {
    id: String(raw?.id || target?.id || target?.questionId || target?.answerId || "").trim(),
    type: compact(raw?.type || target?.type || target?.contentType || "", 40),
    title: compact(raw?.title || target?.title || target?.questionTitle || "", 180),
    content: compact(raw?.content || raw?.summary || excerpt, 900),
    author: compact(raw?.author || raw?.authorName || target?.author?.name || target?.authorName || "", 80),
    url: String(raw?.url || target?.url || target?.link || "").trim(),
    voteupCount: parseCount(raw?.voteupCount ?? raw?.voteup_count ?? target?.voteupCount ?? target?.voteup_count ?? 0),
    commentCount: parseCount(raw?.commentCount ?? raw?.comment_count ?? target?.commentCount ?? target?.comment_count ?? 0),
    createdAt: String(raw?.createdAt || raw?.created_at || target?.createdAt || target?.created_at || "").trim(),
    updatedAt: String(raw?.updatedAt || raw?.updated_at || target?.updatedAt || target?.updated_at || "").trim(),
  };
}

function normalizeArticleDetail(raw, maxChars) {
  const detail = raw?.result || raw;
  const content = compactDetail(detail?.contentText || htmlToText(detail?.contentHtml), maxChars);
  return {
    detailSource: "zhihu.article",
    detailTitle: compact(detail?.title || detail?.pageTitle || "", 180),
    detailAuthor: compact(detail?.author || "", 80),
    detailPublishedAt: String(detail?.publishTime || "").trim(),
    detailContent: content.text,
    detailTruncated: content.truncated,
    detailUrl: String(detail?.url || "").trim(),
    detailImageCount: Array.isArray(detail?.imageUrls) ? detail.imageUrls.length : 0,
  };
}

function normalizeQuestionDetail(raw, { answerId, detailContentMaxChars }) {
  const detail = raw?.result || raw;
  const answers = Array.isArray(detail?.answers) ? detail.answers : [];
  const answer = answers.find((item) => String(item?.answerId || "") === String(answerId || "")) || answers[0] || {};
  const content = compactDetail(htmlToText(answer?.content), detailContentMaxChars);
  return {
    detailSource: "zhihu.question",
    detailTitle: compact(detail?.questionTitle || detail?.title || "", 180),
    detailAuthor: compact(answer?.author || "", 80),
    detailContent: content.text,
    detailTruncated: content.truncated,
    detailUrl: String(answer?.url || detail?.url || "").trim(),
    detailVoteupCount: parseCount(answer?.votes ?? 0),
    detailCommentCount: parseCount(answer?.comments ?? 0),
  };
}

function parseZhihuTarget(url) {
  let parsed = null;
  try {
    parsed = new URL(String(url || ""));
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const articleMatch = parsed.pathname.match(/^\/p\/([^/]+)/);
  if (host === "zhuanlan.zhihu.com" && articleMatch) {
    return { type: "article", articleId: articleMatch[1] };
  }
  const questionMatch = parsed.pathname.match(/^\/question\/(\d+)(?:\/answer\/(\d+))?/);
  if (host.endsWith("zhihu.com") && questionMatch) {
    return { type: "question", questionId: questionMatch[1], answerId: questionMatch[2] || "" };
  }
  return null;
}

function compactDetail(value, maxChars) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return {
    text: text.length > maxChars ? text.slice(0, maxChars).trim() : text,
    truncated: text.length > maxChars,
  };
}

function htmlToText(value) {
  return decodeHtmlEntities(String(value || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " "));
}

function decodeHtmlEntities(value) {
  return String(value || "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'");
}

function openBrowserConfig(config = {}) {
  return {
    baseUrl: config?.zhihuSearch?.openBrowserBaseUrl
      || config?.zhihuSummary?.openBrowserBaseUrl
      || process.env.AGENTYOU_OPENBROWSER_URL
      || "http://127.0.0.1:17931",
    timeoutMs: config?.zhihuSearch?.openBrowserTimeoutMs
      || config?.zhihuSearch?.timeoutMs
      || config?.zhihuSummary?.openBrowserTimeoutMs
      || 180_000,
    searchWaitMs: config?.zhihuSearch?.openBrowserSearchWaitMs
      || config?.zhihuSummary?.openBrowserSearchWaitMs
      || 800,
    groupTitle: config?.zhihuSearch?.openBrowserGroupTitle || "AgentYou zhihu.search",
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

function clampInt(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}
