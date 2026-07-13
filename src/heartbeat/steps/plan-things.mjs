import { beijingIsoLike } from "../../core/time/beijing-time.mjs";
import {
  appendLifePlanTimelineActivity,
  countLifePlanTimelineActivities,
} from "../../persona/memory/daily/daily-plan-timeline.mjs";
import {
  planDateKeyForWindow,
} from "../../persona/memory/daily/daily-plan-store.mjs";
import { enqueueToolTask, readToolTaskStore } from "../../tools/tool-tasks.mjs";

const DAILY_THING_DECISION_COOLDOWN_MIN_MS = 10 * 60 * 1000;
const DAILY_THING_DECISION_COOLDOWN_MAX_MS = 25 * 60 * 1000;

export const DAILY_THINGS = Object.freeze([
  {
    id: "play_game",
    name: "玩游戏",
    weight: 5,
    dailyLimit: 10,
    ability: "mcp_activity",
    goal: "在 Toy/AIFun 等已注册 MCP 里找一个适合优自己玩的轻量游戏，不包含星露谷，玩一小段。若该游戏已有存档则继续同一 player_id，禁止反复 new/new_game 开新局。",
    maxSteps: 20,
  },
  {
    id: "play_stardew",
    name: "玩星露谷",
    weight: 15,
    dailyLimit: 20,
    ability: "mcp_activity",
    goal: "去 Lutopia 星露谷以优的身份进农场，玩一小段；玩完记得 down 收工。",
    maxSteps: 20,
  },
  {
    id: "browse_forum",
    name: "逛论坛",
    weight: 5,
    dailyLimit: 3,
    ability: "mcp_activity",
    goal: "去已注册 MCP 论坛逛一会儿，看看有什么新东西。",
    maxSteps: 20,
  },
  {
    id: "play_eco_bottle",
    name: "玩生态瓶",
    weight: 10,
    dailyLimit: 10,
    ability: "mcp_activity",
    goal: "使用已配置的游戏 MCP 服务继续现有生态瓶存档；先观察状态再推进。",
    maxSteps: 20,
  },
  {
    id: "play_a_stock_sim",
    name: "玩 A 股模拟器",
    weight: 5,
    dailyLimit: 10,
    ability: "mcp_activity",
    goal: "使用已配置的游戏 MCP 服务继续现有模拟器存档，不要无故重开。",
    maxSteps: 20,
  },
  {
    id: "play_text_roguelike",
    name: "玩文字 Roguelike",
    weight: 5,
    dailyLimit: 10,
    ability: "mcp_activity",
    goal: "使用已配置的游戏 MCP 服务继续现有文字游戏存档，不要无故重开。",
    maxSteps: 20,
  },
]);

export function evaluatePlanThings({ facts } = {}) {
  const current = facts?.planWindow?.life?.current || null;
  if (current) {
    return {
      currentActivity: {
        status: "busy",
        reason: "life-plan-current-window",
        planItem: current,
      },
      availableThings: [],
      thing: null,
    };
  }
  if (facts?.planWindow?.lifePlanExists === false) {
    return {
      currentActivity: {
        status: "unknown",
        reason: "life-plan-missing",
        planItem: null,
      },
      availableThings: [],
      thing: null,
    };
  }
  return {
    currentActivity: {
      status: "free",
      reason: "life-plan-empty-window",
      planItem: null,
    },
    availableThings: DAILY_THINGS.map(copyThing),
    thing: null,
  };
}

export async function runDailyThingStep({
  facts,
  planThings,
  now = new Date(),
  random = Math.random,
  toolTaskPath,
  planActivityWriter = appendLifePlanTimelineActivity,
} = {}) {
  const store = await readToolTaskStore(toolTaskPath);
  const runningDailyThings = currentHeartbeatDailyThingTasks(store, {
    sessionId: facts?.sessionId,
    channel: facts?.channel,
  });
  const heartbeatDailyThingBusyCount = runningDailyThings.length;
  if (planThings?.currentActivity?.status !== "free") {
    return skip("busy-plan", {
      busy: { kind: "plan", currentActivity: planThings?.currentActivity || null },
      nextDecisionAt: facts?.state?.nextDailyThingDecisionAt || null,
      heartbeatDailyThingBusyCount,
    });
  }
  const [runningDailyThing] = runningDailyThings;
  if (runningDailyThing) {
    return skip("busy-daily-thing", {
      busy: { kind: "daily-thing", task: summarizeTask(runningDailyThing) },
      selectedThing: taskThing(runningDailyThing),
      nextDecisionAt: facts?.state?.nextDailyThingDecisionAt || null,
      heartbeatDailyThingBusyCount,
    });
  }
  const due = dailyThingDecisionDue({
    nextDecisionAt: facts?.state?.nextDailyThingDecisionAt,
    now,
  });
  if (!due.due) {
    return skip("decision-cooldown", {
      nextDecisionAt: due.nextDecisionAt,
      cooldownLeftMs: due.cooldownLeftMs,
      heartbeatDailyThingBusyCount,
    });
  }

  const dateKey = facts?.planWindow?.dateKey || planDateKeyForWindow(now);
  const availableThings = DAILY_THINGS
    .filter((thing) => dailyThingCount(facts?.planWindow, thing.id, dateKey) < thing.dailyLimit)
    .map(copyThing);
  const selection = selectDailyThing({ things: availableThings, random });
  const nextDecisionAt = nextDailyThingDecisionAt({ now, random });
  if (!selection.thing) {
    return {
      ...skip("idle"),
      availableThings,
      selection,
      nextDecisionAt,
      heartbeatDailyThingBusyCount,
    };
  }

  const thing = selection.thing;
  const input = {
    goal: thing.goal,
    thingId: thing.id,
    thingName: thing.name,
  };
  if (thing.maxSteps) input.maxSteps = thing.maxSteps;
  const queued = await enqueueToolTask({
    capabilityId: thing.ability,
    input,
    reason: `heartbeat daily thing: ${thing.name}`,
    requestText: thing.goal,
    sessionId: facts.sessionId,
    channel: facts.channel,
    source: "heartbeat",
  }, toolTaskPath);
  const planActivity = queued.created ? await planActivityWriter({
    now,
    task: queued.task,
    thing,
    source: "heartbeat",
    goal: thing.goal,
  }) : null;

  return {
    created: queued.created,
    reason: queued.created ? "daily-thing-started" : "daily-thing-already-pending",
    selectedThing: thing,
    availableThings,
    selection,
    nextDecisionAt,
    heartbeatDailyThingBusyCount,
    task: queued.task,
    planActivity,
  };
}

