import path from "node:path";

import { appendTextFile, readTextIfExists, writeJsonFile } from "../../../core/storage/text-file.mjs";
import { paths } from "../../../core/config/project-paths.mjs";
import { beijingDateKey, beijingMinuteStamp } from "../../../core/time/beijing-time.mjs";
import { parseJsonPayload } from "../../../core/model-output/message-parser.mjs";
import { createProvider } from "../../../providers/provider.mjs";
import { userTextMessage } from "../../../providers/prompt-messages.mjs";
import { loadPersona, renderPersonaInstructions } from "../../base/load-persona.mjs";

const WEEKDAY_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  weekday: "short",
});
const VALID_TIME_OPTIONS = ["上午", "中午", "下午", "傍晚", "晚上", "夜里"];
const TIME_OPTION_ORDER = new Map(VALID_TIME_OPTIONS.map((value, index) => [value, index]));
const XHS_WRITER_TIMEOUT_MS = 600_000;
const NON_TARGET_DAY_REPLACEMENTS = [
  [/工作日晚上/g, "今天晚上"],
  [/今天早上/g, "上午"],
  [/今天上午/g, "上午"],
  [/今天中午/g, "中午"],
  [/今天下午/g, "下午"],
  [/今天傍晚/g, "傍晚"],
  [/今天晚上|今晚/g, "晚上"],
  [/最近|近期|这周末|本周末|这周|本周|周末|明后天|明天|后天|下次|以后|有空|改天|哪天|将来|未来|过几天/g, "今天"],
];

function compact(value, maxChars = 1800) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maxChars ? text.slice(0, maxChars).trim() : text;
}

function uniqueStrings(values) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    const text = String(value || "").trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
  }
  return result;
}

function normalizeTodayLanguage(value) {
  let text = compact(value, 500);
  for (const [pattern, replacement] of NON_TARGET_DAY_REPLACEMENTS) {
    text = text.replace(pattern, replacement);
  }
  return text.replace(/今天今天/g, "今天").replace(/\s+/g, " ").trim();
}

