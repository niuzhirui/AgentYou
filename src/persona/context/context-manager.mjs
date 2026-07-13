import fs from "node:fs/promises";
import path from "node:path";
import { paths } from "../../core/config/project-paths.mjs";
import {
  buildRollingSummarySelfCompressPrompt,
  buildTranscriptSegmentSummaryPrompt,
} from "../../providers/context-compaction-prompt.mjs";
import { userTextMessage } from "../../providers/prompt-messages.mjs";
import { parseProviderSwitchCommand } from "../../providers/provider-switch.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../../core/config/real-session.mjs";
import { readJsonIfExists, updateJsonFile } from "../../core/storage/text-file.mjs";
import { beijingIsoLike } from "../../core/time/beijing-time.mjs";
import { loadPersona, renderPersonaInstructions } from "../base/load-persona.mjs";
import {
  appendSemanticEvent,
  mediaRefsFromEvent,
  readAllSemanticEvents,
  readSemanticEvents,
  readSemanticEventsSince,
  renderSemanticEvent,
} from "./semantic-transcript-store.mjs";

const DEFAULT_STATE = {
  version: 1,
  revision: 0,
  segmentId: 1,
  recentStartAt: null,
  recentStartSeq: null,
  recentAnchorUpdatedAt: null,
  recentAnchorReason: null,
  rollingSummary: "",
  rollingSummaryUpdatedAt: null,
  lastCompactionAt: null,
  lastCompactionMeta: null,
};

const DEFAULT_SEGMENT_SUMMARY_MIN_CHARS = 800;
const DEFAULT_SEGMENT_SUMMARY_TARGET_MIN_CHARS = 1800;
const DEFAULT_SEGMENT_SUMMARY_TARGET_MAX_CHARS = 3500;
const DEFAULT_SEGMENT_SUMMARY_MAX_CHARS = 6000;
const DEFAULT_ROLLING_SUMMARY_COMPRESS_THRESHOLD_CHARS = 14000;
const DEFAULT_ROLLING_SUMMARY_TARGET_CHARS = 8000;
const DEFAULT_ROLLING_SUMMARY_COMPRESS_MIN_CHARS = 5000;
const DEFAULT_ROLLING_SUMMARY_COMPRESS_MAX_CHARS = 11000;
const DEFAULT_ROLLING_SUMMARY_HARD_LIMIT_CHARS = 18000;
const DEFAULT_SEGMENT_SUMMARY_MAX_OUTPUT_TOKENS = 3500;
const DEFAULT_ROLLING_SUMMARY_COMPRESS_MAX_OUTPUT_TOKENS = 7500;

export function parseControlCommand(text) {
  const normalized = String(text || "").trim().toLowerCase();
  if (normalized === "/token") return "token";
  if (parseProviderSwitchCommand(normalized)) return "provider";
  return null;
}

function eventText(event) {
  if ((!event?.text && mediaRefsFromEvent(event).length === 0) || event.meta?.contextPolicy === "exclude") return "";
  if (event.source === "control") return "";
  if (event.role === "user" && parseControlCommand(event.text)) return "";
  return renderSemanticEvent(event);
}

function eventsToText(events) {
  return (Array.isArray(events) ? events : []).map(eventText).filter(Boolean).join("\n");
}

function tailEventsForText(events, maxChars) {
  const max = Number(maxChars);
  const values = Array.isArray(events) ? events : [];
  if (!Number.isFinite(max) || max <= 0) return values;
  const selected = [];
  let chars = 0;
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const event = values[index];
    const text = eventText(event);
    const nextChars = text ? textChars(text) + (chars > 0 ? 1 : 0) : 0;
    selected.push(event);
    chars += nextChars;
    if (text && chars > max) break;
  }
  return selected.reverse();
}

function stableWindowOptions(options) {
  if (!options || typeof options !== "object") return null;
  const keepChars = Math.max(1, Number(options.keepChars) || 0);
  const maxChars = Math.max(keepChars, Number(options.maxChars) || 0);
  if (!keepChars || !maxChars) return null;
  return { keepChars, maxChars };
}

