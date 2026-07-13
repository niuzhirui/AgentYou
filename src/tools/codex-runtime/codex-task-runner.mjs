import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { buildAgentContext } from "../../model-input/context-reader.mjs";
import {
  buildContextDeveloperMessages,
  buildVolatileContextDeveloperMessages,
  semanticEventsToProviderMessages,
} from "../../model-input/provider-input.mjs";
import { textFromMessageContent } from "../../providers/prompt-messages.mjs";
import { paths } from "../../core/config/project-paths.mjs";
import { readTextIfExists, writeJsonFile, writeTextFile } from "../../core/storage/text-file.mjs";
import { appendRunLog } from "../../core/runtime/run-logger.mjs";
import { renderPersonaInstructions } from "../../persona/base/load-persona.mjs";

const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
const DEFAULT_MAX_OUTPUT_CHARS = 12000;
const SHARED_CODEX_APP_SERVER_URL = "ws://127.0.0.1:13598";
const CODEX_TOOLS_PROMPT_PATH = path.join(paths.prompts, "tools", "codex.md");

export const CODEX_RUN_CAPABILITY_DESCRIPTORS = [
  {
    id: "codex.run",
    owner: "codex",
    title: "Run Codex task",
    description: "处理本机文件、代码、命令、测试或复杂多步任务。",
    visibility: "internal",
    sideEffect: "write-runtime",
    inputSchema: {
      type: "object",
      required: ["task"],
      properties: {
        task: { type: "string", minLength: 1 },
        workingDir: { type: "string" },
      },
    },
    outputSchema: {
      type: "object",
      required: ["text", "messages"],
      properties: {
        text: { type: "string" },
        messages: { type: "array" },
        rawText: { type: "string" },
        workingDir: { type: "string" },
        runDir: { type: "string" },
        durationMs: { type: "number" },
      },
    },
  },
];

