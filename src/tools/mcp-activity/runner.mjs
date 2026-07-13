import { appendRunLog } from "../../core/runtime/run-logger.mjs";
import { paths } from "../../core/config/project-paths.mjs";
import { buildAgentContext } from "../../model-input/context-reader.mjs";
import { createMcpActivityAdapters } from "./adapters.mjs";
import {
  prepareMcpActivityDecisionRequest,
  summarizeMcpActivityDecisionRequest,
} from "./decision-request-preflight.mjs";
import { buildMcpActivityDecisionRequest } from "./decision-prompt.mjs";
import { ensureMcpActivitySnapshot } from "./snapshot-store.mjs";
import { MCP_ACTIVITY_PLAYER_ID } from "./sources.mjs";
import {
  activityRequestsNewSave,
  isNewGameAction,
  readToySaves,
  renderToySaveGoalHint,
  resolveToySaveForActivity,
  updateToySavesFromStep,
  writeToySaves,
} from "./toy-saves.mjs";

export const DEFAULT_MCP_ACTIVITY_MAX_STEPS = 20;

class McpActivityPolicyError extends Error {
  constructor(message, code = "policy-blocked") {
    super(message);
    this.name = "McpActivityPolicyError";
    this.code = code;
  }
}

export async function runMcpActivityLoop({
  task,
  config = {},
  mcpAdapters = null,
  provider = null,
  fallbackProvider = null,
  context = {},
  logger = null,
  maxSteps = DEFAULT_MCP_ACTIVITY_MAX_STEPS,
  snapshotPath = undefined,
  snapshotMaxAgeMs = undefined,
  toySavesPath = undefined,
  agentContext = null,
  agentContextBuilder = buildAgentContext,
} = {}) {
  const input = normalizeInput(task?.input);
  if (!input.goal) throw new Error("mcp_activity requires goal.");
  if (!provider?.generateText) throw new Error("mcp_activity requires provider.generateText.");
  const stepLimit = positiveInt(input.maxSteps, positiveInt(maxSteps, DEFAULT_MCP_ACTIVITY_MAX_STEPS));
  const log = logger || { event: (event, payload = {}) => appendRunLog(event, payload) };
  const adapters = mcpAdapters || createMcpActivityAdapters({ config });
  const snapshot = await ensureMcpActivitySnapshot({
    adapters,
    filePath: snapshotPath,
    maxAgeMs: snapshotMaxAgeMs,
  });
  const sources = snapshot.sources || [];
  if (!sources.length) throw new Error("mcp_activity has no registered MCP sources.");
  const effectiveAgentContext = agentContext || await agentContextBuilder({
    sessionId: task?.sessionId || context?.sessionId,
    careHookOptions: config?.careHooks || {},
    contextStatePath: config?.llm?.context?.statePath,
  });
  const savesPath = toySavesPath || paths.mcpToySaves;
  let toySaves = await readToySaves(savesPath);
  let activeGame = "";
  let toySave = resolveToySaveForActivity(input, toySaves);
  let toySaveHint = renderToySaveGoalHint(toySave, {
    allowNewSave: activityRequestsNewSave({ task, input }),
  });
  let fullContextLoaded = false;

  const steps = [];
  try {
    for (let index = 0; index < stepLimit; index += 1) {
      const decision = await decideNextMcpActivityStep({
        task,
        input,
        sources,
        steps,
        provider,
        fallbackProvider,
        stepLimit,
        agentContext: effectiveAgentContext,
        toySaves,
        toySaveHint,
        includeFullContext: fullContextLoaded,
        logger: log,
      });
      await log.event?.("mcp_activity_decision", {
        toolTaskId: task?.id || null,
        thingId: input.thingId,
        step: index + 1,
        decisionType: decision.type,
        outcome: decision.outcome || "",
        mcp: decision.mcp || "",
        tool: decision.input?.tool || "",
        needFullContext: decision.needFullContext,
        fullContextLoaded,
      });

      if (decision.type === "next" && decision.needFullContext && !fullContextLoaded) {
        fullContextLoaded = true;
        index -= 1;
        continue;
      }

      if (decision.type === "final") {
        const outcome = normalizeFinalOutcome(decision.outcome, steps);
        return finish({
          input,
          messages: normalizeMessages(decision.messages),
          steps,
          sources,
          outcome,
          reason: outcome === "completed" ? "final" : `final-${outcome}`,
          error: outcome === "blocked" || outcome === "failed" ? lastStepError(steps) : "",
          toySave,
        });
      }

      let toolResult = null;
      try {
        toolResult = await invokeMcpStep({
          adapters,
          decision,
          context: {
            ...context,
            mcpActivityStep: index + 1,
            mcpActivityGoal: input.goal,
          },
        });
      } catch (error) {
        const message = String(error?.message || error);
        steps.push({
          index: index + 1,
          mcp: decision.mcp,
          input: decision.input,
          result: { ok: false, error: message },
          text: message,
        });
        throw error;
      }
      const step = {
        index: index + 1,
        mcp: decision.mcp,
        input: decision.input,
        result: toolResult,
        text: extractResultText(toolResult),
      };
      steps.push(step);
      activeGame = String(step.input?.game || activeGame).trim();
      const nextToySaves = updateToySavesFromStep(toySaves, {
        thingId: input.thingId,
        goal: input.goal,
        mcp: step.mcp,
        input: step.input,
        ok: toolResult?.ok !== false,
        text: step.text,
      });
      if (JSON.stringify(nextToySaves) !== JSON.stringify(toySaves)) {
        toySaves = nextToySaves;
        await writeToySaves(toySaves, savesPath);
      }
      toySave = resolveToySaveForActivity({ ...input, game: activeGame }, toySaves);
      toySaveHint = renderToySaveGoalHint(toySave, {
        allowNewSave: activityRequestsNewSave({ task, input }),
      });
      await log.event?.("mcp_activity_step", {
        toolTaskId: task?.id || null,
        thingId: input.thingId,
        step: step.index,
        mcp: step.mcp,
        tool: step.input?.tool || "",
        ok: toolResult?.ok !== false,
        textPreview: step.text.slice(0, 500),
      });
    }

    const outcome = lastStepFailed(steps) ? "blocked" : "stopped";
    return finish({
      input,
      messages: ["我先玩到这里。"],
      steps,
      sources,
      outcome,
      reason: "max-steps",
      error: outcome === "blocked" ? lastStepError(steps) : "",
      toySave,
    });
  } catch (error) {
    const blocked = error instanceof McpActivityPolicyError;
    return finish({
      input,
      messages: [],
      steps,
      sources,
      outcome: blocked ? "blocked" : "failed",
      reason: blocked ? error.code : "execution-error",
      error: String(error?.message || error),
      toySave,
    });
  }
}

