export function modelUsageEntry(stage, result = null, { provider = "" } = {}) {
  if (!result || typeof result !== "object") return null;
  return {
    stage: String(stage || "").trim() || undefined,
    provider: result.provider || provider || "",
    model: result.model || "",
    usage: result.usage || null,
    durationMs: Number.isFinite(Number(result.durationMs)) ? Number(result.durationMs) : 0,
    runDir: result.runDir || null,
    responseStatus: result.responseStatus ?? null,
    attemptCount: result.attemptCount ?? null,
    overloadedRetry: result.overloadedRetry || null,
    retriedFromModel: result.retriedFromModel || null,
  };
}

export function modelUsageEntries(entries = []) {
  return (Array.isArray(entries) ? entries : []).filter(Boolean);
}
