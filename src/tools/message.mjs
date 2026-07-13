const TEXT_INPUT_SCHEMA = {
  type: "object",
  required: ["target", "text"],
  properties: {
    target: { type: "string", minLength: 1 },
    text: { type: "string", minLength: 1 },
    contextToken: { type: "string" },
    source: { type: "string" },
    transcriptEntry: { type: "object" },
  },
};

const MEDIA_INPUT_SCHEMA = {
  type: "object",
  required: ["target", "mediaUrl"],
  properties: {
    target: { type: "string", minLength: 1 },
    mediaUrl: { type: "string", minLength: 1 },
    text: { type: "string" },
    contextToken: { type: "string" },
    source: { type: "string" },
    transcriptEntry: { type: "object" },
  },
};

const DELIVERY_OUTPUT_SCHEMA = {
  type: "object",
  required: ["status"],
  properties: {
    status: { type: "string" },
    reason: { type: "string" },
    sent: { type: "array" },
    items: { type: "array" },
    bubbles: { type: "array" },
    mediaUrls: { type: "array" },
    countBefore: { type: "number" },
  },
};

export const MESSAGE_CAPABILITY_DESCRIPTORS = [
  {
    id: "message.sendText",
    owner: "message",
    title: "Send text",
    description: "请求 channel adapter 发送或入队一条文字消息。",
    visibility: "internal",
    sideEffect: "send-message",
    inputSchema: TEXT_INPUT_SCHEMA,
    outputSchema: DELIVERY_OUTPUT_SCHEMA,
  },
  {
    id: "message.sendImage",
    owner: "message",
    title: "Send image",
    description: "请求 channel adapter 发送或入队一张图片。",
    visibility: "internal",
    sideEffect: "send-message",
    inputSchema: MEDIA_INPUT_SCHEMA,
    outputSchema: DELIVERY_OUTPUT_SCHEMA,
  },
  {
    id: "message.sendFile",
    owner: "message",
    title: "Send file",
    description: "请求 channel adapter 发送或入队一个文件。",
    visibility: "internal",
    sideEffect: "send-message",
    inputSchema: MEDIA_INPUT_SCHEMA,
    outputSchema: DELIVERY_OUTPUT_SCHEMA,
  },
  {
    id: "message.flushQueue",
    owner: "message",
    title: "Flush queued messages",
    description: "请求 channel adapter 冲刷指定目标的待发送队列。",
    visibility: "internal",
    sideEffect: "send-message",
    inputSchema: {
      type: "object",
      required: ["target"],
      properties: {
        target: { type: "string", minLength: 1 },
        reason: { type: "string" },
      },
    },
    outputSchema: {
      type: "object",
      required: ["flushed", "remaining"],
      properties: {
        flushed: { type: "number" },
        remaining: { type: "number" },
      },
    },
  },
];

export function registerMessageCapabilities(registry, { outboundQueue }) {
  if (!outboundQueue) return registry;

  registry.register({
    ...descriptor("message.sendText"),
    handler: async ({ input, context }) => outboundQueue.sendOrQueue({
      target: requiredText(input.target, "target"),
      source: sourceFor(input, context),
      items: [{ type: "text", text: requiredText(input.text, "text") }],
      sessionId: optionalText(context.sessionId),
      channel: optionalText(context.channel),
      contextToken: optionalText(input.contextToken),
      transcriptEntry: objectOrNull(input.transcriptEntry),
    }),
  });

  registry.register({
    ...descriptor("message.sendImage"),
    handler: async ({ input, context }) => sendMediaViaQueue({
      outboundQueue,
      input,
      context,
      mediaKind: "image",
    }),
  });

  registry.register({
    ...descriptor("message.sendFile"),
    handler: async ({ input, context }) => sendMediaViaQueue({
      outboundQueue,
      input,
      context,
      mediaKind: "file",
    }),
  });

  registry.register({
    ...descriptor("message.flushQueue"),
    handler: async ({ input }) => outboundQueue.flush({
      target: requiredText(input.target, "target"),
      reason: optionalText(input.reason) || "capability-flush",
    }),
  });

  return registry;
}

async function sendMediaViaQueue({ outboundQueue, input, context, mediaKind }) {
  const text = optionalText(input.text);
  const item = {
    type: "media",
    mediaUrl: requiredText(input.mediaUrl, "mediaUrl"),
    mediaKind,
  };
  if (text) item.text = text;
  return outboundQueue.sendOrQueue({
    target: requiredText(input.target, "target"),
    source: sourceFor(input, context),
    items: [item],
    sessionId: optionalText(context.sessionId),
    channel: optionalText(context.channel),
    contextToken: optionalText(input.contextToken),
    transcriptEntry: objectOrNull(input.transcriptEntry),
  });
}

function descriptor(id) {
  const found = MESSAGE_CAPABILITY_DESCRIPTORS.find((item) => item.id === id);
  if (!found) throw new Error(`missing message capability descriptor: ${id}`);
  return found;
}

function sourceFor(input, context) {
  return optionalText(input.source) || `capability:${context.capabilityId}`;
}

function requiredText(value, name) {
  const text = optionalText(value);
  if (!text) throw new Error(`${name} is required`);
  return text;
}

function optionalText(value) {
  return String(value || "").trim();
}

function objectOrNull(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
