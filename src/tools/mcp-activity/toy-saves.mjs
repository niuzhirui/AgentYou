import { beijingIsoLike } from "../../core/time/beijing-time.mjs";
import { paths } from "../../core/config/project-paths.mjs";
import { readJsonIfExists, writeJsonFile } from "../../core/storage/text-file.mjs";
import { MCP_ACTIVITY_PLAYER_ID } from "./sources.mjs";

const DEFAULT_PLAYER_ID = MCP_ACTIVITY_PLAYER_ID;
const TOY_SAVES_VERSION = 2;
const SAVE_STATES = new Set(["unknown", "present", "absent"]);

export async function readToySaves(filePath = paths.mcpToySaves) {
  const raw = await readJsonIfExists(filePath, null);
  return normalizeToySaves(raw);
}

export async function writeToySaves(saves, filePath = paths.mcpToySaves) {
  const normalized = normalizeToySaves(saves);
  await writeJsonFile(filePath, normalized);
  return normalized;
}

export function normalizeToySaves(value) {
  const root = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const gamesIn = root.games && typeof root.games === "object" && !Array.isArray(root.games)
    ? root.games
    : {};
  const games = {};
  for (const [key, entry] of Object.entries(gamesIn)) {
    const normalized = normalizeSaveEntry(entry, key);
    if (normalized) games[normalized.game] = normalized;
  }
  return { version: TOY_SAVES_VERSION, games };
}

function cleanSaveText(value, maxChars = Infinity) {
  const text = String(value || "")
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, "")
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
  const max = Number.isFinite(Number(maxChars)) ? Math.max(0, Number(maxChars)) : Infinity;
  if (!Number.isFinite(max) || Array.from(text).length <= max) return text;
  return Array.from(text).slice(0, max).join("").trim();
}

function cleanHints(value) {
  if (Array.isArray(value)) return value.map(cleanHints);
  if (!value || typeof value !== "object") {
    return typeof value === "string" ? cleanSaveText(value) : value;
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cleanHints(item)]));
}

export function resolveToySaveForActivity(input = {}, saves = null) {
  const game = inferGameKey(input);
  if (!game) return null;
  const entry = saves?.games?.[game] || null;
  if (!entry) {
    return {
      game,
      state: "unknown",
      exists: false,
      playerId: DEFAULT_PLAYER_ID,
      summary: "",
      lastAt: "",
      hints: {},
    };
  }
  const state = SAVE_STATES.has(entry.state) ? entry.state : "unknown";
  return {
    game,
    state,
    exists: state === "present",
    playerId: entry.playerId || DEFAULT_PLAYER_ID,
    summary: entry.summary || "",
    lastAt: entry.lastAt || "",
    hints: entry.hints || {},
  };
}

export function renderToySaveGoalHint(save, { allowNewSave = false } = {}) {
  if (!save?.game) return "";
  const playerId = save.playerId || DEFAULT_PLAYER_ID;
  if (save.exists) {
    const summary = save.summary ? `上次进度：${save.summary}。` : "";
    if (allowNewSave) {
      return [
        `已有 ${save.game} 存档，player_id=${playerId}。`,
        summary,
        "原始请求明确要求新开存档，本轮允许开一次新档；开档后继续使用同一 player_id，不能重复重开。",
      ].filter(Boolean).join("");
    }
    return [
      `已有 ${save.game} 存档，player_id=${playerId}。`,
      summary,
      "必须用同一 player_id 继续玩，禁止 new / eco_new / new_game 开新局；先查看状态再推进一小段。",
    ].filter(Boolean).join("");
  }
  if (save.state === "absent") {
    return [
      `服务端已确认 ${save.game} 当前没有进行中的存档，固定 player_id=${playerId}。`,
      "可以按原始请求开一次新局；开局后全程使用同一 player_id，不能重复重开。",
    ].join("");
  }
  return [
    `尚不确定 ${save.game} 是否有服务端存档，固定 player_id=${playerId}。`,
    "先用 status/observe/look 查询服务端；确认没有存档后才开一次新局，并全程使用同一 player_id。",
  ].join("");
}

