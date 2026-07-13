import { randomUUID } from "node:crypto";

import { paths } from "../core/config/project-paths.mjs";
import { appendTextFile, readTextIfExists } from "../core/storage/text-file.mjs";
import { beijingIsoLike } from "../core/time/beijing-time.mjs";

export async function appendHeartbeatLocationEvent({
  locationEvent,
  snapshot = null,
  now = new Date(),
  filePath = paths.heartbeatLocationEvents,
} = {}) {
  const trigger = String(locationEvent?.trigger || "").trim();
  if (!trigger) return null;
  const entry = {
    id: randomUUID(),
    at: beijingIsoLike(now),
    trigger,
    placeChange: locationEvent.placeChange || null,
    snapshot: snapshot ? {
      lastSeenAt: snapshot.lastSeenAt || "",
      placeTag: snapshot.placeTag || "",
      placeText: snapshot.placeText || "",
      city: snapshot.city || "",
      isInBeijing: snapshot.isInBeijing === true,
    } : null,
  };
  await appendTextFile(filePath, `${JSON.stringify(entry)}\n`);
  return entry;
}

export async function readHeartbeatLocationEvents({
  filePath = paths.heartbeatLocationEvents,
  limit = 100,
} = {}) {
  const raw = await readTextIfExists(filePath, "");
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.id && parsed?.trigger) events.push(parsed);
    } catch {}
  }
  return events.slice(-Math.max(1, Number(limit) || 100));
}
