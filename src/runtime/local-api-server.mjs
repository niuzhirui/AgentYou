import http from "node:http";

import { writeProviderSelection } from "../providers/provider-state.mjs";
import { providerSelectionDisplayName } from "../providers/provider-switch.mjs";
import { updateChatPromiseDueAt } from "../persona/memory/short/promise-store.mjs";
import { cancelPreparedPassiveTurn, commitPassiveTurn, preparePassiveTurn } from "../chat/passive-turn-service.mjs";
import { commitOutboundReceipt, failOutboundReceipt } from "../channels/outbound-receipts.mjs";
import { readWhereaboutsState } from "../persona/memory/short/whereabouts.mjs";
import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { writeActiveChatConfigPatch } from "./active-chat-config.mjs";
import { buildWorkbenchSummary } from "./workbench-summary.mjs";
import { workbenchPageHtml } from "./workbench-page.mjs";
import { handlePhoneNotificationRawSignal, handleWhereaboutsSignal } from "./user-signal-router.mjs";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function jsonResponse(res, statusCode, payload, headers = {}) {
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function unauthorized(res) {
  jsonResponse(res, 401, { ok: false, error: "unauthorized" });
}

function textResponse(res, statusCode, text, contentType = "text/plain; charset=utf-8") {
  const body = String(text || "");
  res.writeHead(statusCode, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function tokenFromRequest(req) {
  const auth = String(req.headers.authorization || "");
  const bearer = auth.match(/^Bearer\s+(.+)$/i);
  if (bearer?.[1]) return bearer[1];
  if (req.headers["x-agentyou-token"]) return String(req.headers["x-agentyou-token"] || "");
  const cookie = String(req.headers.cookie || "");
  const match = cookie.match(/(?:^|;\s*)agentyou_token=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}

function authorizeRequired(req, token) {
  return Boolean(token) && tokenFromRequest(req) === token;
}

function requestAuditMeta(req, url) {
  return {
    path: url?.pathname || req.url || "",
    method: req.method || "",
    remoteAddress: req.socket?.remoteAddress || "",
    forwardedFor: String(req.headers["x-forwarded-for"] || ""),
    cfConnectingIp: String(req.headers["cf-connecting-ip"] || ""),
    cfRay: String(req.headers["cf-ray"] || ""),
    userAgent: String(req.headers["user-agent"] || ""),
    contentLength: String(req.headers["content-length"] || ""),
    hasAuthorization: Boolean(req.headers.authorization),
    hasXAgentYouToken: Boolean(req.headers["x-agentyou-token"]),
    hasCookie: Boolean(req.headers.cookie),
  };
}

async function readRawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error("request body too large");
      error.statusCode = 413;
      error.code = "request_body_too_large";
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function parseJsonBodyText(text) {
  return text ? JSON.parse(text) : {};
}

async function readJsonBody(req) {
  return parseJsonBodyText(await readRawBody(req));
}

export async function startAgentYouLocalApiServer({
  config,
  logger = null,
  onActiveChatConfigUpdate = null,
  readiness = null,
  passiveTurnHandlers = null,
  outboundReceiptHandlers = null,
} = {}) {
  const options = config?.server || {};
  if (options.enabled === false) {
    return { started: false, close: async () => {} };
  }
  const host = options.host || "127.0.0.1";
  const port = Number(options.port || 17941);
  const token = String(options.token || "");
  const workbenchToken = String(config?.workbench?.token || token || "");
  const turnHandlers = passiveTurnHandlers || {
    prepare: (payload) => preparePassiveTurn(payload, config),
    commit: commitPassiveTurn,
    cancel: cancelPreparedPassiveTurn,
  };
  const receiptHandlers = outboundReceiptHandlers || {
    commit: (receiptId, payload) => commitOutboundReceipt({ receiptId, ...payload }),
    fail: (receiptId, payload) => failOutboundReceipt({ receiptId, ...payload }),
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || `${host}:${port}`}`);
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/workbench")) {
        textResponse(res, 200, workbenchPageHtml({ tokenConfigured: Boolean(workbenchToken) }), "text/html; charset=utf-8");
        return;
      }
      if (req.method === "POST" && url.pathname === "/workbench/login") {
        if (!workbenchToken) {
          jsonResponse(res, 503, { ok: false, error: "token is not configured" });
          return;
        }
        const payload = await readJsonBody(req);
        if (String(payload.token || "") !== workbenchToken) {
          unauthorized(res);
          return;
        }
        jsonResponse(res, 200, { ok: true }, {
          "set-cookie": `agentyou_token=${encodeURIComponent(workbenchToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/workbench/summary") {
        if (!workbenchToken) {
          jsonResponse(res, 503, { ok: false, error: "token is not configured" });
          return;
        }
        if (!authorizeRequired(req, workbenchToken)) {
          unauthorized(res);
          return;
        }
        jsonResponse(res, 200, await buildWorkbenchSummary({ config }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/workbench/active-chat") {
        if (!workbenchToken) {
          jsonResponse(res, 503, { ok: false, error: "token is not configured" });
          return;
        }
        if (!authorizeRequired(req, workbenchToken)) {
          unauthorized(res);
          return;
        }
        const payload = await readJsonBody(req);
        const patch = await writeActiveChatConfigPatch(payload);
        config.activeChat = {
          ...(config.activeChat || {}),
          ...patch,
        };
        await onActiveChatConfigUpdate?.(config.activeChat);
        await logger?.event?.("workbench_active_chat_config_updated", { patch });
        jsonResponse(res, 200, { ok: true, activeChat: config.activeChat });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/workbench/provider-selection") {
        if (!workbenchToken) {
          jsonResponse(res, 503, { ok: false, error: "token is not configured" });
          return;
        }
        if (!authorizeRequired(req, workbenchToken)) {
          unauthorized(res);
          return;
        }
        const payload = await readJsonBody(req);
        const state = await writeProviderSelection({
          scope: payload.scope,
          provider: payload.provider,
          model: payload.model,
        });
        const main = { provider: state.provider, model: state.model };
        const chat = state.chat || main;
        await logger?.event?.("workbench_provider_selection_updated", {
          scope: payload.scope,
          main,
          chat,
        });
        jsonResponse(res, 200, {
          ok: true,
          provider: {
            main: { ...main, displayName: providerSelectionDisplayName(main) },
            chat: { ...chat, displayName: providerSelectionDisplayName(chat) },
          },
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/workbench/promise-due-at") {
        if (!workbenchToken) {
          jsonResponse(res, 503, { ok: false, error: "token is not configured" });
          return;
        }
        if (!authorizeRequired(req, workbenchToken)) {
          unauthorized(res);
          return;
        }
        const payload = await readJsonBody(req);
        const promise = await updateChatPromiseDueAt({
          id: payload.id,
          dueAt: payload.dueAt,
          sessionId: config.activeChat.sessionId,
          channel: config.activeChat.channel,
        });
        await logger?.event?.("workbench_promise_due_at_updated", {
          id: promise.id,
          dueAt: promise.dueAt,
        });
        jsonResponse(res, 200, { ok: true, promise });
        return;
      }
      if (req.method === "GET" && url.pathname === "/health") {
        jsonResponse(res, 200, { ok: true, service: "agentyou", mode: "daemon", host, port });
        return;
      }
      if (req.method === "GET" && url.pathname === "/ready") {
        if (!token) {
          jsonResponse(res, 503, { ok: false, error: "token is not configured" });
          return;
        }
        if (!authorizeRequired(req, token)) {
          unauthorized(res);
          return;
        }
        const status = typeof readiness === "function" ? await readiness() : { ok: true };
        jsonResponse(res, status?.ok === false ? 503 : 200, { service: "agentyou", ...status });
        return;
      }
      if (url.pathname === "/api/whereabouts/current") {
        const whereaboutsToken = String(config?.whereabouts?.token || token || "");
        if (!whereaboutsToken) {
          jsonResponse(res, 503, { ok: false, error: "token is not configured" });
          return;
        }
        if (!authorizeRequired(req, whereaboutsToken)) {
          unauthorized(res);
          return;
        }
        const state = await readWhereaboutsState({ statePath: config?.whereabouts?.statePath });
        jsonResponse(res, 200, { ok: true, snapshot: state.snapshot || null, lastUpdatedAt: state.lastUpdatedAt || null });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/whereabouts/ingest") {
        const requestMeta = requestAuditMeta(req, url);
        await appendRunLog("whereabouts_ingest_request_seen", requestMeta);
        if (config?.whereabouts?.enabled === false) {
          await appendRunLog("whereabouts_ingest_rejected", {
            ...requestMeta,
            status: 403,
            reason: "disabled",
          });
          jsonResponse(res, 403, { ok: false, error: "whereabouts is disabled" });
          return;
        }
        const whereaboutsToken = String(config?.whereabouts?.token || token || "");
        if (!whereaboutsToken) {
          jsonResponse(res, 503, { ok: false, error: "token is not configured" });
          return;
        }
        if (!authorizeRequired(req, whereaboutsToken)) {
          await appendRunLog("whereabouts_ingest_rejected", {
            ...requestMeta,
            status: 401,
            reason: "unauthorized",
            tokenConfigured: true,
          });
          unauthorized(res);
          return;
        }
        let payload;
        try {
          payload = await readJsonBody(req);
        } catch (error) {
          await appendRunLog("whereabouts_ingest_failed", {
            ...requestMeta,
            stage: "read_json_body",
            error: String(error?.message || error),
          });
          throw error;
        }
        const result = await handleWhereaboutsSignal({ payload, config, logger });
        jsonResponse(res, 200, result);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/phone-events/notification") {
        if (config?.phoneEvents?.enabled === false) {
          jsonResponse(res, 403, { ok: false, error: "phone events are disabled" });
          return;
        }
        const phoneEventsToken = String(config?.phoneEvents?.token || token || "");
        if (!phoneEventsToken) {
          jsonResponse(res, 503, { ok: false, error: "token is not configured" });
          return;
        }
        if (!authorizeRequired(req, phoneEventsToken)) {
          unauthorized(res);
          return;
        }
        const rawBody = await readRawBody(req);
        const handled = await handlePhoneNotificationRawSignal({ rawBody, config, logger });
        jsonResponse(res, handled.statusCode, handled.result);
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/passive-turns") {
        if (!token) {
          jsonResponse(res, 503, { ok: false, error: "token is not configured" });
          return;
        }
        if (!authorizeRequired(req, token)) {
          unauthorized(res);
          return;
        }
        const payload = await readJsonBody(req);
        const result = await turnHandlers.prepare(payload);
        jsonResponse(res, 200, { ok: true, result });
        return;
      }
      const passiveTurnAction = url.pathname.match(/^\/v1\/passive-turns\/([^/]+)\/(commit|cancel)$/);
      if (req.method === "POST" && passiveTurnAction) {
        if (!token) {
          jsonResponse(res, 503, { ok: false, error: "token is not configured" });
          return;
        }
        if (!authorizeRequired(req, token)) {
          unauthorized(res);
          return;
        }
        const turnId = decodeURIComponent(passiveTurnAction[1]);
        const payload = await readJsonBody(req);
        const result = passiveTurnAction[2] === "commit"
          ? await turnHandlers.commit(turnId, payload)
          : await turnHandlers.cancel(turnId, payload);
        jsonResponse(res, 200, { ok: true, result });
        return;
      }
      const outboundReceiptAction = url.pathname.match(/^\/v1\/outbound-receipts\/([^/]+)\/(commit|fail)$/);
      if (req.method === "POST" && outboundReceiptAction) {
        if (!token) {
          jsonResponse(res, 503, { ok: false, error: "token is not configured" });
          return;
        }
        if (!authorizeRequired(req, token)) {
          unauthorized(res);
          return;
        }
        const receiptId = decodeURIComponent(outboundReceiptAction[1]);
        const payload = await readJsonBody(req);
        const result = outboundReceiptAction[2] === "commit"
          ? await receiptHandlers.commit(receiptId, payload)
          : await receiptHandlers.fail(receiptId, payload);
        jsonResponse(res, 200, { ok: true, result });
        return;
      }
      jsonResponse(res, 404, { ok: false, error: "not found" });
    } catch (error) {
      await appendRunLog("local_api_request_failed", {
        path: req.url || "",
        method: req.method || "",
        error: String(error?.message || error),
      });
      const statusCode = Number(error?.statusCode) || (error instanceof SyntaxError ? 400 : 500);
      jsonResponse(res, statusCode, {
        ok: false,
        error: String(error?.message || error),
        code: error?.code || (error instanceof SyntaxError ? "invalid_json" : "internal_error"),
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  await logger?.event?.("local_api_started", { host, port });

  return {
    started: true,
    host,
    port,
    close: ({ forceAfterMs = 10_000 } = {}) => new Promise((resolve, reject) => {
      const timeoutMs = Number(forceAfterMs);
      const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => server.closeAllConnections?.(), timeoutMs)
        : null;
      timer?.unref?.();
      server.close((error) => {
        if (timer) clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      });
    }),
  };
}
