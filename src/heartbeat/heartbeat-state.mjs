import { paths } from "../core/config/project-paths.mjs";
import { readJsonIfExists, updateJsonFile, writeJsonFile } from "../core/storage/text-file.mjs";

const DEFAULT_STATE = {
  version: 1,
  lastTickAt: null,
  lastActiveChatAt: null,
  lastIdleChatAt: null,
  lastIdleChatCheckAt: null,
  nextDailyThingDecisionAt: null,
  consumedLocationEventIds: [],
  currentActivity: null,
  lastThing: null,
};

export async function readHeartbeatState(filePath = paths.heartbeatState) {
  const value = await readJsonIfExists(filePath, DEFAULT_STATE);
  const state = {
    ...DEFAULT_STATE,
    ...(value && typeof value === "object" ? value : {}),
  };
  delete state.thingDailyCounts;
  return {
    ...state,
    version: DEFAULT_STATE.version,
    consumedLocationEventIds: Array.isArray(value?.consumedLocationEventIds)
      ? value.consumedLocationEventIds.map(String).filter(Boolean).slice(-200)
      : [],
  };
}

export async function writeHeartbeatState(state, filePath = paths.heartbeatState) {
  const nextState = {
    ...DEFAULT_STATE,
    ...(state && typeof state === "object" ? state : {}),
    version: DEFAULT_STATE.version,
    consumedLocationEventIds: Array.isArray(state?.consumedLocationEventIds)
      ? state.consumedLocationEventIds.map(String).filter(Boolean).slice(-200)
      : [],
  };
  delete nextState.thingDailyCounts;
  await writeJsonFile(filePath, nextState);
}

export async function updateHeartbeatState(update, filePath = paths.heartbeatState) {
  if (typeof update !== "function") throw new TypeError("updateHeartbeatState requires an update function");
  return updateJsonFile(filePath, async (current) => {
    const normalized = {
      ...DEFAULT_STATE,
      ...(current && typeof current === "object" ? current : {}),
      version: DEFAULT_STATE.version,
      consumedLocationEventIds: Array.isArray(current?.consumedLocationEventIds)
        ? current.consumedLocationEventIds.map(String).filter(Boolean).slice(-200)
        : [],
    };
    const next = await update(normalized);
    const result = {
      ...normalized,
      ...(next && typeof next === "object" ? next : {}),
      version: DEFAULT_STATE.version,
      consumedLocationEventIds: Array.isArray(next?.consumedLocationEventIds ?? normalized.consumedLocationEventIds)
        ? (next?.consumedLocationEventIds ?? normalized.consumedLocationEventIds).map(String).filter(Boolean).slice(-200)
        : [],
    };
    delete result.thingDailyCounts;
    return result;
  }, DEFAULT_STATE);
}

export function mergeConsumedLocationEventIds(previous = [], next = []) {
  const ids = [...previous, ...next].map(String).filter(Boolean);
  return [...new Set(ids)].slice(-200);
}
