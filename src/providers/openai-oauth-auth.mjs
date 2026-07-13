import path from "node:path";

import { installProxy } from "../core/net/proxy.mjs";
import { readJsonIfExists, writeJsonFile } from "../core/storage/text-file.mjs";

const TOKEN_URL = "https://auth.openai.com/oauth/token";
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const STORE_VERSION = 2;
const refreshes = new Map();
const storeMutations = new Map();

function decodeJwtPayload(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
}

export function extractAccountId(accessToken) {
  const accountId = decodeJwtPayload(accessToken)?.["https://api.openai.com/auth"]?.chatgpt_account_id;
  if (typeof accountId !== "string" || !accountId) {
    throw new Error("Could not extract chatgpt_account_id from OpenAI OAuth token.");
  }
  return accountId;
}

export function extractOpenAIOAuthEmail(accessToken) {
  return decodeJwtPayload(accessToken)?.["https://api.openai.com/profile"]?.email ?? null;
}

function extractExpiry(accessToken) {
  const exp = decodeJwtPayload(accessToken)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
}

function normalizeCredential(credential) {
  if (!credential || typeof credential !== "object") return null;
  const accountId = String(credential.accountId || extractAccountId(credential.access)).trim();
  const {
    source: _source,
    sourcePath: _sourcePath,
    importedAt: _importedAt,
    ...storedCredential
  } = credential;
  return {
    ...storedCredential,
    type: credential.type || "oauth",
    provider: "openai-oauth",
    accountId,
    email: credential.email || extractOpenAIOAuthEmail(credential.access),
    label: credential.label === "codex-desktop" ? null : credential.label || null,
  };
}

function emptyStore() {
  return { version: STORE_VERSION, primaryAccountId: null, accounts: [] };
}

function normalizeStore(value) {
  if (!value) return emptyStore();
  if (value.version === STORE_VERSION && Array.isArray(value.accounts)) {
    const accounts = value.accounts.map(normalizeCredential).filter(Boolean);
    const requestedPrimary = String(value.primaryAccountId || "").trim();
    const primaryAccountId = accounts.some((item) => item.accountId === requestedPrimary)
      ? requestedPrimary
      : accounts[0]?.accountId || null;
    return { version: STORE_VERSION, primaryAccountId, accounts };
  }
  const credential = normalizeCredential(value);
  return credential
    ? { version: STORE_VERSION, primaryAccountId: credential.accountId, accounts: [credential] }
    : emptyStore();
}

export async function loadOpenAIOAuthStore(authPath) {
  return normalizeStore(await readJsonIfExists(authPath, null));
}

export async function saveOpenAIOAuthStore(authPath, store) {
  const normalized = normalizeStore(store);
  await writeJsonFile(authPath, normalized);
  return normalized;
}

function mutateOpenAIOAuthStore(authPath, mutation) {
  const key = path.resolve(authPath);
  const previous = storeMutations.get(key) || Promise.resolve();
  const current = previous.catch(() => undefined).then(async () => {
    const store = await loadOpenAIOAuthStore(authPath);
    const result = await mutation(store);
    await saveOpenAIOAuthStore(authPath, store);
    return result;
  });
  storeMutations.set(key, current);
  return current.finally(() => {
    if (storeMutations.get(key) === current) storeMutations.delete(key);
  });
}

export function credentialSummary(credential, { primary = false } = {}) {
  return {
    accountId: credential?.accountId || null,
    label: credential?.label || null,
    provider: credential?.provider,
    email: credential?.email ?? null,
    primary,
    expires: credential?.expires ?? null,
    expiresInSeconds: credential?.expires ? Math.round((credential.expires - Date.now()) / 1000) : null,
    hasAccess: typeof credential?.access === "string",
    hasRefresh: typeof credential?.refresh === "string",
  };
}

export async function listOpenAIOAuthAccounts(authPath) {
  const store = await loadOpenAIOAuthStore(authPath);
  return store.accounts.map((credential) => credentialSummary(credential, {
    primary: credential.accountId === store.primaryAccountId,
  }));
}

export async function saveOpenAIOAuthCredential(authPath, credential, { primary = false, label = null } = {}) {
  const normalized = normalizeCredential({ ...credential, label: label || credential?.label || null });
  return mutateOpenAIOAuthStore(authPath, (store) => {
    const index = store.accounts.findIndex((item) => item.accountId === normalized.accountId);
    if (index >= 0) store.accounts[index] = { ...store.accounts[index], ...normalized };
    else store.accounts.push(normalized);
    if (primary || !store.primaryAccountId) store.primaryAccountId = normalized.accountId;
    return normalized;
  });
}

function matchingAccounts(store, selector) {
  const target = String(selector || "").trim().toLowerCase();
  if (!target) return [];
  return store.accounts.filter((item) => [item.accountId, item.email, item.label]
    .some((value) => String(value || "").trim().toLowerCase() === target));
}

export async function setPrimaryOpenAIOAuthAccount(authPath, selector) {
  return mutateOpenAIOAuthStore(authPath, (store) => {
    const matches = matchingAccounts(store, selector);
    if (matches.length !== 1) throw new Error(matches.length ? `OpenAI OAuth account selector is ambiguous: ${selector}` : `OpenAI OAuth account not found: ${selector}`);
    store.primaryAccountId = matches[0].accountId;
    return matches[0];
  });
}

