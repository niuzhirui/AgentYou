import { fetchWithLocalBypass } from "../core/net/proxy.mjs";

const ZHIHU_API_BASE = "https://developer.zhihu.com/api/v1/content";

function unixTimestamp() {
  return Math.floor(Date.now() / 1000);
}

/**
 * 调用知乎开放平台 API
 * @param {{ endpoint: string, params?: Record<string,string>, accessSecret: string, timeoutMs?: number, fetchFn?: Function }} options
 */
export async function callZhihuApi({
  endpoint,
  params = {},
  accessSecret,
  timeoutMs = 30000,
  fetchFn = fetchWithLocalBypass,
} = {}) {
  if (!accessSecret) throw new Error("zhihu accessSecret is required for official API");

  const url = new URL(`${ZHIHU_API_BASE}/${endpoint}`);
  for (const [key, value] of Object.entries(params)) {
    if (value != null) url.searchParams.set(key, String(value));
  }

  const ts = unixTimestamp();
  const response = await fetchFn(url.toString(), {
    method: "GET",
    headers: {
      "Authorization": `Bearer ${accessSecret}`,
      "X-Request-Timestamp": String(ts),
      "Content-Type": "application/json; charset=utf-8",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`zhihu API ${endpoint} returned non-JSON: ${text.slice(0, 300)}`);
  }

  if (!response.ok) {
    throw new Error(`zhihu API ${endpoint} HTTP ${response.status}: ${payload.Message || text.slice(0, 300)}`);
  }
  if (payload.Code !== 0) {
    throw new Error(`zhihu API ${endpoint} error ${payload.Code}: ${payload.Message || "unknown"}`);
  }

  return payload.Data;
}

/**
 * 搜索知乎内容
 */
export async function searchZhihuApi({ query, accessSecret, limit = 5, timeoutMs, fetchFn } = {}) {
  const data = await callZhihuApi({
    endpoint: "zhihu_search",
    params: { Query: query, Count: limit },
    accessSecret,
    timeoutMs,
    fetchFn,
  });

  const items = Array.isArray(data?.Items) ? data.Items : [];
  return items.slice(0, limit).map(normalizeSearchItem);
}

function normalizeSearchItem(item) {
  return {
    id: String(item.ContentID || "").trim(),
    type: String(item.ContentType || "").toLowerCase(),
    title: String(item.Title || "").trim(),
    content: String(item.ContentText || "").trim(),
    url: String(item.Url || "").trim(),
    author: String(item.AuthorName || "").trim(),
    authorAvatar: String(item.AuthorAvatar || "").trim(),
    authorBadge: String(item.AuthorBadgeText || "").trim(),
    voteupCount: Number.isFinite(Number(item.VoteUpCount)) ? Number(item.VoteUpCount) : 0,
    commentCount: Number.isFinite(Number(item.CommentCount)) ? Number(item.CommentCount) : 0,
    editTime: Number.isFinite(Number(item.EditTime)) ? Number(item.EditTime) : 0,
    rankingScore: Number.isFinite(Number(item.RankingScore)) ? Number(item.RankingScore) : 0,
  };
}