async function decideNextMcpActivityStep({
  task,
  input,
  sources,
  steps,
  provider,
  fallbackProvider = null,
  stepLimit,
  agentContext,
  toySaves = null,
  toySaveHint = "",
  includeFullContext = false,
  logger = null,
}) {
  let lastDecisionError = "";
  const baseRequest = (providerForRequest) => buildMcpActivityDecisionRequest({
    task,
    input,
    sources,
    steps,
    provider: providerForRequest,
    stepLimit,
    agentContext,
    lastDecisionError,
    toySaves,
    toySaveHint,
    includeFullContext,
  });
  const attempts = [
    { provider, providerRole: "primary", compact: false },
    { provider, providerRole: "primary", compact: true },
    fallbackProvider?.generateText ? { provider: fallbackProvider, providerRole: "fallback", compact: true } : null,
  ].filter(Boolean);
  for (let attempt = 1; attempt <= attempts.length; attempt += 1) {
    const plan = attempts[attempt - 1];
    const rawRequest = baseRequest(plan.provider);
    const prepared = prepareMcpActivityDecisionRequest(rawRequest, { compact: plan.compact });
    if (prepared.fixes.length) {
      await logger?.event?.("mcp_activity_decision_request_preflight", {
        toolTaskId: task?.id || null,
        thingId: input.thingId,
        attempt,
        providerRole: plan.providerRole,
        compact: plan.compact,
        fixes: prepared.fixes,
        request: prepared.summary,
      });
    }
    try {
      const response = await plan.provider.generateText(prepared.request);
      if (!response?.ok) throw new Error(response?.error || "mcp_activity provider failed");
      const parsed = parseDecisionJson(response.text);
      if (parsed?.type === "final") {
        return {
          type: "final",
          outcome: normalizeDecisionOutcome(parsed.outcome),
          messages: normalizeMessages(parsed.messages),
        };
      }
      if (parsed?.type === "next" && parsed.input) {
        const mcp = normalizeMcpId(parsed.mcp || parsed.source || parsed.capability || parsed.input?.mcp);
        const stepInput = enforceMcpActivityIdentity(mcp, normalizeStepInput(parsed.input));
        assertSavePolicy({ task, input, steps, toySaves, mcp, stepInput });
        return {
          type: "next",
          needFullContext: parsed.needFullContext === true,
          mcp,
          input: stepInput,
        };
      }
      throw new Error("mcp_activity provider returned invalid decision");
    } catch (error) {
      lastDecisionError = String(error?.message || error);
      if (error instanceof McpActivityPolicyError) {
        await logger?.event?.("mcp_activity_decision_rejected", {
          toolTaskId: task?.id || null,
          thingId: input.thingId,
          attempt,
          providerRole: plan.providerRole,
          compact: plan.compact,
          code: error.code,
          error: lastDecisionError.slice(0, 500),
        });
        throw error;
      }
      await logger?.event?.("mcp_activity_decision_provider_failed", {
        toolTaskId: task?.id || null,
        thingId: input.thingId,
        attempt,
        providerRole: plan.providerRole,
        compact: plan.compact,
        retryable: isRetryableDecisionProviderError(error),
        error: lastDecisionError.slice(0, 500),
        request: summarizeMcpActivityDecisionRequest(prepared.request),
      });
      if (!isRetryableDecisionProviderError(error) && plan.providerRole === "fallback") throw error;
      if (attempt >= attempts.length) throw error;
    }
  }
  throw new Error("mcp_activity provider returned invalid decision");
}

