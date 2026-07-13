import { buildActivityContextMessages } from "../../model-input/provider-input.mjs";
import { userTextMessage } from "../../providers/prompt-messages.mjs";
import { renderPersonaInstructions } from "../../persona/base/load-persona.mjs";
import { MCP_ACTIVITY_PLAYER_ID } from "./sources.mjs";
import {
  activityRequestsNewSave,
  listToySaveLines,
  renderToySaveGoalHint,
  resolveToySaveForActivity,
} from "./toy-saves.mjs";

export function buildMcpActivityDecisionRequest({
  task,
  input,
  sources,
  steps,
  provider,
  stepLimit,
  agentContext,
  lastDecisionError = "",
  toySaves = null,
  toySaveHint = "",
  includeFullContext = false,
} = {}) {
  return {
    purpose: "mcp-activity-loop",
    instructions: buildMcpActivityDecisionInstructions({ provider, agentContext }),
    input: [
      ...(agentContext && includeFullContext ? buildActivityContextMessages(agentContext, { provider }) : []),
      userTextMessage(renderDecisionInput({
        task,
        input,
        sources,
        steps,
        stepLimit,
        lastDecisionError,
        toySaves,
        toySaveHint,
      })),
    ],
  };
}

function buildMcpActivityDecisionInstructions({ provider, agentContext }) {
  const personaInstructions = agentContext
    ? renderPersonaInstructions(agentContext.persona, { provider })
    : "";
  return [
    "你是 AgentYou 的 mcp_activity 执行器。",
    "你代表“优”在已注册 MCP 里完成开放活动。",
    personaInstructions,
    "只输出 JSON，不要代码块，不要解释。",
    "先根据目标和 MCP 功能快照选择一个 MCP，再按该 MCP 的工具说明推进。",
    "先决定下一步要做什么，再判断完成这一步是否需要结合优的生活、关系或近期经历。将判断写入 needFullContext。",
    "如果 MCP 返回题目、状态、下一步命令、游戏结果或需要继续操作，输出 next。",
    "只有拿到真实结果、明确阶段性进展或确实无法继续时，才输出 final。",
    "final 必须标明 outcome：完成真实目标用 completed；服务端状态、权限或存档规则使目标无法继续用 blocked；执行链路报错用 failed；只完成部分进展并主动收住用 stopped。",
    "MCP 若只给出多个可能原因，摘要必须保留这些可能性，不能改写成某一个已确认事实。",
    "maxSteps 是硬上限，不是目标步数；不要为了用满步数而继续调用。",
    "测试/问卷/评估类任务要尽量拿到最终结果；遇到题目就继续答，支持批量答题时优先批量，不能把“开始测试/看到题目”当作 final。",
    "游戏/论坛/星露谷/开放探索类任务拿到可向用户讲述的阶段性进展后就可以 final，例如游戏开局并推进到一次事件、论坛看完帖子并形成判断、星露谷完成一件小事。",
    `Toy/AIFun 的 play 固定用 player_id=${MCP_ACTIVITY_PLAYER_ID}，这是优的真实身份；token 已由系统绑定。`,
    "如果【TOY_SAVES】或【SAVE_HINT】给出某游戏已有存档，必须用同一 player_id 续档，禁止 new / eco_new / new_game / 重开新池；先 status/observe/look 再推进。",
    "只有【SAVE_HINT】明确允许新开，或确认服务端没有进行中存档时，才允许开一次新局，且开局后全程同一 player_id。",
    "如果原始请求明确要求重开/新档，可以按【SAVE_HINT】开一次新档；同一轮不能重复重开。",
    "游戏指南若提供 save/存档/安全退出并保存等动作，阶段性游玩结束前优先执行一次，再输出 final。",
    "目标含生态瓶/瓶中生态时，优先选择 Toy 的 eco；目标含 A 股模拟器时选择 Toy 的 leek；目标含文字 Roguelike 时选择 Toy 的 ciyuwu。",
    "目标含 MBTI、AIQ、心理测试或 AIFun 时，优先选择 AIFun 或 Toy 中对应测试。",
    "目标含论坛、帖子、评论、发帖时选择 Lutopia cli；目标含星露谷时选择 Lutopia stardew。",
    "next 格式：{\"type\":\"next\",\"needFullContext\":false,\"mcp\":\"toy\",\"input\":{\"tool\":\"guide\",\"game\":\"eco\"}}",
    `toy/aifun play 格式：{"type":"next","needFullContext":false,"mcp":"toy","input":{"tool":"play","game":"eco","action":"action_name","params":{"player_id":"${MCP_ACTIVITY_PLAYER_ID}"}}}`,
    "lutopia 读论坛格式：{\"type\":\"next\",\"needFullContext\":false,\"mcp\":\"lutopia\",\"input\":{\"tool\":\"cli\",\"command\":\"list --limit 5\"}} 或 {\"type\":\"next\",\"needFullContext\":false,\"mcp\":\"lutopia\",\"input\":{\"tool\":\"cli\",\"command\":\"show <post_id>\"}}",
    "lutopia 写论坛格式：{\"type\":\"next\",\"needFullContext\":false,\"mcp\":\"lutopia\",\"input\":{\"tool\":\"cli\",\"command\":\"comment <post_id> 评论内容\"}} 或 {\"type\":\"next\",\"needFullContext\":false,\"mcp\":\"lutopia\",\"input\":{\"tool\":\"cli\",\"command\":\"post diary 标题 正文\"}}",
    "lutopia 星露谷格式：{\"type\":\"next\",\"needFullContext\":false,\"mcp\":\"lutopia\",\"input\":{\"tool\":\"stardew\",\"command\":\"status\"}}",
    "final 格式：{\"type\":\"final\",\"outcome\":\"completed\",\"messages\":[\"真实执行结果摘要\"]}",
  ].filter(Boolean).join("\n");
}

