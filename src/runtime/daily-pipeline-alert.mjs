import { paths } from "../core/config/project-paths.mjs";
import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { readJsonIfExists, writeJsonFile } from "../core/storage/text-file.mjs";
import { beijingMinuteStamp, beijingSemanticDateKey } from "../core/time/beijing-time.mjs";
import { pushToWeixinClaw } from "../channels/weixin-delivery.mjs";
import { buildWeixinDeliveryMeta } from "../channels/outbox-queue.mjs";

const ALERT_SOURCE = "daily-pipeline-alert";
const DEFAULT_ALERT_STATE = {
  version: 1,
  sent: {},
};

const CONNECTIVITY_RE = /(fetch failed|terminated|aborted|operation was aborted|timeout|timed out|econn|enotfound|etimedout|eai_again|socket|proxy|connect|network|bad gateway|gateway timeout|service unavailable|http\s*(502|503|504)|\b(502|503|504)\b)/i;
const XHS_RISK_LOCK_RE = /(xhs_module_locked_by_risk_control|blocked_by_risk_control|security_verify|risk control|risk-lock|risk lock|风控|安全验证|验证)/i;

let alertStateLock = Promise.resolve();

function normalizeText(value) {
  return String(value ?? "").trim();
}

function errorMessage(error) {
  return normalizeText(error?.stack || error?.message || error);
}

function compactText(value, maxChars = 180) {
  const text = normalizeText(value).replace(/\s+/g, " ");
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}

function normalizeAlertState(value) {
  const state = value && typeof value === "object" ? value : DEFAULT_ALERT_STATE;
  return {
    version: 1,
    sent: state.sent && typeof state.sent === "object" ? state.sent : {},
  };
}

async function withAlertStateLock(fn) {
  const run = alertStateLock.then(fn, fn);
  alertStateLock = run.catch(() => {});
  return run;
}

function stageTexts(stage) {
  if (!stage || typeof stage !== "object") return [];
  return [
    stage.error,
    stage.reason,
    ...(Array.isArray(stage.warnings) ? stage.warnings : []),
  ].map(normalizeText).filter(Boolean);
}

export function looksLikeConnectivityFailure(value) {
  return CONNECTIVITY_RE.test(normalizeText(value));
}

export function looksLikeXhsRiskLockFailure(value) {
  return XHS_RISK_LOCK_RE.test(normalizeText(value));
}

function connectivityDetailForStage(stage) {
  return stageTexts(stage).find((text) => looksLikeConnectivityFailure(text)) || "";
}

function xhsRiskLockDetailForStage(stage) {
  return stageTexts(stage).find((text) => looksLikeXhsRiskLockFailure(text)) || "";
}

function pushIssue(issues, { stage, label, detail, kind = "" }) {
  if (!detail) return;
  issues.push({
    stage,
    label,
    kind,
    detail: compactText(detail),
  });
}

export function collectDailyPipelineAlertIssues({ result = null, error = null } = {}) {
  const issues = [];
  if (error) {
    const detail = errorMessage(error);
    if (looksLikeConnectivityFailure(detail)) {
      pushIssue(issues, {
        stage: "pipeline",
        label: "每日流水线",
        detail,
      });
    }
    return issues;
  }
  if (!result || result.dryRun || result.skipped) return issues;

  const stages = result.stages || {};
  pushIssue(issues, {
    stage: "dailyLog",
    label: "昨日小记",
    detail: connectivityDetailForStage(stages.dailyLog),
  });
  pushIssue(issues, {
    stage: "lifePlan",
    label: "优今日计划",
    detail: connectivityDetailForStage(stages.lifePlan),
  });
  pushIssue(issues, {
    stage: "userPlan",
    label: "用户今日计划",
    detail: connectivityDetailForStage(stages.userPlan),
  });
  if (stages.xhs?.failed) {
    pushIssue(issues, {
      stage: "xhs",
      label: "小红书素材",
      detail: xhsRiskLockDetailForStage(stages.xhs),
      kind: "xhs-risk-lock",
    });
    pushIssue(issues, {
      stage: "xhs",
      label: "小红书素材",
      detail: connectivityDetailForStage(stages.xhs),
    });
  }
  return issues;
}

