import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { readJsonFile, writeJsonFile } from "../../core/storage/text-file.mjs";

const WEATHER_MAP = {
  "113": "晴",
  "116": "局部多云",
  "119": "多云",
  "122": "阴",
  "143": "雾",
  "176": "小雨",
  "179": "雨夹雪",
  "182": "雨夹雪",
  "185": "冻雨",
  "200": "雷雨",
  "227": "吹雪",
  "230": "暴风雪",
  "248": "雾",
  "260": "雾",
  "263": "零星小雨",
  "266": "小雨",
  "281": "冻毛毛雨",
  "284": "冻毛毛雨",
  "293": "零星小雨",
  "296": "小雨",
  "299": "中雨",
  "302": "大雨",
  "305": "阵雨",
  "308": "暴雨",
  "311": "小冻雨",
  "314": "中冻雨",
  "317": "雨夹雪",
  "320": "雨夹雪",
  "323": "零星小雪",
  "326": "小雪",
  "329": "中雪",
  "332": "大雪",
  "335": "暴雪",
  "338": "强降雪",
  "350": "冰粒",
  "353": "阵雨",
  "356": "中雨",
  "359": "大雨",
  "362": "雨夹雪",
  "365": "雨夹雪",
  "368": "阵雪",
  "371": "大雪",
  "374": "冰粒夹雨",
  "377": "冰粒",
  "386": "雷阵雨",
  "389": "强雷雨",
  "392": "雷阵雪",
  "395": "强降雪",
  "0": "晴",
  "1": "大致晴",
  "2": "多云",
  "3": "阴",
  "45": "雾",
  "48": "雾凇",
  "51": "毛毛雨",
  "53": "毛毛雨",
  "55": "浓毛毛雨",
  "56": "冻毛毛雨",
  "57": "强冻毛毛雨",
  "61": "小雨",
  "63": "中雨",
  "65": "大雨",
  "66": "冻雨",
  "67": "强冻雨",
  "71": "小雪",
  "73": "中雪",
  "75": "大雪",
  "77": "雪粒",
  "80": "阵雨",
  "81": "阵雨",
  "82": "强阵雨",
  "85": "阵雪",
  "86": "强阵雪",
  "95": "雷暴",
  "96": "雷暴夹小冰雹",
  "99": "强雷暴夹冰雹",
};

const WIND_DIRS = {
  N: "北风",
  NNE: "东北偏北风",
  NE: "东北风",
  ENE: "东北偏东风",
  E: "东风",
  ESE: "东南偏东风",
  SE: "东南风",
  SSE: "东南偏南风",
  S: "南风",
  SSW: "西南偏南风",
  SW: "西南风",
  WSW: "西南偏西风",
  W: "西风",
  WNW: "西北偏西风",
  NW: "西北风",
  NNW: "西北偏北风",
};

const EN_CONDITION_MAP = {
  "clear": "晴",
  "sunny": "晴",
  "partly cloudy": "局部多云",
  "cloudy": "多云",
  "overcast": "阴",
  "mist": "薄雾",
  "fog": "雾",
  "freezing fog": "冻雾",
  "smoky haze": "霾",
  "haze": "霾",
  "patchy rain nearby": "局部有雨",
  "patchy light drizzle": "零星毛毛雨",
  "light drizzle": "小毛毛雨",
  "light rain": "小雨",
  "moderate rain": "中雨",
  "heavy rain": "大雨",
  "light snow": "小雪",
  "moderate snow": "中雪",
  "heavy snow": "大雪",
  "thundery outbreaks possible": "可能有雷雨",
  "thundery outbreaks in nearby": "附近有雷雨",
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function execFileText(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      windowsHide: true,
      timeout: options.timeoutMs || 20_000,
      maxBuffer: 5 * 1024 * 1024,
      encoding: "utf8",
    }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr;
        error.stdout = stdout;
        reject(error);
        return;
      }
      resolve(String(stdout || ""));
    });
  });
}

