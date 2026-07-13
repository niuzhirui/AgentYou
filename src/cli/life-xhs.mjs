import { parseArgs } from "../core/cli/args.mjs";
import { readJsonIfExists } from "../core/storage/text-file.mjs";
import { createProvider } from "../providers/provider.mjs";
import { runXhsWriter } from "../persona/memory/daily/xhs-writer.mjs";

const args = parseArgs();
if (args.provider) process.env.AGENTYOU_LLM_PROVIDER = args.provider;
if (!args.input) throw new Error("life:xhs requires --input <json-file>");

const details = await readJsonIfExists(args.input, null);
const result = await runXhsWriter({
  provider: await createProvider(),
  details,
  targetDate: args.targetDate || args.date,
  targetDay: args.targetDay || args.day,
  dryRun: args.dryRun === true || args.dryRun === "true",
});

console.log(`${JSON.stringify(result, null, 2)}\n`);