function normalizeContextState(value) {
  const normalized = {
    ...DEFAULT_STATE,
    ...(value && typeof value === "object" ? value : {}),
    version: DEFAULT_STATE.version,
  };
  normalized.revision = Math.max(0, Number.parseInt(normalized.revision, 10) || 0);
  normalized.recentStartSeq = normalized.recentStartSeq !== null
    && normalized.recentStartSeq !== ""
    && Number.isFinite(Number(normalized.recentStartSeq))
    ? Math.max(1, Number(normalized.recentStartSeq))
    : null;
  return normalized;
}

function inferredChannel(sessionId) {
  const prefix = String(sessionId || "").split(":", 1)[0].trim();
  return prefix && prefix !== String(sessionId || "") ? prefix : "local";
}

function isContextStateStore(value) {
  return value?.version === 2
    && value.conversations
    && typeof value.conversations === "object"
    && !Array.isArray(value.conversations);
}

function statePriority(state) {
  const summaryChars = textChars(state?.rollingSummary);
  const hasAnchor = state?.recentStartSeq != null || Boolean(state?.recentStartAt);
  const updatedAt = Date.parse(String(state?.rollingSummaryUpdatedAt || state?.lastCompactionAt || ""));
  return [summaryChars > 0 ? 1 : 0, summaryChars, hasAnchor ? 1 : 0, Number.isFinite(updatedAt) ? updatedAt : 0, Number(state?.revision || 0)];
}

function comparePriority(left, right) {
  const leftPriority = statePriority(left);
  const rightPriority = statePriority(right);
  for (let index = 0; index < leftPriority.length; index += 1) {
    if (leftPriority[index] !== rightPriority[index]) return leftPriority[index] - rightPriority[index];
  }
  return 0;
}

function globalContextState(value) {
  if (!isContextStateStore(value)) return normalizeContextState(value);
  const states = Object.values(value.conversations)
    .map((entry) => entry?.state)
    .filter((state) => state && typeof state === "object")
    .sort(comparePriority);
  return normalizeContextState(states.at(-1) || null);
}

export async function migrateGlobalContextStateFile(statePath = paths.sharedContextState) {
  let migrated = false;
  const state = await updateJsonFile(statePath, (current) => {
    migrated = isContextStateStore(current);
    return globalContextState(current);
  }, DEFAULT_STATE);
  return { migrated, state: normalizeContextState(state) };
}

function eventAtMs(event) {
  const ms = Date.parse(String(event?.at || ""));
  return Number.isFinite(ms) ? ms : null;
}

function compactCommandMeta(result) {
  const { state, ...meta } = result;
  return meta;
}

function splitForCompaction(events, keepChars) {
  let chars = 0;
  let keepIndex = events.length;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const line = eventText(events[index]);
    if (!line) continue;
    chars += line.length + 1;
    if (chars > keepChars) {
      keepIndex = index + 1;
      break;
    }
    keepIndex = index;
  }
  return {
    compactEvents: events.slice(0, keepIndex),
    keepEvents: events.slice(keepIndex),
  };
}

function forceSplitForCompaction(events, keepChars) {
  const split = splitForCompaction(events, keepChars);
  if (split.compactEvents.length > 0) return split;
  return { compactEvents: events, keepEvents: [] };
}

function boundedCompactionSplit(events, split, maxInputChars) {
  const candidates = split.compactEvents;
  const max = Math.max(1, Number(maxInputChars) || 0);
  let chars = 0;
  let end = 0;
  for (let index = 0; index < candidates.length; index += 1) {
    const line = eventText(candidates[index]);
    const nextChars = line ? textChars(line) + (chars > 0 ? 1 : 0) : 0;
    if (line && end > 0 && chars + nextChars > max) break;
    chars += nextChars;
    end = index + 1;
  }
  const compactEvents = candidates.slice(0, Math.max(1, end));
  return {
    compactEvents,
    keepEvents: events.slice(compactEvents.length),
  };
}

function textChars(text) {
  return [...String(text || "")].length;
}

function estimateTokens(chars) {
  return Math.ceil(chars / 2);
}

function percent(part, total) {
  if (!total) return "0.0%";
  return `${((part / total) * 100).toFixed(1)}%`;
}

function renderBasePrompt({ persona }) {
  return renderPersonaInstructions(persona);
}

function providerLabel(provider) {
  return String(provider?.name || provider?.provider || provider?.providerName || "").trim() || "unknown";
}

function safeFileStamp(value = beijingIsoLike()) {
  return String(value || beijingIsoLike()).replace(/[^0-9A-Za-z_-]+/g, "-").replace(/-+$/g, "");
}