function normalizeCondition(code, fallback = "") {
  const raw = String(code ?? "").trim();
  if (raw && WEATHER_MAP[raw]) return WEATHER_MAP[raw];
  const text = String(fallback || "").trim();
  const english = EN_CONDITION_MAP[text.toLowerCase()];
  if (english) return english;
  if (text && !text.includes("天气码") && !text.includes("编码")) return text;
  if (raw) return /^\d+$/.test(raw) ? "有降水" : "天气一般";
  return text || "天气一般";
}

function windLevel(kph) {
  const scale = [
    [1, "0级"],
    [5, "1级"],
    [11, "2级"],
    [19, "3级"],
    [28, "4级"],
    [38, "5级"],
    [49, "6级"],
    [61, "7级"],
    [74, "8级"],
    [88, "9级"],
    [102, "10级"],
    [117, "11级"],
  ];
  for (const [upper, label] of scale) {
    if (kph < upper) return label;
  }
  return "12级";
}

function aqiText(aqi) {
  if (aqi === null || aqi === undefined) return "空气质量暂无可靠数据";
  if (aqi <= 50) return "空气质量优";
  if (aqi <= 100) return "空气质量良";
  if (aqi <= 150) return "空气质量轻度污染";
  if (aqi <= 200) return "空气质量中度污染";
  if (aqi <= 300) return "空气质量重度污染";
  return "空气质量严重污染";
}

function cleanText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function weatherLocationCandidates(city, location = {}) {
  location = location || {};
  const geocode = location?.geocode || {};
  return [
    geocode.adcode,
    location?.adcode,
    city,
    location?.city,
    geocode.city,
    geocode.district,
    geocode.province,
    geocode.formattedAddress,
    location?.placeText,
  ].map(cleanText).filter(Boolean);
}

function coordinateFromLocation(location = {}) {
  location = location || {};
  const lat = Number(location.latitude ?? location.geocode?.amapObservation?.latitude);
  const lon = Number(location.longitude ?? location.geocode?.amapObservation?.longitude);
  if (Number.isFinite(lat) && Number.isFinite(lon)) return { latitude: lat, longitude: lon };
  return { latitude: null, longitude: null };
}

export function weatherQueryFromLocation(city, location = {}) {
  const candidates = weatherLocationCandidates(city, location)
    .filter((candidate) => !/^\d{6}$/.test(candidate));
  return candidates[0] || "";
}

export function amapAdcodeFromLocation(city, location = {}) {
  for (const candidate of weatherLocationCandidates(city, location)) {
    if (/^\d{6}$/.test(candidate)) return candidate;
  }
  return "";
}

function normalizeAmapWindDir(value) {
  const text = cleanText(value);
  if (!text || text === "无风向") return "无持续风向";
  return text.endsWith("风") ? text : `${text}风`;
}

function normalizeAmapWindLevel(value) {
  const text = cleanText(value);
  if (!text) return "风力暂无";
  return text.endsWith("级") ? text : `${text}级`;
}

async function readAmapWeatherKey({ amapKey = "", amapKeyPath = "" } = {}) {
  const direct = cleanText(amapKey);
  if (direct) return direct;
  const keyPath = cleanText(amapKeyPath);
  if (!keyPath) return "";
  return (await readFile(keyPath, "utf8")).trim();
}

async function fetchAmapAdcode({ city, location, key, proxyUrl }) {
  const direct = amapAdcodeFromLocation(city, location);
  if (direct) return direct;
  const address = weatherQueryFromLocation(city, location);
  if (!address) return "";
  const url = `https://restapi.amap.com/v3/geocode/geo?key=${encodeURIComponent(key)}&address=${encodeURIComponent(address)}&output=json`;
  let payload;
  try {
    payload = await fetchJson(url, { proxyUrl });
  } catch (error) {
    const message = String(error?.message || error).replaceAll(key, "[redacted]");
    throw new Error(`AMap geocode request failed: ${message}`);
  }
  if (String(payload.status) !== "1") throw new Error(`AMap geocode failed: ${payload.info || payload.infocode || "unknown"}`);
  const adcode = cleanText(payload.geocodes?.[0]?.adcode);
  return /^\d{6}$/.test(adcode) ? adcode : "";
}

