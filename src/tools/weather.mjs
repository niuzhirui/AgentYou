import { paths } from "../core/config/project-paths.mjs";
import { buildWeatherData, weatherFallbackText } from "./weather/weather-data.mjs";

export const WEATHER_LOOKUP_CAPABILITY_DESCRIPTORS = [
  {
    id: "weather.lookup",
    owner: "weather",
    title: "Lookup weather",
    description: "读取和早间天气相同数据源的今日或明日天气。",
    visibility: "model",
    sideEffect: "read",
    chat: {
      kind: "simple",
      order: 50,
      brief: "查询天气。用户询问天气/温度等时使用；input.city 和 input.when 写目标地点和时间。",
    },
    inputSchema: {
      type: "object",
      properties: {
        city: { type: "string" },
        mode: { type: "string", enum: ["morning", "night", "today", "tomorrow"] },
        when: { type: "string" },
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "city", "mode", "data"],
      properties: {
        ok: { type: "boolean" },
        city: { type: "string" },
        mode: { type: "string" },
        date: { type: "string" },
        source: { type: "string" },
        summary: { type: "string" },
        data: { type: "object" },
      },
    },
  },
];

export function registerWeatherCapabilities(registry, { config } = {}) {
  if (config?.weather?.enabled === false) return registry;
  registry.register({
    ...WEATHER_LOOKUP_CAPABILITY_DESCRIPTORS[0],
    handler: async ({ input }) => lookupWeather(input, { config }),
  });
  return registry;
}

export async function lookupWeather(input = {}, { config = {}, buildWeatherDataFn = buildWeatherData } = {}) {
  const city = compact(input.city || config?.weather?.city || "北京", 80);
  const mode = normalizeMode(input.mode || input.when);
  const data = await buildWeatherDataFn({
    city,
    mode,
    stateDir: config?.paths?.weatherStateDir || paths.weatherStateDir,
    proxyUrl: config?.proxyUrl || "",
    saveDayData: false,
    amapKey: config?.whereabouts?.amapKey || "",
    amapKeyPath: config?.whereabouts?.amapKeyPath || "",
  });
  return {
    ok: true,
    city: data.city,
    mode,
    date: data.date,
    source: data.source,
    summary: weatherFallbackText(data, mode),
    data,
  };
}

function normalizeMode(value) {
  const text = String(value || "").trim().toLowerCase();
  if (["night", "tomorrow", "明天", "明日"].includes(text) || /明天|明日|tomorrow/.test(text)) return "night";
  return "morning";
}

function compact(value, maxChars) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maxChars ? text.slice(0, maxChars).trim() : text;
}
