export function buildContextCompactionPrompt({
  previousSummary = "",
  transcriptText = "",
  maxChars = 6000,
} = {}) {
  return [
    "把下面的旧滚动摘要+待压缩原文一起压缩成新的滚动摘要，供下一段聊天对话作为前文接续背景使用。",
    "根据总长度要求和重要程度，按时段顺序总结关键内容并记录，不做分析、评价。",
    "记录事情主要经过，以及重要的细节。",
    "重要程度：待压缩原文高于旧滚动摘要；原文越新越重要；旧滚动摘要只提供更早背景，越老的信息越需要降权。",
    "如果旧滚动摘要和待压缩原文冲突，以待压缩原文为准；如果旧摘要里的事项已被新原文自然结束、否定或覆盖，不要继续保留。",
    "不要加入原文没有的信息。",
    `总长度要求：尽量控制在 1500-${maxChars} 个中文字符内；除非待压缩原文材料不足，否则不要短于 1000 个中文字符。`,
    previousSummary ? `【旧滚动摘要】\n${previousSummary}` : "【旧滚动摘要】\n无",
    `【待压缩原文】\n${transcriptText}`,
    "只输出新的滚动摘要正文，不要 Markdown 标题。",
  ].filter(Boolean).join("\n\n");
}

export function buildTranscriptSegmentSummaryPrompt({
  transcriptText = "",
  minChars = 1000,
  targetMinChars = 1800,
  targetMaxChars = 3500,
  maxChars = 4500,
} = {}) {
  return [
    "把下面这段聊天原文压缩成一段新的滚动摘要片段，供脚本追加到总摘要后面。",
    "只总结这段原文，不要引用、改写或合并任何旧摘要。",
    "按时段顺序记录关键经过和重要细节，不做分析、评价。",
    `长度目标：${targetMinChars}-${targetMaxChars} 个中文字符；有效输出必须在 ${minChars}-${maxChars} 个中文字符内。`,
    "不要加入原文没有的信息。",
    `【待压缩原文】\n${transcriptText}`,
    "只输出摘要片段正文，不要 Markdown 标题。",
  ].filter(Boolean).join("\n\n");
}

export function buildRollingSummarySelfCompressPrompt({
  summaryText = "",
  targetChars = 8000,
  minChars = 5000,
  maxChars = 11000,
} = {}) {
  return [
    "把下面这份已有滚动摘要自己压缩成一份更紧凑的新滚动摘要。",
    "不要引入外部信息，不要新增剧情，不要把摘要改成聊天回复。",
    "保留主要时间顺序、关键经过、重要细节和后续仍可能影响对话的事实。",
    `长度目标：约 ${targetChars} 个中文字符；有效输出必须在 ${minChars}-${maxChars} 个中文字符内。`,
    `【待压缩摘要】\n${summaryText}`,
    "只输出压缩后的滚动摘要正文，不要 Markdown 标题。",
  ].filter(Boolean).join("\n\n");
}
