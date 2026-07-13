import { execFile } from "node:child_process";
import { readFile, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadConfig } from "../core/config/load-config.mjs";
import { installProxy } from "../core/net/proxy.mjs";
import {
  credentialFromCodexCurrentAccount,
  credentialSummary,
  ensureOpenAIOAuthCredential,
  listOpenAIOAuthAccounts,
  loadOpenAIOAuthCredential,
  removeOpenAIOAuthAccount,
  saveOpenAIOAuthCredential,
  setPrimaryOpenAIOAuthAccount,
} from "../providers/openai-oauth-auth.mjs";

const config = loadConfig();
installProxy();

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

function openUrl(url) {
  return new Promise((resolve) => {
    execFile(
      "powershell",
      ["-NoProfile", "-Command", "Start-Process -FilePath $args[0]", url],
      { windowsHide: true },
      () => resolve(),
    );
  });
}

function parseArgs(argv) {
  function option(name) {
    const index = argv.indexOf(name);
    return index >= 0 && argv[index + 1] && !argv[index + 1].startsWith("--") ? argv[index + 1] : null;
  }
  return {
    command: argv[2] || "status",
    selector: argv[3] && !argv[3].startsWith("--") ? argv[3] : option("--account"),
    open: argv.includes("--open"),
    primary: argv.includes("--primary"),
    label: option("--name"),
    codexAuthPath: option("--codex-auth-path") || path.join(os.homedir(), ".codex", "auth.json"),
  };
}

async function commandStatus() {
  const accounts = await listOpenAIOAuthAccounts(config.llm.openaiOAuth.authPath);
  print({
    ok: true,
    authPath: config.llm.openaiOAuth.authPath,
    proxyUrl: process.env.AGENTYOU_PROXY_URL || "http://127.0.0.1:10808",
    authType: "oauth",
    accountCount: accounts.length,
    accounts,
  });
}

async function commandRefresh() {
  const selected = args.selector ? await loadOpenAIOAuthCredential(config.llm.openaiOAuth.authPath, args.selector) : null;
  if (args.selector && !selected) throw new Error(`OpenAI OAuth account not found: ${args.selector}`);
  const credential = await ensureOpenAIOAuthCredential({
    authPath: config.llm.openaiOAuth.authPath,
    accountId: selected?.accountId || null,
  });
  print({
    ok: true,
    authPath: config.llm.openaiOAuth.authPath,
    credential: credentialSummary(credential),
  });
}

async function commandLogin() {
  const { loginOpenAIOAuthDeviceCode } = await import("../providers/openai-oauth-login.mjs");
  const credential = await loginOpenAIOAuthDeviceCode({
    onVerification: async ({ verificationUrl, userCode, expiresInMs }) => {
      print({
        step: "open_url_and_enter_code",
        verificationUrl,
        userCode,
        expiresInSeconds: Math.round(expiresInMs / 1000),
      });
      if (args.open) await openUrl(verificationUrl);
    },
    onProgress: (step) => print({ step }),
  });
  await saveOpenAIOAuthCredential(config.llm.openaiOAuth.authPath, credential, {
    primary: args.primary,
    label: args.label,
  });
  print({
    ok: true,
    authPath: config.llm.openaiOAuth.authPath,
    credential: credentialSummary(credential),
  });
}

async function commandCopyCodex() {
  const codexAuth = JSON.parse(await readFile(args.codexAuthPath, "utf8"));
  const credential = credentialFromCodexCurrentAccount(codexAuth);
  await saveOpenAIOAuthCredential(config.llm.openaiOAuth.authPath, credential, {
    primary: args.primary,
    label: args.label,
  });
  print({
    ok: true,
    authPath: config.llm.openaiOAuth.authPath,
    copiedFrom: args.codexAuthPath,
    credential: credentialSummary(credential, { primary: args.primary }),
  });
}

async function commandPrimary() {
  if (!args.selector) throw new Error("primary requires an account id, email, or label.");
  const credential = await setPrimaryOpenAIOAuthAccount(config.llm.openaiOAuth.authPath, args.selector);
  print({ ok: true, authPath: config.llm.openaiOAuth.authPath, credential: credentialSummary(credential, { primary: true }) });
}

async function commandRemove() {
  if (!args.selector) throw new Error("remove requires an account id, email, or label.");
  const credential = await removeOpenAIOAuthAccount(config.llm.openaiOAuth.authPath, args.selector);
  print({ ok: true, authPath: config.llm.openaiOAuth.authPath, removed: credentialSummary(credential) });
}

async function commandLogout() {
  if (args.selector) return commandRemove();
  await unlink(config.llm.openaiOAuth.authPath).catch(() => undefined);
  print({
    ok: true,
    removed: config.llm.openaiOAuth.authPath,
  });
}

const args = parseArgs(process.argv);
try {
  if (args.command === "status" || args.command === "accounts") await commandStatus();
  else if (args.command === "refresh") await commandRefresh();
  else if (args.command === "login") await commandLogin();
  else if (args.command === "copy-codex") await commandCopyCodex();
  else if (args.command === "primary") await commandPrimary();
  else if (args.command === "remove") await commandRemove();
  else if (args.command === "logout") await commandLogout();
  else throw new Error(`Unknown auth command: ${args.command}`);
} catch (error) {
  print({ ok: false, error: String(error?.message || error) });
  process.exitCode = 1;
}
