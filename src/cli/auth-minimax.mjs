import { rm } from "node:fs/promises";

import { loadConfig } from "../core/config/load-config.mjs";
import { readJsonIfExists, writeJsonFile } from "../core/storage/text-file.mjs";

const config = loadConfig();
const authPath = config.voiceGeneration.minimax.authPath;

function envApiKey() {
  return process.env.AGENTYOU_MINIMAX_API_KEY || process.env.MINIMAX_API_KEY || "";
}

function summarize(credential) {
  return credential
    ? {
      provider: credential.provider || "minimax",
      baseUrl: credential.baseUrl || null,
      hasApiKey: typeof credential.apiKey === "string" && credential.apiKey.length > 0,
      updatedAt: credential.updatedAt || null,
    }
    : null;
}

function parseArgs(argv) {
  const command = argv[2] || "status";
  const apiKey = argv[3] || envApiKey();
  return { command, apiKey };
}

const args = parseArgs(process.argv);

if (args.command === "status") {
  const credential = await readJsonIfExists(authPath, null);
  console.log(JSON.stringify({
    ok: true,
    authPath,
    credential: summarize(credential),
    env: { hasApiKey: Boolean(envApiKey()) },
  }, null, 2));
} else if (args.command === "set") {
  if (!args.apiKey) throw new Error("MiniMax API key missing. Pass it as the first argument or set AGENTYOU_MINIMAX_API_KEY.");
  const credential = {
    type: "api-key",
    provider: "minimax",
    apiKey: args.apiKey,
    baseUrl: config.voiceGeneration.minimax.baseUrl,
    updatedAt: new Date().toISOString(),
  };
  await writeJsonFile(authPath, credential);
  console.log(JSON.stringify({ ok: true, authPath, credential: summarize(credential) }, null, 2));
} else if (args.command === "logout") {
  await rm(authPath, { force: true });
  console.log(JSON.stringify({ ok: true, authPath, removed: true }, null, 2));
} else {
  throw new Error(`Unknown MiniMax auth command: ${args.command}`);
}
