import { paths } from "../../core/config/project-paths.mjs";
import { readJsonIfExists, writeJsonFile } from "../../core/storage/text-file.mjs";
import { beijingIsoLike } from "../../core/time/beijing-time.mjs";

const DEFAULT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const DEFAULT_STORE = {
  version: 1,
  updatedAt: null,
  sources: [],
};

export async function readMcpActivitySnapshot(filePath = paths.mcpActivitySnapshot) {
  const raw = await readJsonIfExists(filePath, DEFAULT_STORE);
  return normalizeStore(raw);
}

export async function writeMcpActivitySnapshot(store, filePath = paths.mcpActivitySnapshot) {
  await writeJsonFile(filePath, normalizeStore(store));
}

export async function ensureMcpActivitySnapshot({
  adapters,
  filePath = paths.mcpActivitySnapshot,
  now = new Date(),
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  force = false,
} = {}) {
  if (!adapters?.listSources || !adapters?.discover) throw new Error("mcp activity adapters are required.");
  const current = await readMcpActivitySnapshot(filePath);
  const enabled = new Set(adapters.listSources().map((source) => source.id));
  const filtered = {
    ...current,
    sources: current.sources.filter((source) => enabled.has(source.id)),
  };
  if (!force && snapshotFresh(filtered, { now, maxAgeMs })) return filtered;
  return refreshMcpActivitySnapshot({ adapters, filePath, now });
}

export async function refreshMcpActivitySnapshot({
  adapters,
  filePath = paths.mcpActivitySnapshot,
  now = new Date(),
} = {}) {
  if (!adapters?.listSources || !adapters?.discover) throw new Error("mcp activity adapters are required.");
  const sources = [];
  for (const source of adapters.listSources()) {
    const item = {
      id: source.id,
      name: source.name,
      endpoint: source.endpoint,
      tools: Array.isArray(source.tools) ? [...source.tools] : [],
      summary: source.summary,
      examples: Array.isArray(source.examples) ? [...source.examples] : [],
      identity: source.identity && typeof source.identity === "object" ? { ...source.identity } : null,
      discoveryText: "",
      error: "",
      updatedAt: beijingIsoLike(now),
    };
    try {
      const result = await adapters.discover(source.id, { source: "mcp-activity-snapshot" });
      item.discoveryText = compactText(result?.text || "", 12000);
      item.error = result?.ok === false ? result?.error || "discover failed" : "";
    } catch (error) {
      item.error = String(error?.message || error);
    }
    sources.push(item);
  }
  const store = normalizeStore({
    version: 1,
    updatedAt: beijingIsoLike(now),
    sources,
  });
  await writeMcpActivitySnapshot(store, filePath);
  return store;
}

function snapshotFresh(store, { now = new Date(), maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  if (!Array.isArray(store?.sources) || !store.sources.length) return false;
  const updatedMs = Date.parse(String(store?.updatedAt || ""));
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(updatedMs) || !Number.isFinite(nowMs)) return false;
  return nowMs - updatedMs <= Math.max(0, Number(maxAgeMs) || DEFAULT_MAX_AGE_MS);
}

function normalizeStore(value) {
  return {
    ...DEFAULT_STORE,
    ...(value && typeof value === "object" ? value : {}),
    version: 1,
    sources: Array.isArray(value?.sources) ? value.sources.map(normalizeSource).filter((source) => source.id) : [],
  };
}

function normalizeSource(source) {
  return {
    id: String(source?.id || "").trim(),
    name: String(source?.name || "").trim(),
    endpoint: String(source?.endpoint || "").trim(),
    tools: Array.isArray(source?.tools) ? source.tools.map(String).filter(Boolean) : [],
    summary: String(source?.summary || "").trim(),
    examples: Array.isArray(source?.examples) ? source.examples.map(String).filter(Boolean) : [],
    identity: source?.identity && typeof source.identity === "object" && !Array.isArray(source.identity) ? { ...source.identity } : null,
    discoveryText: compactText(source?.discoveryText || "", 12000),
    error: String(source?.error || "").trim(),
    updatedAt: String(source?.updatedAt || "").trim(),
  };
}

function compactText(value, maxChars) {
  const text = String(value || "").trim();
  const max = Math.max(1, Number(maxChars) || 1000);
  return text.length > max ? `${text.slice(0, max).trim()}...` : text;
}
