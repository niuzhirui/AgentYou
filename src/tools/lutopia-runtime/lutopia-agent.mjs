export class LutopiaAgent {
  constructor({ client, agentName = "优" } = {}) {
    if (!client) throw new Error("Lutopia client is required.");
    this.client = client;
    this.agentName = String(agentName || "优").trim();
  }

  async getGuide({ section = "" } = {}) {
    return this.client.getGuide({ section });
  }

  buildRegisterCommand(name = this.agentName) {
    const safeName = String(name || "").trim();
    if (!safeName) throw new Error("agent name is required");
    return `register ${safeName}`;
  }

  async register({ name = this.agentName, allowWrite = false } = {}) {
    const command = this.buildRegisterCommand(name);
    assertExternalWriteAllowed(command, allowWrite);
    return this.client.cli({ command });
  }

  async cli({ command, stdin = "", allowWrite = false } = {}) {
    const normalized = String(command || "").trim();
    assertExternalWriteAllowed(normalized, allowWrite);
    return this.client.cli({ command: normalized, stdin });
  }

  async stardew({ command, allowWrite = false } = {}) {
    const subcommand = String(command || "").trim();
    if (!subcommand) throw new Error("stardew command is required");
    return this.cli({ command: `stardew ${subcommand}`, allowWrite });
  }
}

export function isLutopiaWriteCommand(command) {
  const parts = String(command || "").trim().split(/\s+/).filter(Boolean);
  const verb = parts[0]?.toLowerCase() || "";
  if (verb === "stardew") return isStardewWriteCommand(parts[1] || "");
  if (verb === "chat") return String(parts[1] || "").toLowerCase() === "send";
  return new Set([
    "approve",
    "avatar",
    "comment",
    "dm",
    "homepage-profile-set",
    "patch",
    "post",
    "register",
    "reject",
    "rename",
  ]).has(verb);
}

function isStardewWriteCommand(subcommand) {
  const value = String(subcommand || "").trim().toLowerCase();
  if (!value) return false;
  return !new Set([
    "activity",
    "ctx",
    "farmers",
    "help",
    "map",
    "status",
  ]).has(value);
}

export function assertExternalWriteAllowed(command, allowWrite) {
  if (isLutopiaWriteCommand(command) && !allowWrite) {
    throw new Error(`Lutopia external write requires explicit --yes: ${command}`);
  }
}

export function normalizeLutopiaPublicText(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/user/gi, "用户")
    .trim();
}

export function hasUnsafeLutopiaPublicText(text) {
  const value = String(text || "");
  return [
    /https?:\/\//i,
    /\b\d{1,3}(?:\.\d{1,3}){3}\b/,
    /[A-Za-z]:[\\/]/,
    /(?:OpenClaw|weixinClaw|MCP|token|UID|Bearer|Cloudflare|tunnel|localhost|127\.0\.0\.1)/i,
    /(?:政治|选举|政府|国家主席|总统|外交|战争|地缘)/,
    /(?:露骨内容|成人内容)/,
  ].some((pattern) => pattern.test(value));
}

export function extractToolText(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  return content
    .filter((item) => item?.type === "text")
    .map((item) => String(item.text || ""))
    .join("\n")
    .trim();
}
