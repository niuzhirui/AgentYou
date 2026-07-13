import { parseArgs } from "../core/cli/args.mjs";
import { createProvider } from "../providers/provider.mjs";
import { runBaseWriter } from "../persona/memory/daily/base-writer.mjs";

const args = parseArgs();
if (args.provider) process.env.AGENTYOU_LLM_PROVIDER = args.provider;

const result = await runBaseWriter({
  provider: await createProvider(),
  force: Boolean(args.force),
});

console.log(`${JSON.stringify(result, null, 2)}\n`);