export function activityRequestsNewSave({ task = {}, input = {} } = {}) {
  const text = `${input.goal || ""} ${task.requestText || ""}`;
  const blocksNewSave = /(?:不要|别|无需|不需要|不想|禁止)(?:再)?(?:.{0,8})(?:开|开始)?(?:新档|新局|新游戏|从头开始|重新开始|重开|重置存档|(?:一)?个新的(?:存档|档|局|游戏)?)|(?:don't|do\s+not)\s+(?:start\s+over|new\s+(?:game|save)|reset)/i.test(text);
  const conditionalNewSave = /(?:除非|只有|仅当|仅在)(?:.{0,12})(?:开|开始)?(?:新档|新局|新游戏|从头开始|重新开始|重开|重置存档|(?:一)?个新的(?:存档|档|局|游戏)?)/i.test(text);
  if (blocksNewSave || conditionalNewSave) return false;
  return /新档|新局|新游戏|另一个存档|从头开始|重新开始|重开|重置存档|开(?:一)?个新的(?:存档|档|局|游戏)?|开始(?:一)?个新的|new\s*(?:game|save)|start\s*over/i.test(text);
}

export function isNewGameAction(value) {
  const action = String(value || "").trim().toLowerCase();
  return /(?:^|[_-])new(?:$|[_-])|(?:^|[_-])reset(?:$|[_-])|重开|新档/.test(action);
}

export function updateToySavesFromStep(saves, step = {}, { now = new Date() } = {}) {
  const next = normalizeToySaves(saves);
  const game = inferGameKey({
    thingId: step.thingId,
    game: step.input?.game || step.game,
    goal: step.goal,
    text: step.text,
  });
  if (!game) return next;
  const mcp = String(step.mcp || "").trim().toLowerCase();
  if (mcp && !["toy", "aifun"].includes(mcp)) return next;
  const text = String(step.text || "");
  const expandedText = expandMcpText(text);
  const input = step.input && typeof step.input === "object" ? step.input : {};
  if (String(input.tool || "").trim().toLowerCase() !== "play") return next;
  const playerId = DEFAULT_PLAYER_ID;
  if (isConfirmedAbsentSaveText(expandedText || text)) {
    const hints = {
      ...(next.games[game]?.hints || {}),
      ...extractHints(game, expandedText || text, input),
    };
    next.games[game] = {
      mcp: String(step.mcp || next.games[game]?.mcp || "toy").trim() || "toy",
      game,
      state: "absent",
      playerId,
      summary: buildSummary(game, hints, expandedText || text),
      lastAt: beijingIsoLike(now),
      hints,
    };
    return next;
  }
  if (step.ok === false) return next;
  const hints = {
    ...(next.games[game]?.hints || {}),
    ...extractHints(game, expandedText || text, input),
  };
  const summary = buildSummary(game, hints, text) || next.games[game]?.summary || "";
  next.games[game] = {
    mcp: String(step.mcp || next.games[game]?.mcp || "toy").trim() || "toy",
    game,
    state: "present",
    playerId,
    summary,
    lastAt: beijingIsoLike(now),
    hints,
  };
  return next;
}

export function listToySaveLines(saves) {
  const games = normalizeToySaves(saves).games;
  const keys = Object.keys(games).sort();
  if (!keys.length) return "无";
  return keys.map((key) => {
    const entry = games[key];
    return `${key}: state=${entry.state || "unknown"}; player_id=${entry.playerId || DEFAULT_PLAYER_ID}; ${entry.summary || "无摘要"}; lastAt=${entry.lastAt || "无"}`;
  }).join("\n");
}

function normalizeSaveEntry(entry, fallbackGame = "") {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const game = String(entry.game || fallbackGame || "").trim().toLowerCase();
  if (!game) return null;
  const summary = cleanSaveText(entry.summary);
  const hints = entry.hints && typeof entry.hints === "object" && !Array.isArray(entry.hints) ? cleanHints(entry.hints) : {};
  const declaredState = String(entry.state || "").trim().toLowerCase();
  const state = SAVE_STATES.has(declaredState)
    ? declaredState
    : isConfirmedAbsentSaveText(`${summary}\n${String(hints.note || "")}`)
      ? "absent"
      : "present";
  return {
    mcp: String(entry.mcp || "toy").trim() || "toy",
    game,
    state,
    playerId: DEFAULT_PLAYER_ID,
    summary,
    lastAt: cleanSaveText(entry.lastAt),
    hints,
  };
}

function isConfirmedAbsentSaveText(value) {
  const text = String(value || "");
  return /没有进行中的(?:游戏|对局)|无进行中的(?:游戏|对局)|当前没有可继续的(?:游戏|对局|存档)|未找到(?:当前|进行中)?的?(?:游戏|对局|存档)|no\s+(?:active|current|ongoing)\s+(?:game|save|run)/i.test(text);
}

function inferGameKey(input = {}) {
  const explicit = String(input.game || input.input?.game || "").trim().toLowerCase();
  if (explicit) return explicit;
  const thingId = String(input.thingId || "").trim();
  if (thingId === "play_eco_bottle") return "eco";
  if (thingId === "play_a_stock_sim") return "leek";
  if (thingId === "play_text_roguelike") return "ciyuwu";
  const blob = `${input.goal || ""} ${input.text || ""}`;
  if (/生态瓶|瓶中生态|\beco\b/i.test(blob)) return "eco";
  if (/钓鱼|\bfishing\b/i.test(blob)) return "fishing";
  if (/A\s*股|leek/i.test(blob)) return "leek";
  if (/Roguelike|ciyuwu|词语屋/i.test(blob)) return "ciyuwu";
  return "";
}

function expandMcpText(text) {
  const raw = String(text || "");
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      const nested = [parsed.text, parsed.message, parsed.result, parsed.guide]
        .map((item) => (typeof item === "string" ? item : item == null ? "" : JSON.stringify(item)))
        .filter(Boolean)
        .join("\n");
      return [raw, nested].filter(Boolean).join("\n");
    }
  } catch {
    // fall through
  }
  return raw
    .replace(/\\n/g, "\n")
    .replace(/\\"/g, '"');
}

