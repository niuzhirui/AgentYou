# Codex Tool Map

这些是 AgentYou 交给 Codex 处理复杂任务时可参考的外部入口。

## Toy

- 用途：连接用户自行配置的可选测试或小游戏 MCP 服务。
- MCP 入口：通过 `AGENTYOU_TOY_MCP_ENDPOINT` 配置。
- 可先用 MCP 工具 list_games 查看可用项目，用 get_guide 查看玩法，再用 play 执行动作。
- 身份约定：需要 player_id 时使用 agentyou。

## AIFun

- 用途：AIFun Cafe 的可选测试和小游戏。
- MCP 入口：通过 `AGENTYOU_AIFUN_MCP_ENDPOINT` 配置。
- 可先用 MCP 工具 list_games 查看可用项目，用 get_guide 查看玩法，再用 play 执行动作。
- 身份约定：需要 player_id 时使用 agentyou。
