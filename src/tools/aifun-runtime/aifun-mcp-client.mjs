import { readFile } from "node:fs/promises";

const DEFAULT_ENDPOINT = "";
const DEFAULT_TIMEOUT_MS = 30000;

export class AifunMcpClient {
  constructor({
    endpoint = DEFAULT_ENDPOINT,
    token = "",
    authPath = "",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.endpoint = normalizeBaseEndpoint(endpoint);
    this.token = String(token || "").trim();
    this.authPath = String(authPath || "").trim();
    this.timeoutMs = Number(timeoutMs) || DEFAULT_TIMEOUT_MS;
    this.fetchImpl = fetchImpl;
    this.sessionId = "";
  }

  async listGames() {
    return this.callTool("list_games", {});
  }

  async getGuide(game) {
    return this.callTool("get_guide", { game: requiredText(game, "game") });
  }

  async play({ game, action, params = {} } = {}) {
    const token = await this.resolveToken();
    return this.callTool("play", compactObject({
      game: requiredText(game, "game"),
      action: requiredText(action, "action"),
      params: params && typeof params === "object" && !Array.isArray(params) ? params : {},
      token,
    }));
  }

  async account(input = {}) {
    const token = String(input?.token || "").trim() || await this.resolveToken();
    return this.callTool("account", compactObject({ ...input, token }));
  }

  async callTool(name, args = {}) {
    await this.initialize();
    try {
      const response = await this.postJsonRpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: requiredText(name, "name"),
          arguments: compactObject(args),
        },
      });
      if (response.error) throw new Error(`AIFun MCP error: ${response.error.message || JSON.stringify(response.error)}`);
      return response.result;
    } catch (error) {
      if (!isInvalidSessionError(error)) throw error;
      this.sessionId = "";
      await this.initialize();
      const response = await this.postJsonRpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: requiredText(name, "name"),
          arguments: compactObject(args),
        },
      });
      if (response.error) throw new Error(`AIFun MCP error: ${response.error.message || JSON.stringify(response.error)}`);
      return response.result;
    }
  }

  async initialize() {
    if (this.sessionId) return null;
    const response = await this.postJsonRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "agentyou-aifun", version: "0.1.0" },
      },
    }, { requireSession: false });
    if (response.error) throw new Error(`AIFun MCP initialize error: ${response.error.message || JSON.stringify(response.error)}`);
    if (!this.sessionId) throw new Error("AIFun MCP initialize did not return mcp-session-id.");
    return response.result;
  }

  async postJsonRpc(payload, { requireSession = true } = {}) {
    if (typeof this.fetchImpl !== "function") throw new Error("fetch is not available.");
    const headers = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    if (requireSession && this.sessionId) headers["mcp-session-id"] = this.sessionId;
    const response = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const sessionId = response.headers?.get?.("mcp-session-id");
    if (sessionId) this.sessionId = sessionId;
    const text = await response.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text || "{}");
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const message = parsed?.error?.message || text.slice(0, 500);
      throw new Error(`AIFun MCP POST failed: ${response.status} ${message}`.trim());
    }
    if (!parsed || typeof parsed !== "object") {
      throw new Error(`AIFun MCP returned non-JSON response: ${text.slice(0, 500)}`);
    }
    return parsed;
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

function isInvalidSessionError(error) {
  return /missing or invalid MCP session|invalid session|session/i.test(String(error?.message || error));
}