function eventRange(events = []) {
  const rendered = (Array.isArray(events) ? events : []).filter((event) => eventText(event));
  return {
    startAt: rendered[0]?.at || null,
    endAt: rendered[rendered.length - 1]?.at || null,
  };
}

function segmentHeading(range) {
  if (range?.startAt && range?.endAt) return `【${range.startAt} 至 ${range.endAt}】`;
  if (range?.startAt) return `【${range.startAt} 起】`;
  return "【新压缩片段】";
}

function appendSummarySegment(previousSummary, segment, range) {
  const previous = String(previousSummary || "").trim();
  const next = [segmentHeading(range), String(segment || "").trim()].filter(Boolean).join("\n").trim();
  return [previous, next].filter(Boolean).join("\n\n").trim();
}

function validateTextChars(text, { minChars, maxChars, label }) {
  const chars = textChars(text);
  if (!String(text || "").trim()) {
    throw new Error(`${label} output is empty`);
  }
  if (chars < minChars || chars > maxChars) {
    throw new Error(`${label} output chars ${chars} outside accepted range ${minChars}-${maxChars}`);
  }
  return chars;
}

async function writeCompactionAuditFile(runDir, name, text) {
  if (!runDir) return null;
  const filePath = path.join(runDir, name);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, String(text || ""), "utf8");
  return filePath;
}

async function writeCompactionAuditJson(runDir, name, value) {
  return writeCompactionAuditFile(runDir, name, `${JSON.stringify(value, null, 2)}\n`);
}

async function createCompactionRunDir({ auditDir, sessionId, at = beijingIsoLike(), force = false } = {}) {
  if (!auditDir) return null;
  const id = `${safeFileStamp(at)}-${force ? "force" : "auto"}-${safeFileStamp(sessionId).slice(0, 48)}`;
  const runDir = path.join(auditDir, id);
  await fs.mkdir(runDir, { recursive: true });
  return runDir;
}

async function providerGenerateText(provider, request, fallback = null) {
  if (provider?.generateText) {
    const result = await provider.generateText(request);
    if (!result?.ok) throw new Error(result?.error || `${request.purpose} provider failed`);
    return {
      text: String(result.text || "").trim(),
      usage: result.usage || null,
      model: result.model || "",
      provider: result.provider || providerLabel(provider),
      raw: result,
    };
  }
  if (provider?.compactContext && fallback) {
    const text = await provider.compactContext(fallback);
    return {
      text: String(text || "").trim(),
      usage: null,
      model: "",
      provider: providerLabel(provider),
      raw: null,
    };
  }
  throw new Error(`${request.purpose} provider does not support generateText`);
}

async function compactTranscriptSegment(provider, {
  basePrompt = "",
  transcriptText = "",
  options,
  runDir = null,
} = {}) {
  const prompt = buildTranscriptSegmentSummaryPrompt({
    transcriptText,
    minChars: options.segmentSummaryMinChars,
    targetMinChars: options.segmentSummaryTargetMinChars,
    targetMaxChars: options.segmentSummaryTargetMaxChars,
    maxChars: options.segmentSummaryMaxChars,
  });
  await writeCompactionAuditFile(runDir, "segment-transcript.txt", transcriptText);
  await writeCompactionAuditFile(runDir, "segment-prompt.txt", prompt);
  const result = await providerGenerateText(provider, {
    purpose: "context-transcript-segment-summary",
    instructions: [
      "你维护聊天滚动摘要的新片段。",
      "这份输出不是聊天回复，只能是摘要正文。",
    ].filter(Boolean).join("\n\n"),
    input: [userTextMessage(prompt)],
    maxTokens: options.segmentSummaryMaxOutputTokens,
    timeoutMs: options.compactionTimeoutMs,
  }, {
    basePrompt,
    previousSummary: "",
    transcriptText,
    maxChars: options.segmentSummaryMaxChars,
  });
  await writeCompactionAuditFile(runDir, "segment-output.txt", result.text);
  const chars = validateTextChars(result.text, {
    minChars: options.segmentSummaryMinChars,
    maxChars: options.segmentSummaryMaxChars,
    label: "segment summary",
  });
  return { ...result, chars, prompt };
}

