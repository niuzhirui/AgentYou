import { BEIJING_TIME_ZONE } from "../../core/time/beijing-time.mjs";
import { appendRunLog } from "../../core/runtime/run-logger.mjs";
import { runDailyPipeline } from "../../persona/memory/daily/daily-pipeline.mjs";
import { notifyDailyPipelineIssue } from "../daily-pipeline-alert.mjs";

export class DailyPipelineJobRunner {
  constructor({ provider = null, providerFactory = null, dailyLogProvider = null, dailyLogProviderFactory = null, config, pipeline = runDailyPipeline, notifier = notifyDailyPipelineIssue }) {
    this.provider = provider;
    this.providerFactory = providerFactory;
    this.dailyLogProvider = dailyLogProvider;
    this.dailyLogProviderFactory = dailyLogProviderFactory;
    this.config = config;
    this.pipeline = pipeline;
    this.notifier = notifier;
  }

  async getProvider() {
    return this.provider || await this.providerFactory?.();
  }

  async getDailyLogProvider() {
    return this.dailyLogProvider || await this.dailyLogProviderFactory?.() || null;
  }

  async notifyIssue(options) {
    if (typeof this.notifier !== "function") return null;
    try {
      return await this.notifier(options);
    } catch (error) {
      await appendRunLog("daily_pipeline_alert_failed", {
        jobId: options?.jobId || null,
        error: String(error?.message || error),
      });
      return null;
    }
  }

  async run({ mode, scheduledAt = new Date(), jobId = "daily.pipeline" } = {}) {
    try {
      const result = await this.pipeline({
        mode,
        provider: await this.getProvider(),
        dailyLogProvider: await this.getDailyLogProvider(),
        config: this.config,
        now: scheduledAt,
        sessionId: this.config?.activeChat?.sessionId,
        channel: this.config?.activeChat?.channel,
        reason: jobId,
      });
      await this.notifyIssue({ result, config: this.config, jobId, scheduledAt });
      return result;
    } catch (error) {
      await this.notifyIssue({ error, config: this.config, jobId, scheduledAt });
      throw error;
    }
  }
}

export function createDailyPipelineJobs({ config, runner }) {
  if (!config.life?.pipeline?.enabled) return [];
  return [
    {
      id: "daily.pipeline.morning",
      name: "优和用户的每日计划与小记",
      enabled: true,
      schedule: {
        kind: "daily",
        time: config.life.pipeline.morningTime,
        timeZone: BEIJING_TIME_ZONE,
        dueWindowMs: config.life.pipeline.dueWindowMs,
        allowLate: true,
      },
      run: ({ jobId, scheduledAt }) => runner.run({ mode: "morning", jobId, scheduledAt }),
    },
  ];
}
