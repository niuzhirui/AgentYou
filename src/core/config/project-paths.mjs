import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const thisFile = fileURLToPath(import.meta.url);
const srcDir = path.resolve(path.dirname(thisFile), "..", "..");
const projectRoot = path.resolve(srcDir, "..");

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function mergeConfigLayers(base = {}, overlay = {}) {
  const output = isPlainObject(base) ? { ...base } : {};
  if (!isPlainObject(overlay)) return output;
  for (const [key, value] of Object.entries(overlay)) {
    output[key] = isPlainObject(value) && isPlainObject(output[key])
      ? mergeConfigLayers(output[key], value)
      : value;
  }
  return output;
}

export function loadEnvFileSync(filePath, env = process.env) {
  if (!fs.existsSync(filePath)) return env;
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^\s*([^#=\s]+)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    const name = match[1];
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (env[name] == null) env[name] = value;
  }
  return env;
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return {};
  return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
}

export function readProjectConfigSync(root = projectRoot) {
  return mergeConfigLayers(
    readJsonIfExists(path.join(root, "config.json")),
    readJsonIfExists(path.join(root, "config.local.json")),
  );
}

loadEnvFileSync(path.join(projectRoot, ".env"));
export const projectFileConfig = Object.freeze(readProjectConfigSync(projectRoot));

const configuredRuntimeRoot = String(process.env.AGENTYOU_RUNTIME_DIR || projectFileConfig.runtimeDir || "").trim();
const runtimeRoot = configuredRuntimeRoot
  ? (path.isAbsolute(configuredRuntimeRoot)
      ? path.resolve(configuredRuntimeRoot)
      : path.resolve(projectRoot, configuredRuntimeRoot))
  : path.join(projectRoot, "runtime");

export function projectPath(...parts) {
  return path.join(projectRoot, ...parts);
}

export function runtimePath(...parts) {
  return path.join(runtimeRoot, ...parts);
}

export const paths = Object.freeze({
  projectRoot,
  prompts: projectPath("prompts"),
  runtime: runtimeRoot,
  docs: projectPath("docs"),
  dailyPlansDir: runtimePath("daily", "plans"),
  dailyPlanActivityState: runtimePath("daily", "activity-state.json"),
  dailyLogsDir: runtimePath("daily", "logs"),
  relationshipPeople: runtimePath("relationships", "people.json"),
  relationshipPeopleMarkdown: runtimePath("relationships", "people.md"),
  relationshipDailyDir: runtimePath("relationships", "daily"),
  chatPromises: runtimePath("chat", "promises.json"),
  passiveTurns: runtimePath("chat", "passive-turns.json"),
  careHooks: runtimePath("chat", "care-hooks.json"),
  chatStyleReview: runtimePath("chat", "today-style-review.json"),
  chatStyleReviewHistory: runtimePath("chat", "style-review-history.jsonl"),
  activeChatRuntimeConfig: runtimePath("config", "active-chat.json"),
  lifeBaseCandidates: runtimePath("life", "base-candidates.json"),
  lifeBaseCandidateHistory: runtimePath("life", "base-candidates.jsonl"),
  lifeBaseState: runtimePath("life", "base-state.json"),
  lifeXhsCollectorPack: runtimePath("life", "xhs-collector-pack.json"),
  lifeXhsCollectorHistory: runtimePath("life", "xhs-collector-pack.jsonl"),
  lifeXhsKeywordState: runtimePath("life", "xhs-keyword-state.json"),
  lifeXhsCandidates: runtimePath("life", "xhs-candidates.json"),
  lifeXhsCandidateHistory: runtimePath("life", "xhs-candidates.jsonl"),
  providerState: runtimePath("provider", "state.json"),
  openaiOAuthAuth: runtimePath("auth", "openai-oauth.json"),
  openaiTextFallbackAuth: runtimePath("auth", "openai-text-fallback.json"),
  deepseekAuth: runtimePath("auth", "deepseek.json"),
  xaiOAuthAuth: runtimePath("auth", "xai-oauth.json"),
  minimaxAuth: runtimePath("auth", "minimax.json"),
  tavilyAuth: runtimePath("auth", "tavily.json"),
  toyAuth: runtimePath("auth", "toy.json"),
  aifunAuth: runtimePath("auth", "aifun.json"),
  zhihuAccessSecret: runtimePath("secrets", "zhihu-access-secret.txt"),
  sharedContextState: runtimePath("context", "shared-context.json"),
  generatedMedia: runtimePath("media", "generated"),
  inboundMedia: runtimePath("media", "inbound"),
  imageGenerationErrors: runtimePath("media", "image-errors"),
  youReferenceImage: projectPath("prompts", "base", "assets", "you-reference", "current.jpg"),
  heartbeatState: runtimePath("heartbeat", "state.json"),
  heartbeatLocationEvents: runtimePath("heartbeat", "location-events.jsonl"),
  weatherDir: runtimePath("weather"),
  weatherLogsDir: runtimePath("weather", "logs"),
  weatherStateDir: runtimePath("weather", "state"),
  newsDir: runtimePath("news"),
  newsLogsDir: runtimePath("news", "logs"),
  newsStateDir: runtimePath("news", "state"),
  codexChromeNewsSummaryPath: runtimePath("news", "state", "codex-chrome-summary.json"),
  mcpActivitySnapshot: runtimePath("mcp", "activity-snapshot.json"),
  mcpToySaves: runtimePath("mcp", "toy-saves.json"),
  toolTasks: runtimePath("tools", "tasks.json"),
  codexTasksDir: runtimePath("codex-tasks"),
  weixinDeliveryRetries: runtimePath("outbox", "weixin-delivery-retries.json"),
  dailyPipelineAlerts: runtimePath("alerts", "daily-pipeline-alerts.json"),
  userCurrentState: runtimePath("user", "current-state.txt"),
  userCurrentStateRefreshState: runtimePath("user", "current-state-refresh.json"),
  whereaboutsState: runtimePath("whereabouts", "locations.json"),
  whereaboutsKnownPlaces: runtimePath("whereabouts", "known-places.json"),
  phoneNotifications: runtimePath("phone-events", "notifications.json"),
  logs: runtimePath("logs"),
  schedulerState: runtimePath("scheduler", "state.json"),
  daemonLock: runtimePath("locks", "daemon.lock"),
});