function isRetryableDecisionProviderError(error) {
  const text = String(error?.message || error || "");
  return /HTTP\s*(400|408|409|429|500|502|503|504)|Bad Request|timeout|timed out|aborted|fetch failed|econn|etimedout|socket|network/i
    .test(text);
}

async function invokeMcpStep({ adapters, decision, context }) {
  const mcp = normalizeMcpId(decision.mcp);
  const input = normalizeStepInput(decision.input);
  return adapters.invoke(mcp, input, context);
}

function finish({ input, messages, steps, sources, outcome = "completed", reason, error = "", toySave = null }) {
  const normalizedMessages = normalizeMessages(messages);
  const fallbackText = steps.length ? steps[steps.length - 1].text : "";
  const normalizedOutcome = normalizeActivityOutcome(outcome);
  const ok = normalizedOutcome === "completed" || normalizedOutcome === "stopped";
  const failureText = error || normalizedMessages.join("\n") || fallbackText;
  return {
    ok,
    outcome: normalizedOutcome,
    error: ok ? "" : compactText(failureText, 2000),
    goal: input.goal,
    thingId: input.thingId,
    thingName: input.thingName,
    text: normalizedMessages.join("\n")
      || compactText(ok ? fallbackText : failureText, 2000)
      || (ok ? "活动处理好了。" : "活动没有完成。"),
    messages: normalizedMessages,
    steps: steps.map(toPersistedStep),
    sources: sources.map((source) => ({
      id: source.id,
      name: source.name,
      endpoint: source.endpoint,
      error: source.error || "",
    })),
    toySave: toySave || null,
    loop: {
      enabled: true,
      completed: normalizedOutcome === "completed",
      reason,
      stepCount: steps.length,
    },
  };
}

function normalizeInput(value) {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    goal: String(input.goal || "").trim(),
    maxSteps: positiveInt(input.maxSteps, 0),
    thingId: String(input.thingId || "").trim(),
    thingName: String(input.thingName || "").trim(),
  };
}

function normalizeStepInput(value) {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const params = input.params && typeof input.params === "object" && !Array.isArray(input.params)
    ? input.params
    : {};
  return {
    ...input,
    tool: String(input.tool || "").trim(),
    game: String(input.game || "").trim(),
    action: String(input.action || "").trim(),
    command: String(input.command || "").trim(),
    section: String(input.section || "").trim(),
    params,
  };
}

function normalizeMcpId(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (raw.includes("aifun")) return "aifun";
  if (raw.includes("lutopia") || raw.includes("stardew")) return "lutopia";
  if (raw.includes("toy")) return "toy";
  return raw;
}