async function compressRollingSummary(provider, {
  basePrompt = "",
  summaryText = "",
  options,
  runDir = null,
} = {}) {
  const prompt = buildRollingSummarySelfCompressPrompt({
    summaryText,
    targetChars: options.rollingSummaryTargetChars,
    minChars: options.rollingSummaryCompressMinChars,
    maxChars: options.rollingSummaryCompressMaxChars,
  });
  await writeCompactionAuditFile(runDir, "summary-before-self-compress.txt", summaryText);
  await writeCompactionAuditFile(runDir, "summary-self-compress-prompt.txt", prompt);
  const result = await providerGenerateText(provider, {
    purpose: "context-rolling-summary-self-compress",
    instructions: [
      "你维护一份已有聊天滚动摘要的压缩版。",
      "这份输出不是聊天回复，只能是摘要正文。",
    ].filter(Boolean).join("\n\n"),
    input: [userTextMessage(prompt)],
    maxTokens: options.rollingSummaryCompressMaxOutputTokens,
    timeoutMs: options.compactionTimeoutMs,
  }, {
    basePrompt,
    previousSummary: summaryText,
    transcriptText: "",
    maxChars: options.rollingSummaryCompressMaxChars,
  });
  await writeCompactionAuditFile(runDir, "summary-self-compress-output.txt", result.text);
  const chars = validateTextChars(result.text, {
    minChars: options.rollingSummaryCompressMinChars,
    maxChars: options.rollingSummaryCompressMaxChars,
    label: "rolling summary self-compress",
  });
  return { ...result, chars, prompt };
}

export class ContextManager {
  constructor({ sessionId = REAL_WEIXIN_SESSION_ID, channel = null, statePath = paths.sharedContextState, transcriptPath = undefined, options = {} } = {}) {
    this.sessionId = resolveSessionId(sessionId);
    this.channel = String(channel || inferredChannel(this.sessionId));
    this.statePath = statePath;
    this.transcriptPath = transcriptPath;
    this.options = {
      recentMaxChars: options.recentMaxChars ?? 64 * 1024,
      recentKeepChars: options.recentKeepChars ?? 16 * 1024,
      rollingSummaryMaxChars: options.rollingSummaryMaxChars ?? 6000,
      segmentSummaryMinChars: options.segmentSummaryMinChars ?? DEFAULT_SEGMENT_SUMMARY_MIN_CHARS,
      segmentSummaryTargetMinChars: options.segmentSummaryTargetMinChars ?? DEFAULT_SEGMENT_SUMMARY_TARGET_MIN_CHARS,
      segmentSummaryTargetMaxChars: options.segmentSummaryTargetMaxChars ?? DEFAULT_SEGMENT_SUMMARY_TARGET_MAX_CHARS,
      segmentSummaryMaxChars: options.segmentSummaryMaxChars ?? DEFAULT_SEGMENT_SUMMARY_MAX_CHARS,
      rollingSummaryCompressThresholdChars: options.rollingSummaryCompressThresholdChars ?? DEFAULT_ROLLING_SUMMARY_COMPRESS_THRESHOLD_CHARS,
      rollingSummaryTargetChars: options.rollingSummaryTargetChars ?? DEFAULT_ROLLING_SUMMARY_TARGET_CHARS,
      rollingSummaryCompressMinChars: options.rollingSummaryCompressMinChars ?? DEFAULT_ROLLING_SUMMARY_COMPRESS_MIN_CHARS,
      rollingSummaryCompressMaxChars: options.rollingSummaryCompressMaxChars ?? DEFAULT_ROLLING_SUMMARY_COMPRESS_MAX_CHARS,
      rollingSummaryHardLimitChars: options.rollingSummaryHardLimitChars ?? DEFAULT_ROLLING_SUMMARY_HARD_LIMIT_CHARS,
      segmentSummaryMaxOutputTokens: options.segmentSummaryMaxOutputTokens ?? DEFAULT_SEGMENT_SUMMARY_MAX_OUTPUT_TOKENS,
      rollingSummaryCompressMaxOutputTokens: options.rollingSummaryCompressMaxOutputTokens ?? options.compactionMaxOutputTokens ?? DEFAULT_ROLLING_SUMMARY_COMPRESS_MAX_OUTPUT_TOKENS,
      compactionTimeoutMs: options.compactionTimeoutMs ?? 300000,
      compactionAuditDir: options.compactionAuditDir ?? path.join(paths.runtime, "context", "compaction-runs"),
    };
  }

