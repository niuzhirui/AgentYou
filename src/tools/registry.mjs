export class CapabilityRegistry {
  constructor({ logger = null, context = {} } = {}) {
    this.logger = logger;
    this.context = context;
    this.capabilities = new Map();
  }

  register(definition) {
    const id = normalizeId(definition?.id);
    if (!id) throw new Error("Capability id is required.");
    if (this.capabilities.has(id)) throw new Error(`Capability already registered: ${id}`);
    if (typeof definition.handler !== "function") throw new Error(`Capability handler is required: ${id}`);
    const owner = normalizeId(definition.owner);
    if (!owner) throw new Error(`Capability owner is required: ${id}`);
    const visibility = normalizeEnum(definition.visibility, ["internal", "cli", "model"], "internal");
    const sideEffect = normalizeEnum(definition.sideEffect, ["none", "read", "write-runtime", "model-call", "send-message"], "none");
    this.capabilities.set(id, {
      id,
      owner,
      title: normalizeText(definition.title),
      description: normalizeText(definition.description),
      visibility,
      sideEffect,
      inputSchema: definition.inputSchema || null,
      outputSchema: definition.outputSchema || null,
      handler: definition.handler,
    });
    return this;
  }

  has(id) {
    return this.capabilities.has(normalizeId(id));
  }

  get(id) {
    const capability = this.capabilities.get(normalizeId(id));
    if (!capability) return null;
    const { handler, ...publicDefinition } = capability;
    return publicDefinition;
  }

  list() {
    return [...this.capabilities.values()]
      .map(({ handler, ...publicDefinition }) => publicDefinition)
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  async invoke(id, input = {}, context = {}) {
    const capabilityId = normalizeId(id);
    const capability = this.capabilities.get(capabilityId);
    if (!capability) throw new Error(`Unknown capability: ${id}`);
    const startedAt = Date.now();
    await this.logger?.event?.("capability_invoked", {
      capabilityId,
      owner: capability.owner,
      visibility: capability.visibility,
      sideEffect: capability.sideEffect,
      input: redactInput(input),
    });
    try {
      const result = await capability.handler({
        input: input && typeof input === "object" ? input : {},
        context: {
          ...this.context,
          ...context,
          capabilityId,
        },
      });
      await this.logger?.event?.("capability_completed", {
        capabilityId,
        owner: capability.owner,
        sideEffect: capability.sideEffect,
        durationMs: Date.now() - startedAt,
        result: summarizeResult(result),
      });
      return result;
    } catch (error) {
      await this.logger?.event?.("capability_failed", {
        capabilityId,
        owner: capability.owner,
        sideEffect: capability.sideEffect,
        durationMs: Date.now() - startedAt,
        error: String(error?.message || error),
      });
      throw error;
    }
  }
}

function normalizeId(value) {
  return String(value || "").trim();
}

function normalizeText(value) {
  return String(value || "").trim();
}

function normalizeEnum(value, allowed, fallback) {
  const normalized = normalizeText(value) || fallback;
  if (!allowed.includes(normalized)) {
    throw new Error(`Invalid capability metadata value: ${normalized}`);
  }
  return normalized;
}

function redactInput(input) {
  if (!input || typeof input !== "object") return {};
  const copy = { ...input };
  for (const key of Object.keys(copy)) {
    if (/token|secret|password|auth/i.test(key)) copy[key] = "[redacted]";
  }
  return copy;
}

function summarizeResult(result) {
  if (!result || typeof result !== "object") return result ?? null;
  return {
    ok: result.ok ?? null,
    id: result.id ?? null,
    path: result.path ?? null,
    count: result.count ?? null,
    businessDay: result.businessDay ?? null,
    eventCount: result.eventCount ?? null,
  };
}
