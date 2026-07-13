import { refreshCareHooks } from "../../persona/memory/short/care-hooks.mjs";
import { resolveSessionId } from "../../core/config/real-session.mjs";
import { BEIJING_TIME_ZONE } from "../../core/time/beijing-time.mjs";

export class CareHookRefreshJobRunner {
  constructor({ config, provider = null, providerFactory = null } = {}) {
    this.config = config;
    this.provider = provider;
    this.providerFactory = providerFactory;
  }

  async getProvider() {
    return this.provider || await this.providerFactory?.();
  }

  async run({ scheduledAt = new Date() } = {}) {
    const options = this.config?.careHooks || {};
    return refreshCareHooks({
      config: this.config,
      sessionId: resolveSessionId(options.sessionId || this.config?.activeChat?.sessionId),
      channel: options.channel || this.config?.activeChat?.channel || "weixin",
      provider: await this.getProvider(),
      now: scheduledAt,
    });
  }
}

export function createCareHookRefreshJobs({ config, runner }) {
  const options = config.careHooks || {};
  if (!options.enabled) return [];
  return [
    {
      id: "chat.careHooks.refresh",
      name: "优的关心候选维护",
      enabled: true,
      schedule: {
        kind: "daily",
        time: options.time || "05:00",
        timeZone: BEIJING_TIME_ZONE,
        dueWindowMs: options.dueWindowMs ?? 30 * 60 * 1000,
        allowLate: true,
      },
      run: ({ scheduledAt }) => runner.run({ scheduledAt }),
    },
  ];
}
