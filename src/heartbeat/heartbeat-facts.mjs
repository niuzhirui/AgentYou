import { paths } from "../core/config/project-paths.mjs";
import { REAL_WEIXIN_SESSION_ID, resolveSessionId } from "../core/config/real-session.mjs";
import { readPromiseStore } from "../persona/memory/short/promise-store.mjs";
import { readCurrentPlanFact, readRecentChatFact } from "../persona/context/current-facts.mjs";
import { readToolTaskStore } from "../tools/tool-tasks.mjs";
import { readHeartbeatState } from "./heartbeat-state.mjs";
import { readHeartbeatLocationEvents } from "./location-events.mjs";

export async function readHeartbeatFacts({
  config = {},
  now = new Date(),
  statePath = paths.heartbeatState,
  locationEventsPath = paths.heartbeatLocationEvents,
  promisePath = paths.chatPromises,
  toolTaskPath = paths.toolTasks,
} = {}) {
  const sessionId = resolveSessionId(config.activeChat?.sessionId || REAL_WEIXIN_SESSION_ID);
  const channel = config.activeChat?.channel || "weixin";
  const [state, promiseStore, toolTaskStore, recentChatFact, planFact, locationEvents] = await Promise.all([
    readHeartbeatState(statePath),
    readPromiseStore(promisePath),
    readToolTaskStore(toolTaskPath),
    readRecentChatFact({ sessionId, limit: 12 }),
    readCurrentPlanFact({ now }),
    readHeartbeatLocationEvents({ filePath: locationEventsPath }),
  ]);
  const toolTasks = summarizeToolTasks(toolTaskStore, { sessionId, channel });
  return {
    now,
    sessionId,
    channel,
    state,
    openPromises: (promiseStore.promises || []).filter((item) => (
      item.status === "open"
      && item.sessionId === sessionId
      && item.channel === channel
    )),
    toolTasks,
    recentEvents: recentChatFact.recentEvents,
    planWindow: planFact.planWindow,
    locationEvents,
  };
}

function summarizeToolTasks(store, { sessionId, channel }) {
  const tasks = (store.tasks || []).filter((task) => (
    task.sessionId === sessionId
    && task.channel === channel
    && ["pending", "running"].includes(String(task.status || ""))
  ));
  return {
    pendingCount: tasks.filter((task) => task.status === "pending").length,
    runningCount: tasks.filter((task) => task.status === "running").length,
    busyCount: tasks.length,
  };
}
