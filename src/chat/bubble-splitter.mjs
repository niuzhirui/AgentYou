import { normalizeChatOutput } from "./chat-output.mjs";

const DEFAULT_MAX_BUBBLES = 5;
const UNSAFE_SPLIT_RE = /MEDIA:|```|https?:\/\/|^[ \t]*[-*+]\s+|^[ \t]*\d+[.)、]\s+/im;
const PAUSE_WORD_RE = /(哈哈哈+|哈哈哈|哈哈|服了|绝了|确实|真的|好吧|行吧|嗯呢|好嘟|笑死|完了|可以|阔以|嘛|呀|啊|呢|啦|了|哦|喔|呗|吧)(?=\s|[，,。！？!?；;~～]|$)/g;

function textLength(text) {
  return Array.from(String(text || "").replace(/\s+/g, "")).length;
}

function normalizeBubblePart(text) {
  return String(text || "")
    .replace(/\s*\n+\s*/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim()
    .replace(/^[\s，,。\.]+/, "")
    .replace(/[，,。\.]\s*$/, "")
    .trim();
}

function collectCutCandidateGroups(text) {
  const source = String(text || "");
  const groups = [
    { priority: 0, candidates: [], omitBeforeCut: false },
    { priority: 1, candidates: [], omitBeforeCut: false },
    { priority: 2, candidates: [], omitBeforeCut: false },
    { priority: 3, candidates: [], omitBeforeCut: false },
    { priority: 4, candidates: [], omitBeforeCut: true },
    { priority: 5, candidates: [], omitBeforeCut: false },
    { priority: 6, candidates: [], omitBeforeCut: false },
  ];

  for (const match of source.matchAll(/\n{2,}/g)) groups[0].candidates.push(match.index + match[0].length);
  for (const match of source.matchAll(/\n/g)) groups[1].candidates.push(match.index + 1);
  for (const match of source.matchAll(/[。！？!?]/g)) groups[2].candidates.push(match.index + 1);
  for (const match of source.matchAll(/[；;]/g)) groups[3].candidates.push(match.index + 1);
  for (const match of source.matchAll(/[，,]/g)) groups[4].candidates.push(match.index + 1);
  for (const match of source.matchAll(/\s+/g)) groups[5].candidates.push(match.index + match[0].length);
  for (const match of source.matchAll(PAUSE_WORD_RE)) groups[6].candidates.push(match.index + match[0].length);

  return groups
    .filter((group) => group.candidates.length)
    .sort((left, right) => left.priority - right.priority);
}

function splitByCuts(source, cuts, omitBeforeCutIndexes) {
  const sortedCuts = [...cuts].sort((left, right) => left - right);
  const parts = [];
  let start = 0;
  for (const cut of [...sortedCuts, source.length]) {
    let end = cut;
    if (omitBeforeCutIndexes.has(cut) && cut > start && /[，,]/u.test(source.slice(cut - 1, cut))) {
      end = cut - 1;
    }
    const part = normalizeBubblePart(source.slice(start, end));
    if (part) parts.push(part);
    start = cut;
  }
  return parts;
}

function isValidCutSet(source, cuts, omitBeforeCutIndexes) {
  return splitByCuts(source, cuts, omitBeforeCutIndexes).length === cuts.length + 1;
}

function weightedBubbleCount(weights, { maxBubbles, random }) {
  const options = weights.filter(([count]) => count <= maxBubbles);
  if (!options.length) return 1;
  const total = options.reduce((sum, [, weight]) => sum + weight, 0);
  let roll = random() * total;
  for (const [count, weight] of options) {
    roll -= weight;
    if (roll < 0) return count;
  }
  return options[options.length - 1][0];
}

function targetBubbleCount(text, { maxBubbles, random }) {
  const length = textLength(text);
  const max = Math.max(1, Number(maxBubbles) || DEFAULT_MAX_BUBBLES);
  if (length > 120) {
    return weightedBubbleCount([[2, 1], [3, 1], [4, 1], [5, 1]], { maxBubbles: max, random });
  }
  if (length > 60) {
    return weightedBubbleCount([[2, 40], [3, 40], [4, 20]], { maxBubbles: max, random });
  }
  if (length > 30) {
    return weightedBubbleCount([[1, 50], [2, 40], [3, 10]], { maxBubbles: max, random });
  }
  if (length > 10) {
    return weightedBubbleCount([[1, 65], [2, 35]], { maxBubbles: max, random });
  }
  return 1;
}

function splitNaturally(text, { maxBubbles, random }) {
  const source = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!source) return [];
  if (textLength(source) <= 10 || UNSAFE_SPLIT_RE.test(source)) {
    return [normalizeBubblePart(source)].filter(Boolean);
  }

  const targetCount = targetBubbleCount(source, { maxBubbles, random });
  if (targetCount <= 1) return [normalizeBubblePart(source)].filter(Boolean);

  const cuts = [];
  const omitBeforeCutIndexes = new Set();
  const targetCutCount = targetCount - 1;
  const remainingIdealCuts = Array.from(
    { length: targetCutCount },
    (_, index) => source.length * (index + 1) / targetCount,
  );

  for (const group of collectCutCandidateGroups(source)) {
    const remainingCandidates = [...group.candidates];
    while (cuts.length < targetCutCount && remainingCandidates.length && remainingIdealCuts.length) {
      let best = null;
      for (let candidateIndex = 0; candidateIndex < remainingCandidates.length; candidateIndex += 1) {
        const candidate = remainingCandidates[candidateIndex];
        if (candidate <= 0 || candidate >= source.length || cuts.includes(candidate)) continue;

        const nextCuts = [...cuts, candidate];
        const nextOmitBeforeCutIndexes = new Set(omitBeforeCutIndexes);
        if (group.omitBeforeCut) nextOmitBeforeCutIndexes.add(candidate);
        if (!isValidCutSet(source, nextCuts, nextOmitBeforeCutIndexes)) continue;

        for (let idealIndex = 0; idealIndex < remainingIdealCuts.length; idealIndex += 1) {
          const distance = Math.abs(candidate - remainingIdealCuts[idealIndex]);
          if (!best
            || distance < best.distance
            || (distance === best.distance && idealIndex < best.idealIndex)
            || (distance === best.distance && idealIndex === best.idealIndex && candidate < best.candidate)) {
            best = { candidate, candidateIndex, idealIndex, distance };
          }
        }
      }
      if (!best) break;

      cuts.push(best.candidate);
      if (group.omitBeforeCut) omitBeforeCutIndexes.add(best.candidate);
      remainingCandidates.splice(best.candidateIndex, 1);
      remainingIdealCuts.splice(best.idealIndex, 1);
    }
    if (cuts.length >= targetCutCount) break;
  }

  if (!cuts.length) return [normalizeBubblePart(source)].filter(Boolean);
  return splitByCuts(source, cuts, omitBeforeCutIndexes).slice(0, maxBubbles);
}

export function splitChatBubbles(output, options = {}) {
  const normalized = normalizeChatOutput(output);
  const maxBubbles = Number.isFinite(Number(options.maxBubbles))
    ? Math.max(1, Number(options.maxBubbles))
    : DEFAULT_MAX_BUBBLES;
  const random = typeof options.random === "function" ? options.random : Math.random;
  const source = normalized.messages.join("\n");
  const messages = splitNaturally(source, { maxBubbles, random });
  return normalizeChatOutput({
    ...normalized,
    messages,
  });
}
