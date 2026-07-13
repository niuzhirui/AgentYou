import { createProvider } from "../providers/provider.mjs";
import { createNsfwTextProvider } from "../providers/nsfw-text-provider.mjs";
import { createForgePromptProvider } from "../providers/forge-prompt-provider.mjs";
import { AgentYouOutboxQueue } from "../channels/outbox-queue.mjs";
import { WeatherJobRunner } from "../tools/weather/weather-job.mjs";
import { NewsJobRunner } from "../tools/news/news-job.mjs";
import { ZhihuSummaryJobRunner } from "../tools/news/zhihu-summary-job.mjs";
import { ToolTaskRunner } from "../tools/tool-task-runner.mjs";
import { HeartbeatRunner } from "../heartbeat/heartbeat-runner.mjs";
import { ActiveChatJobRunner } from "./jobs/active-chat-job.mjs";
import { CareHookRefreshJobRunner, createCareHookRefreshJobs } from "./jobs/care-hook-refresh-job.mjs";
import { ChatStyleReviewJobRunner, createChatStyleReviewJobs } from "./jobs/chat-style-review-job.mjs";
import { DailyPipelineJobRunner, createDailyPipelineJobs } from "./jobs/daily-pipeline-job.mjs";
import { createHeartbeatJobs } from "./jobs/heartbeat-job.mjs";
import { RelationshipJobRunner, createRelationshipJobs } from "./jobs/relationships-job.mjs";
import { createWeatherJobs } from "./jobs/weather-job.mjs";
import { createNewsJobs } from "./jobs/news-job.mjs";
import { createZhihuSummaryJobs } from "./jobs/zhihu-summary-job.mjs";
import { createToolTaskJobs } from "./jobs/tool-task-job.mjs";
import { UserCurrentStateJobRunner, createUserCurrentStateJobs } from "./jobs/user-current-state-job.mjs";
import { WeixinDeliveryRetryJobRunner, createWeixinDeliveryRetryJobs } from "./jobs/weixin-delivery-retry-job.mjs";
import { ContextCompactionJobRunner, createContextCompactionJobs } from "./jobs/context-compaction-job.mjs";
import { PromiseCheckTaskRunner } from "../persona/memory/short/promise-check-queue.mjs";
import { createPromiseCheckJobs } from "./jobs/promise-check-job.mjs";
import { HotStoreArchiveJobRunner, createHotStoreArchiveJobs } from "./jobs/hot-store-archive-job.mjs";

export function createRuntimeJobs({ config }) {
  const providerFactory = () => createProvider(config);
  const chatProviderFactory = () => createProvider(config, { scope: "chat" });
  const nsfwTextProviderFactory = () => createNsfwTextProvider(config);
  const forgePromptProviderFactory = () => createForgePromptProvider(config);
  const outboxQueue = new AgentYouOutboxQueue(config.outbox);

  const dailyPipelineRunner = new DailyPipelineJobRunner({ config, providerFactory, dailyLogProviderFactory: nsfwTextProviderFactory });
  const relationshipRunner = new RelationshipJobRunner({ config, providerFactory: nsfwTextProviderFactory });
  const careHookRefreshRunner = new CareHookRefreshJobRunner({ config, providerFactory });
  const chatStyleReviewRunner = new ChatStyleReviewJobRunner({ config, providerFactory });
  const activeChatRunner = new ActiveChatJobRunner({ config, providerFactory: chatProviderFactory, outboundQueue: outboxQueue });
  const heartbeatRunner = new HeartbeatRunner({ config, activeChatRunner });
  const weatherRunner = new WeatherJobRunner({ config, providerFactory, outboundQueue: outboxQueue });
  const newsRunner = new NewsJobRunner({ config, providerFactory, outboundQueue: outboxQueue });
  const zhihuSummaryRunner = new ZhihuSummaryJobRunner({ config, providerFactory });
  const toolTaskRunner = new ToolTaskRunner({
    config,
    providerFactory: chatProviderFactory,
    mcpActivityProviderFactory: providerFactory,
    forgePromptProviderFactory,
    outboundQueue: outboxQueue,
  });
  const userCurrentStateRunner = new UserCurrentStateJobRunner({ config, providerFactory });
  const weixinDeliveryRetryRunner = new WeixinDeliveryRetryJobRunner({ config });
  const contextCompactionRunner = new ContextCompactionJobRunner({ config, providerFactory: nsfwTextProviderFactory });
  const promiseCheckRunner = new PromiseCheckTaskRunner({
    providerFactory: (task) => createProvider(config, {
      providerName: task.providerName,
      model: task.model,
      scope: "chat",
    }),
  });
  const hotStoreArchiveRunner = new HotStoreArchiveJobRunner();

  const heartbeatJobs = () => createHeartbeatJobs({ config, runner: heartbeatRunner });

  return {
    activeChatRunner,
    heartbeatJobs,
    jobs: [
      ...createDailyPipelineJobs({ config, runner: dailyPipelineRunner }),
      ...createRelationshipJobs({ config, runner: relationshipRunner }),
      ...createCareHookRefreshJobs({ config, runner: careHookRefreshRunner }),
      ...createChatStyleReviewJobs({ config, runner: chatStyleReviewRunner }),
      ...heartbeatJobs(),
      ...createWeatherJobs({ config, runner: weatherRunner }),
      ...createZhihuSummaryJobs({ config, runner: zhihuSummaryRunner }),
      ...createNewsJobs({ config, runner: newsRunner }),
      ...createToolTaskJobs({ runner: toolTaskRunner }),
      ...createUserCurrentStateJobs({ config, runner: userCurrentStateRunner }),
      ...createWeixinDeliveryRetryJobs({ config, runner: weixinDeliveryRetryRunner }),
      ...createContextCompactionJobs({ config, runner: contextCompactionRunner }),
      ...createPromiseCheckJobs({ runner: promiseCheckRunner }),
      ...createHotStoreArchiveJobs({ runner: hotStoreArchiveRunner }),
    ],
  };
}
