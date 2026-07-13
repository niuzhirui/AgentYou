import { randomUUID } from "node:crypto";

import { parseArgs } from "../core/cli/args.mjs";
import { createProvider } from "../providers/provider.mjs";
import { buildActiveChatDeliveryProjection, runActiveChat } from "../chat/active-chat.mjs";
import { loadConfig } from "../core/config/load-config.mjs";
import { resolveSessionId } from "../core/config/real-session.mjs";
import { AgentYouOutboxQueue } from "../channels/outbox-queue.mjs";
import {
  commitOutboundReceipt,
  markOutboundReceiptPendingDelivery,
  outboundDeliveryId,
  prepareOutboundReceipt,
} from "../channels/outbound-receipts.mjs";

const args = parseArgs();
if (args.provider) process.env.AGENTYOU_LLM_PROVIDER = args.provider;
const config = loadConfig();
const sessionId = resolveSessionId(args.session || args.sessionId || config.activeChat.sessionId);
const channel = args.channel || config.activeChat.channel || "weixin";

const result = await runActiveChat({
  sessionId,
  channel,
  provider: await createProvider(config, { scope: "chat" }),
  config,
  force: Boolean(args.force),
  withImage: Boolean(args.image || args.withImage),
  imageType: typeof args.imageType === "string" ? args.imageType : "",
});

if (args.outbox && result.output.messages.length > 0) {
  const outboxQueue = new AgentYouOutboxQueue(config.outbox);
  const prepared = await prepareOutboundReceipt({
    idempotencyKey: `active-chat-cli:${randomUUID()}`,
    source: "active-chat",
    sessionId,
    channel,
    projection: await buildActiveChatDeliveryProjection({ result, sessionId, channel }),
  });
  const receipt = prepared.receipt;
  result.outbox = await outboxQueue.sendOrQueue({
    source: "active-chat",
    bubbles: result.output.messages,
    mediaUrls: result.output.mediaUrls || [],
    actions: result.output.actions || [],
    sessionId,
    channel,
    meta: {
      outboundReceipt: {
        receiptId: receipt.id,
        assistantEventId: receipt.assistantEventId,
      },
    },
  });
  if (result.outbox.status === "queued") {
    await markOutboundReceiptPendingDelivery({ receiptId: receipt.id, queuedId: result.outbox.queuedId || "" });
  } else if (["sent", "local"].includes(result.outbox.status)) {
    await commitOutboundReceipt({
      receiptId: receipt.id,
      deliveryId: outboundDeliveryId({ receiptId: receipt.id, sent: result.outbox.sent, channel }),
      deliveredAt: new Date().toISOString(),
    });
  }
  result.deliveryReceiptId = receipt.id;
  result.recorded = ["sent", "local"].includes(result.outbox.status);
}

console.log(`${JSON.stringify(result, null, 2)}\n`);
