import path from "node:path";

import { appendTextFile, readTextIfExists, writeJsonFile } from "../../../core/storage/text-file.mjs";
import { paths } from "../../../core/config/project-paths.mjs";
import { beijingDateKey, beijingDateParts } from "../../../core/time/beijing-time.mjs";
import { parseJsonPayload } from "../../../core/model-output/message-parser.mjs";
import { createProvider } from "../../../providers/provider.mjs";
import { userTextMessage } from "../../../providers/prompt-messages.mjs";
import { loadPersona, renderPersonaInstructions } from "../../base/load-persona.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAY_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  weekday: "short",
});
const BASE_MAX_ITEMS = 10;

export function tomorrowInfo(date = new Date()) {
  const target = new Date(date.getTime() + DAY_MS);
  const parts = beijingDateParts(target);
  const dateKey = `${parts.year}-${parts.month}-${parts.day}`;
  const weekday = WEEKDAY_FORMATTER.format(target);
  return { dateKey, label: `${dateKey} ${weekday}` };
}

function normalizeItem(item) {
  const timeHint = String(item?.time_hint || "").trim();
  const requirement = String(item?.requirement || item?.kind || "").trim().toLowerCase();
  const baseFragment = String(item?.life_fragment || "").replace(/\s+/g, " ").trim();
  const mind = String(item?.mind_seed || item?.mindSeed || item?.mind || "").replace(/\s+/g, " ").trim();
  const lifeFragment = mind && !baseFragment.includes(mind)
    ? `${baseFragment} ${mind}`.trim()
    : baseFragment;
  if (!timeHint || !lifeFragment) return null;
  return {
    requirement,
    time_hint: timeHint,
    life_fragment: lifeFragment,
  };
}

function normalizeItems(parsed) {
  return (Array.isArray(parsed?.items) ? parsed.items : [])
    .map(normalizeItem)
    .filter(Boolean)
    .slice(0, BASE_MAX_ITEMS);
}

async function readRecentBaseArrangements({ targetDate, dayLimit = 3 } = {}) {
  const targetDates = [];
  for (let offset = -Math.max(1, Number(dayLimit) || 3); offset < 0; offset += 1) {
    targetDates.push(dateKeyOffset(targetDate, offset));
  }
  const targetSet = new Set(targetDates);
  const recordsByDate = new Map();
  const history = await readTextIfExists(paths.lifeBaseCandidateHistory, "");
  for (const line of history.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      const record = JSON.parse(text);
      const dateKey = String(record?.targetDate || "").trim();
      if (targetSet.has(dateKey)) recordsByDate.set(dateKey, record);
    } catch {
      // Ignore malformed history lines; base generation can continue without them.
    }
  }
  const lines = [];
  for (const dateKey of targetDates) {
    const record = recordsByDate.get(dateKey);
    const candidates = Array.isArray(record?.keeperCandidates) ? record.keeperCandidates : record?.items;
    for (const candidate of Array.isArray(candidates) ? candidates : []) {
      const item = normalizeItem(candidate);
      if (item) lines.push(`${dateKey} - ${item.time_hint} | ${item.life_fragment}`);
    }
  }
  return lines.join("\n");
}

function renderPrompt({ targetDay, recentBaseArrangements }) {
  return [
    "【目标日期】",
    targetDay,
    "",
    "【前几天 base 安排，仅用于避免重复】",
    recentBaseArrangements || "无",
  ].join("\n");
}

function dateKeyOffset(dateKey, days) {
  const [year, month, day] = String(dateKey).split("-").map(Number);
  return beijingDateKey(new Date(Date.UTC(year, month - 1, day + Number(days), 12, 0, 0)));
}

export function toBaseKeeperCandidates(items) {
  return (Array.isArray(items) ? items : [])
    .map(normalizeItem)
    .filter(Boolean)
    .map((item) => ({
      source: "base",
      requirement: item.requirement,
      time_hint: item.time_hint,
      life_fragment: item.life_fragment,
    }));
}

export async function runBaseWriter({ provider = null, now = new Date(), targetDate = null, targetDay = null, reason = "manual", recentLimit = 3, dryRun = false } = {}) {
  const target = targetDate && targetDay ? { dateKey: targetDate, label: targetDay } : tomorrowInfo(now);
  provider ||= await createProvider();
  const [persona, instructions, recentBaseArrangements] = await Promise.all([
    loadPersona(),
    readTextIfExists(path.join(paths.prompts, "memory", "daily", "base_writer.md")),
    readRecentBaseArrangements({ targetDate: target.dateKey, dayLimit: recentLimit }),
  ]);
  const result = await provider.generateText({
    purpose: "life-base-writer",
    instructions: [
      "Generate AgentYou base life candidates. Output only JSON.",
      instructions.trim(),
      renderPersonaInstructions(persona),
    ].filter(Boolean).join("\n\n"),
    input: [userTextMessage(renderPrompt({
      targetDay: target.label,
      recentBaseArrangements,
    }))],
  });
  if (!result.ok) throw new Error(result.error || "base writer provider failed.");
  const parsed = parseJsonPayload(result.text);
  if (!parsed) throw new Error(`base writer returned non-JSON output: ${String(result.text || "").slice(0, 200)}`);
  const items = normalizeItems(parsed);
  const keeperCandidates = toBaseKeeperCandidates(items);
  const record = {
    version: 1,
    generatedAt: new Date().toISOString(),
    targetDate: target.dateKey,
    targetDay: target.label,
    reason,
    provider: result.provider,
    durationMs: result.durationMs,
    items,
    keeperCandidates,
    runDir: result.runDir,
  };
  if (!dryRun) {
    await writeJsonFile(paths.lifeBaseCandidates, record);
    await appendTextFile(paths.lifeBaseCandidateHistory, `${JSON.stringify(record)}\n`);
    await writeJsonFile(paths.lifeBaseState, {
      version: 1,
      lastTargetDate: target.dateKey,
      lastRunAt: record.generatedAt,
      lastReason: reason,
    });
  }
  return {
    ok: true,
    type: "base-writer",
    dryRun,
    targetDate: target.dateKey,
    targetDay: target.label,
    provider: result.provider,
    durationMs: result.durationMs,
    items,
    keeperCandidates,
    output: { messages: [`base writer: ${items.length} candidates`], actions: [], stateUpdates: [] },
    runDir: result.runDir,
  };
}
