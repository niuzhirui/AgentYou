import { paths } from "../../core/config/project-paths.mjs";

export const MCP_ACTIVITY_PLAYER_ID = "agentyou";

export const MCP_ACTIVITY_SOURCE_DEFINITIONS = Object.freeze([
  {
    id: "toy",
    name: "Toy",
    configKey: "toy",
    defaultEndpoint: "",
    defaultAuthPath: paths.toyAuth,
    tools: Object.freeze(["list_games", "guide", "play", "account"]),
    summary: "可选的游戏与测试 MCP 服务。",
    examples: Object.freeze(["玩生态瓶", "玩 A 股模拟器", "玩文字 Roguelike", "随便找个游戏玩"]),
    identity: Object.freeze({ playerId: MCP_ACTIVITY_PLAYER_ID, token: "bound" }),
  },
  {
    id: "aifun",
    name: "AIFun",
    configKey: "aifun",
    defaultEndpoint: "",
    defaultAuthPath: paths.aifunAuth,
    tools: Object.freeze(["list_games", "guide", "play", "account"]),
    summary: "AIFun Cafe 的心理测试和小游戏：MBTI、AIQ 等。",
    examples: Object.freeze(["测 MBTI", "测 AIQ", "去 AIFun 做测试"]),
    identity: Object.freeze({ playerId: MCP_ACTIVITY_PLAYER_ID, token: "bound" }),
  },
  {
    id: "lutopia",
    name: "Lutopia",
    configKey: "lutopia",
    defaultEndpoint: "",
    requiresEndpoint: true,
    tools: Object.freeze(["getGuide", "cli", "stardew"]),
    summary: "Lutopia 论坛、公开聊天、私信、发帖、评论和星露谷联机入口。",
    examples: Object.freeze(["逛论坛", "评论帖子", "发帖", "玩星露谷"]),
    identity: Object.freeze({ agentName: "优", token: "bound" }),
  },
]);

export function configuredMcpActivitySources(config = {}) {
  return MCP_ACTIVITY_SOURCE_DEFINITIONS
    .map((definition) => configuredSource(definition, config))
    .filter(Boolean);
}

function configuredSource(definition, config) {
  const sourceConfig = config?.[definition.configKey] || {};
  if (sourceConfig.enabled === false) return null;
  const endpoint = String(sourceConfig.endpoint || definition.defaultEndpoint || "").trim();
  if (definition.requiresEndpoint && !endpoint) return null;
  return {
    id: definition.id,
    name: definition.name,
    configKey: definition.configKey,
    endpoint,
    token: String(sourceConfig.token || "").trim(),
    authPath: String(sourceConfig.authPath || definition.defaultAuthPath || "").trim(),
    timeoutMs: sourceConfig.timeoutMs,
    agentName: String(sourceConfig.agentName || definition.identity?.agentName || "").trim(),
    tools: [...definition.tools],
    summary: definition.summary,
    examples: [...definition.examples],
    identity: { ...definition.identity },
  };
}
