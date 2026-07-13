import { rm } from "node:fs/promises";

import { loadConfig } from "../core/config/load-config.mjs";
import { readJsonIfExists, writeJsonFile } from "../core/storage/text-file.mjs";

const config = loadConfig();
const authPath = config.llm.deepseek.authPath;

function summarize(credential) {
  return credential
    ? {
      provider: credential.provider || "deepseek",
      baseUrl: credential.baseUrl || null,
      model: credential.model || null,
      hasApiKey: typeof credential.apiKey === "string" && credential.apiKey.length > 0,
      updatedAt: credential.updatedAt || credential.migratedAt || null,
    }
    : null;
}

function parseArgs(argv) {
  const command = argv[2] || "status";
  const apiKey = argv[3] || process.env.AGENTYOU_DEEPSEEK_API_KEY || process.env.DEEPSEEK_API_KEY || "";
  return { command, apiKey };
}

const args = parseArgs(process.argv);

if (args.command === "status") {
  const credential = await readJsonIfExists(authPath, null);
  console.log(JSON.stringify({ ok: true, authPath, credential: summarize(credential) }, null, 2));
} else if (args.command === "set") {
  if (!args.apiKey) throw new Error("DeepSeek API key missing. Pass it as the first argument or set AGENTYOU_DEEPSEEK_API_KEY.");
  const credential = {
    type: "api-key",
    provider: "deepseek",
    apiKey: args.apiKey,
    baseUrl: config.llm.deepseek.baseUrl,
    model: config.llm.deepseek.model,
    updatedAt: new Date().toISOString(),
  };
  await writeJsonFile(authPath, credential);
  console.log(JSON.stringify({ ok: true, authPath, credential: summarize(credential) }, null, 2));
} else if (args.command === "logout") {
  await rm(authPath, { force: true });
  console.log(JSON.stringify({ ok: true, authPath, removed: true }, null, 2));
} else {
  throw new Error(`Unknown DeepSeek auth command: ${args.command}`);
}
