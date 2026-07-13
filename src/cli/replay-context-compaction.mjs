import fs from "node:fs/promises";
import path from "node:path";

import { loadConfig } from "../core/config/load-config.mjs";
import { paths } from "../core/config/project-paths.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../core/config/real-session.mjs";
import { beijingIsoLike } from "../core/time/beijing-time.mjs";
import { createProvider } from "../providers/provider.mjs";
import { createNsfwTextProvider } from "../providers/nsfw-text-provider.mjs";
import { ContextManager } from "../persona/context/context-manager.mjs";
import { readAllSemanticEvents } from "../persona/context/semantic-transcript-store.mjs";

const DEFAULT_SINCE_AT = "2026-06-23T00:00:00+08:00";

function parseArgs(argv) {
  const args = {
    sinceAt: DEFAULT_SINCE_AT,
    untilAt: "",
    sessionId: REAL_WEIXIN_SESSION_ID,
    providerName: "",
    outDir: "",
    forceFinal: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--since") args.sinceAt = argv[++index] || args.sinceAt;
    else if (arg === "--until") args.untilAt = argv[++index] || "";
    else if (arg === "--session") args.sessionId = argv[++index] || args.sessionId;
    else if (arg === "--provider") args.providerName = argv[++index] || "";
    else if (arg === "--out-dir") args.outDir = argv[++index] || "";
    else if (arg === "--force-final") args.forceFinal = true;
    else if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function usage() {
  return [
    "Usage: node ./src/cli/replay-context-compaction.mjs [--since ISO] [--until ISO] [--provider dspro|xai-oauth|gemini-api|deepseek] [--out-dir PATH] [--force-final]",
    "",
    "Replays semantic transcript into a temporary transcript/state and runs real context compaction.",
  ].join("\n");
}

function textChars(text) {
  return [...String(text || "")].length;
}

function safeStamp(value = beijingIsoLike()) {
  return String(value || beijingIsoLike()).replace(/[^0-9A-Za-z_-]+/g, "-").replace(/-+$/g, "");
}

function eventInRange(event, { sinceAt, untilAt }) {
  const at = String(event?.at || "");
  if (sinceAt && at < sinceAt) return false;
  if (untilAt && at > untilAt) return false;
  return true;
}

function isReplayEvent(event) {
  if (!event) return false;
  if (event.source === "context_compaction") return false;
  if (event.source === "control") return false;
  if ((!event.text || !String(event.text).trim()) && !Array.isArray(event.mediaRefs) && !event.meta?.mediaInputs?.length) return false;
  return true;
}

async function appendJsonLine(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.appendFile(filePath, `${JSON.stringify(value)}\n`, "utf8");
}

async function writeJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function providerForReplay(config, providerName) {
  const requested = String(providerName || "").trim();
  if (requested) return createProvider(config, { providerName: requested, scope: "chat" });
  return createNsfwTextProvider(config);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  const config = loadConfig();
  const sessionId = resolveSessionId(args.sessionId);
  const startedAt = beijingIsoLike();
  const outDir = args.outDir
    ? path.resolve(args.outDir)
    : path.join(paths.runtime, "context", "replay", `replay-${safeStamp(startedAt)}`);
  const statePath = path.join(outDir, "shared-context.json");
  const transcriptPath = path.join(outDir, "semantic-replay.jsonl");
  const auditDir = path.join(outDir, "compaction-runs");
  const replayLogPath = path.join(outDir, "replay-log.jsonl");
  await fs.mkdir(outDir, { recursive: true });

  const provider = await providerForReplay(config, args.providerName);
  const events = (await readAllSemanticEvents({ sessionId }))
    .filter((event) => eventInRange(event, args))
    .filter(isReplayEvent)
    .sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
  const manager = new ContextManager({
    sessionId,
    channel: "weixin",
    statePath,
    transcriptPath,
    options: {
      ...(config.llm?.context || {}),
      compactionAuditDir: auditDir,
    },
  });

  await writeJson(path.join(outDir, "replay-meta.json"), {
    status: "running",
    startedAt,
    sessionId,
    sinceAt: args.sinceAt,
    untilAt: args.untilAt || null,
    provider: provider.name || args.providerName || "nsfwTextProcessing",
    eventCount: events.length,
    statePath,
    transcriptPath,
    auditDir,
    forceFinal: args.forceFinal,
    options: config.llm?.context || {},
  });

  let compactionCount = 0;
  for (const [index, event] of events.entries()) {
    await appendJsonLine(transcriptPath, event);
    const result = await manager.compactContext(provider);
    if (result.compacted) {
      compactionCount += 1;
      const entry = {
        at: beijingIsoLike(),
        type: "threshold-compaction",
        compactionCount,
        eventIndex: index + 1,
        sourceEventAt: event.at || null,
        compactedEvents: result.compactedEvents,
        keptEvents: result.keptEvents,
        recentChars: result.recentChars,
        rollingSummaryChars: result.rollingSummaryChars,
        runDir: result.state?.lastCompactionMeta?.runDir || null,
        summaryCompression: result.state?.lastCompactionMeta?.summaryCompression || null,
      };
      await appendJsonLine(replayLogPath, entry);
      console.log(JSON.stringify(entry));
    }
  }

  if (args.forceFinal) {
    const result = await manager.compactContext(provider, { force: true });
    if (result.compacted) {
      compactionCount += 1;
      const entry = {
        at: beijingIsoLike(),
        type: "force-final-compaction",
        compactionCount,
        compactedEvents: result.compactedEvents,
        keptEvents: result.keptEvents,
        recentChars: result.recentChars,
        rollingSummaryChars: result.rollingSummaryChars,
        runDir: result.state?.lastCompactionMeta?.runDir || null,
        summaryCompression: result.state?.lastCompactionMeta?.summaryCompression || null,
      };
      await appendJsonLine(replayLogPath, entry);
      console.log(JSON.stringify(entry));
    }
  }

  const finalState = await manager.loadState();
  await fs.writeFile(path.join(outDir, "final-summary.txt"), String(finalState.rollingSummary || ""), "utf8");
  await writeJson(path.join(outDir, "replay-meta.json"), {
    status: "succeeded",
    startedAt,
    finishedAt: beijingIsoLike(),
    sessionId,
    sinceAt: args.sinceAt,
    untilAt: args.untilAt || null,
    provider: provider.name || args.providerName || "nsfwTextProcessing",
    eventCount: events.length,
    compactionCount,
    finalRollingSummaryChars: textChars(finalState.rollingSummary || ""),
    finalRecentStartAt: finalState.recentStartAt || null,
    statePath,
    transcriptPath,
    auditDir,
    replayLogPath,
    forceFinal: args.forceFinal,
  });
  console.log(JSON.stringify({
    status: "succeeded",
    outDir,
    eventCount: events.length,
    compactionCount,
    finalRollingSummaryChars: textChars(finalState.rollingSummary || ""),
    finalRecentStartAt: finalState.recentStartAt || null,
  }));
}

main().catch(async (error) => {
  console.error(error?.stack || error?.message || String(error));
  process.exitCode = 1;
});
