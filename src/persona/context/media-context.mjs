import fs from "node:fs";

import { mediaRefsFromEvent } from "./semantic-transcript-store.mjs";

const HISTORICAL_REFERENCE_TIME_RE = /之前|刚才|刚刚|刚发/;
const HISTORICAL_REFERENCE_MEDIA_RE = /照片|图/;
const CURRENT_IMAGE_PLACEHOLDER_RE = /\[图片\]/g;

function normalizeMediaInput(raw, fallback = {}) {
  const mediaPath = String(raw?.mediaPath || raw?.mediaUrl || raw?.imagePath || raw?.path || raw?.url || raw || "").trim();
  if (!mediaPath) return null;
  return {
    kind: String(raw?.contentKind || raw?.kind || raw?.mediaKind || fallback.contentKind || fallback.kind || "image").trim() || "image",
    contentKind: String(raw?.contentKind || raw?.kind || raw?.mediaKind || fallback.contentKind || fallback.kind || "image").trim() || "image",
    deliveryKind: String(raw?.deliveryKind || raw?.deliveryMediaKind || fallback.deliveryKind || raw?.kind || "image").trim() || "image",
    source: String(raw?.source || fallback.source || "").trim(),
    mediaPath,
    mediaType: String(raw?.mediaType || fallback.mediaType || "").trim(),
    size: Number.isFinite(Number(raw?.size)) ? Number(raw.size) : undefined,
    role: String(raw?.role || fallback.role || "").trim(),
    at: String(raw?.at || fallback.at || "").trim(),
    eventId: String(raw?.eventId || fallback.eventId || "").trim(),
  };
}

function preferRole(text) {
  const value = String(text || "");
  if (/你(刚|之前|发|给我)|优(刚|之前|发)/.test(value)) return "assistant";
  if (/我(刚|之前|发|传|穿)|用户(刚|之前|发)/.test(value)) return "user";
  return "";
}

function dedupeMedia(mediaInputs) {
  const seen = new Set();
  const result = [];
  for (const media of mediaInputs) {
    const normalized = normalizeMediaInput(media);
    if (!fs.existsSync(normalized?.mediaPath || "")) continue;
    if (!normalized || seen.has(normalized.mediaPath)) continue;
    seen.add(normalized.mediaPath);
    result.push(normalized);
  }
  return result;
}

export function shouldAttachHistoricalMedia(text) {
  const value = String(text || "").replace(CURRENT_IMAGE_PLACEHOLDER_RE, "");
  return HISTORICAL_REFERENCE_TIME_RE.test(value) && HISTORICAL_REFERENCE_MEDIA_RE.test(value);
}

export function historicalMediaInputsForMessage({ text = "", recentEvents = [], limit = 1 } = {}) {
  if (!shouldAttachHistoricalMedia(text)) return [];
  const preferred = preferRole(text);
  const collected = [];
  for (const event of [...(Array.isArray(recentEvents) ? recentEvents : [])].reverse()) {
    for (const media of mediaRefsFromEvent(event)) {
      const normalized = normalizeMediaInput(media, {
        role: event.role,
        at: event.at,
        eventId: event.id,
        contentKind: media?.contentKind,
        deliveryKind: media?.deliveryKind,
      });
      if (normalized?.kind === "image") collected.push(normalized);
    }
  }
  const ordered = preferred
    ? [...collected.filter((item) => item.role === preferred), ...collected.filter((item) => item.role !== preferred)]
    : collected;
  return dedupeMedia(ordered).slice(0, Math.max(0, Number(limit) || 0));
}

export function providerMediaInputsForTurn({ text = "", currentMediaInputs = [], recentEvents = [], limit = 2 } = {}) {
  const current = dedupeMedia((Array.isArray(currentMediaInputs) ? currentMediaInputs : []).map((media) => ({
    ...media,
    source: media?.source || "current",
    role: media?.role || "user",
  })));
  const historical = historicalMediaInputsForMessage({ text, recentEvents, limit: 1 });
  return dedupeMedia([...current, ...historical]).slice(0, Math.max(1, Number(limit) || 1));
}
