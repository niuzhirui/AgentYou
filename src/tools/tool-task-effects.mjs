import { finishLifePlanTimelineActivity } from "../persona/memory/daily/daily-plan-timeline.mjs";

export async function runToolTaskPostEffects(results, {
  logger = null,
  planActivityFinisher = finishLifePlanTimelineActivity,
} = {}) {
  await finishHeartbeatMcpPlanActivities(results, { finisher: planActivityFinisher, logger });
}

async function finishHeartbeatMcpPlanActivities(results, { finisher, logger = null } = {}) {
  if (!finisher) return;
  for (const result of Array.isArray(results) ? results : []) {
    const task = result?.task;
    if (task?.capabilityId !== "mcp_activity" || task?.source !== "heartbeat") continue;
    try {
      await finisher({
        task,
        ok: Boolean(result.ok),
        result: result.result,
        error: result.error || "",
      });
    } catch (error) {
      await logger?.event?.("daily_plan_activity_finish_failed", {
        toolTaskId: task.id,
        thingId: task.input?.thingId || "",
        error: String(error?.message || error),
      });
    }
  }
}
