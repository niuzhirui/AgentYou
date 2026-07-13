import { renderPromptForTextOnly } from "./prompt-messages.mjs";

export class EchoProvider {
  constructor() {
    this.name = "echo";
  }

  async generateText({ purpose = "unknown", instructions = "", inputText = "", input } = {}) {
    const promptText = Array.isArray(input)
      ? renderPromptForTextOnly({ instructions, input, inputText })
      : String(inputText || "");
    if (purpose === "life-base-writer") {
      return {
        ok: true,
        provider: this.name,
        text: JSON.stringify({
          items: [
            {
              requirement: "work",
              time_hint: "明天上午",
              life_fragment: "上午要把一批合作素材重新过一遍，她打算先挑最碍眼的两处改掉。",
              mind_seed: "不先把刺眼的地方处理掉，后面越看越烦。",
            },
            {
              requirement: "work",
              time_hint: "明天傍晚",
              life_fragment: "傍晚把下周内容排期重新拖一遍，先把确定能拍的选题锁住。",
              mind_seed: "排期空着会让我觉得整个人都没落点。",
            },
            {
              requirement: "work",
              time_hint: "明天中午",
              life_fragment: "中午顺手看一眼账号数据和评论，把能接的话题先记下来。",
              mind_seed: "有些评论不回可惜，回太多又像被平台牵着走。",
            },
            {
              requirement: "work",
              time_hint: "明天晚上",
              life_fragment: "晚上把商务对接里的价格和交付边界再核一遍，免得后面口径乱掉。",
              mind_seed: "这种事烦，但边界先说清楚才不会被人顺手占便宜。",
            },
            {
              requirement: "breakfast",
              time_hint: "上午",
              life_fragment: "上午吃一顿真正的早餐，别只拿咖啡硬撑，先把胃安顿好。",
            },
            {
              requirement: "lunch",
              time_hint: "中午",
              life_fragment: "中午吃午饭，选一份有主食和蛋白质的正餐，下午才不至于垮掉。",
            },
            {
              requirement: "dinner",
              time_hint: "晚上",
              life_fragment: "晚上吃一顿正经晚饭，坐下来慢慢吃，别把自己糊弄过去。",
            },
            {
              requirement: "fitness",
              time_hint: "下午",
              life_fragment: "下午留一小时练臀腿，热身、力量组和拉伸都做完，练完再去想别的。",
            },
          ],
        }),
        usage: null,
        durationMs: 0,
        runDir: null,
      };
    }
    if (purpose === "life-xhs-writer") {
      const details = extractXhsDetails(promptText);
      const items = details.length
        ? details.map((detail, index) => ({
          source_key: String(detail?.source_key || `xhs_${String(index + 1).padStart(2, "0")}`),
          time_options: index % 3 === 0 ? ["上午", "下午"] : index % 3 === 1 ? ["中午", "傍晚", "晚上"] : ["下午", "晚上"],
          life_fragment: index % 3 === 0
            ? "整理一条今天能用的生活灵感，顺手记进备忘录。"
            : index % 3 === 1
              ? "挑一家今天能去的店，看看哪个时间更顺。"
              : "给自己安排一段放松时间，顺便找点拍照或视频灵感。",
        }))
        : [
          {
            source_key: "xhs_01",
            time_options: ["中午", "傍晚", "晚上"],
            life_fragment: "刚把一家要排长队的店从收藏里删了，吃饭还得先受罪这件事她不接受。",
          },
          {
            source_key: "xhs_02",
            time_options: ["下午", "晚上"],
            life_fragment: "下午把一家以后想去的店先整理进收藏，顺手看附近有没有今天就能试的替代。",
          },
        ];
      return {
        ok: true,
        provider: this.name,
        text: JSON.stringify({
          items,
        }),
        usage: null,
        durationMs: 0,
        runDir: null,
      };
    }
    if (purpose === "life-xhs-context-keywords") {
      return {
        ok: true,
        provider: this.name,
        text: JSON.stringify({ keywords: ["香港 糖水", "日料"] }),
        usage: null,
        durationMs: 0,
        runDir: null,
      };
    }
    if (purpose === "daily-lifeplan" || purpose === "daily-lifeplan-keeper") {
      return {
        ok: true,
        provider: this.name,
        text: JSON.stringify({
          items: [
            { start: "08:30", end: "09:00", source: "base", content: "吃早餐，先把胃安顿好。" },
            { start: "09:30", end: "11:30", source: "base", content: "处理一批合作素材，先改最碍眼的两处。" },
            { start: "12:20", end: "13:10", source: "base", content: "吃午饭，选一份有主食和蛋白质的正餐。" },
            { start: "13:30", end: "14:50", source: "base", content: "把账号数据和评论过一遍，记下能接的话题。" },
            { start: "15:00", end: "16:00", source: "base", content: "练一小时臀腿，热身、力量组和拉伸都做完。" },
            { start: "17:00", end: "17:40", source: "xhs", content: "出去走一圈，给肩颈放松一下。" },
            { start: "19:00", end: "20:00", source: "base", content: "吃晚饭，坐下来慢慢吃，别把自己糊弄过去。" },
            { start: "20:30", end: "21:30", source: "xhs", content: "回家后刷一会儿小红书，挑两家想去的店。" },
            { start: "22:10", end: "22:50", source: "xhs", content: "收一下堆在椅子上的衣服。" },
            { start: "23:20", end: "00:30", source: "base", content: "把明天要推进的商务边界再顺一遍，睡前别让脑子散着。" },
          ],
        }),
        usage: null,
        durationMs: 0,
        runDir: null,
      };
    }
    if (purpose === "daily-userplan" || purpose === "daily-userplan-keeper") {
      return {
        ok: true,
        provider: this.name,
        text: JSON.stringify({
          items: [
            { start: "09:30", end: "12:20", source: "script", content: "用户大概率在工作。" },
            { start: "12:20", end: "14:00", source: "script", content: "用户可能去健身或吃午饭。" },
            { start: "14:00", end: "17:30", source: "script", content: "用户大概率继续工作。" },
            { start: "19:00", end: "22:00", source: "script", content: "用户可能加班、回家或休息。" },
          ],
        }),
        usage: null,
        durationMs: 0,
        runDir: null,
      };
    }
    if (purpose === "daily-log") {
      return {
        ok: true,
        provider: this.name,
        text: "# log 2026-05-27\n\n## 优的小记\n今天把聊天里的确定内容收了一遍。\n\n## 用户小记\n今天和优聊了几次当前安排。\n",
        usage: null,
        durationMs: 0,
        runDir: null,
      };
    }
    if (purpose === "chat-promise-check") {
      return {
        ok: true,
        provider: this.name,
        text: JSON.stringify({ promises: [] }),
        usage: null,
        durationMs: 0,
        runDir: null,
      };
    }
    if (purpose === "chat-style-review") {
      return {
        ok: true,
        provider: this.name,
        text: JSON.stringify({
          reviewText: "【TODAY_CHAT_REVIEW】\n今天接下来我需要这样调整：\n1. 固定口头禅先降频，不要把它们当默认语气标记。\n2. 回复多数时候只做一个动作，别每轮都完整展开。",
          issueCount: 2,
          notes: ["echo"],
        }),
        usage: null,
        durationMs: 0,
        runDir: null,
      };
    }
    if (purpose === "user-current-state") {
      return {
        ok: true,
        provider: this.name,
        text: "用户当前理论上应该按用户计划推进当前时段安排；当前位置和停留时间需要结合输入材料确认。现实信号如果支持计划，就按原场景理解并补充强通知细节；如果不支持，则说明计划可能有变，实际状态还需要根据位置和强通知继续判断。",
        usage: null,
        durationMs: 0,
        runDir: null,
      };
    }
    if (purpose.startsWith("active-chat")) {
      return {
        ok: true,
        provider: this.name,
        text: JSON.stringify({ messages: ["我刚才把一家排队很离谱的店删收藏了。吃个饭还要先渡劫，谁惯的。"] }),
        usage: null,
        durationMs: 0,
        runDir: null,
      };
    }
    if (purpose === "passive-chat") {
      return {
        ok: true,
        provider: this.name,
        text: JSON.stringify({ messages: ["我在琢磨一会儿吃什么。你突然问这个干嘛，查岗啊？"] }),
        usage: null,
        durationMs: 0,
        runDir: null,
      };
    }
    return {
      ok: true,
      provider: this.name,
      text: "",
      usage: null,
      durationMs: 0,
      runDir: null,
    };
  }

  async compactContext({ previousSummary = "", transcriptText = "", maxChars = 6000 } = {}) {
    return [previousSummary, transcriptText]
      .filter(Boolean)
      .join("\n")
      .slice(-maxChars)
      .trim();
  }
}

function extractXhsDetails(inputText = "") {
  const marker = "【XHS原始内容】";
  const index = String(inputText || "").indexOf(marker);
  if (index < 0) return [];
  const raw = String(inputText || "").slice(index + marker.length).trim();
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function echoMinuteStamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day} ${values.hour}:${values.minute}`;
}