async function fetchJsonRaw(url, { timeoutMs = 20_000, proxyUrl = "" } = {}) {
  const curlArgs = ["-sL", "--max-time", String(Math.ceil(timeoutMs / 1000))];
  if (proxyUrl) curlArgs.push("--proxy", proxyUrl);
  curlArgs.push(url);
  try {
    const stdout = (await execFileText("curl.exe", curlArgs, { timeoutMs: timeoutMs + 2_000 })).trim();
    if (stdout) return JSON.parse(stdout);
  } catch {}

  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const raw = await res.text();
  if (!res.ok) throw new Error(`${url} HTTP ${res.status}: ${raw.slice(0, 200)}`);
  return JSON.parse(raw);
}

async function fetchJson(url, options = {}) {
  const attempts = Math.max(1, Number.parseInt(options.attempts ?? 3, 10));
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fetchJsonRaw(url, options);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep([0, 2_000, 5_000][attempt] || 5_000);
    }
  }
  throw lastError;
}

async function fetchAmapDaily({ city, mode, proxyUrl, amapKey, amapKeyPath, location }) {
  const offset = mode === "night" ? 1 : 0;
  const key = await readAmapWeatherKey({ amapKey, amapKeyPath });
  if (!key) throw new Error("AMap weather key is missing");
  const adcode = await fetchAmapAdcode({ city, location, key, proxyUrl });
  if (!adcode) throw new Error(`No AMap adcode for city: ${city}`);
  const url = `https://restapi.amap.com/v3/weather/weatherInfo?key=${encodeURIComponent(key)}&city=${encodeURIComponent(adcode)}&extensions=all&output=json`;
  let payload;
  try {
    payload = await fetchJson(url, { proxyUrl });
  } catch (error) {
    const message = String(error?.message || error).replaceAll(key, "[redacted]");
    throw new Error(`AMap weather request failed: ${message}`);
  }
  if (String(payload.status) !== "1") throw new Error(`AMap weather failed: ${payload.info || payload.infocode || "unknown"}`);
  const forecast = payload.forecasts?.[0];
  const cast = forecast?.casts?.[offset] || forecast?.casts?.[0];
  if (!cast) throw new Error(`AMap returned no daily weather for offset ${offset}`);
  const condition = cleanText(cast.dayweather) === cleanText(cast.nightweather)
    ? cleanText(cast.dayweather)
    : [cast.dayweather, cast.nightweather].map(cleanText).filter(Boolean).join("转");
  const coords = coordinateFromLocation(location);
  return {
    source: "amap",
    city,
    cityQuery: cleanText(forecast.city) || adcode,
    adcode,
    latitude: coords.latitude,
    longitude: coords.longitude,
    date: cleanText(cast.date),
    condition: normalizeCondition("", condition),
    tempMaxC: Math.round(Number(cast.daytemp ?? cast.daytemp_float ?? 0)),
    tempMinC: Math.round(Number(cast.nighttemp ?? cast.nighttemp_float ?? 0)),
    windKph: null,
    windDir: normalizeAmapWindDir(cast.daywind),
    windLevel: normalizeAmapWindLevel(cast.daypower),
    rainProbPct: null,
    aqi: null,
    aqiText: aqiText(null),
  };
}

async function fetchWttrDaily({ city, mode, proxyUrl, location }) {
  const offset = mode === "night" ? 1 : 0;
  const query = weatherQueryFromLocation(city, location);
  if (!query) throw new Error("No wttr query for weather location");
  const url = `https://wttr.in/${encodeURIComponent(query)}?format=j1`;
  const payload = await fetchJson(url, { proxyUrl });
  const daily = payload.weather?.[offset];
  if (!daily) throw new Error(`wttr.in returned no daily weather for offset ${offset}`);
  const hourly = Array.isArray(daily.hourly) ? daily.hourly : [];
  const midday = hourly[Math.min(hourly.length - 1, 4)] || hourly[0] || {};
  const rainProbPct = Math.max(...hourly.map((item) => Number.parseInt(item.chanceofrain || "0", 10)).filter(Number.isFinite), 0);
  const weatherDesc = midday.weatherDesc?.[0]?.value || daily.hourly?.[0]?.weatherDesc?.[0]?.value || "";
  const windKph = Math.round(Number(midday.windspeedKmph || 0));
  const coords = coordinateFromLocation(location);
  return {
    source: "wttr.in",
    city,
    cityQuery: query,
    latitude: coords.latitude,
    longitude: coords.longitude,
    date: daily.date,
    condition: normalizeCondition(midday.weatherCode, weatherDesc),
    tempMaxC: Math.round(Number(daily.maxtempC || 0)),
    tempMinC: Math.round(Number(daily.mintempC || 0)),
    windKph,
    windDir: WIND_DIRS[midday.winddir16Point] || String(midday.winddir16Point || ""),
    windLevel: windLevel(windKph),
    rainProbPct,
    aqi: null,
    aqiText: aqiText(null),
  };
}