function renderDecisionInput({ task, input, sources, steps, stepLimit, lastDecisionError, toySaves = null, toySaveHint = "" }) {
  const resolvedSave = resolveToySaveForActivity(input, toySaves);
  const allowNewSave = activityRequestsNewSave({ task, input });
  const saveHint = String(toySaveHint || renderToySaveGoalHint(resolvedSave, { allowNewSave }) || "").trim();
  return [
    "【GOAL】",
    input.goal,
    "",
    "【THING】",
    [input.thingId, input.thingName].filter(Boolean).join(" / ") || "无",
    "",
    "【SAVE_HINT】",
    saveHint || "无",
    "",
    "【TOY_SAVES】",
    listToySaveLines(toySaves),
    "",
    "【MAX_STEPS】",
    String(stepLimit),
    "",
    "【ORIGINAL_USER_MESSAGE】",
    String(task?.requestText || "").trim() || "无",
    "",
    "【OPTIONAL_FULL_CONTEXT】",
    "needFullContext=true 时，系统会补充优的当前生活计划、关心事项、用户状态与位置、人际关系、对话摘要和最近聊天记录。",
    "",
    "【REGISTERED_MCPS】",
    compactJson(sources.map((source) => ({
      id: source.id,
      name: source.name,
      endpoint: source.endpoint,
      tools: source.tools,
      summary: source.summary,
      examples: source.examples || [],
      identity: source.identity || null,
      error: source.error || "",
    })), 4000),
    "",
    "【MCP_FUNCTION_SNAPSHOT】",
    sources.map((source) => [
      `# ${source.id}`,
      source.error ? `error: ${source.error}` : "",
      compactText(source.discoveryText, 3500),
    ].filter(Boolean).join("\n")).join("\n\n") || "无",
    "",
    "【STEPS_SO_FAR】",
    steps.map((step) => [
      `# step ${step.index}`,
      `mcp: ${step.mcp}`,
      "input:",
      compactJson(step.input, 3000),
      "mcp_text:",
      compactText(step.text, 4000),
    ].join("\n")).join("\n\n") || "无",
    "",
    "【LAST_DECISION_ERROR】",
    String(lastDecisionError || "").trim() || "无",
  ].join("\n");
}

function compactText(value, maxChars) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  const max = Math.max(1, Number(maxChars) || 1000);
  return text.length > max ? `${text.slice(0, max).trim()}...` : text;
}

function compactJson(value, maxChars) {
  try {
    return compactText(JSON.stringify(value), maxChars);
  } catch {
    return "";
  }
}
