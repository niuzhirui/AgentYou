import { readFile } from "node:fs/promises";

import { beijingDateKey } from "../../core/time/beijing-time.mjs";

function asciiDigits(value) {
  return String(value || "").replace(/[０-９]/g, (char) => String(char.charCodeAt(0) - 0xff10));
}

function dateKeyFromSummary(data) {
  const explicit = String(data?.dateKey || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(explicit)) return explicit;
  const generatedAt = Date.parse(data?.generatedAt || "");
  return Number.isFinite(generatedAt) ? beijingDateKey(new Date(generatedAt)) : "";
}

export function parseNewsDeepDiveCommand(text) {
  const normalized = asciiDigits(text).trim();
  const match = normalized.match(/^热点\s*(\d+(?:[\s,，、]+\d+)*)$/u);
  if (!match) return null;
  const ranks = [...new Set(match[1].split(/[\s,，、]+/u)
    .map((part) => Number.parseInt(part, 10))
    .filter((rank) => Number.isInteger(rank) && rank > 0 && rank <= 99))];
  return ranks.length ? { ranks } : null;
}

export async function buildNewsDeepDiveReply({ summaryPath, command, today = beijingDateKey() } = {}) {
  let data = null;
  try {
    data = JSON.parse((await readFile(summaryPath, "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    return {
      bubbles: ["今天还没有可用的热点细节。"],
      meta: { status: "missing-summary", ranks: command.ranks },
    };
  }

  if (dateKeyFromSummary(data) !== today) {
    return {
      bubbles: ["今天还没有可用的热点细节。"],
      meta: { status: "not-today", ranks: command.ranks },
    };
  }

  const byRank = new Map((Array.isArray(data.items) ? data.items : [])
    .map((item, index) => [Number.isFinite(Number(item?.rank)) ? Number(item.rank) : index + 1, item]));
  const bubbles = [];
  const missing = [];
  const withoutAnalysis = [];

  for (const rank of command.ranks) {
    const item = byRank.get(rank);
    if (!item) {
      missing.push(rank);
      continue;
    }
    const deepAnalysis = String(item.deepAnalysis || "").trim();
    if (!deepAnalysis) {
      withoutAnalysis.push(rank);
      continue;
    }
    const title = String(item.title || `第${rank}条`).trim();
    const questionTitle = String(item.questionTitle || "").trim();
    const questionLine = questionTitle && questionTitle !== title ? `\n问题：${questionTitle}` : "";
    bubbles.push(`热点 ${rank}｜${title}${questionLine}\n\n${deepAnalysis}`);
  }

  const notes = [];
  if (missing.length) notes.push(`没找到第 ${missing.join("、")} 条。`);
  if (withoutAnalysis.length) notes.push(`第 ${withoutAnalysis.join("、")} 条今天没有细节内容。`);
  if (notes.length) bubbles.push(notes.join("\n"));
  if (!bubbles.length) bubbles.push("今天还没有可用的热点细节。");

  return {
    bubbles,
    meta: {
      status: bubbles.length ? "ok" : "empty",
      ranks: command.ranks,
      missing,
      withoutAnalysis,
    },
  };
}

export async function handleNewsDeepDiveCommand({ text, config } = {}) {
  const command = parseNewsDeepDiveCommand(text);
  if (!command) return null;
  const reply = await buildNewsDeepDiveReply({
    summaryPath: config.news.codexChromeSummaryPath,
    command,
  });
  return {
    messages: reply.bubbles,
    type: "news-deep-dive",
    provider: "news",
    meta: reply.meta,
  };
}
