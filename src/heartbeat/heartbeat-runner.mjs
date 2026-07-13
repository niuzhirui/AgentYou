import { paths } from "../core/config/project-paths.mjs";
import { beijingDateParts, beijingIsoLike } from "../core/time/beijing-time.mjs";
import { readHeartbeatFacts } from "./heartbeat-facts.mjs";
import { mergeConsumedLocationEventIds, updateHeartbeatState } from "./heartbeat-state.mjs";
import { runLocationStep } from "./steps/location.mjs";
import { runIdleChatStep } from "./steps/idle-chat.mjs";
import { evaluatePlanThings, runDailyThingStep } from "./steps/plan-things.mjs";
import { runPromiseStep } from "./steps/promises.mjs";

const HEARTBEAT_SLEEP_START_MINUTE = 1 * 60 + 30;
const HEARTBEAT_SLEEP_END_MINUTE = 8 * 60;

export class HeartbeatRunner {
  constructor({
    config,
    activeChatRunner,
    random = Math.random,
    readFacts = readHeartbeatFacts,
    statePath = paths.heartbeatState,
    locationEventsPath = paths.heartbeatLocationEvents,
    promisePath = paths.chatPromises,
    toolTaskPath = paths.toolTasks,
    planActivityWriter = undefined,
  } = {}) {
    this.config = config || {};
    this.activeChatRunner = activeChatRunner;
    this.random = random;
    this.readFacts = readFacts;
    this.statePath = statePath;
    this.locationEventsPath = locationEventsPath;
    this.promisePath = promisePath;
    this.toolTaskPath = toolTaskPath;
    this.planActivityWriter = planActivityWriter;
  }

  async loadFacts(scheduledAt) {
    if (!this.activeChatRunner) throw new Error("heartbeat requires activeChatRunner.");
    const facts = await this.readFacts({
      config: this.config,
      now: scheduledAt,
      statePath: this.statePath,
      locationEventsPath: this.locationEventsPath,
      promisePath: this.promisePath,
      toolTaskPath: this.toolTaskPath,
    });
    facts.config = this.config;
    return facts;
  }

  async run({ scheduledAt = new Date(), jobId = "heartbeat.tick" } = {}) {
    const facts = await this.loadFacts(scheduledAt);
    const sleeping = isHeartbeatSleepWindow(scheduledAt);

    const promise = await runPromiseStep({
      facts,
      activeChatRunner: this.activeChatRunner,
      now: scheduledAt,
      jobId,
      promisePath: this.promisePath,
    });
    const location = await runLocationStep({
      facts,
      activeChatRunner: this.activeChatRunner,
      now: scheduledAt,
      random: this.random,
      jobId,
      promisePath: this.promisePath,
      allowActiveChat: !sleeping && this.config?.activeChat?.enabled !== false,
    });
    const planThings = evaluatePlanThings({ facts });
    const dailyThing = sleeping
      ? skipDailyThing("sleep-window", { heartbeatDailyThingBusyCount: 0 })
      : await runDailyThingStep({
        facts,
        planThings,
        now: scheduledAt,
        random: this.random,
        toolTaskPath: this.toolTaskPath,
        planActivityWriter: this.planActivityWriter,
      });
    const activeBeforeIdle = promise.activeSentCount
      + promise.activePendingCount
      + location.activeSentCount
      + location.activePendingCount > 0;
    const currentActivity = sleeping
      ? {
        status: "sleeping",
        reason: "heartbeat-sleep-window",
        planItem: null,
      }
      : currentActivityForHeartbeat({ planThings, dailyThing });
    const idleFacts = factsForIdleChat({ facts, dailyThing });
    const idleChat = sleeping
      ? { sent: false, reason: "sleep-window" }
      : await runIdleChatStep({
        facts: idleFacts,
        planThings: {
          ...planThings,
          currentActivity,
          thing: dailyThing.selectedThing || planThings.thing || null,
        },
        activeChatRunner: this.activeChatRunner,
        now: scheduledAt,
        random: this.random,
        alreadySentActive: activeBeforeIdle,
        jobId,
      });

    const activeSentCount = promise.activeSentCount
      + location.activeSentCount
      + (idleChat.sent ? 1 : 0);
    const activePendingCount = promise.activePendingCount
      + location.activePendingCount
      + (idleChat.pendingDelivery ? 1 : 0);
    const activeHandledCount = activeSentCount + activePendingCount;
    await updateHeartbeatState((state) => ({
      ...state,
      lastTickAt: beijingIsoLike(scheduledAt),
      lastActiveChatAt: activeHandledCount > 0 ? beijingIsoLike(scheduledAt) : state.lastActiveChatAt || null,
      lastIdleChatAt: idleChat.sent || idleChat.pendingDelivery
        ? beijingIsoLike(scheduledAt)
        : state.lastIdleChatAt || null,
      lastIdleChatCheckAt: idleChat.checked ? beijingIsoLike(scheduledAt) : state.lastIdleChatCheckAt || null,
      consumedLocationEventIds: mergeConsumedLocationEventIds(
        state.consumedLocationEventIds || [],
        location.consumedIds || [],
      ),
      currentActivity,
      lastThing: dailyThing.selectedThing || planThings.thing || null,
      nextDailyThingDecisionAt: dailyThing.nextDecisionAt || state.nextDailyThingDecisionAt || null,
    }), this.statePath);

    return {
      ok: true,
      reason: activeSentCount > 0
        ? "active-sent"
        : (activePendingCount > 0 ? "active-pending-delivery" : "no-active-sent"),
      activeSentCount,
      activePendingCount,
      promise,
      location,
      planThings,
      dailyThing,
      idleChat,
      sleeping,
    };
  }
}

function currentActivityForHeartbeat({ planThings, dailyThing } = {}) {
  if (dailyThing?.selectedThing) {
    return {
      status: "busy",
      reason: dailyThing.reason === "busy-daily-thing" ? "daily-thing-running" : "daily-thing-started",
      planItem: null,
      thing: dailyThing.selectedThing,
      task: dailyThing.task || dailyThing.busy?.task || null,
    };
  }
  return planThings?.currentActivity || null;
}

function factsForIdleChat({ facts, dailyThing } = {}) {
  const toolTasks = facts?.toolTasks || {};
  const heartbeatBusy = Math.max(0, Number(dailyThing?.heartbeatDailyThingBusyCount) || 0);
  const busyCount = Math.max(0, (Number(toolTasks.busyCount) || 0) - heartbeatBusy);
  return {
    ...facts,
    toolTasks: {
      ...toolTasks,
      busyCount,
    },
  };
}

function skipDailyThing(reason, extra = {}) {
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
    ...extra,
  };
}

function isHeartbeatSleepWindow(date) {
  const minute = minuteOfDayInBeijing(date);
  return minute >= HEARTBEAT_SLEEP_START_MINUTE && minute < HEARTBEAT_SLEEP_END_MINUTE;
}

function minuteOfDayInBeijing(date) {
  const parts = beijingDateParts(date);
  const hour = parts.hour === "24" ? 0 : Number.parseInt(parts.hour, 10);
  return hour * 60 + Number.parseInt(parts.minute, 10);
}
