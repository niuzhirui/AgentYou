import { createHash, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

import { loadConfig } from "../core/config/load-config.mjs";
import { fetchWithLocalBypass, installProxy } from "../core/net/proxy.mjs";
import { readJsonIfExists, writeJsonFile } from "../core/storage/text-file.mjs";
import {
  accessTokenExpiresAt,
  discoverXaiOAuth,
  XAI_OAUTH_CLIENT_ID,
} from "../providers/xai-oauth-provider.mjs";

const config = loadConfig();
const authPath = config.llm.xaiOAuth.authPath;
const redirectHost = "127.0.0.1";
const redirectPort = 56121;
const redirectPath = "/callback";
const redirectUri = `http://${redirectHost}:${redirectPort}${redirectPath}`;
const scope = "openid profile email offline_access grok-cli:access api:access";
const deviceGrantType = "urn:ietf:params:oauth:grant-type:device_code";
const deviceCodeTimeoutMs = 30 * 60_000;
const deviceCodeDefaultIntervalMs = 5_000;

function base64url(buffer) {
  return Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomBase64Url(bytes = 32) {
  return base64url(randomBytes(bytes));
}

function codeChallenge(verifier) {
  return base64url(createHash("sha256").update(verifier).digest());
}

function summarize(credential) {
  if (!credential) return null;
  const expiresAt = credential.tokens?.expiresAt || null;
  return {
    provider: credential.provider || "xai-oauth",
    type: credential.type || null,
    baseUrl: credential.baseUrl || null,
    model: credential.model || null,
    hasAccessToken: typeof credential.tokens?.accessToken === "string" && credential.tokens.accessToken.length > 0,
    hasRefreshToken: typeof credential.tokens?.refreshToken === "string" && credential.tokens.refreshToken.length > 0,
    expiresAt,
    expiresInSeconds: expiresAt ? Math.round((Number(expiresAt) - Date.now()) / 1000) : null,
    updatedAt: credential.updatedAt || null,
  };
}

function parseAuthorizationCodeInput(value, { expectedState = "" } = {}) {
  const text = String(value || "").trim();
  if (!text) throw new Error("xAI OAuth authorization code missing.");
  let code = "";
  let state = "";
  if (/^https?:\/\//i.test(text)) {
    const url = new URL(text);
    code = url.searchParams.get("code") || "";
    state = url.searchParams.get("state") || "";
  } else if (text.startsWith("?") || text.includes("code=")) {
    const query = text.startsWith("?") ? text.slice(1) : text.replace(/^[^?]*\?/, "");
    const params = new URLSearchParams(query);
    code = params.get("code") || "";
    state = params.get("state") || "";
  } else {
    code = text;
  }
  if (!code) throw new Error("xAI OAuth authorization input did not include a code.");
  if (state && expectedState && state !== expectedState) throw new Error("xAI OAuth state mismatch.");
  return { code, state };
}

async function promptAuthorizationCode({ expectedState = "" } = {}) {
  const rl = createInterface({ input, output });
  try {
    const pasted = await rl.question("Callback URL or code: ");
    return parseAuthorizationCodeInput(pasted, { expectedState });
  } finally {
    rl.close();
  }
}

async function exchangeCode({ tokenEndpoint, code, verifier, challenge, timeoutMs = 120000 } = {}) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: XAI_OAUTH_CLIENT_ID,
    code_verifier: verifier,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  installProxy();
  const response = await fetchWithLocalBypass(tokenEndpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(raw || "{}");
  } catch {
    payload = null;
  }
  if (!response.ok) throw new Error(`xAI OAuth token exchange failed HTTP ${response.status}: ${raw.slice(0, 500)}`);
  return payload || {};
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeIntervalMs(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return deviceCodeDefaultIntervalMs;
  return Math.max(1000, Math.round(seconds * 1000));
}

async function requestDeviceCode({ deviceAuthorizationEndpoint, timeoutMs = 120000 } = {}) {
  const body = new URLSearchParams({
    client_id: XAI_OAUTH_CLIENT_ID,
    scope,
  });
  installProxy();
  const response = await fetchWithLocalBypass(deviceAuthorizationEndpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(raw || "{}");
  } catch {
    payload = null;
  }
  if (!response.ok) throw new Error(`xAI OAuth device code request failed HTTP ${response.status}: ${raw.slice(0, 500)}`);
  const deviceCode = payload?.device_code || payload?.deviceCode || "";
  const userCode = payload?.user_code || payload?.userCode || "";
  const verificationUri = payload?.verification_uri || payload?.verificationUri || "";
  const verificationUriComplete = payload?.verification_uri_complete || payload?.verificationUriComplete || "";
  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error("xAI OAuth device code response missing device_code, user_code, or verification_uri.");
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete,
    expiresIn: Number(payload?.expires_in || payload?.expiresIn || 0),
    intervalMs: normalizeIntervalMs(payload?.interval),
  };
}

async function pollDeviceCode({ tokenEndpoint, deviceCode, intervalMs, timeoutMs = deviceCodeTimeoutMs } = {}) {
  const deadline = Date.now() + timeoutMs;
  let nextIntervalMs = normalizeIntervalMs(intervalMs / 1000);
  while (Date.now() < deadline) {
    const body = new URLSearchParams({
      grant_type: deviceGrantType,
      client_id: XAI_OAUTH_CLIENT_ID,
      device_code: deviceCode,
    });
    installProxy();
    const response = await fetchWithLocalBypass(tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body,
      signal: AbortSignal.timeout(Math.min(120000, Math.max(10000, deadline - Date.now()))),
    });
    const raw = await response.text();
    let payload = null;
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      payload = null;
    }
    if (response.ok) return payload || {};
    const errorCode = String(payload?.error || "").trim();
    if (errorCode === "authorization_pending") {
      await sleep(Math.min(nextIntervalMs, Math.max(1000, deadline - Date.now())));
      continue;
    }
    if (errorCode === "slow_down") {
      nextIntervalMs += 5000;
      await sleep(Math.min(nextIntervalMs, Math.max(1000, deadline - Date.now())));
      continue;
    }
    if (errorCode === "expired_token" || errorCode === "access_denied") {
      throw new Error(`xAI OAuth device authorization failed: ${errorCode}`);
    }
    throw new Error(`xAI OAuth device token polling failed HTTP ${response.status}: ${raw.slice(0, 500)}`);
  }
  throw new Error("xAI OAuth device authorization timed out.");
}

