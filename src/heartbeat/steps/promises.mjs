import { claimChatPromiseById } from "../../persona/memory/short/promise-store.mjs";

export function timePromiseRedeemable(promise, now = new Date()) {
  if (!promise || promise.triggerType === "location") return false;
  const dueAt = String(promise.dueAt || "").trim();
  if (!dueAt) return false;
  const dueMs = Date.parse(`${dueAt.replace(" ", "T")}:00+08:00`);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  return Number.isFinite(dueMs) && Number.isFinite(nowMs) && dueMs <= nowMs;
}

export async function runPromiseStep({
  facts,
  activeChatRunner,
  now = new Date(),
  jobId = "heartbeat.tick",
  promisePath,
} = {}) {
  const redeemable = (facts.openPromises || []).filter((promise) => timePromiseRedeemable(promise, now));
  const results = [];
  for (const promise of redeemable) {
    const claimed = await claimChatPromiseById({
      id: promise.id,
      sessionId: facts.sessionId,
      channel: facts.channel,
      now,
    }, promisePath);
    if (!claimed) {
      results.push({ promiseId: promise.id, claimed: false, sent: false, reason: "claim-missed" });
      continue;
    }
    try {
      const result = await activeChatRunner.fulfillPromise({
        promise: claimed,
        scheduledAt: now,
        jobId: `${jobId}.promise_due`,
        meta: { trigger: "heartbeat-promise", mandatory: true, promiseId: claimed.id },
        successReason: "promise-due",
      });
      results.push({ ...result, claimed: true });
    } catch (error) {
      results.push({
        promiseId: claimed.id,
        claimed: true,
        sent: false,
        reason: "failed",
        error: String(error?.message || error),
      });
    }
  }
  return {
    checkedCount: facts.openPromises?.length || 0,
    redeemableCount: redeemable.length,
    results,
    activeSentCount: results.filter((item) => item.sent === true).length,
    activePendingCount: results.filter((item) => item.pendingDelivery === true).length,
  };
}
