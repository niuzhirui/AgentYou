import path from "node:path";
import { loadPersona } from "../persona/base/load-persona.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../core/config/real-session.mjs";
import { paths } from "../core/config/project-paths.mjs";
import { loadConfig } from "../core/config/load-config.mjs";
import { readTextIfExists } from "../core/storage/text-file.mjs";
import { ContextManager } from "../persona/context/context-manager.mjs";
import {
  readCurrentPlanFact,
  readCurrentWhereaboutsFact,
  readUserCurrentStateFact,
} from "../persona/context/current-facts.mjs";
import { buildPossibleCareHooks, renderPossibleCareHooks } from "../persona/memory/short/care-hooks.mjs";
import { readChatBaseStyleReviewText, readChatStyleReviewText } from "../persona/memory/short/style-review.mjs";

const CHAT_RECENT_KEEP_CHARS = 16 * 1024;
const CHAT_RECENT_MAX_CHARS = 64 * 1024;
const CHAT_VOICE_EXAMPLES_MAX_CHARS = 3 * 1024;
const CHAT_RELATIONSHIP_TABLE_MAX_CHARS = 4 * 1024;

function trimText(value, maxChars) {
  const text = String(value || "").trim();
  const max = Number(maxChars);
  if (!max || text.length <= max) return text;
  return text.slice(0, max).trim();
}

function createAgentContextSources({
  config,
  contextManager,
  effectiveSessionId,
  recentLimit,
  now,
  careHookOptions,
}) {
  return [
    {
      id: "persona",
      read: () => loadPersona(),
    },
    {
      id: "semanticContext",
      read: () => contextManager.buildContext({
        recentLimit,
        now,
        recentWindowMs: null,
        recentMaxChars: CHAT_RECENT_MAX_CHARS,
        useRecentStartAt: true,
        stableRecentWindow: {
          keepChars: CHAT_RECENT_KEEP_CHARS,
          maxChars: CHAT_RECENT_MAX_CHARS,
        },
      }),
    },
    {
      id: "planFact",
      read: () => readCurrentPlanFact({ now }),
    },
    {
      id: "cachedCareHooks",
      read: () => careHookOptions.enabled === false
        ? Promise.resolve([])
        : buildPossibleCareHooks({ sessionId: effectiveSessionId, totalLimit: careHookOptions.maxItems }),
    },
    {
      id: "currentWhereaboutsFact",
      read: () => readCurrentWhereaboutsFact({ whereaboutsConfig: config.whereabouts, now }),
    },
    {
      id: "userCurrentStateFact",
      read: () => readUserCurrentStateFact({ config, now }),
    },
    {
      id: "relationshipTableText",
      read: () => readTextIfExists(paths.relationshipPeopleMarkdown, ""),
    },
    {
      id: "voiceExamplesText",
      read: () => readTextIfExists(path.join(paths.prompts, "memory", "long", "voice_examples.md"), ""),
    },
    {
      id: "baseStyleReviewText",
      read: () => readChatBaseStyleReviewText(),
    },
    {
      id: "styleReviewText",
      read: () => readChatStyleReviewText({ now }),
    },
  ];
}

async function readAgentContextSource(source) {
  try {
    return [source.id, await source.read()];
  } catch (error) {
    if ("fallback" in source) return [source.id, source.fallback];
    throw error;
  }
}

export async function buildAgentContext({
  sessionId = REAL_WEIXIN_SESSION_ID,
  recentLimit = null,
  now = new Date(),
  careHookOptions = {},
  contextStatePath = null,
  contextOptions = {},
} = {}) {
  const effectiveSessionId = resolveSessionId(sessionId);
  let config = {};
  try {
    config = loadConfig();
  } catch {
    config = {};
  }
  const contextManager = new ContextManager({
    sessionId: effectiveSessionId,
    statePath: contextStatePath || paths.sharedContextState,
    options: {
      ...(config.llm?.context || {}),
      recentKeepChars: CHAT_RECENT_KEEP_CHARS,
      recentMaxChars: CHAT_RECENT_MAX_CHARS,
      ...contextOptions,
    },
  });
  const sourceEntries = await Promise.all(createAgentContextSources({
    config,
    contextManager,
    effectiveSessionId,
    recentLimit,
    now,
    careHookOptions,
  }).map(readAgentContextSource));
  const sources = Object.fromEntries(sourceEntries);
  return {
    persona: sources.persona,
    planWindow: sources.planFact.planWindow,
    planText: sources.planFact.planText,
    userCurrentStateText: sources.userCurrentStateFact.userCurrentStateText,
    userCurrentState: sources.userCurrentStateFact,
    relationshipTableText: trimText(sources.relationshipTableText, CHAT_RELATIONSHIP_TABLE_MAX_CHARS),
    voiceExamplesText: trimText(sources.voiceExamplesText, CHAT_VOICE_EXAMPLES_MAX_CHARS),
    baseStyleReviewText: sources.baseStyleReviewText,
    styleReviewText: sources.styleReviewText,
    whereabouts: sources.currentWhereaboutsFact.whereabouts,
    whereaboutsText: sources.currentWhereaboutsFact.whereaboutsText,
    careHooks: sources.cachedCareHooks,
    careHookText: renderPossibleCareHooks(sources.cachedCareHooks),
    rollingSummary: sources.semanticContext.rollingSummary,
    recentEvents: sources.semanticContext.recentEvents,
    recentText: sources.semanticContext.recentText,
    contextState: sources.semanticContext,
  };
}
