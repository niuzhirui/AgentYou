export const MCP_ACTIVITY_CAPABILITY_DESCRIPTORS = [
  {
    id: "mcp_activity",
    owner: "mcpActivity",
    title: "Run MCP activity",
    description: "让优在已注册 MCP 里完成一个开放活动，例如玩游戏、逛论坛、玩生态瓶、玩模拟器或测试。",
    visibility: "model",
    sideEffect: "write-runtime",
    inputSchema: {
      type: "object",
      required: ["goal"],
      properties: {
        goal: { type: "string" },
        maxSteps: { type: "number" },
        thingId: { type: "string" },
        thingName: { type: "string" },
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "text"],
      properties: {
        ok: { type: "boolean" },
        text: { type: "string" },
        messages: { type: "array", items: { type: "string" } },
        steps: { type: "array" },
        loop: { type: "object" },
      },
    },
    chat: {
      kind: "complex",
      order: 90,
      brief: "开放 MCP 活动；用户让优去玩生态瓶、玩游戏、玩星露谷、逛论坛、评论或发帖、玩 A 股模拟器/文字 Roguelike、做 MBTI/AIQ/AIFun 测试时调用。input.goal 写完整目标。",
    },
  },
];

export function registerMcpActivityCapabilities(registry) {
  registry.register({
    ...MCP_ACTIVITY_CAPABILITY_DESCRIPTORS[0],
    handler: async () => {
      throw new Error("mcp_activity must run through tool task runner.");
    },
  });
  return registry;
}
