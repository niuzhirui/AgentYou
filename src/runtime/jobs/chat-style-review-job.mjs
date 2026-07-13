import { refreshChatStyleReview } from "../../persona/memory/short/style-review.mjs";
import { resolveSessionId } from "../../core/config/real-session.mjs";

export class ChatStyleReviewJobRunner {
  constructor({ config, provider = null, providerFactory = null } = {}) {
    this.config = config;
    this.provider = provider;
    this.providerFactory = providerFactory;
  }

  async getProvider() {
    return this.provider || await this.providerFactory?.();
  }

  async run({ scheduledAt = new Date() } = {}) {
    const options = this.config?.chatStyleReview || {};
    return refreshChatStyleReview({
      sessionId: resolveSessionId(options.sessionId || this.config?.activeChat?.sessionId),
      provider: await this.getProvider(),
      now: scheduledAt,
      outputPath: options.outputPath,
      historyPath: options.historyPath,
      maxTranscriptChars: options.maxTranscriptChars,
      voiceExamplesMaxChars: options.voiceExamplesMaxChars,
    });
  }

}

export function createChatStyleReviewJobs({ config, runner }) {
  const options = config.chatStyleReview || {};
  if (!options.enabled) return [];
  const jobs = [
    {
      id: "chat.styleReview.refresh",
      name: "优的聊天风格复盘",
      enabled: true,
      schedule: {
        kind: "interval",
        everyMs: options.intervalMs || 60 * 60 * 1000,
      },
      run: ({ scheduledAt }) => runner.run({ scheduledAt }),
    },
  ];
  return jobs;
}
