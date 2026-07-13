import path from "node:path";

import { paths } from "../../core/config/project-paths.mjs";
import { readTextIfExists } from "../../core/storage/text-file.mjs";

const PERSONA_FILES = Object.freeze({
  identity: path.join(paths.prompts, "base", "IDENTITY.md"),
  style: path.join(paths.prompts, "base", "STYLE.md"),
  lifeTaste: path.join(paths.prompts, "base", "LIFE_TASTE.md"),
  user: path.join(paths.prompts, "base", "USER.md"),
  userTaste: path.join(paths.prompts, "base", "USER_TASTE.md"),
});

const PERSONA_LABELS = Object.freeze({
  identity: "IDENTITY",
  style: "STYLE",
  lifeTaste: "LIFE_TASTE",
  user: "USER",
  userTaste: "USER_TASTE",
});

const PERSONA_KEYS = Object.freeze(Object.keys(PERSONA_LABELS));
const GPT_OMITTED_SECTIONS = Object.freeze({});
const XAI_OMITTED_STYLE_LINE_FRAGMENTS = Object.freeze([
  "松弛、拆短句、口语、碎片化",
]);

export async function loadPersona() {
  const [identity, style, lifeTaste, user, userTaste] = await Promise.all([
    readTextIfExists(PERSONA_FILES.identity),
    readTextIfExists(PERSONA_FILES.style),
    readTextIfExists(PERSONA_FILES.lifeTaste),
    readTextIfExists(PERSONA_FILES.user),
    readTextIfExists(PERSONA_FILES.userTaste),
  ]);
  return {
    files: PERSONA_FILES,
    identity,
    style,
    lifeTaste,
    user,
    userTaste,
  };
}

function resolvePersonaProviderName(options = {}) {
  return String(options?.providerName || options?.provider?.name || "").toLowerCase();
}

function omitMarkdownSections(text, sectionTitles = []) {
  const value = String(text || "");
  const titles = new Set(sectionTitles.map((title) => String(title || "").trim()).filter(Boolean));
  if (!titles.size) return value;
  const lines = value.split(/\r?\n/);
  const kept = [];
  let omitting = false;
  for (const line of lines) {
    const section = line.match(/^##\s+(.+?)\s*$/);
    if (section) omitting = titles.has(section[1].trim());
    if (!omitting) kept.push(line);
  }
  return kept.join("\n").trim();
}

function omitLinesContaining(text, fragments = []) {
  const values = fragments.map((fragment) => String(fragment || "").trim()).filter(Boolean);
  if (!values.length) return String(text || "");
  return String(text || "")
    .split(/\r?\n/)
    .filter((line) => !values.some((fragment) => line.includes(fragment)))
    .join("\n")
    .trim();
}

function personaTextForProvider(text, key, providerName) {
  let value = String(text || "").trim();
  if (providerName === "gpt") value = omitMarkdownSections(value, GPT_OMITTED_SECTIONS[key]).trim();
  if (providerName === "xai-oauth" && key === "style") value = omitLinesContaining(value, XAI_OMITTED_STYLE_LINE_FRAGMENTS).trim();
  return value;
}

export function renderPersonaInstructions(persona = {}, keys = PERSONA_KEYS, options = {}) {
  let selectedKeys = keys;
  let renderOptions = options;
  if (!Array.isArray(selectedKeys)) {
    renderOptions = selectedKeys || {};
    selectedKeys = PERSONA_KEYS;
  }
  const providerName = resolvePersonaProviderName(renderOptions);
  return selectedKeys
    .map((key) => {
      const text = personaTextForProvider(persona?.[key], key, providerName);
      if (!text) return "";
      return `【${PERSONA_LABELS[key] || key}】\n${text}`;
    })
    .filter(Boolean)
    .join("\n\n---\n\n");
}
