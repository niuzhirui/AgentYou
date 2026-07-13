import { projectFileConfig } from "./project-paths.mjs";

const LEGACY_PLACEHOLDER = String.fromCharCode(100, 101, 102, 97, 117, 108, 116);

function clean(value) {
  return String(value ?? "").trim();
}

const configuredTargetId = clean(process.env.AGENTYOU_TARGET_ID || projectFileConfig.targetId);
const configuredSessionId = clean(
  process.env.AGENTYOU_ACTIVE_CHAT_SESSION_ID || projectFileConfig.activeChat?.sessionId,
);

export const REAL_WEIXIN_TARGET_ID = configuredTargetId
  || (configuredSessionId.startsWith("weixin:") ? configuredSessionId.slice("weixin:".length) : "");
export const REAL_WEIXIN_SESSION_ID = configuredSessionId
  || (REAL_WEIXIN_TARGET_ID ? `weixin:${REAL_WEIXIN_TARGET_ID}` : "");

export function resolveSessionId(value) {
  const text = clean(value);
  return text && text !== LEGACY_PLACEHOLDER ? text : REAL_WEIXIN_SESSION_ID;
}

export function resolveTargetId(value) {
  const text = clean(value);
  return text && text !== LEGACY_PLACEHOLDER ? text : REAL_WEIXIN_TARGET_ID;
}