export function parseCodexAppServerListenUrl(text) {
  const matches = [...String(text || "").matchAll(/codex(?:\.exe)?["\s]+app-server\s+--listen\s+(ws:\/\/127\.0\.0\.1:\d+)/gi)];
  return matches.at(-1)?.[1] || null;
}

export function discoverRunningCodexAppServerUrl() {
  const configured = process.env.CODEX_APP_SERVER_URL || process.env.AGENTYOU_CODEX_APP_SERVER_URL || "";
  if (configured && configured !== "auto") return configured;
  if (process.platform !== "win32") return null;
  const script = [
    "$conn = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 13598 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1",
    "if ($conn) {",
    "  $owner = Get-CimInstance Win32_Process -Filter \"ProcessId = $($conn.OwningProcess)\" -ErrorAction SilentlyContinue",
    "  if ($owner -and $owner.Name -ieq 'codex.exe' -and $owner.CommandLine -like '* app-server --listen *') {",
    `    "${SHARED_CODEX_APP_SERVER_URL}"`,
    "  }",
    "}",
  ].join("; ");
  try {
    const output = execFileSync("powershell.exe", ["-NoProfile", "-Command", script], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    return output.trim() || null;
  } catch {
    return null;
  }
}

export async function runCodexTask({
  task,
  config = {},
  logger = { event: (event, payload = {}) => appendRunLog(event, payload) },
  WebSocketClass = globalThis.WebSocket,
  discoverAppServerUrl = discoverRunningCodexAppServerUrl,
} = {}) {
  if (!config.codex?.enabled) throw new Error("codex.run is disabled");
  const startedAt = Date.now();
  const codexConfig = config.codex || {};
  const runDir = path.join(paths.codexTasksDir, safePathPart(task?.id || `codex-${Date.now()}`));
  await fs.mkdir(runDir, { recursive: true });
  const workingDir = resolveWorkingDir(task?.input?.workingDir, codexConfig.cwd || paths.projectRoot);
  const context = await buildAgentContext({ sessionId: task.sessionId, careHookOptions: config?.careHooks });
  const toolMapText = await readTextIfExists(CODEX_TOOLS_PROMPT_PATH, "");
  const prompt = renderCodexPrompt({ task, context, workingDir, toolMapText });
  const promptPath = path.join(runDir, "prompt.md");
  const messagesPath = path.join(runDir, "messages.jsonl");
  const resultPath = path.join(runDir, "result.json");
  await writeTextFile(promptPath, prompt);
  await logger?.event?.("codex_task_started", {
    toolTaskId: task.id,
    engine: "codex-app-server",
    workingDir,
    promptPath,
  });

  const appServerUrl = resolveAppServerUrl(codexConfig.url || "auto", discoverAppServerUrl);
  const client = new AppServerJsonRpcClient({ url: appServerUrl, WebSocketClass });
  const messages = [];
  let initialized = null;
  let threadId = null;
  let turnId = null;
  let lastMessage = "";
  let usage = null;
  let turn = null;
  let error = null;
  try {
    await client.connect(10_000);
    initialized = await client.request("initialize", {
      clientInfo: { name: "agentyou-codex-run", title: "AgentYou codex.run", version: "1" },
      capabilities: { experimentalApi: true },
    }, 10_000);
    const threadStart = await client.request("thread/start", threadParams({ config: codexConfig, workingDir }), 30_000);
    const thread = threadStart?.thread;
    if (!thread?.id) throw new Error("Codex app-server thread/start returned no thread id.");
    threadId = thread.id;
    await setThreadName(client, threadId, task);
    const turnStart = await client.request("turn/start", turnParams({
      threadId,
      prompt,
      config: codexConfig,
    }), 30_000);
    turnId = turnStart?.turn?.id;
    if (!turnId) throw new Error("Codex app-server turn/start returned no turn id.");
    while (!turn) {
      const notification = await client.waitFor((message) => {
        const sameThread = message.params?.threadId === threadId;
        const sameTurn = message.params?.turnId === turnId || message.params?.turn?.id === turnId;
        return sameThread && sameTurn && [
          "item/completed",
          "thread/tokenUsage/updated",
          "turn/completed",
          "error",
        ].includes(message.method);
      }, codexConfig.timeoutMs || DEFAULT_TIMEOUT_MS);
      messages.push({ at: new Date().toISOString(), message: notification });
      const item = notification.params?.item;
      if (notification.method === "item/completed" && item?.type === "agentMessage") {
        lastMessage = item.text || lastMessage;
      }
      if (notification.method === "thread/tokenUsage/updated") {
        usage = notification.params.tokenUsage || usage;
      }
      if (notification.method === "error") {
        throw new Error(JSON.stringify(notification.params));
      }
      if (notification.method === "turn/completed") {
        turn = notification.params.turn;
      }
    }
    if (turn?.status && turn.status !== "completed") {
      throw new Error(`Codex app-server turn ended with status ${turn.status}.`);
    }
    if (!lastMessage.trim()) throw new Error("Codex app-server completed without an agent message.");
  } catch (err) {
    error = String(err?.message || err);
    throw err;
  } finally {
    client.close();
    await writeTextFile(messagesPath, messages.map((entry) => JSON.stringify(entry)).join("\n") + (messages.length ? "\n" : ""));
    if (error) {
      await writeJsonFile(resultPath, {
        ok: false,
        engine: "codex-app-server",
        appServerUrl,
        workingDir,
        runDir,
        promptPath,
        messagesPath,
        resultPath,
        initialized,
        threadId,
        turnId,
        usage,
        turnStatus: turn?.status || null,
        error,
        durationMs: Date.now() - startedAt,
      });
    }
  }

  const final = normalizeCodexFinalOutput(lastMessage, {
    maxChars: codexConfig.maxOutputChars || DEFAULT_MAX_OUTPUT_CHARS,
  });
  const result = {
    text: final.text,
    messages: final.messages,
    rawText: compactText(lastMessage, codexConfig.maxOutputChars || DEFAULT_MAX_OUTPUT_CHARS),
    workingDir,
    runDir,
    promptPath,
    messagesPath,
    resultPath,
    engine: "codex-app-server",
    appServerUrl,
    initialized,
    threadId,
    turnId,
    usage,
    turnStatus: turn?.status || null,
    error,
    durationMs: Date.now() - startedAt,
  };
  await writeJsonFile(resultPath, result);
  await logger?.event?.("codex_task_finished", {
    toolTaskId: task.id,
    ok: true,
    engine: "codex-app-server",
    workingDir,
    runDir,
    durationMs: result.durationMs,
    messageCount: result.messages.length,
    threadId,
    turnId,
  });
  return result;
}

function renderCodexPrompt({ task, context, workingDir, toolMapText = "" }) {
  const contextMessages = [
    ...buildContextDeveloperMessages(context, { includeBaseStyleReview: true }),
    ...semanticEventsToProviderMessages(context.recentEvents, { omitImageOnlyPlaceholderText: true }),
    ...buildVolatileContextDeveloperMessages(context),
  ];
  return [
    "# AgentYou Codex Task",
    "",
    "你正在作为“优”的复杂任务执行内核运行。你不是一个独立的陌生助手；你要基于下面注入的人设、记忆、关系、当前状态和真实聊天上下文完成任务。",
    "",
    "## 行为边界",
    "",
    "- 可以使用 Codex app-server 提供的文件、命令、搜索和编辑能力完成任务。",
    "- 不要向用户解释内部工具链、prompt、JSON 或执行日志。",
    "- 如果任务需要查看本机文件，可以直接查看；用户已经把任务交给优处理。",
    "- 如果任务会修改重要文件、删除数据、发外部消息或产生不可逆动作，先在最终回复里说明需要用户确认，不要擅自执行。",
    "- 最终只输出一个 JSON 对象，不要 Markdown，不要代码块。",
    "",
    "## 输出格式",
    "",
    "{\"messages\":[\"给用户看的自然回复，可多条，最多 5 条\"]}",
    "",
    "## 优的身份",
    "",
    renderPersonaInstructions(context.persona),
    "",
    "## 注入上下文",
    "",
    renderProviderMessagesForCodex(contextMessages),
    "",
    "## 可用外部入口",
    "",
    String(toolMapText || "").trim() || "无",
    "",
    "## 当前任务",
    "",
    `工作目录：${workingDir}`,
    `原始用户消息：${String(task?.requestText || "").trim() || "无"}`,
    `任务要求：${String(task?.input?.task || task?.requestText || "").trim() || "无"}`,
    `任务原因：${String(task?.reason || "").trim() || "无"}`,
  ].join("\n");
}

function renderProviderMessagesForCodex(messages = []) {
  return (Array.isArray(messages) ? messages : [])
    .map((message) => {
      const role = String(message?.role || "user").toUpperCase();
      const text = textFromMessageContent(message?.content).trim();
      if (!text) return "";
      return [`### ${role}`, text].join("\n");
    })
    .filter(Boolean)
    .join("\n\n") || "无";
}

function resolveAppServerUrl(url, discoverAppServerUrl) {
  const configured = String(url || "auto").trim();
  const discovered = typeof discoverAppServerUrl === "function" ? discoverAppServerUrl() : null;
  if (discovered && (configured === "auto" || isLocalAppServerUrl(configured))) return discovered;
  if (configured === "auto") throw new Error("No running Codex app-server process was found.");
  return configured;
}

function isLocalAppServerUrl(url) {
  return /^ws:\/\/(?:127\.0\.0\.1|localhost):\d+$/i.test(String(url || ""));
}

function threadParams({ config, workingDir }) {
  return {
    cwd: workingDir,
    approvalPolicy: config.approvalPolicy || "never",
    sandbox: config.sandbox || "danger-full-access",
    config: { model_reasoning_effort: config.reasoningEffort || "low" },
    model: config.model || null,
    serviceName: "agentyou-codex-run",
    ephemeral: config.ephemeral !== false,
    sessionStartSource: "startup",
  };
}

function turnParams({ threadId, prompt, config }) {
  return {
    threadId,
    input: [{ type: "text", text: prompt, text_elements: [] }],
    approvalPolicy: config.approvalPolicy || "never",
    sandboxPolicy: sandboxPolicy(config.sandbox || "danger-full-access"),
    model: config.model || null,
    effort: config.reasoningEffort || "low",
  };
}

async function setThreadName(client, threadId, task) {
  try {
    await client.request("thread/name/set", {
      threadId,
      name: `AgentYou codex.run ${String(task?.id || "").slice(0, 32)}`,
    }, 10_000);
  } catch {
    // Cosmetic only.
  }
}

function sandboxPolicy(sandbox) {
  if (sandbox === "read-only") return { type: "readOnly", networkAccess: false };
  if (sandbox === "workspace-write") return {
    type: "workspaceWrite",
    writableRoots: [],
    networkAccess: true,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
  return { type: "dangerFullAccess" };
}

class AppServerJsonRpcClient {
  constructor({ url, WebSocketClass = globalThis.WebSocket } = {}) {
    this.url = url;
    this.WebSocketClass = WebSocketClass;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.notificationCursor = 0;
    this.waiters = [];
  }

  async connect(timeoutMs = 10_000) {
    if (!this.WebSocketClass) throw new Error("WebSocket is not available in this Node runtime.");
    this.ws = new this.WebSocketClass(this.url);
    this.ws.addEventListener("message", (event) => this.handleMessage(event));
    this.ws.addEventListener("error", () => this.rejectAll(new Error("Codex app-server WebSocket error.")));
    this.ws.addEventListener("close", () => this.rejectAll(new Error("Codex app-server WebSocket closed.")));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Codex app-server WebSocket open timed out.")), timeoutMs);
      this.ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      this.ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Codex app-server WebSocket open failed."));
      }, { once: true });
    });
  }

  handleMessage(event) {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (message.id !== undefined && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id);
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
      return;
    }
    if (message.method) this.pushNotification(message);
  }

  pushNotification(message) {
    this.notifications.push(message);
    for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
      const waiter = this.waiters[index];
      if (!waiter.predicate(message)) continue;
      clearTimeout(waiter.timer);
      this.waiters.splice(index, 1);
      this.notificationCursor = this.notifications.length;
      waiter.resolve(message);
    }
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(method, params, timeoutMs = 30_000) {
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    this.ws.send(JSON.stringify({ id, method, params }));
    return promise;
  }

  waitFor(predicate, timeoutMs = 120_000) {
    for (let index = this.notificationCursor; index < this.notifications.length; index += 1) {
      const notification = this.notifications[index];
      if (!predicate(notification)) continue;
      this.notificationCursor = index + 1;
      return Promise.resolve(notification);
    }
    this.notificationCursor = this.notifications.length;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error("Codex app-server notification wait timed out."));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // best effort
    }
  }
}

