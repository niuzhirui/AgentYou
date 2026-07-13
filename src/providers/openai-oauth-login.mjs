import { installProxy } from "../core/net/proxy.mjs";

const TOKEN_URL = "https://auth.openai.com/oauth/token";
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const AUTH_BASE_URL = "https://auth.openai.com";
const DEVICE_CALLBACK_URL = `${AUTH_BASE_URL}/deviceauth/callback`;
const DEVICE_CODE_TIMEOUT_MS = 15 * 60_000;
const DEVICE_CODE_DEFAULT_INTERVAL_MS = 5_000;
const DEVICE_CODE_MIN_INTERVAL_MS = 1_000;

function parseJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function decodeJwtPayload(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
}

function extractEmail(accessToken) {
  return decodeJwtPayload(accessToken)?.["https://api.openai.com/profile"]?.email ?? null;
}

function extractExpiry(accessToken) {
  const exp = decodeJwtPayload(accessToken)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
}

function normalizePositiveMs(value, fallbackMs) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.trunc(value * 1000);
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10) * 1000;
  return fallbackMs;
}

function resolvePollDelayMs(intervalMs, deadlineMs) {
  const remainingMs = Math.max(0, deadlineMs - Date.now());
  return Math.min(Math.max(intervalMs, DEVICE_CODE_MIN_INTERVAL_MS), remainingMs);
}

function formatDeviceCodeError(prefix, response, bodyText) {
  const body = parseJsonObject(bodyText);
  const error = typeof body?.error === "string" ? body.error : "";
  const description = typeof body?.error_description === "string" ? body.error_description : "";
  const detail = [error, description].filter(Boolean).join(" ");
  return detail ? `${prefix}: HTTP ${response.status} ${detail}` : `${prefix}: HTTP ${response.status} ${bodyText.slice(0, 300)}`;
}

async function requestDeviceCode(fetchFn) {
  installProxy();
  const response = await fetchFn(`${AUTH_BASE_URL}/api/accounts/deviceauth/usercode`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: CLIENT_ID }),
  });
  const bodyText = await response.text();
  if (!response.ok) throw new Error(formatDeviceCodeError("OpenAI device code request failed", response, bodyText));
  const body = parseJsonObject(bodyText);
  const deviceAuthId = typeof body?.device_auth_id === "string" ? body.device_auth_id.trim() : "";
  const userCode = typeof body?.user_code === "string" ? body.user_code.trim() : typeof body?.usercode === "string" ? body.usercode.trim() : "";
  if (!deviceAuthId || !userCode) throw new Error("OpenAI device code response missing device_auth_id or user_code.");
  return {
    deviceAuthId,
    userCode,
    verificationUrl: `${AUTH_BASE_URL}/codex/device`,
    intervalMs: normalizePositiveMs(body?.interval, DEVICE_CODE_DEFAULT_INTERVAL_MS),
  };
}

async function pollDeviceCode({ fetchFn, deviceAuthId, userCode, intervalMs }) {
  const deadline = Date.now() + DEVICE_CODE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const response = await fetchFn(`${AUTH_BASE_URL}/api/accounts/deviceauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_auth_id: deviceAuthId, user_code: userCode }),
    });
    const bodyText = await response.text();
    if (response.ok) {
      const body = parseJsonObject(bodyText);
      const authorizationCode = typeof body?.authorization_code === "string" ? body.authorization_code.trim() : "";
      const codeVerifier = typeof body?.code_verifier === "string" ? body.code_verifier.trim() : "";
      if (!authorizationCode || !codeVerifier) throw new Error("OpenAI device authorization response missing authorization_code or code_verifier.");
      return { authorizationCode, codeVerifier };
    }
    if (response.status === 403 || response.status === 404) {
      await new Promise((resolve) => setTimeout(resolve, resolvePollDelayMs(intervalMs, deadline)));
      continue;
    }
    throw new Error(formatDeviceCodeError("OpenAI device authorization failed", response, bodyText));
  }
  throw new Error("OpenAI device authorization timed out after 15 minutes.");
}

async function exchangeDeviceCode({ fetchFn, authorizationCode, codeVerifier }) {
  const response = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: authorizationCode,
      redirect_uri: DEVICE_CALLBACK_URL,
      client_id: CLIENT_ID,
      code_verifier: codeVerifier,
    }),
  });
  const bodyText = await response.text();
  if (!response.ok) throw new Error(formatDeviceCodeError("OpenAI device token exchange failed", response, bodyText));
  const body = parseJsonObject(bodyText);
  const access = typeof body?.access_token === "string" ? body.access_token : "";
  const refresh = typeof body?.refresh_token === "string" ? body.refresh_token : "";
  if (!access || !refresh) throw new Error("OpenAI token exchange succeeded but did not return access and refresh tokens.");
  return {
    type: "oauth",
    provider: "openai-oauth",
    access,
    refresh,
    expires: typeof body.expires_in === "number" ? Date.now() + body.expires_in * 1000 : extractExpiry(access) ?? Date.now(),
    email: extractEmail(access),
    loggedInAt: new Date().toISOString(),
  };
}

export async function loginOpenAIOAuthDeviceCode({ fetchFn = fetch, onVerification, onProgress } = {}) {
  onProgress?.("requesting_device_code");
  const deviceCode = await requestDeviceCode(fetchFn);
  await onVerification?.({
    verificationUrl: deviceCode.verificationUrl,
    userCode: deviceCode.userCode,
    expiresInMs: DEVICE_CODE_TIMEOUT_MS,
  });
  onProgress?.("waiting_for_authorization");
  const authorization = await pollDeviceCode({
    fetchFn,
    deviceAuthId: deviceCode.deviceAuthId,
    userCode: deviceCode.userCode,
    intervalMs: deviceCode.intervalMs,
  });
  onProgress?.("exchanging_device_code");
  return exchangeDeviceCode({
    fetchFn,
    authorizationCode: authorization.authorizationCode,
    codeVerifier: authorization.codeVerifier,
  });
}