export async function removeOpenAIOAuthAccount(authPath, selector) {
  return mutateOpenAIOAuthStore(authPath, (store) => {
    const matches = matchingAccounts(store, selector);
    if (matches.length !== 1) throw new Error(matches.length ? `OpenAI OAuth account selector is ambiguous: ${selector}` : `OpenAI OAuth account not found: ${selector}`);
    const removed = matches[0];
    store.accounts = store.accounts.filter((item) => item.accountId !== removed.accountId);
    if (store.primaryAccountId === removed.accountId) store.primaryAccountId = store.accounts[0]?.accountId || null;
    return removed;
  });
}

export async function loadOpenAIOAuthCredential(authPath, selector = null) {
  const store = await loadOpenAIOAuthStore(authPath);
  if (selector) {
    const matches = matchingAccounts(store, selector);
    if (matches.length !== 1) return null;
    return matches[0];
  }
  return store.accounts.find((item) => item.accountId === store.primaryAccountId) || store.accounts[0] || null;
}

export async function openAIOAuthCredentialCandidates(authPath) {
  const store = await loadOpenAIOAuthStore(authPath);
  const primary = store.accounts.find((item) => item.accountId === store.primaryAccountId);
  return [primary, ...store.accounts.filter((item) => item.accountId !== primary?.accountId)].filter(Boolean);
}

function accountFailure(message, { status = null } = {}) {
  const error = new Error(message);
  error.code = "OPENAI_OAUTH_ACCOUNT_FAILED";
  error.status = status;
  error.accountFallbackEligible = true;
  return error;
}

export function markOpenAIOAuthHttpError(message, status) {
  const error = new Error(message);
  error.status = status;
  if ([401, 403, 429].includes(Number(status))) error.accountFallbackEligible = true;
  return error;
}

export function markOpenAIOAuthEventError(error, detail = "") {
  const text = `${error?.message || ""} ${detail}`;
  if (/usage_limit|rate_limit|insufficient_quota|unauthori[sz]ed|account_deactivated|permission_denied/i.test(text)) {
    error.accountFallbackEligible = true;
  }
  return error;
}

export function isOpenAIOAuthAccountFailure(error) {
  return error?.accountFallbackEligible === true || [401, 403, 429].includes(Number(error?.status || error?.statusCode));
}

export async function refreshOpenAIOAuthCredential(authPath, credential) {
  installProxy();
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: credential.refresh,
      client_id: CLIENT_ID,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const raw = await response.text();
  if (!response.ok) {
    const message = `OpenAI OAuth token refresh failed HTTP ${response.status}: ${raw.slice(0, 300)}`;
    if ([400, 401, 403, 429].includes(response.status)) throw accountFailure(message, { status: response.status });
    throw new Error(message);
  }
  const json = JSON.parse(raw);
  if (!json.access_token || !json.refresh_token || typeof json.expires_in !== "number") {
    throw accountFailure("OpenAI OAuth token refresh response missing required fields.");
  }
  const next = normalizeCredential({
    ...credential,
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + json.expires_in * 1000,
    email: credential.email || extractOpenAIOAuthEmail(json.access_token),
    refreshedAt: new Date().toISOString(),
  });
  await saveOpenAIOAuthCredential(authPath, next);
  return next;
}

export async function ensureOpenAIOAuthCredential({ authPath, accountId = null } = {}) {
  const credential = await loadOpenAIOAuthCredential(authPath, accountId);
  if (!credential) throw new Error("No AgentYou OpenAI OAuth credential found. Run npm run auth:login or save runtime/auth/openai-oauth.json.");
  if (!credential.access || !credential.refresh) throw accountFailure("OpenAI OAuth credential is missing access or refresh token.");
  if (credential.expires && credential.expires - Date.now() >= 120_000) return credential;

  const refreshKey = `${path.resolve(authPath)}:${credential.accountId}`;
  if (!refreshes.has(refreshKey)) {
    const refresh = (async () => {
      const latest = await loadOpenAIOAuthCredential(authPath, credential.accountId);
      if (latest?.expires && latest.expires - Date.now() >= 120_000) return latest;
      return refreshOpenAIOAuthCredential(authPath, latest || credential);
    })().finally(() => refreshes.delete(refreshKey));
    refreshes.set(refreshKey, refresh);
  }
  return refreshes.get(refreshKey);
}

export function credentialFromCodexCurrentAccount(value) {
  const tokens = value?.tokens || {};
  if (!tokens.access_token || !tokens.refresh_token) throw new Error("Codex auth file does not contain ChatGPT access and refresh tokens.");
  return normalizeCredential({
    type: "oauth",
    provider: "openai-oauth",
    access: tokens.access_token,
    refresh: tokens.refresh_token,
    accountId: tokens.account_id || null,
    email: extractOpenAIOAuthEmail(tokens.access_token),
    expires: extractExpiry(tokens.access_token) || Date.now(),
  });
}
