import { parseArgs } from "../core/cli/args.mjs";
import { runPassiveChat } from "../chat/passive-chat.mjs";
import { resolveSessionId } from "../core/config/real-session.mjs";

const args = parseArgs();
if (args.provider) process.env.AGENTYOU_LLM_PROVIDER = args.provider;

function parseMediaInputs(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const result = await runPassiveChat({
  text: args.text || args._.join(" "),
  sessionId: resolveSessionId(args.session || args.sessionId),
  channel: args.channel || "local",
  mediaInputs: parseMediaInputs(args["media-inputs"] || args.mediaInputs),
  traceId: args["trace-id"] || args.traceId || "",
});

await new Promise((resolve) => {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`, resolve);
});
