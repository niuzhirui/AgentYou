import { parseArgs } from "../core/cli/args.mjs";
import { createProvider } from "../providers/provider.mjs";
import { createNsfwTextProvider } from "../providers/nsfw-text-provider.mjs";
import { loadConfig } from "../core/config/load-config.mjs";
import { resolveSessionId } from "../core/config/real-session.mjs";
import { runDailyPipeline } from "../persona/memory/daily/daily-pipeline.mjs";

const args = parseArgs();
if (args.provider) process.env.AGENTYOU_LLM_PROVIDER = args.provider;
const config = loadConfig();

const result = await runDailyPipeline({
  mode: args.mode || "morning",
  provider: await createProvider(config),
  dailyLogProvider: await createNsfwTextProvider(config),
  config,
  sessionId: resolveSessionId(args.session || args.sessionId || config.activeChat.sessionId),
  channel: args.channel || config.activeChat.channel || "weixin",
  dryRun: Boolean(args.dryRun),
  reason: args.reason || "manual",
});

console.log(`${JSON.stringify(result, null, 2)}\n`);