function normalizeLifeFragment(value) {
  return normalizeTodayLanguage(value)
    .replace(/今天/g, "")
    .replace(/(?:今天)?(?:上午|中午|下午|傍晚|晚上|夜里)(?:的时候|时)?/g, "")
    .replace(/^[，,、\s]+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function appendMindToFragment(fragment, item) {
  const mind = normalizeLifeFragment(item?.mind_seed || item?.mindSeed || item?.mind || "");
  if (!mind || fragment.includes(mind)) return fragment;
  return `${fragment} ${mind}`.trim();
}

function normalizeTimeToken(value) {
  const text = normalizeTodayLanguage(value);
  if (/早上|早餐|上午|今早/.test(text)) return "上午";
  if (/中午|午饭|午餐|午间/.test(text)) return "中午";
  if (/午后|下午|下午茶/.test(text)) return "下午";
  if (/傍晚|黄昏|下班前后|日落/.test(text)) return "傍晚";
  if (/晚上|晚饭|晚餐|夜景|夜宵/.test(text)) return "晚上";
  if (/夜里|深夜|睡前|凌晨/.test(text)) return "夜里";
  return "";
}

function inferTimeOptions(text, id = "") {
  const value = `${text} ${id}`;
  if (/早餐|起床|床上|轻食|面膜|早/.test(value)) return ["上午", "中午"];
  if (/午饭|午餐|咖啡|下午茶/.test(value)) return ["中午", "下午"];
  if (/合作|需求|商务|表格|回款|风险|盘点|工作|素材|方案|剪|修图|文案|数据/.test(value)) return ["上午", "下午"];
  if (/练|舞蹈|镜子|直拍|表情管理/.test(value)) return ["上午", "下午", "傍晚", "晚上"];
  if (/拍|照片|小视频|路演|商场|展|城市|夜景|玻璃|灯光/.test(value)) return ["下午", "傍晚", "晚上"];
  if (/吃|饭|餐厅|刺身|三文鱼|火锅|烤肉|居酒屋|烧鸟|乌冬|自助|吧台|梅酒/.test(value)) {
    return ["中午", "傍晚", "晚上"];
  }
  if (/查|搜|整理|收藏|路线|清单|对比|价格|交通|攻略|备忘录/.test(value)) return ["中午", "下午", "傍晚"];
  if (/泡|洗浴|泳池|蒸|肩颈|放松/.test(value)) return ["下午", "傍晚", "晚上", "夜里"];
  if (/综艺|剧|影视|片段|沙发|睡前/.test(value)) return ["下午", "晚上", "夜里"];
  const fallback = [
    ["上午", "下午"],
    ["中午", "下午"],
    ["下午", "傍晚"],
    ["傍晚", "晚上"],
    ["晚上", "夜里"],
  ];
  const index = Math.abs(hashString(value)) % fallback.length;
  return fallback[index];
}

function hashString(value) {
  let hash = 0;
  for (const char of String(value || "")) {
    hash = ((hash << 5) - hash) + char.charCodeAt(0);
    hash |= 0;
  }
  return hash;
}

function normalizeTimeOptions(item, lifeFragment) {
  const raw = [
    ...(Array.isArray(item?.time_options) ? item.time_options : []),
    ...(Array.isArray(item?.timeOptions) ? item.timeOptions : []),
    item?.time_hint,
    item?.timeHint,
  ];
  const explicit = raw
    .flatMap((value) => String(value || "").split(/[、,，/]|或|和/))
    .map(normalizeTimeToken)
    .filter((value) => VALID_TIME_OPTIONS.includes(value));
  const inferred = inferTimeOptions(lifeFragment, item?.id);
  return uniqueStrings([...explicit, ...inferred])
    .sort((a, b) => TIME_OPTION_ORDER.get(a) - TIME_OPTION_ORDER.get(b))
    .slice(0, 4);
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

function normalizeStringArray(value, maxItems = 16) {
  return Array.isArray(value)
    ? value.map((item) => String(item || "").trim()).filter(Boolean).slice(0, maxItems)
    : [];
}

function addAnchor(anchors, value) {
  const text = String(value || "")
    .replace(/#|话题|\[.*?\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || text.length < 2 || text.length > 40) return;
  if (/^(日常|美食|推荐|攻略|生活|拍照|来拍照了|好看的|正在追的)$/.test(text)) return;
  anchors.add(text);
}

function extractSourceAnchors(detail) {
  const anchors = new Set();
  addAnchor(anchors, detail?.title);
  for (const tag of normalizeStringArray(detail?.tags || detail?.Tags, 20)) addAnchor(anchors, tag);
  const text = [
    detail?.title,
    detail?.content || detail?.Content || detail?.desc || detail?.text,
    ...(Array.isArray(detail?.commentsSample) ? detail.commentsSample : []),
  ].join(" ");
  for (const match of text.matchAll(/《([^》]{2,30})》/g)) addAnchor(anchors, match[1]);
  for (const match of text.matchAll(/\b[A-Za-z0-9][A-Za-z0-9+&＆.\-]{1,18}\b/g)) addAnchor(anchors, match[0]);
  for (const match of text.matchAll(/\d+(?:\.\d+)?\s*(?:%|元|块|H|h|小时|公里|米|层|桌|年|月|日|号线|A口|\+)/g)) addAnchor(anchors, match[0]);
  for (const match of text.matchAll(/[\u4e00-\u9fffA-Za-z0-9+＆·-]{2,18}(?:店|中心|馆|屋|台|池|房|浴|蒸|啤酒|饭|面|肉|鱼|虾|蟹|粥|糖水|菠萝|鱿鱼须|猪排|酸梅酱|TACO|芭菲|刺身|车厘子|黄油啤酒|鹅肝饭|乌冬面|三文鱼|烧鸟|鸡腿肉|烤菠萝|杨枝甘露|高压氧|光疗|盐浴)/g)) {
    addAnchor(anchors, match[0]);
  }
  return [...anchors].slice(0, 12);
}

export function simplifyXhsDetail(detail) {
  return {
    id: String(detail?.id || detail?.noteId || detail?.ID || "").trim(),
    title: compact(detail?.title || detail?.Title || "", 180),
    content: compact(detail?.content || detail?.Content || detail?.desc || detail?.text || "", 1800),
    author: compact(detail?.author || detail?.Author || detail?.nickname || "", 80),
    likes: parseCount(detail?.likes ?? detail?.Likes ?? 0),
    collects: parseCount(detail?.collects ?? detail?.Collects ?? 0),
    comments: parseCount(detail?.comments ?? detail?.Comments ?? 0),
    tags: normalizeStringArray(detail?.tags || detail?.Tags, 16),
    publishedAt: String(detail?.publishedAt || detail?.CreateTime || detail?.createTime || "").trim(),
    collectorSource: String(detail?.collectorSource || detail?.collector_source || "").trim(),
    query: String(detail?.query || "").trim(),
    category: String(detail?.category || "").trim(),
    meal_slot: String(detail?.meal_slot || detail?.mealSlot || "").trim(),
    commentsSample: Array.isArray(detail?.commentList || detail?.CommentList)
      ? (detail.commentList || detail.CommentList)
        .map((comment) => compact(comment?.content || comment?.Content || "", 180))
        .filter(Boolean)
        .slice(0, 3)
      : [],
    source_anchors: normalizeStringArray(detail?.source_anchors || detail?.sourceAnchors, 12).length
      ? normalizeStringArray(detail?.source_anchors || detail?.sourceAnchors, 12)
      : extractSourceAnchors(detail),
    url: String(detail?.url || detail?.URL || "").trim(),
  };
}

function normalizeInputDetails(value) {
  const source = Array.isArray(value)
    ? value
    : Array.isArray(value?.details)
      ? value.details
      : Array.isArray(value?.sourceDetails)
        ? value.sourceDetails
      : Array.isArray(value?.items)
        ? value.items
        : Array.isArray(value?.results)
          ? value.results
          : [];
  return source.map(simplifyXhsDetail).filter((item) => item.id || item.title || item.content || item.url);
}

function labelForDateKey(dateKey, fallbackDate = new Date()) {
  if (!dateKey) return `${beijingDateKey(fallbackDate)} ${WEEKDAY_FORMATTER.format(fallbackDate)}`;
  const [year, month, day] = String(dateKey).split("-").map(Number);
  const date = Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)
    ? new Date(Date.UTC(year, month - 1, day, 12, 0, 0))
    : fallbackDate;
  return `${dateKey} ${WEEKDAY_FORMATTER.format(date)}`;
}

function resolveTarget({ targetDate, targetDay, now }) {
  const dateKey = String(targetDate || "").trim() || beijingDateKey(now);
  const label = String(targetDay || "").trim() || labelForDateKey(dateKey, now);
  return { dateKey, label };
}

function renderPrompt({ nowText, targetDay, details }) {
  return [
    `当前北京时间：${nowText}`,
    "",
    "【目标日期】",
    targetDay,
    "",
    "【XHS原始内容】",
    JSON.stringify(details, null, 2),
  ].join("\n");
}

function sourceKeyForIndex(index) {
  return `xhs_${String(index + 1).padStart(2, "0")}`;
}

function detailForWriter(detail, index) {
  return {
    source_key: sourceKeyForIndex(index),
    title: detail.title,
    content: detail.content,
    author: detail.author,
    likes: detail.likes,
    collects: detail.collects,
    comments: detail.comments,
    tags: detail.tags,
    publishedAt: detail.publishedAt,
    commentsSample: detail.commentsSample,
    source_anchors: detail.source_anchors,
    collectorSource: detail.collectorSource,
    query: detail.query,
    category: detail.category,
    meal_slot: detail.meal_slot,
  };
}

function detailsForWriter(details) {
  return details.map(detailForWriter);
}

function normalizeWriterItem(item, resolvedId = undefined) {
  const id = String(resolvedId === undefined ? item?.id || "" : resolvedId).trim();
  const baseFragment = normalizeLifeFragment(item?.life_fragment || item?.lifeFragment || item?.content || item?.text || "");
  const lifeFragment = appendMindToFragment(baseFragment, item);
  if (!id) return null;
  if (!lifeFragment) return null;
  const timeOptions = normalizeTimeOptions(item, lifeFragment);
  return {
    id,
    time_hint: timeOptions.join("/"),
    time_options: timeOptions,
    source_anchors: normalizeStringArray(item?.source_anchors || item?.sourceAnchors, 12),
    life_fragment: lifeFragment,
  };
}

function normalizeWriterSourceKey(item) {
  return String(item?.source_key || item?.sourceKey || "").trim();
}

function normalizeItems(parsed) {
  return (Array.isArray(parsed?.items) ? parsed.items : [])
    .map((item) => normalizeWriterItem(item))
    .filter(Boolean);
}

function normalizeGeneratedItems(parsed, sourceByKey) {
  return (Array.isArray(parsed?.items) ? parsed.items : [])
    .map((item) => {
      const sourceKey = normalizeWriterSourceKey(item);
      const source = sourceByKey.get(sourceKey);
      const normalized = normalizeWriterItem(item, source?.id || "");
      return normalized ? { ...normalized, source_key: sourceKey } : null;
    })
    .filter(Boolean);
}

export function toXhsKeeperCandidates(items) {
  return (Array.isArray(items) ? items : [])
    .map((item) => normalizeWriterItem(item))
    .filter(Boolean)
    .map((item) => ({
      source: "xhs",
      source_id: item.id,
      time_hint: item.time_hint,
      time_options: item.time_options,
      source_anchors: item.source_anchors,
      life_fragment: item.life_fragment,
    }));
}

function attachSourceAnchors(items, details) {
  const byId = new Map(details.map((detail) => [detail.id, detail.source_anchors || []]));
  return items.map((item) => ({
    ...item,
    source_anchors: normalizeStringArray(item.source_anchors, 12).length
      ? normalizeStringArray(item.source_anchors, 12)
      : normalizeStringArray(byId.get(item.id), 12),
  }));
}

function findMissingSourceIds(details, items) {
  const itemIds = new Set(items.map((item) => item.id).filter(Boolean));
  return uniqueStrings(details.map((detail) => detail.id).filter(Boolean))
    .filter((id) => !itemIds.has(id));
}

async function generateWriterItems({ provider, instructions, persona, nowText, targetDay, details }) {
  const writerDetails = detailsForWriter(details);
  const sourceByKey = new Map(writerDetails.map((detail, index) => [detail.source_key, details[index]]));
  const result = await provider.generateText({
    purpose: "life-xhs-writer",
    instructions: [
      "Generate AgentYou XHS life candidates. Output only JSON.",
      instructions.trim(),
      renderPersonaInstructions(persona),
    ].filter(Boolean).join("\n\n"),
    input: [userTextMessage(renderPrompt({
      nowText,
      targetDay,
      details: writerDetails,
    }))],
    maxTokens: 5000,
    timeoutMs: XHS_WRITER_TIMEOUT_MS,
  });
  if (!result.ok) throw new Error(result.error || "xhs writer provider failed.");
  const parsed = parseJsonPayload(result.text);
  if (!parsed) throw new Error(`xhs writer returned non-JSON output: ${String(result.text || "").slice(0, 200)}`);
  return {
    result,
    items: attachSourceAnchors(normalizeGeneratedItems(parsed, sourceByKey), details),
  };
}

function mergeWriterItems(items, refillItems) {
  const byId = new Map();
  for (const item of [...items, ...refillItems]) {
    if (!item?.id || byId.has(item.id)) continue;
    byId.set(item.id, item);
  }
  return [...byId.values()];
}

export async function runXhsWriter({ provider = null, details = [], now = new Date(), targetDate = null, targetDay = null, reason = "manual", dryRun = false } = {}) {
  const normalizedDetails = normalizeInputDetails(details);
  if (normalizedDetails.length === 0) {
    return {
      ok: true,
      type: "xhs-writer",
      skipped: true,
      reason: "empty-details",
      items: [],
      keeperCandidates: [],
    };
  }
  const target = resolveTarget({ targetDate, targetDay, now });
  provider ||= await createProvider();
  const [persona, instructions] = await Promise.all([
    loadPersona(),
    readTextIfExists(path.join(paths.prompts, "memory", "daily", "xhs_writer.md")),
  ]);
  const nowText = beijingMinuteStamp(now);
  const generated = await generateWriterItems({
    provider,
    instructions,
    persona,
    nowText,
    targetDay: target.label,
    details: normalizedDetails,
  });
  const generationResults = [generated.result];
  let items = generated.items;
  let missingIds = findMissingSourceIds(normalizedDetails, items);
  const warnings = [];
  if (missingIds.length) {
    const missingDetails = normalizedDetails.filter((detail) => missingIds.includes(detail.id));
    const refill = await generateWriterItems({
      provider,
      instructions,
      persona,
      nowText,
      targetDay: target.label,
      details: missingDetails,
    });
    generationResults.push(refill.result);
    items = mergeWriterItems(items, refill.items);
    missingIds = findMissingSourceIds(normalizedDetails, items);
  }
  if (missingIds.length) {
    warnings.push(`xhs writer omitted ${missingIds.length}/${normalizedDetails.length} source items after refill: ${missingIds.slice(0, 8).join(", ")}`);
  }
  const keeperCandidates = toXhsKeeperCandidates(items);
  const durationMs = generationResults.reduce((sum, item) => sum + Number(item.durationMs || 0), 0);
  const record = {
    version: 2,
    generatedAt: new Date().toISOString(),
    targetDate: target.dateKey,
    targetDay: target.label,
    reason,
    provider: generationResults[0].provider,
    durationMs,
    sourceCount: normalizedDetails.length,
    sourceDetails: normalizedDetails,
    items,
    keeperCandidates,
    warnings,
    runDir: generationResults.map((item) => item.runDir).filter(Boolean).join(";"),
  };
  if (!dryRun) {
    await writeJsonFile(paths.lifeXhsCandidates, record);
    await appendTextFile(paths.lifeXhsCandidateHistory, `${JSON.stringify(record)}\n`);
  }
  return {
    ok: true,
    type: "xhs-writer",
    dryRun,
    targetDate: target.dateKey,
    targetDay: target.label,
    skipped: false,
    provider: generationResults[0].provider,
    durationMs,
    sourceCount: normalizedDetails.length,
    items,
    keeperCandidates,
    warnings,
    output: { messages: [`xhs writer: ${keeperCandidates.length}/${normalizedDetails.length} candidates generated`], actions: [], stateUpdates: [] },
    runDir: generationResults.map((item) => item.runDir).filter(Boolean).join(";"),
  };
}
