import { claimChatPromiseById } from "../../persona/memory/short/promise-store.mjs";

const LOCATION_ACTIVE_CHAT_PROBABILITY = 0.75;

export function locationForcePrompt(locationEvent) {
  const fallbackText = {
    "enter:home": "刚到家",
    "leave:home": "刚离开家",
    "enter:work": "刚到公司",
    "leave:work": "刚离开公司",
  }[String(locationEvent?.trigger || "").trim()] || "";
  const text = String(locationEvent?.placeChange?.text || fallbackText).trim();
  if (!text) return "";
  return `用户当前${text}，本次主动聊天话题以这件事为主。`;
}

export async function runLocationStep({
  facts,
  activeChatRunner,
  now = new Date(),
  random = Math.random,
  jobId = "heartbeat.tick",
  promisePath,
  allowActiveChat = true,
} = {}) {
  const consumed = new Set(facts.state?.consumedLocationEventIds || []);
  const events = (facts.locationEvents || []).filter((event) => !consumed.has(String(event.id || "")));
  const results = [];
  const consumedIds = [];
  for (const event of events) {
    const promiseResults = [];
    const matchingPromises = (facts.openPromises || []).filter((promise) => (
      promise.triggerType === "location"
      && promise.locationTrigger === event.trigger
    ));
    for (const promise of matchingPromises) {
      const claimed = await claimChatPromiseById({
        id: promise.id,
        sessionId: facts.sessionId,
        channel: facts.channel,
        now,
      }, promisePath);
      if (!claimed) {
        promiseResults.push({ promiseId: promise.id, claimed: false, sent: false, reason: "claim-missed" });
        continue;
      }
      try {
        const fulfilled = await activeChatRunner.fulfillPromise({
          promise: claimed,
          scheduledAt: now,
          jobId: `${jobId}.location_promise`,
          meta: {
            trigger: "heartbeat-location-promise",
            mandatory: true,
            promiseId: claimed.id,
            locationTrigger: event.trigger,
            locationEventId: event.id,
          },
          successReason: "promise-location",
        });
        promiseResults.push({ ...fulfilled, claimed: true });
      } catch (error) {
        promiseResults.push({
          promiseId: claimed.id,
          claimed: true,
          sent: false,
          reason: "failed",
          error: String(error?.message || error),
        });
      }
    }

    const forcePrompt = locationForcePrompt(event);
    const roll = random();
    let activeResult = null;
    if (!allowActiveChat) {
      activeResult = {
        sent: false,
        reason: "sleep-window",
        probability: LOCATION_ACTIVE_CHAT_PROBABILITY,
        roll,
      };
    } else if (forcePrompt && roll < LOCATION_ACTIVE_CHAT_PROBABILITY) {
      try {
        activeResult = await activeChatRunner.sendActiveChat({
          scheduledAt: now,
          jobId: `${jobId}.location_active`,
          force: true,
          forcePrompt,
          sessionId: facts.sessionId,
          channel: facts.channel,
          meta: {
            trigger: "heartbeat-location",
            locationTrigger: event.trigger,
            locationEventId: event.id,
            probability: LOCATION_ACTIVE_CHAT_PROBABILITY,
            roll,
          },
          successReason: "location-forced-sent",
          withImage: true,
        });
      } catch (error) {
        activeResult = {
          sent: false,
          reason: "failed",
          error: String(error?.message || error),
          probability: LOCATION_ACTIVE_CHAT_PROBABILITY,
          roll,
        };
      }
    }
    consumedIds.push(event.id);
    results.push({
      eventId: event.id,
      trigger: event.trigger,
      promiseResults,
      activeChat: activeResult || {
        sent: false,
        reason: forcePrompt ? "probability-skip" : "missing-force-prompt",
        probability: LOCATION_ACTIVE_CHAT_PROBABILITY,
        roll,
      },
    });
  }
  return {
    checkedCount: facts.locationEvents?.length || 0,
    processedCount: events.length,
    consumedIds,
    results,
    activeSentCount: results.filter((item) => item.activeChat?.sent === true).length
      + results.reduce((sum, item) => sum + item.promiseResults.filter((promise) => promise.sent === true).length, 0),
    activePendingCount: results.filter((item) => item.activeChat?.pendingDelivery === true).length
      + results.reduce(
        (sum, item) => sum + item.promiseResults.filter((promise) => promise.pendingDelivery === true).length,
        0,
      ),
  };
}
