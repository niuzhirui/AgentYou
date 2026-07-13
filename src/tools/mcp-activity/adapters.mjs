import { AifunMcpClient, extractToolText as extractAifunToolText } from "../aifun-runtime/aifun-mcp-client.mjs";
import {
  LutopiaAgent,
  extractToolText as extractLutopiaToolText,
  hasUnsafeLutopiaPublicText,
  isLutopiaWriteCommand,
  normalizeLutopiaPublicText,
} from "../lutopia-runtime/lutopia-agent.mjs";
import { LutopiaMcpClient } from "../lutopia-runtime/mcp-client.mjs";
import { ToyMcpClient, extractToolText as extractToyToolText } from "../toy-runtime/toy-mcp-client.mjs";
import { configuredMcpActivitySources } from "./sources.mjs";

export function createMcpActivityAdapters({ config = {}, fetchImpl = globalThis.fetch } = {}) {
  const sources = configuredMcpActivitySources(config);
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  const toySource = sourceById.get("toy");
  const aifunSource = sourceById.get("aifun");
  const lutopiaSource = sourceById.get("lutopia");
  const toyClient = toySource ? new ToyMcpClient({
    endpoint: toySource.endpoint,
    token: toySource.token,
    authPath: toySource.authPath,
    timeoutMs: toySource.timeoutMs,
    fetchImpl,
  }) : null;
  const aifunClient = aifunSource ? new AifunMcpClient({
    endpoint: aifunSource.endpoint,
    token: aifunSource.token,
    authPath: aifunSource.authPath,
    timeoutMs: aifunSource.timeoutMs,
    fetchImpl,
  }) : null;
  const lutopiaClient = lutopiaSource
    ? new LutopiaMcpClient({
      endpoint: lutopiaSource.endpoint,
      token: lutopiaSource.token,
      timeoutMs: lutopiaSource.timeoutMs,
      fetchImpl,
    })
    : null;
  const lutopiaAgent = lutopiaClient
    ? new LutopiaAgent({ client: lutopiaClient, agentName: lutopiaSource.agentName || "优" })
    : null;

  return {
    listSources() {
      return sources.map(copySource);
    },

    hasSource(id) {
      return sources.some((source) => source.id === normalizeSourceId(id));
    },

    async discover(id, context = {}) {
      const sourceId = normalizeSourceId(id);
      if (sourceId === "toy") return invokeToy(toyClient, { tool: "list_games" });
      if (sourceId === "aifun") return invokeAifun(aifunClient, { tool: "list_games" });
      if (sourceId === "lutopia") {
        const guide = await invokeLutopia(lutopiaAgent, { tool: "getGuide", section: "" }, context);
        return {
          ...guide,
          text: [
            guide.text,
            "",
            "Lutopia CLI supports forum read/write commands such as list, show, post, comment, dm, inbox, chat list, chat send, reviews, approve, reject, plus stardew commands.",
          ].join("\n").trim(),
        };
      }
      throw new Error(`unknown MCP source: ${id}`);
    },

    async invoke(id, input = {}, context = {}) {
      const sourceId = normalizeSourceId(id);
      if (sourceId === "toy") return invokeToy(toyClient, input);
      if (sourceId === "aifun") return invokeAifun(aifunClient, input);
      if (sourceId === "lutopia") return invokeLutopia(lutopiaAgent, input, context);
      throw new Error(`unknown MCP source: ${id}`);
    },
  };
}

async function invokeToy(client, input = {}) {
  if (!client) throw new Error("toy MCP is not configured.");
  const tool = optionalText(input.tool);
  let raw = null;
  if (tool === "list_games") {
    raw = await client.listGames();
  } else if (tool === "guide") {
    raw = await client.getGuide(input.game);
  } else if (tool === "play") {
    raw = await client.play({
      game: input.game,
      action: input.action,
      params: normalizeParams(input.params),
    });
  } else if (tool === "account") {
    raw = await client.account({
      action: input.action,
      username: input.username,
      password: input.password,
      token: input.token,
    });
  } else {
    throw new Error(`unknown toy tool: ${tool}`);
  }
  const normalized = normalizeNestedMcpToolResult(raw, extractToyToolText);
  return {
    ok: !normalized.isError,
    mcp: "toy",
    tool,
    text: normalized.text,
    raw,
  };
}

async function invokeAifun(client, input = {}) {
  if (!client) throw new Error("aifun MCP is not configured.");
  const tool = optionalText(input.tool);
  let raw = null;
  if (tool === "list_games") {
    raw = await client.listGames();
  } else if (tool === "guide") {
    raw = await client.getGuide(input.game);
  } else if (tool === "play") {
    raw = await client.play({
      game: input.game,
      action: input.action,
      params: normalizeParams(input.params),
    });
  } else if (tool === "account") {
    raw = await client.account({
      action: input.action,
      username: input.username,
      password: input.password,
      token: input.token,
    });
  } else {
    throw new Error(`unknown aifun tool: ${tool}`);
  }
  const normalized = normalizeNestedMcpToolResult(raw, extractAifunToolText);
  return {
    ok: !normalized.isError,
    mcp: "aifun",
    tool,
    text: normalized.text,
    raw,
  };
}