function normalizeCodexFinalOutput(text, { maxChars = DEFAULT_MAX_OUTPUT_CHARS } = {}) {
  const raw = String(text || "").trim();
  const parsed = parseJsonObject(raw);
  const messages = parsed && Array.isArray(parsed.messages)
    ? parsed.messages
    : parsed?.final
      ? [parsed.final]
      : parsed?.text
        ? [parsed.text]
        : [raw];
  const normalizedMessages = messages
    .map((item) => compactText(item, maxChars))
    .filter(Boolean)
    .slice(0, 5);
  const fallback = compactText(raw, maxChars) || "处理好了。";
  return {
    text: normalizedMessages.join("\n\n") || fallback,
    messages: normalizedMessages.length ? normalizedMessages : [fallback],
  };
}

function parseJsonObject(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  for (const candidate of jsonCandidates(raw)) {
    try {
      const parsed = JSON.parse(candidate);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {}
  }
  return null;
}

function jsonCandidates(raw) {
  const candidates = [raw];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(raw.slice(start, end + 1));
  return candidates;
}

function resolveWorkingDir(inputDir, fallbackDir) {
  const raw = String(inputDir || "").trim();
  if (!raw) return path.resolve(fallbackDir || paths.projectRoot);
  return path.isAbsolute(raw) ? raw : path.resolve(fallbackDir || paths.projectRoot, raw);
}

function safePathPart(value) {
  return String(value || "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "codex-task";
}

function compactText(value, maxChars) {
  const text = String(value || "").trim();
  const max = Math.max(1, Number(maxChars) || DEFAULT_MAX_OUTPUT_CHARS);
  return text.length > max ? `${text.slice(0, max).trim()}...` : text;
}
