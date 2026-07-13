import path from "node:path";

import { paths } from "../config/project-paths.mjs";
import {
  appendRotatingRunLogLine,
  DEFAULT_RUN_LOG_MAX_BYTES,
  DEFAULT_RUN_LOG_RETENTION_DAYS,
  DEFAULT_RUN_LOG_TOTAL_MAX_BYTES,
} from "./run-log-file.mjs";
import { beijingIsoLike } from "../time/beijing-time.mjs";

let appendQueue = Promise.resolve();

export async function appendRunLog(event, payload = {}) {
  const filePath = process.env.AGENTYOU_RUN_LOG_PATH
    ? path.resolve(process.env.AGENTYOU_RUN_LOG_PATH)
    : path.join(paths.logs, "events.jsonl");
  const line = `${JSON.stringify({
    at: beijingIsoLike(),
    event,
    ...payload,
  })}\n`;
  const maxBytes = positiveBytes(process.env.AGENTYOU_RUN_LOG_MAX_BYTES, DEFAULT_RUN_LOG_MAX_BYTES);
  const retentionDays = positiveNumber(process.env.AGENTYOU_RUN_LOG_RETENTION_DAYS, DEFAULT_RUN_LOG_RETENTION_DAYS);
  const totalMaxBytes = positiveBytes(process.env.AGENTYOU_RUN_LOG_TOTAL_MAX_BYTES, DEFAULT_RUN_LOG_TOTAL_MAX_BYTES);
  const operation = appendQueue.then(() => appendRotatingRunLogLine(filePath, line, {
    maxBytes,
    retentionDays,
    totalMaxBytes,
  }));
  appendQueue = operation.catch(() => {});
  await operation;
}

function positiveBytes(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