function enforceMcpActivityIdentity(mcp, input) {
  if (!["toy", "aifun"].includes(mcp) || input.tool !== "play") return input;
  return {
    ...input,
    params: {
      ...input.params,
      player_id: MCP_ACTIVITY_PLAYER_ID,
    },
  };
}

function assertSavePolicy({ task, input, steps, toySaves, mcp, stepInput }) {
  if (!["toy", "aifun"].includes(mcp) || stepInput.tool !== "play" || !isNewGameAction(stepInput.action)) return;
  const alreadyOpenedThisRun = steps.some((step) => (
    ["toy", "aifun"].includes(step.mcp)
    && step.input?.tool === "play"
    && isNewGameAction(step.input?.action)
  ));
  if (alreadyOpenedThisRun) {
    throw new McpActivityPolicyError("new game/save may only be created once per activity run", "duplicate-new-save");
  }
  const save = resolveToySaveForActivity({ ...input, game: stepInput.game }, toySaves);
  if (save?.exists && !activityRequestsNewSave({ task, input })) {
    throw new McpActivityPolicyError(
      `existing ${save.game} save must be resumed; the original request did not ask for a new save`,
      "save-policy",
    );
  }
}

function normalizeDecisionOutcome(value) {
  const outcome = String(value || "").trim().toLowerCase();
  return ["completed", "blocked", "failed", "stopped"].includes(outcome) ? outcome : "";
}

function normalizeFinalOutcome(value, steps) {
  const requested = normalizeDecisionOutcome(value);
  if (lastStepFailed(steps) && (!requested || requested === "completed")) return "blocked";
  return requested || "completed";
}

function normalizeActivityOutcome(value) {
  return normalizeDecisionOutcome(value) || "failed";
}

function lastStepFailed(steps) {
  const last = Array.isArray(steps) ? steps[steps.length - 1] : null;
  return Boolean(last && last.result?.ok === false);
}

function lastStepError(steps) {
  const last = Array.isArray(steps) ? steps[steps.length - 1] : null;
  if (!last || last.result?.ok !== false) return "";
  return String(last.result?.error || last.text || "").trim();
}

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function extractResultText(result) {
  const text = String(result?.text || "").trim();
  const nested = extractNestedJsonRpcContent(text);
  return nested || text || compactJson(result, 1000);
}

function extractNestedJsonRpcContent(text) {
  try {
    const parsed = JSON.parse(text);
    const content = Array.isArray(parsed?.result?.content) ? parsed.result.content : [];
    return content
      .filter((item) => item?.type === "text")
      .map((item) => String(item.text || "").trim())
      .filter(Boolean)
      .join("\n");
  } catch {
    return "";
  }
}

function parseDecisionJson(text) {
  const raw = String(text || "").trim();
  const unfenced = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(unfenced);
  } catch {
    const parsed = parseFirstJsonObject(unfenced);
    if (parsed) return parsed;
    throw new Error("mcp_activity provider returned non-json decision");
  }
}

function parseFirstJsonObject(text) {
  const raw = String(text || "");
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const char = raw[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        inString = false;
      }
      continue;
    }
    if (char === "\"") {
      inString = true;
      continue;
    }
    if (char === "{") {
      depth += 1;
      continue;
    }
    if (char === "}") {
      depth -= 1;
      if (depth === 0) return JSON.parse(raw.slice(start, index + 1));
    }
  }
  return null;
}

function normalizeMessages(messages) {
  return (Array.isArray(messages) ? messages : [messages])
    .map((item) => String(item || "").trim())
    .filter(Boolean)
    .slice(0, 3);
}

function toPersistedStep(step) {
  const ok = step.result?.ok !== false;
  return {
    index: step.index,
    mcp: step.mcp,
    input: step.input,
    ok,
    error: ok ? "" : compactText(step.result?.error || step.text || "", 1000),
    text: compactText(step.text, 6000),
  };
}

function compactText(value, maxChars) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  const max = Math.max(1, Number(maxChars) || 1000);
  return text.length > max ? `${text.slice(0, max).trim()}...` : text;
}

function compactJson(value, maxChars) {
  try {
    return compactText(JSON.stringify(value), maxChars);
  } catch {
    return "";
  }
}
