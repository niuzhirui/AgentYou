const DEFAULT_TIMEOUT_MS = 30000;

export class LutopiaMcpClient {
  constructor({
    endpoint,
    token = "",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.endpoint = String(endpoint || "").trim();
    this.token = String(token || "").trim();
    this.timeoutMs = Number(timeoutMs) || DEFAULT_TIMEOUT_MS;
    this.fetchImpl = fetchImpl;
  }

  async getGuide({ section = "" } = {}) {
    return this.callTool("get_guide", this.withToken({
      section: optionalText(section),
    }));
  }

  async cli({ command, stdin = "" } = {}) {
    return this.callTool("cli", this.withToken({
      command: requiredText(command, "command"),
      stdin: optionalText(stdin),
    }));
  }

  async callTool(name, args = {}) {
    const session = await this.openSession();
    try {
      await session.post({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
        clientInfo: { name: "agentyou-lutopia", version: "0.1.0" },
        },
      });
      await session.readJsonRpc(1);
      await session.post({
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {},
      });
      await session.post({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: requiredText(name, "name"),
          arguments: compactObject(args),
        },
      });
      const response = await session.readJsonRpc(2);
      if (response.error) {
        throw new Error(`Lutopia MCP error: ${response.error.message || JSON.stringify(response.error)}`);
      }
      return response.result;
    } finally {
      session.close();
    }
  }

  async openSession() {
    if (!this.endpoint) throw new Error("Lutopia MCP endpoint is required.");
    if (typeof this.fetchImpl !== "function") throw new Error("fetch is not available.");
    const controller = new AbortController();
    const response = await this.fetchImpl(this.endpoint, {
      headers: { Accept: "text/event-stream" },
      signal: controller.signal,
    });
    if (!response?.ok) {
      controller.abort();
      throw new Error(`Lutopia MCP SSE failed: ${response?.status || "no-status"} ${response?.statusText || ""}`.trim());
    }
    if (!response.body?.getReader) {
      controller.abort();
      throw new Error("Lutopia MCP SSE response body is not readable.");
    }
    const session = new LutopiaMcpSession({
      endpoint: this.endpoint,
      controller,
      reader: response.body.getReader(),
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    });
    const endpointEvent = await session.readEvent((event) => event.event === "endpoint" && event.data);
    session.setPostUrl(new URL(endpointEvent.data.trim(), this.endpoint).href);
    return session;
  }

  withToken(args) {
    return this.token ? { token: this.token, ...args } : args;
  }
}

class LutopiaMcpSession {
  constructor({ endpoint, controller, reader, fetchImpl, timeoutMs }) {
    this.endpoint = endpoint;
    this.controller = controller;
    this.reader = reader;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.decoder = new TextDecoder();
    this.buffer = "";
    this.postUrl = "";
  }

  setPostUrl(postUrl) {
    this.postUrl = postUrl;
  }

  async post(payload) {
    if (!this.postUrl) throw new Error("Lutopia MCP post endpoint is not ready.");
    const response = await this.fetchImpl(this.postUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response?.ok) {
      const body = typeof response?.text === "function" ? await response.text() : "";
      throw new Error(`Lutopia MCP POST failed: ${response?.status || "no-status"} ${body}`.trim());
    }
    return response;
  }

  async readJsonRpc(id) {
    const event = await this.readEvent((item) => item.event === "message" && item.data.includes(`"id":${id}`));
    const parsed = JSON.parse(event.data);
    if (parsed.id !== id) {
      throw new Error(`Unexpected Lutopia MCP response id: ${parsed.id}`);
    }
    return parsed;
  }

  async readEvent(predicate) {
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      const frame = this.nextFrame();
      if (frame) {
        const event = parseSseFrame(frame);
        if (event && (!predicate || predicate(event))) return event;
        continue;
      }
      const remaining = Math.max(1, deadline - Date.now());
      const chunk = await readWithTimeout(this.reader, remaining);
      if (chunk.done) break;
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
    throw new Error(`Timed out waiting for Lutopia MCP SSE event from ${this.endpoint}`);
  }

  nextFrame() {
    const match = /\r?\n\r?\n/.exec(this.buffer);
    if (!match) return null;
    const frame = this.buffer.slice(0, match.index);
    this.buffer = this.buffer.slice(match.index + match[0].length);
    return frame;
  }

  close() {
    try {
      void this.reader.cancel();
    } catch {
      // best effort
    }
    try {
      this.controller.abort();
    } catch {
      // best effort
    }
  }
}

function parseSseFrame(frame) {
  const lines = String(frame || "").split(/\r?\n/);
  const event = { event: "message", data: "" };
  const data = [];
  for (const line of lines) {
    if (line.startsWith("event:")) event.event = line.slice(6).trim();
    if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  event.data = data.join("\n");
  return event.data || event.event ? event : null;
}

function readWithTimeout(reader, timeoutMs) {
  let timer = null;
  return Promise.race([
    reader.read(),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Lutopia MCP SSE read timed out.")), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function compactObject(value) {
  return Object.fromEntries(
    Object.entries(value || {}).filter(([, entry]) => entry !== "" && entry !== null && entry !== undefined),
  );
}

function requiredText(value, name) {
  const text = optionalText(value);
  if (!text) throw new Error(`${name} is required`);
  return text;
}

function optionalText(value) {
  return String(value || "").trim();
}