  async loadState() {
    const stored = await readJsonIfExists(this.statePath, null);
    return globalContextState(stored);
  }

  async saveState(state) {
    let savedState = null;
    await updateJsonFile(this.statePath, (current) => {
      const currentState = globalContextState(current);
      savedState = normalizeContextState({
        ...state,
        revision: currentState.revision + 1,
      });
      return savedState;
    }, DEFAULT_STATE);
    return savedState;
  }

  async compareAndSwapState(expectedRevision, state) {
    let savedState = null;
    await updateJsonFile(this.statePath, (current) => {
      const currentState = globalContextState(current);
      if (currentState.revision !== expectedRevision) return current;
      savedState = normalizeContextState({ ...state, revision: expectedRevision + 1 });
      return savedState;
    }, DEFAULT_STATE);
    return savedState;
  }

  async loadBasePrompt() {
    const persona = await loadPersona();
    return renderBasePrompt({ persona });
  }

  async applyControlCommand(command) {
    return null;
  }

  async compactContext(provider, { force = false } = {}) {
    let state = await this.loadState();
    const events = (await readSemanticEventsSince({
      sessionId: this.sessionId,
      channel: this.channel,
      sinceAt: state.recentStartSeq ? null : state.recentStartAt,
      sinceEventSeq: state.recentStartSeq,
      filePath: this.transcriptPath,
    }))
      .filter((event) => event.source !== "control")
      .filter((event) => !(event.role === "user" && parseControlCommand(event.text)));
    const recentChars = textChars(eventsToText(events));
    if (!force && recentChars <= this.options.recentMaxChars) {
      return { state, compacted: false, reason: "below-threshold", recentChars };
    }
    if (events.length === 0) return { state, compacted: false, reason: "empty", recentChars };
    const initialSplit = force
      ? forceSplitForCompaction(events, this.options.recentKeepChars)
      : splitForCompaction(events, this.options.recentKeepChars);
    const { compactEvents, keepEvents } = boundedCompactionSplit(
      events,
      initialSplit,
      Math.max(1, this.options.recentMaxChars - this.options.recentKeepChars),
    );
    if (compactEvents.length === 0) return { state, compacted: false, reason: "nothing-to-compact", recentChars };
    const now = beijingIsoLike();
    const runDir = await createCompactionRunDir({
      auditDir: this.options.compactionAuditDir,
      sessionId: this.sessionId,
      at: now,
      force,
    });
    const basePrompt = await this.loadBasePrompt();
    const previousSummary = state.rollingSummary || "";
    const transcriptText = eventsToText(compactEvents);
    const range = eventRange(compactEvents);
    await writeCompactionAuditFile(runDir, "summary-before.txt", previousSummary);
    const segmentResult = await compactTranscriptSegment(provider, {
      basePrompt,
      transcriptText,
      options: this.options,
      runDir,
    });
    let nextSummary = appendSummarySegment(previousSummary, segmentResult.text, range);
    let summaryCompression = {
      attempted: false,
      accepted: false,
      reason: "below-threshold",
      inputChars: textChars(nextSummary),
      outputChars: null,
    };
    if (textChars(nextSummary) > this.options.rollingSummaryCompressThresholdChars) {
      summaryCompression = {
        attempted: true,
        accepted: false,
        reason: "",
        inputChars: textChars(nextSummary),
        outputChars: null,
      };
      try {
        const compressed = await compressRollingSummary(provider, {
          basePrompt,
          summaryText: nextSummary,
          options: this.options,
          runDir,
        });
        nextSummary = compressed.text;
        summaryCompression = {
          ...summaryCompression,
          accepted: true,
          reason: "accepted",
          outputChars: compressed.chars,
          provider: compressed.provider,
          model: compressed.model,
          usage: compressed.usage,
        };
      } catch (error) {
        summaryCompression = {
          ...summaryCompression,
          accepted: false,
          reason: String(error?.message || error),
        };
        if (summaryCompression.inputChars > this.options.rollingSummaryHardLimitChars) {
          await writeCompactionAuditJson(runDir, "meta.json", {
            status: "failed",
            error: summaryCompression.reason,
            stage: "rolling-summary-self-compress",
            summaryCompression,
          });
          throw error;
        }
      }
    }
    const finalSummaryChars = textChars(nextSummary);
    if (finalSummaryChars > this.options.rollingSummaryHardLimitChars) {
      const error = new Error(`rolling summary chars ${finalSummaryChars} exceeds hard limit ${this.options.rollingSummaryHardLimitChars}`);
      await writeCompactionAuditJson(runDir, "meta.json", {
        status: "failed",
        error: error.message,
        stage: "hard-limit",
        finalSummaryChars,
      });
      throw error;
    }
    await writeCompactionAuditFile(runDir, "summary-after.txt", nextSummary);
    const keepStartEvent = keepEvents.find((event) => eventText(event)) || null;
    const keepStartAt = keepStartEvent?.at || beijingIsoLike();
    const keepStartSeq = Number.isFinite(Number(keepStartEvent?.eventSeq)) ? Number(keepStartEvent.eventSeq) : null;
    const compactionMeta = {
      runDir,
      provider: segmentResult.provider,
      model: segmentResult.model,
      rangeStartAt: range.startAt,
      rangeEndAt: range.endAt,
      previousRollingSummaryChars: textChars(previousSummary),
      transcriptChars: textChars(transcriptText),
      segmentSummaryChars: segmentResult.chars,
      appendedSummaryChars: summaryCompression.inputChars,
      finalRollingSummaryChars: finalSummaryChars,
      summaryCompression,
      usage: segmentResult.usage,
      options: {
        recentMaxChars: this.options.recentMaxChars,
        recentKeepChars: this.options.recentKeepChars,
        segmentSummaryMinChars: this.options.segmentSummaryMinChars,
        segmentSummaryMaxChars: this.options.segmentSummaryMaxChars,
        segmentSummaryMaxOutputTokens: this.options.segmentSummaryMaxOutputTokens,
        rollingSummaryCompressThresholdChars: this.options.rollingSummaryCompressThresholdChars,
        rollingSummaryCompressMinChars: this.options.rollingSummaryCompressMinChars,
        rollingSummaryCompressMaxChars: this.options.rollingSummaryCompressMaxChars,
        rollingSummaryCompressMaxOutputTokens: this.options.rollingSummaryCompressMaxOutputTokens,
        rollingSummaryHardLimitChars: this.options.rollingSummaryHardLimitChars,
      },
    };
    const nextState = {
      ...state,
      rollingSummary: String(nextSummary || "").trim(),
      rollingSummaryUpdatedAt: now,
      recentStartAt: keepStartAt,
      recentStartSeq: keepStartSeq,
      lastCompactionAt: now,
      lastCompactionMeta: compactionMeta,
    };
    const savedState = await this.compareAndSwapState(state.revision, nextState);
    if (!savedState) {
      const currentState = await this.loadState();
      await writeCompactionAuditJson(runDir, "meta.json", {
        status: "superseded",
        reason: "context-state-revision-changed",
        expectedRevision: state.revision,
        currentRevision: currentState.revision,
      });
      return {
        state: currentState,
        compacted: false,
        reason: "state-conflict",
        recentChars,
      };
    }
    state = savedState;
    await writeCompactionAuditJson(runDir, "meta.json", {
      status: "succeeded",
      sessionId: this.sessionId,
      channel: this.channel,
      forced: force,
      compactedEvents: compactEvents.length,
      keptEvents: keepEvents.length,
      recentStartAt: state.recentStartAt,
      recentStartSeq: state.recentStartSeq,
      ...compactionMeta,
    });
    await appendSemanticEvent({
      sessionId: this.sessionId,
      channel: this.channel,
      role: "system",
      source: "context_compaction",
      text: "",
      meta: {
        forced: force,
        compactedEvents: compactEvents.length,
        keptEvents: keepEvents.length,
        recentStartAt: state.recentStartAt,
        rollingSummaryChars: textChars(state.rollingSummary),
        ...compactionMeta,
      },
    }, this.transcriptPath);
    return {
      state,
      compacted: true,
      forced: force,
      recentChars,
      compactedEvents: compactEvents.length,
      keptEvents: keepEvents.length,
      rollingSummaryChars: textChars(state.rollingSummary),
    };
  }

