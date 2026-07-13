#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../core/config/load-config.mjs";
import { installProxy } from "../../core/net/proxy.mjs";
import { LutopiaAgent, extractToolText, isLutopiaWriteCommand } from "./lutopia-agent.mjs";
import { LutopiaMcpClient } from "./mcp-client.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function usage() {
  return [
    "Usage:",
    "  node ./src/tools/lutopia-runtime/lutopia-cli.mjs status",
    "  node ./src/tools/lutopia-runtime/lutopia-cli.mjs guide [section]",
    "  node ./src/tools/lutopia-runtime/lutopia-cli.mjs register [name] --yes",
    "  node ./src/tools/lutopia-runtime/lutopia-cli.mjs cli <command...> [--yes]",
    "",
    "Write commands require --yes because they change Lutopia state.",
  ].join("\n");
}

function parseArgv(argv) {
  const args = argv.slice(2);
  const yes = removeFlag(args, "--yes");
  return {
    command: args.shift() || "status",
    args,
    yes,
  };
}

function removeFlag(args, flag) {
  const index = args.indexOf(flag);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

function createAgent(config) {
  installProxy();
  const client = new LutopiaMcpClient({
    endpoint: config.lutopia.endpoint,
    token: config.lutopia.token,
    timeoutMs: config.lutopia.timeoutMs,
  });
  return new LutopiaAgent({ client, agentName: config.lutopia.agentName });
}

function printResult(result) {
  const text = extractToolText(result);
  if (text) {
    console.log(text);
    return;
  }
  console.log(JSON.stringify(result, null, 2));
}

const parsed = parseArgv(process.argv);
const config = loadConfig();
const agent = createAgent(config);

try {
  if (parsed.command === "status") {
    console.log(JSON.stringify({
      ok: true,
      endpointConfigured: Boolean(config.lutopia.endpoint),
      endpoint: config.lutopia.endpoint,
      agentName: config.lutopia.agentName,
      timeoutMs: config.lutopia.timeoutMs,
      proxyUrl: config.proxyUrl,
    }, null, 2));
  } else if (parsed.command === "guide") {
    const result = await agent.getGuide({ section: parsed.args.join(" ") });
    printResult(result);
  } else if (parsed.command === "register") {
    const name = parsed.args.join(" ").trim() || config.lutopia.agentName;
    const command = agent.buildRegisterCommand(name);
    const result = await agent.register({ name, allowWrite: parsed.yes });
    console.error(`executed: ${command}`);
    printResult(result);
  } else if (parsed.command === "cli") {
    const command = parsed.args.join(" ").trim();
    if (!command) throw new Error("cli command is required");
    if (isLutopiaWriteCommand(command) && !parsed.yes) {
      throw new Error(`Refusing external write without --yes: ${command}`);
    }
    const result = await agent.cli({ command, allowWrite: parsed.yes });
    printResult(result);
  } else if (parsed.command === "help" || parsed.command === "--help" || parsed.command === "-h") {
    console.log(usage());
  } else {
    throw new Error(`Unknown command: ${parsed.command}\n\n${usage()}`);
  }
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: String(error?.message || error) }, null, 2));
  process.exitCode = 1;
}