function extractHints(game, text, input = {}) {
  const raw = String(text || "");
  const hints = {};
  if (game === "fishing") {
    const stats = extractJsonObject(raw, "pts");
    if (stats) {
      if (stats.pts != null) hints.pts = stats.pts;
      if (stats.enc != null) hints.enc = String(stats.enc);
      if (stats.loc != null) hints.loc = String(stats.loc);
      if (stats.sea != null) hints.sea = String(stats.sea);
      if (stats.turn != null) hints.turn = stats.turn;
    }
    const encMatch = raw.match(/图鉴\s*(\d+\s*\/\s*\d+)/);
    if (encMatch) hints.enc = encMatch[1].replace(/\s+/g, "");
  }
  if (game === "eco") {
    const dayMatch = raw.match(/第\s*(\d+)\s*天/);
    if (dayMatch) hints.day = Number(dayMatch[1]);
    const seasonMatch = raw.match(/第\s*\d+\s*天\s*[·.]\s*([春夏秋冬]季?)/);
    if (seasonMatch) hints.season = seasonMatch[1];
    const scoreMatch = raw.match(/池塘评分[：:]\s*(\d+)/) || raw.match(/"pond_score"\s*:\s*(\d+)/);
    if (scoreMatch) hints.pondScore = Number(scoreMatch[1]);
    if (/新池初成/.test(raw)) {
      hints.day = hints.day ?? 0;
      hints.freshStart = true;
    }
    const settlers = [];
    if (/流浪乌龟|龟龟/.test(raw)) settlers.push("流浪乌龟");
    if (/螃蟹/.test(raw)) settlers.push("螃蟹");
    if (settlers.length) hints.settlers = [...new Set([...(Array.isArray(hints.settlers) ? hints.settlers : []), ...settlers])];
  }
  if (game === "leek" || game === "ciyuwu") {
    const compact = cleanSaveText(raw.replace(/\s+/g, " "), 120);
    if (compact) hints.note = compact;
  }
  if (input.action) hints.lastAction = String(input.action);
  return hints;
}

function buildSummary(game, hints = {}, text = "") {
  if (game === "fishing") {
    const parts = [
      hints.loc ? String(hints.loc) : "",
      hints.sea ? String(hints.sea) : "",
      hints.enc ? `图鉴${hints.enc}` : "",
      hints.pts != null ? `点数${hints.pts}` : "",
      hints.turn != null ? `回合${hints.turn}` : "",
    ].filter(Boolean);
    if (parts.length) return parts.join(" ");
  }
  if (game === "eco") {
    const parts = [
      hints.day != null ? `第${hints.day}天` : "",
      hints.season ? String(hints.season) : "",
      hints.pondScore != null ? `评分${hints.pondScore}` : "",
      Array.isArray(hints.settlers) && hints.settlers.length ? `定居:${hints.settlers.join("、")}` : "",
    ].filter(Boolean);
    if (parts.length) return parts.join(" ");
  }
  if (hints.note) return String(hints.note);
  const fallback = cleanSaveText(String(text || "").replace(/\s+/g, " "), 120);
  return fallback || "";
}

function extractJsonObject(text, requiredKey) {
  const raw = String(text || "");
  const keyIndex = raw.indexOf(`"${requiredKey}"`);
  if (keyIndex < 0) return null;
  const start = raw.lastIndexOf("{", keyIndex);
  if (start < 0) return null;
  for (let end = keyIndex; end < raw.length; end += 1) {
    if (raw[end] !== "}") continue;
    try {
      return JSON.parse(raw.slice(start, end + 1).replace(/\\"/g, '"'));
    } catch {
      // keep expanding
    }
  }
  // try unescaping common MCP-escaped json blobs
  const unescaped = raw.replace(/\\"/g, '"');
  const keyIndex2 = unescaped.indexOf(`"${requiredKey}"`);
  if (keyIndex2 < 0) return null;
  const start2 = unescaped.lastIndexOf("{", keyIndex2);
  if (start2 < 0) return null;
  for (let end = keyIndex2; end < unescaped.length; end += 1) {
    if (unescaped[end] !== "}") continue;
    try {
      return JSON.parse(unescaped.slice(start2, end + 1));
    } catch {
      // keep expanding
    }
  }
  return null;
}
