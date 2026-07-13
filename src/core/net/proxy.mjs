import { Agent, ProxyAgent, fetch as undiciFetch, setGlobalDispatcher } from "undici";

const DEFAULT_PROXY_URL = "http://127.0.0.1:10808";

let installedProxyUrl = null;
let localDispatcher = null;

function directDispatcher() {
  if (!localDispatcher) localDispatcher = new Agent();
  return localDispatcher;
}

export function isLoopbackUrl(value) {
  let url = null;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

export function fetchWithLocalBypass(url, options = {}) {
  if (options?.dispatcher) return undiciFetch(url, options);
  if (isLoopbackUrl(url)) {
    return undiciFetch(url, { ...options, dispatcher: directDispatcher() });
  }
  return fetch(url, options);
}

export function installProxy(proxyUrl = process.env.AGENTYOU_PROXY_URL || DEFAULT_PROXY_URL) {
  if (!proxyUrl || installedProxyUrl === proxyUrl) return installedProxyUrl;
  setGlobalDispatcher(new ProxyAgent(proxyUrl));
  installedProxyUrl = proxyUrl;
  return installedProxyUrl;
}
