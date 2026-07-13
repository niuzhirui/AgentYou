import fs from "node:fs";
import path from "node:path";

import { paths, projectFileConfig } from "./project-paths.mjs";
import { resolveSessionId, resolveTargetId } from "./real-session.mjs";

const DEFAULT_FORGE_NEGATIVE_PROMPT = "(worst quality, low quality:1.4), monochrome, zombie, (interlocked fingers:1.2), child, loli, teen, underage, chibi, baby face, bad anatomy, bad hands, extra fingers, missing fingers, extra limbs, malformed limbs, deformed, blurry, jpeg artifacts, watermark, text, signature, collage, split screen, multiple panels, photomontage, cut and paste, pasted face, pasted body, composite image, disjointed body, disconnected limbs, mismatched face and body, duplicated torso, duplicated person, extra body parts, pose sheet, character sheet, reference sheet, multiple views, multiple poses, action sequence, tutorial image, inset image, picture in picture, split composition";
const DEFAULT_FORGE_POSITIVE_PROMPT_PREFIX = "Masterpiece, high quality, semi-realistic anime style, painterly shading, glossy skin highlights, detailed skin shading, smooth skin, cinematic lighting";

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return {};
  return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
}

function readTextIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return "";
  return fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").trim();
}

function numberFrom(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function boolFrom(value, fallback) {
  if (value == null || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

function resolveProjectPath(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  return path.isAbsolute(text) ? text : path.join(paths.projectRoot, text);
}

export function loadConfig() {
  const fileConfig = projectFileConfig;
  const llm = fileConfig.llm || {};
  const daemon = fileConfig.daemon || {};
  const server = fileConfig.server || daemon.server || {};
  const workbench = fileConfig.workbench || {};
  const scheduler = fileConfig.scheduler || {};
  const heartbeat = fileConfig.heartbeat || {};
  const life = fileConfig.life || {};
  const activeChat = {
    ...(fileConfig.activeChat || {}),
    ...readJsonIfExists(paths.activeChatRuntimeConfig),
  };
  const chatStyleReview = fileConfig.chatStyleReview || {};
  const careHooks = fileConfig.careHooks || {};
  const toolTasks = fileConfig.toolTasks || {};
  const outbox = fileConfig.outbox || {};
  const weather = fileConfig.weather || {};
  const news = fileConfig.news || {};
  const zhihuSummary = fileConfig.zhihuSummary || {};
  const zhihu = fileConfig.zhihu || {};
  const zhihuAccessSecretPath = resolveProjectPath(
    process.env.AGENTYOU_ZHIHU_ACCESS_SECRET_PATH || zhihu.accessSecretPath || paths.zhihuAccessSecret,
  );
  const whereabouts = fileConfig.whereabouts || {};
  const phoneEvents = fileConfig.phoneEvents || {};
  const userCurrentState = fileConfig.userCurrentState || {};
  const relationships = fileConfig.relationships || {};
  const capabilities = fileConfig.capabilities || {};
  const voiceGeneration = capabilities.voiceGeneration || {};
  const voiceGenerationProvider = process.env.AGENTYOU_VOICE_GENERATION_PROVIDER || voiceGeneration.provider || "volcengine";
  const minimaxVoiceGeneration = voiceGeneration.minimax || {};
  const volcengineVoiceGeneration = voiceGeneration.volcengine || {};
  const minimaxVoiceGenerationDefaults = {
    model: "speech-2.8-hd",
    voiceId: "Chinese (Mandarin)_Sweet_Lady",
    language: "Chinese",
    sampleRate: 32000,
    bitRate: 128000,
    speed: 1,
  };
  const volcengineVoiceGenerationDefaults = {
    model: "seed-tts-2.0-expressive",
    voiceId: "",
    language: "Chinese",
    codec: "mp3",
    sampleRate: 24000,
    speed: 33,
  };
  const voiceGenerationDefaults = String(voiceGenerationProvider || "").toLowerCase().startsWith("volcengine")
    || String(voiceGenerationProvider || "").toLowerCase() === "seed-tts"
    ? volcengineVoiceGenerationDefaults
    : minimaxVoiceGenerationDefaults;
  const codex = fileConfig.codex || capabilities.codex || {};
  const nsfwTextProcessing = fileConfig.nsfwTextProcessing || {};
  const openaiOAuth = llm.openaiOAuth || llm.openaiCodex || {};
  const defaultModel = process.env.AGENTYOU_OPENAI_OAUTH_MODEL || process.env.AGENTYOU_OPENAI_CODEX_MODEL || openaiOAuth.model || "gpt-5.6-terra";
  const targetId = resolveTargetId(process.env.AGENTYOU_TARGET_ID || fileConfig.targetId);
  const activeChatSessionId = resolveSessionId(process.env.AGENTYOU_ACTIVE_CHAT_SESSION_ID || activeChat.sessionId);
  const careHooksSessionId = resolveSessionId(
    process.env.AGENTYOU_CARE_HOOKS_SESSION_ID || careHooks.sessionId || activeChatSessionId,
  );
  const outboxSessionId = resolveSessionId(
    process.env.AGENTYOU_OUTBOX_SESSION_ID || outbox.sessionId || activeChatSessionId,
  );
  const outboxTarget = resolveTargetId(process.env.AGENTYOU_OUTBOX_TARGET || outbox.target || targetId);
  return {
    projectRoot: paths.projectRoot,
    repoRoot: paths.projectRoot,
    paths,
    runtimeDir: paths.runtime,
    proxyUrl: process.env.AGENTYOU_PROXY_URL || fileConfig.proxyUrl || "http://127.0.0.1:10808",
    targetId,
    server: {
      enabled: boolFrom(process.env.AGENTYOU_SERVER_ENABLED, server.enabled ?? true),
      host: process.env.AGENTYOU_SERVER_HOST || server.host || "127.0.0.1",
      port: numberFrom(process.env.AGENTYOU_SERVER_PORT || server.port, 17941),
      token: process.env.AGENTYOU_SERVER_TOKEN || server.token || "",
    },
    workbench: {
      token: process.env.AGENTYOU_WORKBENCH_TOKEN || workbench.token || "",
    },
    llm: {
      provider: process.env.AGENTYOU_LLM_PROVIDER || llm.provider || "gpt",
      openaiOAuth: {
        authPath: process.env.AGENTYOU_OPENAI_OAUTH_AUTH_PATH || process.env.AGENTYOU_OPENAI_CODEX_AUTH_PATH || openaiOAuth.authPath || paths.openaiOAuthAuth,
        textFallbackAuthPath: process.env.AGENTYOU_OPENAI_TEXT_FALLBACK_AUTH_PATH || openaiOAuth.textFallbackAuthPath || paths.openaiTextFallbackAuth,
        model: process.env.AGENTYOU_OPENAI_OAUTH_MODEL || process.env.AGENTYOU_OPENAI_CODEX_MODEL || openaiOAuth.model || "gpt-5.6-terra",
        reasoningEffort: process.env.AGENTYOU_OPENAI_OAUTH_REASONING || process.env.AGENTYOU_OPENAI_CODEX_REASONING || openaiOAuth.reasoningEffort || "low",
        promptCacheKey: process.env.AGENTYOU_OPENAI_OAUTH_PROMPT_CACHE_KEY || process.env.AGENTYOU_OPENAI_CODEX_PROMPT_CACHE_KEY || openaiOAuth.promptCacheKey || "agentyou-chat",
      },
      deepseek: {
        authPath: process.env.AGENTYOU_DEEPSEEK_AUTH_PATH || llm.deepseek?.authPath || paths.deepseekAuth,
        apiKey: process.env.AGENTYOU_DEEPSEEK_API_KEY || llm.deepseek?.apiKey || "",
        baseUrl: process.env.AGENTYOU_DEEPSEEK_BASE_URL || llm.deepseek?.baseUrl || "https://api.deepseek.com",
        model: process.env.AGENTYOU_DEEPSEEK_MODEL || llm.deepseek?.model || "deepseek-v4-flash",
        maxTokens: numberFrom(process.env.AGENTYOU_DEEPSEEK_MAX_TOKENS || llm.deepseek?.maxTokens, 2048),
        timeoutMs: numberFrom(process.env.AGENTYOU_DEEPSEEK_TIMEOUT_MS || llm.deepseek?.timeoutMs, 120000),
        thinking: process.env.AGENTYOU_DEEPSEEK_THINKING || llm.deepseek?.thinking || "disabled",
        reasoningEffort: process.env.AGENTYOU_DEEPSEEK_REASONING || llm.deepseek?.reasoningEffort || "high",
      },
      xaiOAuth: {
        authPath: process.env.AGENTYOU_XAI_OAUTH_AUTH_PATH || process.env.AGENTYOU_XAI_AUTH_PATH || llm.xaiOAuth?.authPath || paths.xaiOAuthAuth,
        baseUrl: process.env.AGENTYOU_XAI_OAUTH_BASE_URL || process.env.AGENTYOU_XAI_BASE_URL || llm.xaiOAuth?.baseUrl || "https://api.x.ai/v1",
        model: process.env.AGENTYOU_XAI_OAUTH_MODEL || llm.xaiOAuth?.model || "grok-4.5",
        maxTokens: numberFrom(process.env.AGENTYOU_XAI_OAUTH_MAX_TOKENS || llm.xaiOAuth?.maxTokens, 2048),
        timeoutMs: numberFrom(process.env.AGENTYOU_XAI_OAUTH_TIMEOUT_MS || llm.xaiOAuth?.timeoutMs, 120000),
        refreshSkewSeconds: numberFrom(process.env.AGENTYOU_XAI_OAUTH_REFRESH_SKEW_SECONDS || llm.xaiOAuth?.refreshSkewSeconds, 3600),
        reasoningEffort: process.env.AGENTYOU_XAI_OAUTH_REASONING || llm.xaiOAuth?.reasoningEffort || "low",
        promptCacheKey: process.env.AGENTYOU_XAI_OAUTH_PROMPT_CACHE_KEY || llm.xaiOAuth?.promptCacheKey || "agentyou-chat",
      },
      geminiApi: {
        apiKey: process.env.AGENTYOU_GEMINI_API_KEY || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || llm.geminiApi?.apiKey || "",
        baseUrl: process.env.AGENTYOU_GEMINI_API_BASE_URL || llm.geminiApi?.baseUrl || "https://generativelanguage.googleapis.com/v1beta",
        model: process.env.AGENTYOU_GEMINI_API_MODEL || llm.geminiApi?.model || "gemini-3.1-flash-lite",
        maxTokens: numberFrom(process.env.AGENTYOU_GEMINI_API_MAX_TOKENS || llm.geminiApi?.maxTokens, 2048),
        timeoutMs: numberFrom(process.env.AGENTYOU_GEMINI_API_TIMEOUT_MS || llm.geminiApi?.timeoutMs, 120000),
        temperature: numberFrom(process.env.AGENTYOU_GEMINI_API_TEMPERATURE || llm.geminiApi?.temperature, 0.7),
      },
      context: {
        statePath: process.env.AGENTYOU_CONTEXT_STATE_PATH || llm.context?.statePath || paths.sharedContextState,
        backgroundCompactionEnabled: boolFrom(
          process.env.AGENTYOU_CONTEXT_BACKGROUND_COMPACTION_ENABLED,
          llm.context?.backgroundCompactionEnabled ?? true,
        ),
        compactionIntervalMs: numberFrom(
          process.env.AGENTYOU_CONTEXT_COMPACTION_INTERVAL_MS || llm.context?.compactionIntervalMs,
          5 * 60 * 1000,
        ),
        compactionRetryBaseMs: numberFrom(
          process.env.AGENTYOU_CONTEXT_COMPACTION_RETRY_BASE_MS || llm.context?.compactionRetryBaseMs,
          5 * 60 * 1000,
        ),
        compactionRetryMaxMs: numberFrom(
          process.env.AGENTYOU_CONTEXT_COMPACTION_RETRY_MAX_MS || llm.context?.compactionRetryMaxMs,
          60 * 60 * 1000,
        ),
        recentMaxChars: numberFrom(process.env.AGENTYOU_CONTEXT_RECENT_MAX_CHARS || llm.context?.recentMaxChars, 64 * 1024),
        recentKeepChars: numberFrom(process.env.AGENTYOU_CONTEXT_RECENT_KEEP_CHARS || llm.context?.recentKeepChars, 16 * 1024),
        rollingSummaryMaxChars: numberFrom(process.env.AGENTYOU_CONTEXT_SUMMARY_MAX_CHARS || llm.context?.rollingSummaryMaxChars, 6000),
        segmentSummaryMinChars: numberFrom(process.env.AGENTYOU_CONTEXT_SEGMENT_SUMMARY_MIN_CHARS || llm.context?.segmentSummaryMinChars, 800),
        segmentSummaryTargetMinChars: numberFrom(process.env.AGENTYOU_CONTEXT_SEGMENT_SUMMARY_TARGET_MIN_CHARS || llm.context?.segmentSummaryTargetMinChars, 1800),
        segmentSummaryTargetMaxChars: numberFrom(process.env.AGENTYOU_CONTEXT_SEGMENT_SUMMARY_TARGET_MAX_CHARS || llm.context?.segmentSummaryTargetMaxChars, 3500),
        segmentSummaryMaxChars: numberFrom(process.env.AGENTYOU_CONTEXT_SEGMENT_SUMMARY_MAX_CHARS || llm.context?.segmentSummaryMaxChars, 6000),
        rollingSummaryCompressThresholdChars: numberFrom(process.env.AGENTYOU_CONTEXT_SUMMARY_COMPRESS_THRESHOLD_CHARS || llm.context?.rollingSummaryCompressThresholdChars, 14000),
        rollingSummaryTargetChars: numberFrom(process.env.AGENTYOU_CONTEXT_SUMMARY_TARGET_CHARS || llm.context?.rollingSummaryTargetChars, 8000),
        rollingSummaryCompressMinChars: numberFrom(process.env.AGENTYOU_CONTEXT_SUMMARY_COMPRESS_MIN_CHARS || llm.context?.rollingSummaryCompressMinChars, 5000),
        rollingSummaryCompressMaxChars: numberFrom(process.env.AGENTYOU_CONTEXT_SUMMARY_COMPRESS_MAX_CHARS || llm.context?.rollingSummaryCompressMaxChars, 11000),
        rollingSummaryHardLimitChars: numberFrom(process.env.AGENTYOU_CONTEXT_SUMMARY_HARD_LIMIT_CHARS || llm.context?.rollingSummaryHardLimitChars, 18000),
        segmentSummaryMaxOutputTokens: numberFrom(process.env.AGENTYOU_CONTEXT_SEGMENT_SUMMARY_MAX_OUTPUT_TOKENS || llm.context?.segmentSummaryMaxOutputTokens, 3500),
        rollingSummaryCompressMaxOutputTokens: numberFrom(process.env.AGENTYOU_CONTEXT_SUMMARY_COMPRESS_MAX_OUTPUT_TOKENS || llm.context?.rollingSummaryCompressMaxOutputTokens || llm.context?.compactionMaxOutputTokens, 7500),
        compactionTimeoutMs: numberFrom(process.env.AGENTYOU_CONTEXT_COMPACTION_TIMEOUT_MS || llm.context?.compactionTimeoutMs, 300000),
        compactionAuditDir: process.env.AGENTYOU_CONTEXT_COMPACTION_AUDIT_DIR || llm.context?.compactionAuditDir || path.join(paths.runtime, "context", "compaction-runs"),
      },
    },
    daemon: {
      enabled: boolFrom(process.env.AGENTYOU_DAEMON_ENABLED, daemon.enabled ?? true),
    },
    scheduler: {
      enabled: boolFrom(process.env.AGENTYOU_SCHEDULER_ENABLED, scheduler.enabled ?? true),
      tickIntervalMs: numberFrom(process.env.AGENTYOU_SCHEDULER_TICK_INTERVAL_MS || scheduler.tickIntervalMs, 30_000),
    },
    heartbeat: {
      enabled: boolFrom(process.env.AGENTYOU_HEARTBEAT_ENABLED, heartbeat.enabled ?? true),
      intervalMs: numberFrom(process.env.AGENTYOU_HEARTBEAT_INTERVAL_MS || heartbeat.intervalMs, 60_000),
    },
    nsfwTextProcessing: {
      providerName: process.env.AGENTYOU_NSFW_TEXT_PROVIDER || nsfwTextProcessing.providerName || "dspro",
      model: process.env.AGENTYOU_NSFW_TEXT_MODEL || nsfwTextProcessing.model || "",
    },
    activeChat: {
      enabled: boolFrom(process.env.AGENTYOU_ACTIVE_CHAT_ENABLED, activeChat.enabled ?? true),
      intervalMs: numberFrom(process.env.AGENTYOU_ACTIVE_CHAT_INTERVAL_MS || activeChat.intervalMs, 5 * 60 * 1000),
      sendProbability: numberFrom(process.env.AGENTYOU_ACTIVE_CHAT_SEND_PROBABILITY || activeChat.sendProbability, 0.2),
      recentChatQuietMs: numberFrom(process.env.AGENTYOU_ACTIVE_CHAT_RECENT_QUIET_MS || activeChat.recentChatQuietMs, 2 * 60 * 1000),
      sessionId: activeChatSessionId,
      channel: process.env.AGENTYOU_ACTIVE_CHAT_CHANNEL || activeChat.channel || outbox.channel || "weixin",
    },
    chatStyleReview: {
      enabled: boolFrom(process.env.AGENTYOU_CHAT_STYLE_REVIEW_ENABLED, chatStyleReview.enabled ?? true),
      intervalMs: numberFrom(process.env.AGENTYOU_CHAT_STYLE_REVIEW_INTERVAL_MS || chatStyleReview.intervalMs, 60 * 60 * 1000),
      sessionId: resolveSessionId(process.env.AGENTYOU_CHAT_STYLE_REVIEW_SESSION_ID || chatStyleReview.sessionId || activeChatSessionId),
      channel: process.env.AGENTYOU_CHAT_STYLE_REVIEW_CHANNEL || chatStyleReview.channel || activeChat.channel || outbox.channel || "weixin",
      maxTranscriptChars: numberFrom(process.env.AGENTYOU_CHAT_STYLE_REVIEW_MAX_TRANSCRIPT_CHARS || chatStyleReview.maxTranscriptChars, 40 * 1024),
      voiceExamplesMaxChars: numberFrom(process.env.AGENTYOU_CHAT_STYLE_REVIEW_VOICE_EXAMPLES_MAX_CHARS || chatStyleReview.voiceExamplesMaxChars, 3 * 1024),
      outputPath: process.env.AGENTYOU_CHAT_STYLE_REVIEW_OUTPUT_PATH || chatStyleReview.outputPath || paths.chatStyleReview,
      historyPath: process.env.AGENTYOU_CHAT_STYLE_REVIEW_HISTORY_PATH || chatStyleReview.historyPath || paths.chatStyleReviewHistory,
    },
    careHooks: {
      enabled: boolFrom(process.env.AGENTYOU_CARE_HOOKS_ENABLED, careHooks.enabled ?? true),
      time: process.env.AGENTYOU_CARE_HOOKS_TIME || careHooks.time || life.pipeline?.morningTime || "05:00",
      dueWindowMs: numberFrom(process.env.AGENTYOU_CARE_HOOKS_DUE_WINDOW_MS || careHooks.dueWindowMs, life.pipeline?.dueWindowMs ?? 30 * 60 * 1000),
      sessionId: careHooksSessionId,
      channel: process.env.AGENTYOU_CARE_HOOKS_CHANNEL || careHooks.channel || activeChat.channel || outbox.channel || "weixin",
      perCategoryLimit: numberFrom(process.env.AGENTYOU_CARE_HOOKS_PER_CATEGORY_LIMIT || careHooks.perCategoryLimit, 5),
      maxItems: numberFrom(process.env.AGENTYOU_CARE_HOOKS_MAX_ITEMS || careHooks.maxItems, 3),
    },
    relationships: {
      enabled: boolFrom(process.env.AGENTYOU_RELATIONSHIPS_ENABLED, relationships.enabled ?? true),
      time: process.env.AGENTYOU_RELATIONSHIPS_TIME || relationships.time || "05:40",
      dueWindowMs: numberFrom(process.env.AGENTYOU_RELATIONSHIPS_DUE_WINDOW_MS || relationships.dueWindowMs, 30 * 60 * 1000),
      sessionId: resolveSessionId(process.env.AGENTYOU_RELATIONSHIPS_SESSION_ID || relationships.sessionId || activeChatSessionId),
    },
    toolTasks: {
      batchSize: numberFrom(process.env.AGENTYOU_TOOL_TASK_BATCH_SIZE || toolTasks.batchSize, 3),
      concurrency: numberFrom(process.env.AGENTYOU_TOOL_TASK_CONCURRENCY || toolTasks.concurrency, 2),
    },
    codex: {
      enabled: boolFrom(process.env.AGENTYOU_CODEX_ENABLED, codex.enabled ?? true),
      url: process.env.AGENTYOU_CODEX_APP_SERVER_URL || codex.url || "auto",
      model: process.env.AGENTYOU_CODEX_MODEL || codex.model || "",
      reasoningEffort: process.env.AGENTYOU_CODEX_REASONING || codex.reasoningEffort || "low",
      sandbox: process.env.AGENTYOU_CODEX_SANDBOX || codex.sandbox || "danger-full-access",
      approvalPolicy: process.env.AGENTYOU_CODEX_APPROVAL_POLICY || codex.approvalPolicy || "never",
      ephemeral: boolFrom(process.env.AGENTYOU_CODEX_EPHEMERAL, codex.ephemeral ?? true),
      cwd: resolveProjectPath(process.env.AGENTYOU_CODEX_CWD || codex.cwd || paths.projectRoot),
      timeoutMs: numberFrom(process.env.AGENTYOU_CODEX_TIMEOUT_MS || codex.timeoutMs, 20 * 60 * 1000),
      maxOutputChars: numberFrom(process.env.AGENTYOU_CODEX_MAX_OUTPUT_CHARS || codex.maxOutputChars, 12000),
    },
    outbox: {
      sessionId: outboxSessionId,
      channel: process.env.AGENTYOU_OUTBOX_CHANNEL || outbox.channel || "weixin",
      target: outboxTarget,
      weixinClawRoot: process.env.AGENTYOU_WEIXINCLAW_ROOT || outbox.weixinClawRoot || "",
      weixinClawNode: process.env.AGENTYOU_WEIXINCLAW_NODE || outbox.weixinClawNode || process.execPath,
      weixinClawUrl: process.env.AGENTYOU_WEIXINCLAW_URL || outbox.weixinClawUrl || "http://127.0.0.1:17942",
      weixinClawToken: process.env.AGENTYOU_WEIXINCLAW_TOKEN || outbox.weixinClawToken || "",
      deliveryTimeoutMs: numberFrom(process.env.AGENTYOU_WEIXINCLAW_DELIVERY_TIMEOUT_MS || outbox.deliveryTimeoutMs, 120000),
      deliveryHttpAttempts: numberFrom(process.env.AGENTYOU_WEIXINCLAW_HTTP_ATTEMPTS || outbox.deliveryHttpAttempts, 3),
      deliveryHttpRetryDelayMs: numberFrom(process.env.AGENTYOU_WEIXINCLAW_HTTP_RETRY_DELAY_MS || outbox.deliveryHttpRetryDelayMs, 1500),
      deliveryRetryIntervalMs: numberFrom(process.env.AGENTYOU_WEIXINCLAW_RETRY_INTERVAL_MS || outbox.deliveryRetryIntervalMs, 60000),
      deliveryRetryBatchSize: numberFrom(process.env.AGENTYOU_WEIXINCLAW_RETRY_BATCH_SIZE || outbox.deliveryRetryBatchSize, 5),
    },
    life: {
      base: {
        recentLimit: numberFrom(process.env.AGENTYOU_LIFE_BASE_RECENT_LIMIT || life.base?.recentLimit, 3),
      },
      pipeline: {
        enabled: boolFrom(process.env.AGENTYOU_LIFE_PIPELINE_ENABLED, life.pipeline?.enabled ?? true),
        morningTime: process.env.AGENTYOU_LIFE_PIPELINE_MORNING_TIME || life.pipeline?.morningTime || "05:00",
        eveningTime: process.env.AGENTYOU_LIFE_PIPELINE_EVENING_TIME || life.pipeline?.eveningTime || "17:00",
        dueWindowMs: numberFrom(process.env.AGENTYOU_LIFE_PIPELINE_DUE_WINDOW_MS || life.pipeline?.dueWindowMs, 30 * 60 * 1000),
        todayMin: numberFrom(process.env.AGENTYOU_LIFE_PIPELINE_TODAY_MIN || life.pipeline?.todayMin, 6),
        tomorrowMin: numberFrom(process.env.AGENTYOU_LIFE_PIPELINE_TOMORROW_MIN || life.pipeline?.tomorrowMin, 4),
      },
      xhs: {
        enabled: boolFrom(process.env.AGENTYOU_LIFE_XHS_ENABLED, life.xhs?.enabled ?? true),
        homeCount: numberFrom(process.env.AGENTYOU_LIFE_XHS_HOME_COUNT || life.xhs?.homeCount, 10),
        interestCount: numberFrom(process.env.AGENTYOU_LIFE_XHS_INTEREST_COUNT || life.xhs?.interestCount, 10),
        contextCount: numberFrom(process.env.AGENTYOU_LIFE_XHS_CONTEXT_COUNT || life.xhs?.contextCount, 0),
        listLimit: numberFrom(process.env.AGENTYOU_LIFE_XHS_LIST_LIMIT || life.xhs?.listLimit, 35),
        detailDelayMs: numberFrom(process.env.AGENTYOU_LIFE_XHS_DETAIL_DELAY_MS || life.xhs?.detailDelayMs, 1800),
        contextRecentTurns: numberFrom(process.env.AGENTYOU_LIFE_XHS_CONTEXT_RECENT_TURNS || life.xhs?.contextRecentTurns, 10),
      },
    },
    weather: {
      enabled: boolFrom(process.env.AGENTYOU_WEATHER_ENABLED, weather.enabled ?? true),
      city: process.env.AGENTYOU_WEATHER_CITY || weather.city || "",
      morningTime: process.env.AGENTYOU_WEATHER_MORNING_TIME || weather.morningTime || "08:00",
      nightTime: process.env.AGENTYOU_WEATHER_NIGHT_TIME || weather.nightTime || "22:00",
      dueWindowMs: numberFrom(process.env.AGENTYOU_WEATHER_DUE_WINDOW_MS || weather.dueWindowMs, 600000),
    },
    whereabouts: {
      enabled: boolFrom(process.env.AGENTYOU_WHEREABOUTS_ENABLED, whereabouts.enabled ?? true),
      token: process.env.AGENTYOU_WHEREABOUTS_TOKEN || whereabouts.token || "",
      statePath: process.env.AGENTYOU_WHEREABOUTS_STATE_PATH || whereabouts.statePath || paths.whereaboutsState,
      amapKey: process.env.AGENTYOU_AMAP_KEY || whereabouts.amapKey || "",
      amapKeyPath: resolveProjectPath(process.env.AGENTYOU_AMAP_KEY_PATH || whereabouts.amapKeyPath || ""),
      amapRegeoRadiusMeters: numberFrom(process.env.AGENTYOU_AMAP_REVERSE_GEOCODE_RADIUS_METERS || whereabouts.amapRegeoRadiusMeters, 300),
      maxObservations: numberFrom(process.env.AGENTYOU_WHEREABOUTS_MAX_OBSERVATIONS || whereabouts.maxObservations, 1000),
      stayRadiusMeters: numberFrom(process.env.AGENTYOU_WHEREABOUTS_STAY_RADIUS_METERS || whereabouts.stayRadiusMeters, 200),
      defaultCity: process.env.AGENTYOU_WHEREABOUTS_DEFAULT_CITY || whereabouts.defaultCity || "未知",
      cityRegions: whereabouts.cityRegions || null,
      beijingBounds: whereabouts.beijingBounds || null,
      knownPlaces: whereabouts.knownPlaces || {},
      knownPlacesPath: process.env.AGENTYOU_WHEREABOUTS_KNOWN_PLACES_PATH || whereabouts.knownPlacesPath || paths.whereaboutsKnownPlaces,
    },
    phoneEvents: {
      enabled: boolFrom(process.env.AGENTYOU_PHONE_EVENTS_ENABLED, phoneEvents.enabled ?? true),
      token: process.env.AGENTYOU_PHONE_EVENTS_TOKEN || phoneEvents.token || "",
      notificationStorePath: resolveProjectPath(process.env.AGENTYOU_PHONE_EVENTS_NOTIFICATION_STORE_PATH || phoneEvents.notificationStorePath || paths.phoneNotifications),
      maxNotifications: numberFrom(process.env.AGENTYOU_PHONE_EVENTS_MAX_NOTIFICATIONS || phoneEvents.maxNotifications, 200),
    },
    userCurrentState: {
      enabled: boolFrom(process.env.AGENTYOU_USER_CURRENT_STATE_ENABLED, userCurrentState.enabled ?? true),
      intervalMs: numberFrom(process.env.AGENTYOU_USER_CURRENT_STATE_INTERVAL_MS || userCurrentState.intervalMs, 5 * 60 * 1000),
      maxAgeMs: numberFrom(process.env.AGENTYOU_USER_CURRENT_STATE_MAX_AGE_MS || userCurrentState.maxAgeMs, 20 * 60 * 1000),
      ttlMs: numberFrom(process.env.AGENTYOU_USER_CURRENT_STATE_TTL_MS || userCurrentState.ttlMs, 60 * 60 * 1000),
      outputPath: resolveProjectPath(process.env.AGENTYOU_USER_CURRENT_STATE_OUTPUT_PATH || userCurrentState.outputPath || paths.userCurrentState),
      statePath: resolveProjectPath(process.env.AGENTYOU_USER_CURRENT_STATE_STATE_PATH || userCurrentState.statePath || paths.userCurrentStateRefreshState),
      sessionId: resolveSessionId(process.env.AGENTYOU_USER_CURRENT_STATE_SESSION_ID || userCurrentState.sessionId || activeChatSessionId),
    },
    news: {
      enabled: boolFrom(process.env.AGENTYOU_NEWS_ENABLED, news.enabled ?? true),
      time: process.env.AGENTYOU_NEWS_TIME || news.time || "08:10",
      dueWindowMs: numberFrom(process.env.AGENTYOU_NEWS_DUE_WINDOW_MS || news.dueWindowMs, 600000),
      limit: numberFrom(process.env.AGENTYOU_NEWS_LIMIT || news.limit, 10),
      chunkSize: numberFrom(process.env.AGENTYOU_NEWS_CHUNK_SIZE || news.chunkSize, 5),
      chunkDelayMs: numberFrom(process.env.AGENTYOU_NEWS_CHUNK_DELAY_MS || news.chunkDelayMs, 2000),
      model: process.env.AGENTYOU_NEWS_MODEL || news.model || defaultModel,
      promptCacheKey: process.env.AGENTYOU_NEWS_PROMPT_CACHE_KEY || news.promptCacheKey || "agentyou-news",
      fetchArticles: boolFrom(process.env.AGENTYOU_NEWS_FETCH_ARTICLES, news.fetchArticles ?? true),
      tavilyKeysPath: process.env.AGENTYOU_NEWS_TAVILY_KEYS_PATH || news.tavilyKeysPath || paths.tavilyAuth,
      codexChromeSummaryPath: process.env.AGENTYOU_NEWS_CODEX_CHROME_SUMMARY_PATH || news.codexChromeSummaryPath || paths.codexChromeNewsSummaryPath,
      openBrowserBaseUrl: process.env.AGENTYOU_NEWS_OPENBROWSER_URL || process.env.AGENTYOU_OPENBROWSER_URL || news.openBrowserBaseUrl || "http://127.0.0.1:17931",
      openBrowserTimeoutMs: numberFrom(process.env.AGENTYOU_NEWS_OPENBROWSER_TIMEOUT_MS || process.env.AGENTYOU_OPENBROWSER_TIMEOUT_MS || news.openBrowserTimeoutMs, 180000),
      openBrowserWaitMs: numberFrom(process.env.AGENTYOU_NEWS_OPENBROWSER_WAIT_MS || news.openBrowserWaitMs, 1500),
    },
    zhihuSummary: {
      enabled: boolFrom(process.env.AGENTYOU_ZHIHU_SUMMARY_ENABLED, zhihuSummary.enabled ?? true),
      time: process.env.AGENTYOU_ZHIHU_SUMMARY_TIME || zhihuSummary.time || "05:00",
      dueWindowMs: numberFrom(process.env.AGENTYOU_ZHIHU_SUMMARY_DUE_WINDOW_MS || zhihuSummary.dueWindowMs, 600000),
      limit: numberFrom(process.env.AGENTYOU_ZHIHU_SUMMARY_LIMIT || process.env.AGENTYOU_NEWS_LIMIT || zhihuSummary.limit, 10),
      searchLimit: numberFrom(process.env.AGENTYOU_ZHIHU_SUMMARY_SEARCH_LIMIT || zhihuSummary.searchLimit, 5),
      answerLimit: numberFrom(process.env.AGENTYOU_ZHIHU_SUMMARY_ANSWER_LIMIT || zhihuSummary.answerLimit, 5),
      contentLimit: numberFrom(process.env.AGENTYOU_ZHIHU_SUMMARY_CONTENT_LIMIT || zhihuSummary.contentLimit, 3000),
      detailDelayMs: numberFrom(process.env.AGENTYOU_ZHIHU_SUMMARY_DETAIL_DELAY_MS || zhihuSummary.detailDelayMs, 500),
      model: process.env.AGENTYOU_ZHIHU_SUMMARY_MODEL || zhihuSummary.model || defaultModel,
      modelTimeoutMs: numberFrom(process.env.AGENTYOU_ZHIHU_SUMMARY_MODEL_TIMEOUT_MS || zhihuSummary.modelTimeoutMs, 180000),
      promptCacheKey: process.env.AGENTYOU_ZHIHU_SUMMARY_PROMPT_CACHE_KEY || zhihuSummary.promptCacheKey || "agentyou-zhihu-summary",
      summaryPath: process.env.AGENTYOU_ZHIHU_SUMMARY_PATH || process.env.AGENTYOU_NEWS_CODEX_CHROME_SUMMARY_PATH || zhihuSummary.summaryPath || paths.codexChromeNewsSummaryPath,
      errorPath: process.env.AGENTYOU_ZHIHU_SUMMARY_ERROR_PATH || zhihuSummary.errorPath || path.join(paths.newsStateDir, "codex-chrome-summary-error.json"),
      openBrowserBaseUrl: process.env.AGENTYOU_ZHIHU_SUMMARY_OPENBROWSER_URL || process.env.AGENTYOU_OPENBROWSER_URL || zhihuSummary.openBrowserBaseUrl || "http://127.0.0.1:17931",
      openBrowserTimeoutMs: numberFrom(process.env.AGENTYOU_ZHIHU_SUMMARY_OPENBROWSER_TIMEOUT_MS || process.env.AGENTYOU_OPENBROWSER_TIMEOUT_MS || zhihuSummary.openBrowserTimeoutMs, 180000),
      openBrowserWaitMs: numberFrom(process.env.AGENTYOU_ZHIHU_SUMMARY_OPENBROWSER_WAIT_MS || zhihuSummary.openBrowserWaitMs, 1500),
      openBrowserSearchWaitMs: numberFrom(process.env.AGENTYOU_ZHIHU_SUMMARY_OPENBROWSER_SEARCH_WAIT_MS || zhihuSummary.openBrowserSearchWaitMs, 800),
      openBrowserQuestionWaitMs: numberFrom(process.env.AGENTYOU_ZHIHU_SUMMARY_OPENBROWSER_QUESTION_WAIT_MS || zhihuSummary.openBrowserQuestionWaitMs, 1200),
      openBrowserArticleWaitMs: numberFrom(process.env.AGENTYOU_ZHIHU_SUMMARY_OPENBROWSER_ARTICLE_WAIT_MS || zhihuSummary.openBrowserArticleWaitMs, 1500),
      openBrowserGroupTitle: process.env.AGENTYOU_ZHIHU_SUMMARY_OPENBROWSER_GROUP_TITLE || zhihuSummary.openBrowserGroupTitle || "OB-Zhihu-AgentYou-summary",
    },
    xhsSearch: {
      enabled: boolFrom(process.env.AGENTYOU_XHS_SEARCH_ENABLED, capabilities.xhsSearch?.enabled ?? true),
      timeoutMs: numberFrom(process.env.AGENTYOU_XHS_SEARCH_TIMEOUT_MS || capabilities.xhsSearch?.timeoutMs, 180000),
      openBrowserBaseUrl: process.env.AGENTYOU_XHS_SEARCH_OPENBROWSER_URL || process.env.AGENTYOU_OPENBROWSER_URL || capabilities.xhsSearch?.openBrowserBaseUrl || "http://127.0.0.1:17931",
      openBrowserTimeoutMs: numberFrom(process.env.AGENTYOU_XHS_SEARCH_OPENBROWSER_TIMEOUT_MS || process.env.AGENTYOU_OPENBROWSER_TIMEOUT_MS || capabilities.xhsSearch?.openBrowserTimeoutMs, 180000),
      openBrowserSearchWaitMs: numberFrom(process.env.AGENTYOU_XHS_SEARCH_OPENBROWSER_SEARCH_WAIT_MS || capabilities.xhsSearch?.openBrowserSearchWaitMs, 2500),
      openBrowserDetailWaitMs: numberFrom(process.env.AGENTYOU_XHS_SEARCH_OPENBROWSER_DETAIL_WAIT_MS || capabilities.xhsSearch?.openBrowserDetailWaitMs, 1800),
      openBrowserGroupTitle: process.env.AGENTYOU_XHS_SEARCH_OPENBROWSER_GROUP_TITLE || capabilities.xhsSearch?.openBrowserGroupTitle || "AgentYou xhs.search",
    },
    zhihuSearch: {
      enabled: boolFrom(process.env.AGENTYOU_ZHIHU_SEARCH_ENABLED, capabilities.zhihuSearch?.enabled ?? true),
      timeoutMs: numberFrom(process.env.AGENTYOU_ZHIHU_SEARCH_TIMEOUT_MS || capabilities.zhihuSearch?.timeoutMs, 180000),
      openBrowserBaseUrl: process.env.AGENTYOU_ZHIHU_SEARCH_OPENBROWSER_URL || process.env.AGENTYOU_OPENBROWSER_URL || capabilities.zhihuSearch?.openBrowserBaseUrl || "http://127.0.0.1:17931",
      openBrowserTimeoutMs: numberFrom(process.env.AGENTYOU_ZHIHU_SEARCH_OPENBROWSER_TIMEOUT_MS || process.env.AGENTYOU_OPENBROWSER_TIMEOUT_MS || capabilities.zhihuSearch?.openBrowserTimeoutMs, 180000),
      openBrowserSearchWaitMs: numberFrom(process.env.AGENTYOU_ZHIHU_SEARCH_OPENBROWSER_SEARCH_WAIT_MS || capabilities.zhihuSearch?.openBrowserSearchWaitMs, 800),
      openBrowserGroupTitle: process.env.AGENTYOU_ZHIHU_SEARCH_OPENBROWSER_GROUP_TITLE || capabilities.zhihuSearch?.openBrowserGroupTitle || "AgentYou zhihu.search",
    },
    imageGeneration: {
      enabled: boolFrom(process.env.AGENTYOU_IMAGE_GENERATION_ENABLED, capabilities.imageGeneration?.enabled ?? true),
      defaultProvider: process.env.AGENTYOU_IMAGE_GENERATION_DEFAULT_PROVIDER || capabilities.imageGeneration?.defaultProvider || "",
      forgePromptProvider: process.env.AGENTYOU_FORGE_PROMPT_PROVIDER || capabilities.imageGeneration?.forgePromptProvider || "grok",
      forgePromptModel: process.env.AGENTYOU_FORGE_PROMPT_MODEL || capabilities.imageGeneration?.forgePromptModel || "",
      model: process.env.AGENTYOU_IMAGE_GENERATION_MODEL || capabilities.imageGeneration?.model || "gpt-image-2",
      responseModel: process.env.AGENTYOU_IMAGE_GENERATION_RESPONSE_MODEL || capabilities.imageGeneration?.responseModel || "gpt-5.6-terra",
      size: process.env.AGENTYOU_IMAGE_GENERATION_SIZE || capabilities.imageGeneration?.size || "1024x1536",
      outputFormat: process.env.AGENTYOU_IMAGE_GENERATION_OUTPUT_FORMAT || capabilities.imageGeneration?.outputFormat || "png",
      xaiMode: process.env.AGENTYOU_XAI_IMAGE_MODE || capabilities.imageGeneration?.xaiMode || "spicy",
      outputDir: process.env.AGENTYOU_IMAGE_GENERATION_OUTPUT_DIR || capabilities.imageGeneration?.outputDir || paths.generatedMedia,
      errorDir: process.env.AGENTYOU_IMAGE_GENERATION_ERROR_DIR || capabilities.imageGeneration?.errorDir || paths.imageGenerationErrors,
      referenceImagePath: process.env.AGENTYOU_IMAGE_REFERENCE_PATH || capabilities.imageGeneration?.referenceImagePath || paths.youReferenceImage,
      authPath: paths.openaiOAuthAuth,
      timeoutMs: numberFrom(process.env.AGENTYOU_IMAGE_GENERATION_TIMEOUT_MS || capabilities.imageGeneration?.timeoutMs, 600000),
      forge: {
        enabled: boolFrom(process.env.AGENTYOU_FORGE_IMAGE_ENABLED, capabilities.imageGeneration?.forge?.enabled ?? true),
        baseUrl: process.env.AGENTYOU_FORGE_IMAGE_BASE_URL || capabilities.imageGeneration?.forge?.baseUrl || "http://127.0.0.1:7860",
        checkpoint: process.env.AGENTYOU_FORGE_IMAGE_CHECKPOINT || capabilities.imageGeneration?.forge?.checkpoint || "",
        vae: process.env.AGENTYOU_FORGE_IMAGE_VAE || capabilities.imageGeneration?.forge?.vae || "Automatic",
        clipSkip: numberFrom(process.env.AGENTYOU_FORGE_IMAGE_CLIP_SKIP || capabilities.imageGeneration?.forge?.clipSkip, 2),
        sampler: process.env.AGENTYOU_FORGE_IMAGE_SAMPLER || capabilities.imageGeneration?.forge?.sampler || "Euler a",
        steps: numberFrom(process.env.AGENTYOU_FORGE_IMAGE_STEPS || capabilities.imageGeneration?.forge?.steps, 32),
        cfgScale: numberFrom(process.env.AGENTYOU_FORGE_IMAGE_CFG_SCALE || capabilities.imageGeneration?.forge?.cfgScale, 7),
        width: numberFrom(process.env.AGENTYOU_FORGE_IMAGE_WIDTH || capabilities.imageGeneration?.forge?.width, 512),
        height: numberFrom(process.env.AGENTYOU_FORGE_IMAGE_HEIGHT || capabilities.imageGeneration?.forge?.height, 768),
        batchSize: numberFrom(process.env.AGENTYOU_FORGE_IMAGE_BATCH_SIZE || capabilities.imageGeneration?.forge?.batchSize, 1),
        positivePromptPrefix: capabilities.imageGeneration?.forge?.positivePromptPrefix || DEFAULT_FORGE_POSITIVE_PROMPT_PREFIX,
        negativePrompt: process.env.AGENTYOU_FORGE_IMAGE_NEGATIVE_PROMPT || capabilities.imageGeneration?.forge?.negativePrompt || DEFAULT_FORGE_NEGATIVE_PROMPT,
        outputDir: process.env.AGENTYOU_FORGE_IMAGE_OUTPUT_DIR || capabilities.imageGeneration?.forge?.outputDir || paths.generatedMedia,
        timeoutMs: numberFrom(process.env.AGENTYOU_FORGE_IMAGE_TIMEOUT_MS || capabilities.imageGeneration?.forge?.timeoutMs, 600000),
      },
    },
    voiceGeneration: {
      enabled: boolFrom(process.env.AGENTYOU_VOICE_GENERATION_ENABLED, capabilities.voiceGeneration?.enabled ?? true),
      provider: voiceGenerationProvider,
      model: process.env.AGENTYOU_VOICE_GENERATION_MODEL || capabilities.voiceGeneration?.model || voiceGenerationDefaults.model,
      voiceId: process.env.AGENTYOU_VOICE_GENERATION_VOICE_ID || capabilities.voiceGeneration?.voiceId || voiceGenerationDefaults.voiceId,
      language: process.env.AGENTYOU_VOICE_GENERATION_LANGUAGE || capabilities.voiceGeneration?.language || voiceGenerationDefaults.language,
      codec: process.env.AGENTYOU_VOICE_GENERATION_CODEC || capabilities.voiceGeneration?.codec || "mp3",
      sampleRate: numberFrom(process.env.AGENTYOU_VOICE_GENERATION_SAMPLE_RATE || capabilities.voiceGeneration?.sampleRate, voiceGenerationDefaults.sampleRate),
      bitRate: numberFrom(process.env.AGENTYOU_VOICE_GENERATION_BIT_RATE || capabilities.voiceGeneration?.bitRate, voiceGenerationDefaults.bitRate),
      speed: numberFrom(process.env.AGENTYOU_VOICE_GENERATION_SPEED || capabilities.voiceGeneration?.speed, voiceGenerationDefaults.speed),
      outputDir: process.env.AGENTYOU_VOICE_GENERATION_OUTPUT_DIR || capabilities.voiceGeneration?.outputDir || paths.generatedMedia,
      errorDir: process.env.AGENTYOU_VOICE_GENERATION_ERROR_DIR || capabilities.voiceGeneration?.errorDir || paths.imageGenerationErrors,
      timeoutMs: numberFrom(process.env.AGENTYOU_VOICE_GENERATION_TIMEOUT_MS || capabilities.voiceGeneration?.timeoutMs, 120000),
      minimax: {
        authPath: process.env.AGENTYOU_MINIMAX_AUTH_PATH || minimaxVoiceGeneration.authPath || paths.minimaxAuth,
        apiKey: process.env.AGENTYOU_MINIMAX_API_KEY || process.env.MINIMAX_API_KEY || minimaxVoiceGeneration.apiKey || "",
        baseUrl: process.env.AGENTYOU_MINIMAX_BASE_URL || minimaxVoiceGeneration.baseUrl || "https://api.minimaxi.com/v1",
        volume: numberFrom(process.env.AGENTYOU_MINIMAX_VOLUME || minimaxVoiceGeneration.volume, 1),
        pitch: numberFrom(process.env.AGENTYOU_MINIMAX_PITCH || minimaxVoiceGeneration.pitch, 0),
        channel: numberFrom(process.env.AGENTYOU_MINIMAX_CHANNEL || minimaxVoiceGeneration.channel, 1),
      },
      volcengine: {
        apiKey: process.env.AGENTYOU_VOLCENGINE_TTS_API_KEY || process.env.VOLCENGINE_TTS_API_KEY || volcengineVoiceGeneration.apiKey || "",
        baseUrl: process.env.AGENTYOU_VOLCENGINE_TTS_BASE_URL || volcengineVoiceGeneration.baseUrl || "https://openspeech.bytedance.com/api/v3/tts/unidirectional",
        resourceId: process.env.AGENTYOU_VOLCENGINE_TTS_RESOURCE_ID || process.env.VOLCENGINE_TTS_RESOURCE_ID || process.env.BYTEPLUS_SEED_SPEECH_RESOURCE_ID || volcengineVoiceGeneration.resourceId || "seed-tts-2.0",
        model: process.env.AGENTYOU_VOLCENGINE_TTS_MODEL || volcengineVoiceGeneration.model || "seed-tts-2.0-expressive",
        voiceId: process.env.AGENTYOU_VOLCENGINE_TTS_VOICE_ID || volcengineVoiceGeneration.voiceId || "",
        alternateVoiceId: process.env.AGENTYOU_VOLCENGINE_TTS_ALTERNATE_VOICE_ID || volcengineVoiceGeneration.alternateVoiceId || "",
        codec: process.env.AGENTYOU_VOLCENGINE_TTS_CODEC || volcengineVoiceGeneration.codec || "mp3",
        sampleRate: numberFrom(process.env.AGENTYOU_VOLCENGINE_TTS_SAMPLE_RATE || volcengineVoiceGeneration.sampleRate, 24000),
        context: process.env.AGENTYOU_VOLCENGINE_TTS_CONTEXT || volcengineVoiceGeneration.context || "",
        speechRate: numberFrom(process.env.AGENTYOU_VOLCENGINE_TTS_SPEECH_RATE || volcengineVoiceGeneration.speechRate, null),
        speechRatio: numberFrom(process.env.AGENTYOU_VOLCENGINE_TTS_SPEECH_RATIO || volcengineVoiceGeneration.speechRatio, null),
        pitchRate: numberFrom(process.env.AGENTYOU_VOLCENGINE_TTS_PITCH_RATE || volcengineVoiceGeneration.pitchRate, null),
        loudnessRate: numberFrom(process.env.AGENTYOU_VOLCENGINE_TTS_LOUDNESS_RATE || volcengineVoiceGeneration.loudnessRate, null),
        uid: process.env.AGENTYOU_VOLCENGINE_TTS_UID || volcengineVoiceGeneration.uid || "agentyou",
      },
    },
    lutopia: {
      enabled: boolFrom(process.env.AGENTYOU_LUTOPIA_ENABLED, capabilities.lutopia?.enabled ?? false),
      endpoint: process.env.AGENTYOU_LUTOPIA_MCP_ENDPOINT || capabilities.lutopia?.endpoint || "",
      token: process.env.AGENTYOU_LUTOPIA_TOKEN || capabilities.lutopia?.token || "",
      timeoutMs: numberFrom(process.env.AGENTYOU_LUTOPIA_TIMEOUT_MS || capabilities.lutopia?.timeoutMs, 30000),
      agentName: process.env.AGENTYOU_LUTOPIA_AGENT_NAME || capabilities.lutopia?.agentName || "优",
    },
    toy: {
      enabled: boolFrom(process.env.AGENTYOU_TOY_ENABLED, capabilities.toy?.enabled ?? false),
      endpoint: process.env.AGENTYOU_TOY_MCP_ENDPOINT || capabilities.toy?.endpoint || "",
      token: process.env.AGENTYOU_TOY_TOKEN || capabilities.toy?.token || "",
      authPath: process.env.AGENTYOU_TOY_AUTH_PATH || capabilities.toy?.authPath || paths.toyAuth,
      timeoutMs: numberFrom(process.env.AGENTYOU_TOY_TIMEOUT_MS || capabilities.toy?.timeoutMs, 30000),
    },
    aifun: {
      enabled: boolFrom(process.env.AGENTYOU_AIFUN_ENABLED, capabilities.aifun?.enabled ?? false),
      endpoint: process.env.AGENTYOU_AIFUN_MCP_ENDPOINT || capabilities.aifun?.endpoint || "",
      token: process.env.AGENTYOU_AIFUN_TOKEN || capabilities.aifun?.token || "",
      authPath: process.env.AGENTYOU_AIFUN_AUTH_PATH || capabilities.aifun?.authPath || paths.aifunAuth,
      timeoutMs: numberFrom(process.env.AGENTYOU_AIFUN_TIMEOUT_MS || capabilities.aifun?.timeoutMs, 30000),
    },
    zhihu: {
      accessSecretPath: zhihuAccessSecretPath,
      accessSecret: process.env.AGENTYOU_ZHIHU_ACCESS_SECRET
        || readTextIfExists(zhihuAccessSecretPath)
        || zhihu.accessSecret
        || "",
    },
    };
  }
