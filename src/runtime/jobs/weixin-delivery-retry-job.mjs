import { retryDueWeixinDeliveries } from "../../channels/weixin-delivery.mjs";

export class WeixinDeliveryRetryJobRunner {
  constructor({ config } = {}) {
    this.config = config || {};
  }

  async run() {
    return retryDueWeixinDeliveries({
      limit: this.config.outbox?.deliveryRetryBatchSize || 5,
    });
  }
}

export function createWeixinDeliveryRetryJobs({ config, runner }) {
  return [
    {
      id: "outbox.weixin.retry",
      name: "微信投递失败重试",
      enabled: true,
      schedule: {
        kind: "interval",
        everyMs: config.outbox?.deliveryRetryIntervalMs || 60_000,
      },
      run: () => runner.run(),
    },
  ];
}