  async maybeCompact(provider) {
    return this.compactContext(provider);
  }

  async forceCompact(provider) {
    const result = await this.compactContext(provider, { force: true });
    if (!result.compacted) {
      const bubbles = result.reason === "empty"
        ? ["当前没有可压缩的近期上下文。"]
        : ["当前近期上下文不需要压缩。"];
      return { bubbles, state: result.state, meta: compactCommandMeta(result) };
    }
    return {
      bubbles: [`好，已重新滚动摘要。压缩 ${result.compactedEvents} 条，保留 ${result.keptEvents} 条。`],
      state: result.state,
      meta: compactCommandMeta(result),
    };
  }

  async buildContext({
    recentLimit = 30,
    now = new Date(),
    recentWindowMs = null,
    recentMaxChars = null,
    useRecentStartAt = true,
    stableRecentWindow = null,
  } = {}) {
    const state = await this.loadState();
    const stableOptions = recentWindowMs == null && recentLimit == null
      ? stableWindowOptions(stableRecentWindow)
      : null;
    const events = stableOptions
      ? await readSemanticEvents({ sessionId: this.sessionId, channel: this.channel, limit: 2000, filePath: this.transcriptPath })
      : await readAllSemanticEvents({ sessionId: this.sessionId, channel: this.channel, filePath: this.transcriptPath });
    const threshold = recentWindowMs == null
      ? null
      : (now instanceof Date ? now.getTime() : Date.parse(now)) - Math.max(0, Number(recentWindowMs) || 0);
    const allUsable = events
      .filter((event) => threshold == null || (eventAtMs(event) ?? -Infinity) >= threshold)
      .filter((event) => event.source !== "control")
      .filter((event) => !(event.role === "user" && parseControlCommand(event.text)));
    const usable = allUsable
      .filter((event) => {
        if (recentWindowMs != null || !useRecentStartAt) return true;
        if (state.recentStartSeq && Number.isFinite(Number(event.eventSeq))) {
          return Number(event.eventSeq) >= Number(state.recentStartSeq);
        }
        return !state.recentStartAt || String(event.at || "") >= String(state.recentStartAt);
      });
    const limited = recentLimit == null
      ? usable
      : usable.slice(-Math.max(0, Number(recentLimit) || 0));
    const effectiveRecentMaxChars = recentMaxChars ?? stableOptions?.maxChars ?? null;
    const recentEvents = tailEventsForText(limited, effectiveRecentMaxChars);
    return {
      rollingSummary: state.rollingSummary || "",
      recentEvents,
      recentText: eventsToText(recentEvents),
      segmentId: state.segmentId,
      recentStartAt: state.recentStartAt,
      recentStartSeq: state.recentStartSeq,
      recentAnchorUpdatedAt: state.recentAnchorUpdatedAt,
      recentAnchorReason: state.recentAnchorReason,
      rollingSummaryUpdatedAt: state.rollingSummaryUpdatedAt,
      sourceEvents: events,
    };
  }

