import { runDailyRelationshipStage } from "../../persona/memory/long/relationships.mjs";
import { resolveSessionId } from "../../core/config/real-session.mjs";
import { beijingDateKeyOffset, beijingSemanticDateKey, BEIJING_TIME_ZONE } from "../../core/time/beijing-time.mjs";

export class RelationshipJobRunner {
  constructor({ config, provider = null, providerFactory = null, relationshipStage = runDailyRelationshipStage } = {}) {
    this.config = config;
    this.provider = provider;
    this.providerFactory = providerFactory;
    this.relationshipStage = relationshipStage;
  }

  async getProvider() {
    return this.provider || await this.providerFactory?.();
  }

  async run({ scheduledAt = new Date() } = {}) {
    const options = this.config?.relationships || {};
    const currentSemanticDate = beijingSemanticDateKey(scheduledAt);
    return this.relationshipStage({
      provider: await this.getProvider(),
      dateKey: beijingDateKeyOffset(currentSemanticDate, -1),
      sessionId: resolveSessionId(options.sessionId || this.config?.activeChat?.sessionId),
      now: scheduledAt,
    });
  }
}

export function createRelationshipJobs({ config, runner }) {
  const options = config.relationships || {};
  if (options.enabled === false) return [];
  return [
    {
      id: "daily.relationships",
      name: "人物关系表维护",
      enabled: true,
      schedule: {
        kind: "daily",
        time: options.time || "05:40",
        timeZone: BEIJING_TIME_ZONE,
        dueWindowMs: options.dueWindowMs ?? 30 * 60 * 1000,
        allowLate: false,
      },
      run: ({ scheduledAt }) => runner.run({ scheduledAt }),
    },
  ];
}
