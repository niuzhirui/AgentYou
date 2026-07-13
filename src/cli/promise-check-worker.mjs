import fs from "node:fs/promises";

import { createProvider } from "../providers/provider.mjs";
import { recordPromisesFromReply } from "../persona/memory/short/promise-check.mjs";
import { loadConfig } from "../core/config/load-config.mjs";
import { resolveSessionId } from "../core/config/real-session.mjs";
import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { beijingIsoLike } from "../core/time/beijing-time.mjs";

const taskPath = process.argv[2] || "";

async function main() {
  const raw = await fs.readFile(taskPath, "utf8");
  const task = JSON.parse(raw.replace(/^\uFEFF/, ""));
  const config = loadConfig();
  const provider = await createProvider(config, {
    providerName: task.providerName,
    model: task.model,
  });
  const result = await recordPromisesFromReply({
    provider,
    sessionId: resolveSessionId(task.sessionId),
    channel: task.channel || "local",
    userText: task.userText || "",
    assistantText: task.assistantText || "",
    triggerText: task.triggerText || "",
    sourceEventIds: Array.isArray(task.sourceEventIds) ? task.sourceEventIds : [],
    now: new Date(task.createdAt || Date.now()),
  });
  await fs.writeFile(taskPath, `${JSON.stringify({
    ...task,
    status: "done",
    finishedAt: beijingIsoLike(),
    result: {
      checked: result.checked,
      createdCount: result.created?.length || 0,
      provider: result.provider || "",
      model: result.model || "",
      usage: result.usage || null,
      usageBreakdown: result.usageBreakdown || [],
      durationMs: result.durationMs || 0,
      error: result.error || null,
    },
  }, null, 2)}\n`, "utf8");
  await appendRunLog("promise_check_async_finished", {
    taskId: task.id || "",
    sessionId: resolveSessionId(task.sessionId),
    channel: task.channel || "local",
    checked: result.checked,
    createdCount: result.created?.length || 0,
    provider: result.provider || "",
    model: result.model || "",
    usage: result.usage || null,
    usageBreakdown: result.usageBreakdown || [],
    durationMs: result.durationMs || 0,
    error: result.error || null,
  });
}

main().catch(async (error) => {
  try {
    const raw = taskPath ? await fs.readFile(taskPath, "utf8") : "{}";
    const task = JSON.parse(raw.replace(/^\uFEFF/, ""));
    await fs.writeFile(taskPath, `${JSON.stringify({
      ...task,
      status: "failed",
      finishedAt: beijingIsoLike(),
      error: String(error?.stack || error?.message || error),
    }, null, 2)}\n`, "utf8");
    await appendRunLog("promise_check_async_failed", {
      taskId: task.id || "",
      sessionId: resolveSessionId(task.sessionId),
      channel: task.channel || "local",
      error: String(error?.message || error),
    });
  } catch {
    // Detached worker has no interactive stderr.
  }
  process.exitCode = 1;
});
