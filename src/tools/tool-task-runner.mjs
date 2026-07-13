import { createCapabilityRegistry } from "./index.mjs";
import { claimPendingToolTasks, settleToolTasks } from "./tool-tasks.mjs";
import { paths } from "../core/config/project-paths.mjs";
import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { runToolTaskPostEffects } from "./tool-task-effects.mjs";
import { executeToolTask } from "./tool-task-executor.mjs";
import { applyToolTaskDelivery, safeDeliverToolTaskResult } from "./tool-task-feedback.mjs";

const DEFAULT_BATCH_SIZE = 3;
const DEFAULT_CONCURRENCY = 2;

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function mapWithConcurrency(items, concurrency, fn) {
  const values = Array.isArray(items) ? items : [];
  const limit = Math.min(values.length, positiveInt(concurrency, DEFAULT_CONCURRENCY));
  const results = new Array(values.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (nextIndex < values.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await fn(values[index], index);
    }
  }));
  return results;
}

export class ToolTaskRunner {
  constructor({
    config,
    registry = null,
    registryFactory = createCapabilityRegistry,
    provider = null,
    providerFactory = null,
    mcpActivityProvider = null,
    mcpActivityProviderFactory = null,
    forgePromptProvider = null,
    forgePromptProviderFactory = null,
    mcpActivityAdapters = null,
    mcpActivitySnapshotPath = paths.mcpActivitySnapshot,
    logger = null,
    outboundQueue = null,
    taskPath = paths.toolTasks,
    postEffects = runToolTaskPostEffects,
    planActivityFinisher = null,
  } = {}) {
    this.config = config;
    this.registry = registry;
    this.registryFactory = registryFactory;
    this.provider = provider;
    this.providerFactory = providerFactory;
    this.mcpActivityProvider = mcpActivityProvider;
    this.mcpActivityProviderFactory = mcpActivityProviderFactory;
    this.forgePromptProvider = forgePromptProvider;
    this.forgePromptProviderFactory = forgePromptProviderFactory;
    this.mcpActivityAdapters = mcpActivityAdapters;
    this.mcpActivitySnapshotPath = mcpActivitySnapshotPath || paths.mcpActivitySnapshot;
    this.logger = logger || { event: (event, payload = {}) => appendRunLog(event, payload) };
    this.outboundQueue = outboundQueue;
    this.taskPath = taskPath;
    this.postEffects = postEffects;
    this.planActivityFinisher = planActivityFinisher;
  }

  async getProvider() {
    return this.provider || await this.providerFactory?.();
  }

  async getMcpActivityProvider() {
    return this.mcpActivityProvider || await this.mcpActivityProviderFactory?.() || await this.getProvider();
  }

  async getForgePromptProvider() {
    if (this.forgePromptProvider) return this.forgePromptProvider;
    if (this.forgePromptProviderFactory) {
      return {
        generateText: async (...args) => {
          const provider = await this.forgePromptProviderFactory();
          return provider.generateText(...args);
        },
      };
    }
    return await this.getProvider();
  }

  async run() {
    const options = {
      batchSize: positiveInt(this.config?.toolTasks?.batchSize, DEFAULT_BATCH_SIZE),
      concurrency: positiveInt(this.config?.toolTasks?.concurrency, DEFAULT_CONCURRENCY),
    };
    const tasks = await claimPendingToolTasks(this.taskPath, { limit: options.batchSize });
    if (!tasks.length) return { claimedCount: 0, completedCount: 0, failedCount: 0 };
    let settled = false;
    try {
      const chatProvider = await this.getProvider();
      const hasMcpActivityTask = tasks.some((task) => task.capabilityId === "mcp_activity");
      const promptRewriteProvider = tasks.some((task) => task.capabilityId === "image.generate")
        ? chatProvider
        : null;
      const resultReplyProvider = chatProvider || null;
      const mcpActivityProvider = hasMcpActivityTask ? await this.getMcpActivityProvider() : null;
      const forgePromptProvider = tasks.some((task) => task.capabilityId === "image.generate")
        ? await this.getForgePromptProvider()
        : null;
      const registry = this.registry || this.registryFactory({
        config: this.config,
        logger: this.logger,
        outboundQueue: this.outboundQueue,
        promptProvider: promptRewriteProvider,
        forgePromptProvider,
      });
      const results = await mapWithConcurrency(tasks, options.concurrency, (task) => executeToolTask({
        task,
        config: this.config,
        registry,
        promptRewriteProvider,
        resultReplyProvider,
        mcpActivityProvider,
        mcpActivityFallbackProvider: resultReplyProvider,
        mcpActivityAdapters: this.mcpActivityAdapters,
        mcpActivitySnapshotPath: this.mcpActivitySnapshotPath,
        logger: this.logger,
      }));
      const deliveries = await mapWithConcurrency(results, options.concurrency, (result) => safeDeliverToolTaskResult(result, this.outboundQueue, {
        config: this.config,
        provider: resultReplyProvider,
        taskPath: this.taskPath,
      }));
      const resultsForSettlement = results.map((result, index) => applyToolTaskDelivery(result, deliveries[index]));
      await this.postEffects?.(resultsForSettlement, {
        planActivityFinisher: this.planActivityFinisher || undefined,
        logger: this.logger,
      });
      await settleToolTasks(resultsForSettlement, this.taskPath);
      settled = true;
      return {
        claimedCount: tasks.length,
        completedCount: resultsForSettlement.filter((item) => item.ok && item.deliveryStatus !== "pending_delivery").length,
        pendingDeliveryCount: resultsForSettlement.filter((item) => item.deliveryStatus === "pending_delivery").length,
        failedCount: resultsForSettlement.filter((item) => !item.ok).length,
      };
    } catch (error) {
      if (!settled) {
        await settleToolTasks(tasks.map((task) => ({
          id: task.id,
          ok: false,
          task,
          error: String(error?.message || error),
        })), this.taskPath);
      }
      throw error;
    }
  }
}