export function dailyPipelineAlertKey({ result = null, error = null, issues = [], jobId = "", scheduledAt = new Date() } = {}) {
  const dateKey = result?.today || beijingSemanticDateKey(scheduledAt);
  const stageKey = issues.map((issue) => issue.stage).sort().join("+") || (error ? "pipeline" : "unknown");
  return `${dateKey}:${jobId || result?.reason || "daily.pipeline"}:${stageKey}`;
}

export function formatDailyPipelineAlert({ result = null, error = null, issues = [], jobId = "", scheduledAt = new Date() } = {}) {
  const dateKey = result?.today || beijingSemanticDateKey(scheduledAt);
  const stageLabels = issues.map((issue) => issue.label).join("、") || "每日流水线";
  const detail = issues[0]?.detail || compactText(errorMessage(error)) || "unknown";
  if (issues.some((issue) => issue.kind === "xhs-risk-lock")) {
    return [
      `优的每日计划流水线异常：${stageLabels} 触发小红书风控/验证。`,
      `日期：${dateKey}，任务：${jobId || result?.reason || "daily.pipeline"}，时间：${beijingMinuteStamp(scheduledAt)}。`,
      `原因：${detail}`,
      "这条提示由 AgentYou 直接发出，不经过模型。",
    ].join("\n");
  }
  return [
    `优的每日计划流水线异常：${stageLabels} 疑似模型/代理连接失败。`,
    `日期：${dateKey}，任务：${jobId || result?.reason || "daily.pipeline"}，时间：${beijingMinuteStamp(scheduledAt)}。`,
    `原因：${detail}`,
    "这条提示由 AgentYou 直接发出，不经过模型。",
  ].join("\n");
}

async function readAlertState(statePath) {
  return normalizeAlertState(await readJsonIfExists(statePath, DEFAULT_ALERT_STATE));
}

async function writeAlertState(statePath, state) {
  await writeJsonFile(statePath, normalizeAlertState(state));
}

export async function notifyDailyPipelineIssue({
  result = null,
  error = null,
  config = {},
  jobId = "daily.pipeline",
  scheduledAt = new Date(),
  statePath = paths.dailyPipelineAlerts,
  sendFn = pushToWeixinClaw,
} = {}) {
  const issues = collectDailyPipelineAlertIssues({ result, error });
  if (!issues.length) {
    return { sent: false, reason: "no-alert-issue", issues };
  }

  const key = dailyPipelineAlertKey({ result, error, issues, jobId, scheduledAt });
  return withAlertStateLock(async () => {
    const state = await readAlertState(statePath);
    if (state.sent[key]) {
      return { sent: false, reason: "already-sent", key, issues };
    }

    const message = formatDailyPipelineAlert({ result, error, issues, jobId, scheduledAt });
    const outbox = config.outbox || {};
    const activeChat = config.activeChat || {};
    const meta = buildWeixinDeliveryMeta({
      source: ALERT_SOURCE,
      sessionId: activeChat.sessionId || outbox.sessionId,
      channel: "weixin",
      target: outbox.target,
      meta: {
        alertKey: key,
        jobId,
        issueStages: issues.map((issue) => issue.stage),
      },
    });
    const delivery = await sendFn({
      output: {
        messages: [message],
        actions: [],
        stateUpdates: [],
      },
      meta,
      options: {
        weixinClawUrl: outbox.weixinClawUrl,
        weixinClawToken: outbox.weixinClawToken,
        timeoutMs: outbox.deliveryTimeoutMs,
        httpAttempts: outbox.deliveryHttpAttempts,
        httpRetryDelayMs: outbox.deliveryHttpRetryDelayMs,
      },
    });

    state.sent[key] = {
      sentAt: new Date().toISOString(),
      jobId,
      dateKey: result?.today || beijingSemanticDateKey(scheduledAt),
      issueStages: issues.map((issue) => issue.stage),
      deliveryStatus: delivery?.status || "sent",
      queuedId: delivery?.queuedId || null,
    };
    await writeAlertState(statePath, state);
    await appendRunLog("daily_pipeline_alert_sent", {
      alertKey: key,
      jobId,
      issueStages: issues.map((issue) => issue.stage),
      deliveryStatus: delivery?.status || "sent",
      queuedId: delivery?.queuedId || null,
    });
    return { sent: true, key, issues, delivery };
  });
}