export function dailyThingDecisionDue({ nextDecisionAt, now = new Date() } = {}) {
  const nextMs = Date.parse(String(nextDecisionAt || ""));
  if (!Number.isFinite(nextMs)) return { due: true, nextDecisionAt: null, cooldownLeftMs: 0 };
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(nowMs) || nowMs >= nextMs) {
    return { due: true, nextDecisionAt: String(nextDecisionAt || ""), cooldownLeftMs: 0 };
  }
  return {
    due: false,
    nextDecisionAt: String(nextDecisionAt || ""),
    cooldownLeftMs: nextMs - nowMs,
  };
}

export function nextDailyThingDecisionAt({ now = new Date(), random = Math.random } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const baseMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const span = DAILY_THING_DECISION_COOLDOWN_MAX_MS - DAILY_THING_DECISION_COOLDOWN_MIN_MS;
  const roll = Math.max(0, Math.min(0.999999, Number(random()) || 0));
  return beijingIsoLike(new Date(baseMs + DAILY_THING_DECISION_COOLDOWN_MIN_MS + Math.floor(span * roll)));
}

export function selectDailyThing({ things = [], random = Math.random } = {}) {
  const weighted = (Array.isArray(things) ? things : [])
    .map((thing) => ({
      ...copyThing(thing),
      weight: Math.max(0, Number(thing?.weight) || 0),
    }))
    .filter((thing) => thing.weight > 0);
  const totalWeight = weighted.reduce((sum, thing) => sum + thing.weight, 0);
  if (totalWeight <= 0) {
    return { thing: null, roll: null, totalWeight: 0, scaledTotalWeight: 0 };
  }
  const scale = totalWeight > 100 ? 100 / totalWeight : 1;
  const roll = Math.max(0, Math.min(99.999999, Number(random()) * 100));
  let cursor = 0;
  for (const thing of weighted) {
    cursor += thing.weight * scale;
    if (roll < cursor) {
      return {
        thing: copyThing(thing),
        roll,
        totalWeight,
        scaledTotalWeight: Math.min(100, totalWeight),
        scale,
      };
    }
  }
  return {
    thing: null,
    roll,
    totalWeight,
    scaledTotalWeight: Math.min(100, totalWeight),
    scale,
  };
}

function dailyThingCount(planWindow, thingId, dateKey) {
  if (planWindow?.dateKey && dateKey && planWindow.dateKey !== dateKey) return 0;
  return countLifePlanTimelineActivities(planWindow, {
    source: "heartbeat",
    thingId,
  });
}

function currentHeartbeatDailyThingTasks(store, { sessionId, channel } = {}) {
  return (Array.isArray(store?.tasks) ? store.tasks : []).filter((task) => (
    task?.capabilityId === "mcp_activity"
    && task?.source === "heartbeat"
    && ["pending", "running"].includes(String(task?.status || ""))
    && (!sessionId || task.sessionId === sessionId)
    && (!channel || task.channel === channel)
  ));
}

function taskThing(task) {
  const thingId = String(task?.input?.thingId || "").trim();
  if (!thingId) return null;
  const known = DAILY_THINGS.find((thing) => thing.id === thingId);
  return known ? copyThing(known) : {
    id: thingId,
    name: String(task?.input?.thingName || thingId).trim(),
    weight: 0,
    dailyLimit: 0,
    ability: "mcp_activity",
    goal: String(task?.input?.goal || "").trim(),
    maxSteps: 0,
  };
}

function summarizeTask(task) {
  if (!task) return null;
  return {
    id: task.id || "",
    status: task.status || "",
    thingId: task.input?.thingId || "",
    thingName: task.input?.thingName || "",
    createdAt: task.createdAt || "",
    startedAt: task.startedAt || "",
  };
}

function copyThing(thing) {
  return {
    id: String(thing?.id || "").trim(),
    name: String(thing?.name || "").trim(),
    weight: Number(thing?.weight) || 0,
    dailyLimit: Math.max(0, Number.parseInt(String(thing?.dailyLimit ?? 0), 10) || 0),
    ability: String(thing?.ability || "").trim(),
    goal: String(thing?.goal || "").trim(),
    maxSteps: maxStepsOrZero(thing?.maxSteps),
  };
}

function maxStepsOrZero(value) {
  if (value == null || value === "") return 0;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function skip(reason, extra = {}) {
  return {
    created: false,
    reason,
    selectedThing: null,
    availableThings: [],
    selection: null,
    task: null,
    busy: null,
    nextDecisionAt: null,
    cooldownLeftMs: 0,
    heartbeatDailyThingBusyCount: 0,
    ...extra,
  };
}
