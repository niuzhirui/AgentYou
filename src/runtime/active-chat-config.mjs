import { paths } from "../core/config/project-paths.mjs";
import { readJsonIfExists, writeJsonFile } from "../core/storage/text-file.mjs";

function boolValue(value) {
  if (typeof value === "boolean") return value;
  return ["1", "true", "yes", "on"].includes(String(value || "").toLowerCase());
}

function numberInRange(value, { min, max, fallback }) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function sanitizeActiveChatPatch(payload = {}) {
  const patch = {};
  if (Object.prototype.hasOwnProperty.call(payload, "enabled")) patch.enabled = boolValue(payload.enabled);
  if (Object.prototype.hasOwnProperty.call(payload, "intervalMs")) {
    patch.intervalMs = Math.round(numberInRange(payload.intervalMs, {
      min: 60_000,
      max: 60 * 60_000,
      fallback: 5 * 60_000,
    }));
  }
  if (Object.prototype.hasOwnProperty.call(payload, "sendProbability")) {
    patch.sendProbability = numberInRange(payload.sendProbability, { min: 0, max: 1, fallback: 0.2 });
  }
  if (Object.prototype.hasOwnProperty.call(payload, "recentChatQuietMs")) {
    patch.recentChatQuietMs = Math.round(numberInRange(payload.recentChatQuietMs, {
      min: 0,
      max: 24 * 60 * 60_000,
      fallback: 2 * 60_000,
    }));
  }
  return patch;
}

export async function writeActiveChatConfigPatch(payload = {}) {
  const patch = sanitizeActiveChatPatch(payload);
  const runtimeConfig = await readJsonIfExists(paths.activeChatRuntimeConfig, {});
  await writeJsonFile(paths.activeChatRuntimeConfig, {
    ...runtimeConfig,
    ...patch,
  });
  return patch;
}
