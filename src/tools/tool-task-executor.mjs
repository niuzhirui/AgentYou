import { appendRunLog } from "../core/runtime/run-logger.mjs";
import { paths } from "../core/config/project-paths.mjs";
import { invokeImageGenerateWithRetry } from "./image/image-retry-policy.mjs";
import { runCodexTask } from "./codex-runtime/codex-task-runner.mjs";
import { runMcpActivityLoop } from "./mcp-activity/runner.mjs";

export async function executeToolTask({
  task,
  config = {},
  registry,
  promptRewriteProvider = null,
  resultReplyProvider = null,
  mcpActivityProvider = null,
  mcpActivityFallbackProvider = null,
  mcpActivityAdapters = null,
  mcpActivitySnapshotPath = paths.mcpActivitySnapshot,
  logger = null,
}) {
  try {
    const context = {
      sessionId: task.sessionId,
      channel: task.channel,
      source: task.source || "tool-task",
      reason: task.reason || "",
      toolTaskId: task.id,
    };
    const result = task.capabilityId === "image.generate"
      ? await invokeImageGenerateWithRetry({
        registry,
        input: task.input,
        context,
        logger: { event: (event, payload = {}) => appendRunLog(event, payload) },
        promptRewriteProvider,
      })
      : task.capabilityId === "codex.run"
        ? await runCodexTask({
          task,
          config,
          logger,
        })
        : task.capabilityId === "mcp_activity"
          ? await runMcpActivityLoop({
            task,
            config,
            mcpAdapters: mcpActivityAdapters,
            provider: mcpActivityProvider || resultReplyProvider,
            fallbackProvider: mcpActivityFallbackProvider,
            context,
            logger,
            snapshotPath: mcpActivitySnapshotPath,
          })
          : await registry.invoke(task.capabilityId, task.input, context);
    const resultOk = task.capabilityId === "image.generate"
      ? result?.ok === true
      : task.capabilityId === "mcp_activity"
        ? result?.ok === true
        : true;
    return {
      id: task.id,
      ok: resultOk,
      task,
      result,
      error: resultOk ? null : result?.error || `${task.capabilityId} failed`,
    };
  } catch (error) {
    return {
      id: task.id,
      ok: false,
      task,
      error: String(error?.message || error),
    };
  }
}