async function fetchWeatherBySources({ city, mode, proxyUrl, amapKey, amapKeyPath, location }) {
  const errors = [];
  for (const getter of [fetchAmapDaily, fetchWttrDaily]) {
    try {
      return await getter({ city, mode, proxyUrl, amapKey, amapKeyPath, location });
    } catch (error) {
      errors.push(`${getter.name}: ${error?.message || error}`);
    }
  }
  throw new Error(errors.join("; "));
}

async function loadSavedDay(stateDir, date) {
  return readJsonFile(path.join(stateDir, "daily", `${date}.json`), null);
}

async function saveDay(stateDir, data) {
  await mkdir(path.join(stateDir, "daily"), { recursive: true });
  await writeJsonFile(path.join(stateDir, "daily", `${data.date}.json`), data);
}

function previousDateKey(dateText) {
  const [year, month, day] = String(dateText || "").split("-").map((part) => Number.parseInt(part, 10));
  if (!year || !month || !day) return "";
  return new Date(Date.UTC(year, month - 1, day) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export async function buildWeatherData({
  city = "北京",
  mode,
  stateDir,
  proxyUrl = "",
  saveDayData = true,
  amapKey = "",
  amapKeyPath = "",
  location = null,
}) {
  const data = await fetchWeatherBySources({ city, mode, proxyUrl, amapKey, amapKeyPath, location });
  const compareDate = previousDateKey(data.date);
  const compare = await loadSavedDay(stateDir, compareDate);
  data.compareLabel = mode === "morning" ? "昨天" : "今天";
  data.compareDate = compareDate;
  data.compareAvailable = Boolean(compare && compare.city === data.city);
  data.compare = data.compareAvailable ? {
    date: compare.date,
    tempMaxC: compare.tempMaxC,
    tempMinC: compare.tempMinC,
    condition: compare.condition,
    windLevel: compare.windLevel,
    aqiText: compare.aqiText,
    tempMaxDeltaC: data.tempMaxC - compare.tempMaxC,
    tempMinDeltaC: data.tempMinC - compare.tempMinC,
  } : null;
  if (mode === "morning" && saveDayData) await saveDay(stateDir, data);
  return data;
}

export function weatherFallbackText(data, mode) {
  const when = mode === "morning" ? "今天" : "明天";
  const lines = [`${data.city}${when}${data.condition}，${data.tempMinC}~${data.tempMaxC}°C。`];
  if (data.compare) {
    lines.push(`最高比${data.compareLabel}${data.compare.tempMaxDeltaC >= 0 ? "+" : ""}${data.compare.tempMaxDeltaC}°C，最低比${data.compareLabel}${data.compare.tempMinDeltaC >= 0 ? "+" : ""}${data.compare.tempMinDeltaC}°C，${data.windDir}${data.windLevel}，${data.aqiText}。`);
  } else {
    lines.push(`${data.windDir}${data.windLevel}，${data.aqiText}。`);
  }
  return lines.join("\n");
}

export function weatherSourceFailureText(mode) {
  return mode === "morning"
    ? "早安。天气源这会儿拿不到可靠数据，我不编今天的天气。\n\n你出门前看一眼手机自带天气，今天这条先按官方天气走。"
    : "今晚天气源这会儿拿不到可靠数据，我不编明天的天气。\n\n你睡前或者明早出门前看一眼官方天气，别按我这边猜。";
}
