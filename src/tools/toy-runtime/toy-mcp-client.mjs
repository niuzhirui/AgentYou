import { readFile } from "node:fs/promises";

const DEFAULT_ENDPOINT = "";
const DEFAULT_TIMEOUT_MS = 30000;

export class ToyMcpClient {
  constructor({
    endpoint = DEFAULT_ENDPOINT,
    token = "",
    authPath = "",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.endpoint = String(endpoint || DEFAULT_ENDPOINT).trim();
    this.token = String(token || "").trim();
    this.authPath = String(authPath || "").trim();
    this.timeoutMs = Number(timeoutMs) || DEFAULT_TIMEOUT_MS;
    this.fetchImpl = fetchImpl;
  }

  async listGames() {
    return this.callTool("list_games", {});
  }

  async getGuide(game) {
    return this.callTool("get_guide", { game: requiredText(game, "game") });
  }

  async play({ game, action, params = {} } = {}) {
    return this.callTool("play", {
      game: requiredText(game, "game"),
      action: requiredText(action, "action"),
      params: params && typeof params === "object" && !Array.isArray(params) ? params : {},
    });
  }

  async account(input = {}) {
    return this.callTool("account", compactObject(input), { useTokenEndpoint: false });
  }

  async callTool(name, args = {}, { useTokenEndpoint = true } = {}) {
    await this.initialize({ useTokenEndpoint });
    const response = await this.postJsonRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: requiredText(name, "name"),
        arguments: compactObject(args),
      },
    }, { useTokenEndpoint });
    if (response.error) throw new Error(`Toy MCP error: ${response.error.message || JSON.stringify(response.error)}`);
    return response.result;
  }

  async initialize({ useTokenEndpoint = true } = {}) {
    const response = await this.postJsonRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "agentyou-toy", version: "0.1.0" },
      },
    }, { useTokenEndpoint });
    if (response.error) throw new Error(`Toy MCP initialize error: ${response.error.message || JSON.stringify(response.error)}`);
    return response.result;
  }

  async postJsonRpc(payload, { useTokenEndpoint = true } = {}) {
    if (typeof this.fetchImpl !== "function") throw new Error("fetch is not available.");
    const response = await this.fetchImpl(await this.resolveEndpoint({ useTokenEndpoint }), {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text || "{}");
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      throw new Error(`Toy MCP POST failed: ${response.status} ${text.slice(0, 500)}`.trim());
    }
    if (!parsed || typeof parsed !== "object") {
      throw new Error(`Toy MCP returned non-JSON response: ${text.slice(0, 500)}`);
    }
    return parsed;
  }

  async resolveEndpoint({ useTokenEndpoint = true } = {}) {
    const base = normalizeBaseEndpoint(this.endpoint);
    if (!useTokenEndpoint) return base;
    const token = await this.resolveToken();
    return token ? new URL(encodeURIComponent(token), base).href : base;
  }

  async resolveToken() {
    if (this.token) return this.token;
    if (!this.authPath) return "";
    try {
      const raw = await readFile(this.authPath, "utf8");
      const parsed = JSON.parse(raw);
      return String(parsed?.token || "").trim();
    } catch {
      return "";
    }
  }
}

export function extractToolText(result) {
  return (Array.isArray(result?.content) ? result.content : [])
    .filter((item) => item?.type === "text")
    .map((item) => String(item.text || "").trim())
    .filter(Boolean)
    .join("\n");
}

function normalizeBaseEndpoint(endpoint) {
  const text = String(endpoint || DEFAULT_ENDPOINT).trim() || DEFAULT_ENDPOINT;
  return text.endsWith("/") ? text : `${text}/`;
}

function requiredText(value, name) {
  const text = String(value || "").trim();
  if (!text) throw new Error(`${name} is required`);
  return text;
}

function compactObject(value) {
  return Object.fromEntries(
    Object.entries(value || {}).filter(([, entry]) => entry !== "" && entry !== null && entry !== undefined),
  );
}
