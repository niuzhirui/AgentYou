const DEFAULT_ACTIVE_CHAT = {
  enabled: true,
  intervalMs: 5 * 60 * 1000,
  sendProbability: 0.2,
  recentChatQuietMs: 2 * 60 * 1000,
};

const FREE_IDLE_CHAT_PROBABILITY_MULTIPLIER = 1.5;

export async function runIdleChatStep({
  facts,
  planThings,
  activeChatRunner,
  now = new Date(),
  random = Math.random,
  alreadySentActive = false,
  jobId = "heartbeat.tick",
} = {}) {
  const options = { ...DEFAULT_ACTIVE_CHAT, ...(facts.config?.activeChat || {}) };
  if (options.enabled === false) return skip("disabled");
  if (alreadySentActive) return skip("active-already-sent-this-tick");
  if ((facts.toolTasks?.busyCount || 0) > 0) return skip("tool-task-busy", { toolTasks: facts.toolTasks });
  if (hasRecentUserChat(facts.recentEvents, { now, quietMs: options.recentChatQuietMs })) {
    return skip("recent-chat", { quietMs: options.recentChatQuietMs });
  }
  const checkCooldownMs = Math.max(0, Number(options.intervalMs) || DEFAULT_ACTIVE_CHAT.intervalMs);
  const lastCheckAt = facts.state?.lastIdleChatCheckAt || null;
  const checkCooldownLeftMs = cooldownRemainingMs(lastCheckAt, { now, cooldownMs: checkCooldownMs });
  if (checkCooldownLeftMs > 0) {
    return skip("check-cooldown", { checkCooldownMs, checkCooldownLeftMs });
  }

  const multiplier = planThings?.currentActivity?.status === "free" ? FREE_IDLE_CHAT_PROBABILITY_MULTIPLIER : 1;
  const sendProbability = Math.max(0, Math.min(1, Number(options.sendProbability || 0) * multiplier));
  const sendRoll = random();
  if (sendRoll >= sendProbability) {
    return skip("probability-skip", { checked: true, sendProbability, sendRoll, multiplier });
  }
  const result = await activeChatRunner.sendActiveChat({
    scheduledAt: now,
    jobId: `${jobId}.idle_chat`,
    force: false,
    sessionId: facts.sessionId,
    channel: facts.channel,
    meta: {
      trigger: "heartbeat-idle",
      currentActivity: planThings?.currentActivity || null,
      thing: planThings?.thing || null,
      sendProbability,
      sendRoll,
      multiplier,
    },
    successReason: "sent",
    withImage: true,
  });
  return {
    ...result,
    reason: result.sent ? result.reason : (result.reason || "empty-output"),
    checked: true,
    sendProbability,
    sendRoll,
    multiplier,
  };
}

function skip(reason, extra = {}) {
  return {
    sent: false,
    reason,
    ...extra,
  };
}

function hasRecentUserChat(events = [], { now = new Date(), quietMs = 0 } = {}) {
  const threshold = now.getTime() - Math.max(0, Number(quietMs) || 0);
  return (Array.isArray(events) ? events : []).some((event) => {
    if (event.role !== "user") return false;
    const atMs = Date.parse(String(event.at || ""));
    return Number.isFinite(atMs) && atMs >= threshold;
  });
}

function cooldownRemainingMs(lastAt, { now = new Date(), cooldownMs = 0 } = {}) {
  const lastMs = Date.parse(String(lastAt || ""));
  if (!Number.isFinite(lastMs)) return 0;
  return Math.max(0, lastMs + Math.max(0, Number(cooldownMs) || 0) - now.getTime());
}