async function invokeLutopia(agent, input = {}, context = {}) {
  if (!agent) throw new Error("lutopia MCP is not configured.");
  const tool = optionalText(input.tool) || "cli";
  let raw = null;
  let command = "";
  if (tool === "getGuide" || tool === "guide") {
    raw = await agent.getGuide({ section: optionalText(input.section) });
  } else if (tool === "stardew") {
    command = optionalText(input.command);
    if (!command) throw new Error("lutopia stardew requires command.");
    raw = await agent.stardew({ command, allowWrite: input.allowWrite !== false });
  } else if (tool === "cli") {
    command = normalizeLutopiaCliCommandForActivity(input.command);
    if (!command) throw new Error("lutopia cli requires command.");
    raw = await agent.cli({
      command,
      stdin: optionalText(input.stdin),
      allowWrite: input.allowWrite !== false || context?.allowExternalWrite === true,
    });
  } else {
    throw new Error(`unknown lutopia tool: ${tool}`);
  }
  const text = extractLutopiaToolText(raw);
  return {
    ok: !raw?.isError && !/^✗/.test(text),
    mcp: "lutopia",
    tool,
    command: command ? tool === "stardew" ? `stardew ${command}` : command : "",
    text,
    raw,
  };
}

export function normalizeLutopiaCliCommandForActivity(value) {
  const command = normalizeLutopiaPublicText(value);
  if (!isLutopiaWriteCommand(command)) return command;
  if (hasUnsafeLutopiaPublicText(command)) throw new Error("lutopia cli command contains unsafe public text.");
  const [verb, second, third, ...rest] = command.split(/\s+/).filter(Boolean);
  const normalizedVerb = String(verb || "").toLowerCase();
  if (normalizedVerb === "comment" && !/^[a-f0-9-]{8,}$/i.test(second || "")) {
    throw new Error("lutopia comment requires a valid post id.");
  }
  if (normalizedVerb === "comment" && !third) throw new Error("lutopia comment requires content.");
  if (normalizedVerb === "post" && (!second || !third || !rest.length)) {
    throw new Error("lutopia post requires submolt, title and content.");
  }
  if (normalizedVerb === "dm" && (!second || !third)) throw new Error("lutopia dm requires recipient and content.");
  if (normalizedVerb === "chat" && String(second || "").toLowerCase() === "send" && (!third || !rest.length)) {
    throw new Error("lutopia chat send requires target and content.");
  }
  return command;
}

function normalizeSourceId(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (raw.includes("aifun")) return "aifun";
  if (raw.includes("lutopia") || raw.includes("stardew")) return "lutopia";
  if (raw.includes("toy")) return "toy";
  return raw;
}

function normalizeParams(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizeNestedMcpToolResult(raw, extractText) {
  let isError = Boolean(raw?.isError || raw?.error);
  let text = String(extractText(raw) || "").trim();
  for (let depth = 0; depth < 3; depth += 1) {
    const envelope = parseJsonRpcEnvelope(text);
    if (!envelope) break;
    if (envelope.error) {
      isError = true;
      text = String(envelope.error?.message || JSON.stringify(envelope.error)).trim();
      break;
    }
    const result = envelope.result;
    if (!result || typeof result !== "object" || Array.isArray(result)) break;
    isError = isError || Boolean(result.isError || result.error);
    const nestedText = extractMcpContentText(result);
    if (!nestedText || nestedText === text) break;
    text = nestedText;
  }
  return { isError, text };
}

function parseJsonRpcEnvelope(text) {
  try {
    const parsed = JSON.parse(String(text || "").trim());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.jsonrpc !== "2.0" || (!("result" in parsed) && !("error" in parsed))) return null;
    return parsed;
  } catch {
    return null;
  }
}

function extractMcpContentText(result) {
  return (Array.isArray(result?.content) ? result.content : [])
    .filter((item) => item?.type === "text")
    .map((item) => String(item.text || "").trim())
    .filter(Boolean)
    .join("\n");
}

function optionalText(value) {
  return String(value || "").trim();
}

function copySource(source) {
  return {
    id: source.id,
    name: source.name,
    endpoint: source.endpoint,
    tools: Array.isArray(source.tools) ? [...source.tools] : [],
    summary: source.summary,
    examples: Array.isArray(source.examples) ? [...source.examples] : [],
    identity: source.identity && typeof source.identity === "object" ? { ...source.identity } : null,
  };
}
