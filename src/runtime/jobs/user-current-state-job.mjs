import { refreshUserCurrentState } from "../../persona/memory/short/user-current-state.mjs";
import { resolveSessionId } from "../../core/config/real-session.mjs";

export class UserCurrentStateJobRunner {
  constructor({ config, provider = null, providerFactory = null } = {}) {
    this.config = config;
    this.provider = provider;
    this.providerFactory = providerFactory;
  }

  async getProvider() {
    return this.provider || await this.providerFactory?.();
  }

  async run({ scheduledAt = new Date() } = {}) {
    const options = this.config?.userCurrentState || {};
    return refreshUserCurrentState({
      config: this.config,
      sessionId: resolveSessionId(options.sessionId || this.config?.activeChat?.sessionId),
      provider: this.provider,
      providerFactory: this.provider ? null : this.providerFactory,
      now: scheduledAt,
      outputPath: options.outputPath,
      statePath: options.statePath,
      maxAgeMs: options.maxAgeMs,
    });
  }
}

export function createUserCurrentStateJobs({ config, runner }) {
  const options = config.userCurrentState || {};
  if (options.enabled === false) return [];
  return [
    {
      id: "user.currentState.refresh",
      name: "用户当前状态摘要",
      enabled: true,
      schedule: {
        kind: "interval",
        everyMs: options.intervalMs || 5 * 60 * 1000,
      },
      run: ({ scheduledAt }) => runner.run({ scheduledAt }),
    },
  ];
}