  async buildSizeReport() {
    const [state, persona, events] = await Promise.all([
      this.loadState(),
      loadPersona(),
      readAllSemanticEvents({ sessionId: this.sessionId, channel: this.channel, filePath: this.transcriptPath }),
    ]);
    const recent = events.filter((event) => {
      if (state.recentStartSeq && Number.isFinite(Number(event.eventSeq))) {
        return Number(event.eventSeq) >= Number(state.recentStartSeq);
      }
      return !state.recentStartAt || String(event.at || "") >= String(state.recentStartAt);
    });
    const baseChars = textChars(renderBasePrompt({ persona }));
    const rollingSummaryChars = textChars(state.rollingSummary);
    const recentChars = textChars(eventsToText(recent));
    const totalChars = baseChars + rollingSummaryChars + recentChars;
    return {
      baseChars,
      rollingSummaryChars,
      recentChars,
      totalChars,
      estimatedTokens: estimateTokens(totalChars),
      segmentId: state.segmentId,
      recentStartAt: state.recentStartAt,
      recentStartSeq: state.recentStartSeq,
      rollingSummaryUpdatedAt: state.rollingSummaryUpdatedAt,
      options: this.options,
      bubbles: [[
        `input_tokens：${estimateTokens(totalChars).toLocaleString("en-US")}`,
        `上下文: ${percent(recentChars, totalChars)}`,
        `底层: ${percent(baseChars, totalChars)}`,
      ].join("\n")],
    };
  }
}