async function saveCredential({ type, tokens, discovery }) {
  const accessToken = tokens.access_token || tokens.accessToken || "";
  const refreshToken = tokens.refresh_token || tokens.refreshToken || "";
  if (!accessToken || !refreshToken) throw new Error("xAI OAuth token exchange did not return access and refresh tokens.");
  const credential = {
    provider: "xai-oauth",
    type,
    baseUrl: config.llm.xaiOAuth.baseUrl,
    model: config.llm.xaiOAuth.model,
    redirectUri: type === "oauth-pkce" ? redirectUri : null,
    discovery,
    tokens: {
      accessToken,
      refreshToken,
      idToken: tokens.id_token || tokens.idToken || "",
      tokenType: tokens.token_type || tokens.tokenType || "Bearer",
      expiresAt: accessTokenExpiresAt(accessToken, tokens.expires_in || tokens.expiresIn),
    },
    updatedAt: new Date().toISOString(),
  };
  await writeJsonFile(authPath, credential);
  console.log(JSON.stringify({ ok: true, authPath, credential: summarize(credential) }, null, 2));
}

async function loginDevice() {
  const discovery = await discoverXaiOAuth({ timeoutMs: config.llm.xaiOAuth.timeoutMs });
  const device = await requestDeviceCode({
    deviceAuthorizationEndpoint: discovery.deviceAuthorizationEndpoint,
    timeoutMs: config.llm.xaiOAuth.timeoutMs,
  });
  console.log(JSON.stringify({
    ok: true,
    action: "device-code",
    verificationUri: device.verificationUri,
    verificationUriComplete: device.verificationUriComplete,
    userCode: device.userCode,
    expiresInSeconds: device.expiresIn || null,
    pollIntervalSeconds: Math.round(device.intervalMs / 1000),
    paste: "Open verificationUriComplete in your browser, approve xAI, and keep this command running until it stores the credential.",
  }, null, 2));
  const tokens = await pollDeviceCode({
    tokenEndpoint: discovery.tokenEndpoint,
    deviceCode: device.deviceCode,
    intervalMs: device.intervalMs,
    timeoutMs: device.expiresIn ? Math.min(device.expiresIn * 1000, deviceCodeTimeoutMs) : deviceCodeTimeoutMs,
  });
  await saveCredential({ type: "oauth-device-code", tokens, discovery });
}

async function loginManual() {
  const discovery = await discoverXaiOAuth({ timeoutMs: config.llm.xaiOAuth.timeoutMs });
  const verifier = randomBase64Url(64);
  const challenge = codeChallenge(verifier);
  const state = randomBase64Url(24);
  const nonce = randomBase64Url(24);
  const authorizeUrl = new URL(discovery.authorizationEndpoint);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", XAI_OAUTH_CLIENT_ID);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", scope);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("nonce", nonce);
  authorizeUrl.searchParams.set("plan", "generic");
  authorizeUrl.searchParams.set("referrer", "hermes-agent");

  console.log(JSON.stringify({
    ok: true,
    action: "manual-paste",
    authorizeUrl: authorizeUrl.toString(),
    redirectUri,
    paste: "Open authorizeUrl, approve xAI, then paste the full callback URL, ?code=... query, or bare code here.",
  }, null, 2));
  const callback = await promptAuthorizationCode({ expectedState: state });
  const tokens = await exchangeCode({
    tokenEndpoint: discovery.tokenEndpoint,
    code: callback.code,
    verifier,
    challenge,
    timeoutMs: config.llm.xaiOAuth.timeoutMs,
  });
  await saveCredential({ type: "oauth-pkce", tokens, discovery });
}

async function main() {
  const command = process.argv[2] || "status";
  if (command === "status") {
    const credential = await readJsonIfExists(authPath, null);
    console.log(JSON.stringify({ ok: true, authPath, credential: summarize(credential) }, null, 2));
  } else if (command === "login") {
    await loginDevice();
  } else if (command === "login:manual" || command === "manual") {
    await loginManual();
  } else if (command === "logout") {
    await rm(authPath, { force: true });
    console.log(JSON.stringify({ ok: true, authPath, removed: true }, null, 2));
  } else {
    throw new Error(`Unknown xAI OAuth auth command: ${command}`);
  }
}

try {
  await main();
} catch (error) {
  console.error(error?.stack || String(error));
  process.exit(1);
}
