import path from "node:path";

import { paths } from "../../core/config/project-paths.mjs";
import { resolveSessionId } from "../../core/config/real-session.mjs";
import { readJsonIfExists, updateJsonFile } from "../../core/storage/text-file.mjs";
import { ContextManager } from "../../persona/context/context-manager.mjs";

const DEFAULT_STATE = {
  version: 2,
  scope: "global",
  failureCount: 0,
  nextAttemptAt: null,
  lastAttemptAt: null,
  lastStatus: null,
  lastError: null,
};

function inferredChannel(sessionId) {
  const prefix = String(sessionId || "").split(":", 1)[0].trim();
  return prefix && prefix !== String(sessionId || "") ? prefix : "local";
}

function normalizeState(value) {
  if (value?.version !== DEFAULT_STATE.version || value?.scope !== "global") return { ...DEFAULT_STATE };
  return { ...DEFAULT_STATE, ...value, version: DEFAULT_STATE.version, scope: "global" };
}

function retryDelayMs(failureCount, { baseMs, maxMs }) {
  return Math.min(maxMs, baseMs * (2 ** Math.max(0, failureCount - 1)));
}

export class ContextCompactionJobRunner {
  constructor({
    config,
    providerFactory,
    statePath = path.join(paths.runtime, "context", "compaction-job-state.json"),
  } = {}) {
    this.config = config || {};
    this.providerFactory = providerFactory;
    this.statePath = statePath;
  }

  async updateState(update) {
    return updateJsonFile(this.statePath, (current) => update(normalizeState(current)), DEFAULT_STATE);
  }

  async run({ scheduledAt = new Date() } = {}) {
    const options = this.config?.llm?.context || {};
    const now = scheduledAt instanceof Date ? scheduledAt : new Date(scheduledAt);
    const nowMs = now.getTime();
    const baseMs = Math.max(1000, Number(options.compactionRetryBaseMs) || 5 * 60 * 1000);
    const maxMs = Math.max(baseMs, Number(options.compactionRetryMaxMs) || 60 * 60 * 1000);
    const state = normalizeState(await readJsonIfExists(this.statePath, DEFAULT_STATE));
    const nextAttemptMs = Date.parse(String(state.nextAttemptAt || ""));
    if (Number.isFinite(nextAttemptMs) && nextAttemptMs > nowMs) {
      return { checkedCount: 0, compactedCount: 0, failedCount: 0, deferredCount: 1 };
    }

    const sessionId = resolveSessionId(
      this.config?.activeChat?.sessionId || this.config?.userCurrentState?.sessionId,
    );
    const channel = String(this.config?.activeChat?.channel || inferredChannel(sessionId));
    try {
      const provider = await this.providerFactory?.();
      const manager = new ContextManager({
        sessionId,
        channel,
        statePath: options.statePath || paths.sharedContextState,
        transcriptPath: options.transcriptPath,
        options,
      });
      const result = await manager.maybeCompact(provider);
      await this.updateState((current) => ({
        ...current,
        failureCount: 0,
        nextAttemptAt: null,
        lastAttemptAt: now.toISOString(),
        lastStatus: result.compacted ? "compacted" : result.reason || "checked",
        lastError: null,
      }));
      return {
        checkedCount: 1,
        compactedCount: result.compacted ? 1 : 0,
        failedCount: 0,
        deferredCount: 0,
      };
    } catch (error) {
      const failureCount = Math.max(0, Number(state.failureCount) || 0) + 1;
      const nextAttemptAt = new Date(nowMs + retryDelayMs(failureCount, { baseMs, maxMs })).toISOString();
      await this.updateState((current) => ({
        ...current,
        failureCount,
        nextAttemptAt,
        lastAttemptAt: now.toISOString(),
        lastStatus: "failed",
        lastError: String(error?.message || error).slice(0, 1000),
      }));
      return { checkedCount: 1, compactedCount: 0, failedCount: 1, deferredCount: 0 };
    }
  }
}

export function createContextCompactionJobs({ config, runner }) {
  const options = config?.llm?.context || {};
  if (options.backgroundCompactionEnabled === false) return [];
  return [{
    id: "context.compaction",
    name: "全局上下文后台压缩",
    enabled: true,
    schedule: {
      kind: "interval",
      everyMs: Math.max(60_000, Number(options.compactionIntervalMs) || 5 * 60 * 1000),
    },
    run: ({ scheduledAt }) => runner.run({ scheduledAt }),
  }];
}
