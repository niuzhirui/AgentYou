import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { paths } from "../../../core/config/project-paths.mjs";
import { readJsonIfExists, writeJsonFile } from "../../../core/storage/text-file.mjs";

const DEFAULT_STATE = {
  version: 1,
  observations: [],
  currentStay: null,
  snapshot: null,
  lastUpdatedAt: null,
};

const DEFAULT_CONTEXT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const AMAP_BASE_URL = "https://restapi.amap.com";

const DEFAULT_CITY_REGIONS = [
  {
    city: "北京",
    minLatitude: 39.4,
    maxLatitude: 41.1,
    minLongitude: 115.4,
    maxLongitude: 117.6,
  },
];

function numberOrNull(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeWifiSsid(value) {
  const text = String(value || "").trim().replace(/^"(.*)"$/, "$1").trim();
  if (!text || /^%[a-zA-Z0-9_()]+$/.test(text) || text === "<unknown ssid>" || text === "unknown") return "";
  return text;
}

function normalizeWifiSsids(value) {
  const values = Array.isArray(value) ? value : [value];
  return values.map(normalizeWifiSsid).filter(Boolean);
}

function normalizeTimestamp(value, now = new Date()) {
  const numeric = numberOrNull(value);
  if (numeric != null) {
    const ms = numeric > 10_000_000_000 ? numeric : numeric * 1000;
    const date = new Date(ms);
    if (Number.isFinite(date.getTime())) return date.toISOString();
  }
  const parsed = Date.parse(String(value || ""));
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  return now.toISOString();
}

function sanitizeObservation(payload = {}, now = new Date()) {
  const latitude = numberOrNull(payload.latitude ?? payload.lat);
  const longitude = numberOrNull(payload.longitude ?? payload.lon ?? payload.lng);
  if (latitude == null || longitude == null) throw new Error("latitude and longitude are required");
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    throw new Error("latitude or longitude is out of range");
  }
  return {
    at: normalizeTimestamp(payload.timestamp ?? payload.at ?? payload.time, now),
    latitude,
    longitude,
    accuracy: numberOrNull(payload.accuracy),
    source: String(payload.source || "unknown").slice(0, 80),
    wifiSsid: normalizeWifiSsid(payload.wifiSsid ?? payload.wifiSSID ?? payload.ssid),
  };
}

function distanceMeters(left, right) {
  const radius = 6_371_000;
  const lat1 = left.latitude * Math.PI / 180;
  const lat2 = right.latitude * Math.PI / 180;
  const deltaLat = (right.latitude - left.latitude) * Math.PI / 180;
  const deltaLon = (right.longitude - left.longitude) * Math.PI / 180;
  const a = Math.sin(deltaLat / 2) ** 2
    + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
  return radius * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function inBounds(observation, bounds) {
  return observation.latitude >= bounds.minLatitude
    && observation.latitude <= bounds.maxLatitude
    && observation.longitude >= bounds.minLongitude
    && observation.longitude <= bounds.maxLongitude;
}

function normalizeCityRegions(config = {}) {
  if (Array.isArray(config.cityRegions) && config.cityRegions.length) return config.cityRegions;
  if (config.beijingBounds) return [{ city: "北京", ...config.beijingBounds }];
  return DEFAULT_CITY_REGIONS;
}

function resolveCity(observation, config = {}) {
  for (const region of normalizeCityRegions(config)) {
    if (!region?.city) continue;
    if (inBounds(observation, region)) {
      return {
        city: String(region.city),
        source: "configured-region",
      };
    }
  }
  return {
    city: String(config.defaultCity || "未知"),
    source: "unknown",
  };
}

function normalizeKnownPlaces(places = {}) {
  return Object.entries(places || {})
    .map(([tag, place]) => ({
      tag,
      label: String(place?.label || tag),
      latitude: numberOrNull(place?.latitude ?? place?.lat),
      longitude: numberOrNull(place?.longitude ?? place?.lon ?? place?.lng),
      radiusMeters: Math.max(1, numberOrNull(place?.radiusMeters ?? place?.radius) || 250),
      coordinateSystem: String(place?.coordinateSystem || "gps").toLowerCase(),
      wifiSsids: normalizeWifiSsids(place?.wifiSsids || place?.wifiSsid || place?.ssid),
    }))
    .filter((place) => place.latitude != null && place.longitude != null);
}

async function readKnownPlacesFile(filePath = paths.whereaboutsKnownPlaces) {
  const value = await readJsonIfExists(filePath, {});
  if (value?.places && typeof value.places === "object" && !Array.isArray(value.places)) return value.places;
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  return {};
}

async function withRuntimeKnownPlaces(config = {}) {
  const runtimePlaces = await readKnownPlacesFile(config.knownPlacesPath || paths.whereaboutsKnownPlaces);
  return {
    ...config,
    knownPlaces: {
      ...(config.knownPlaces || {}),
      ...runtimePlaces,
    },
  };
}

function resolvePlace(observation, config = {}, geocode = null) {
  const places = normalizeKnownPlaces(config.knownPlaces);
  const wifiMatches = observation.wifiSsid
    ? places.filter((place) => place.wifiSsids.includes(observation.wifiSsid))
    : [];
  if (wifiMatches.length === 1) {
    const [place] = wifiMatches;
    return {
      tag: place.tag,
      label: place.label,
      distanceMeters: null,
      matchedBy: "wifi",
    };
  }
  let nearestWifiMatch = null;
  for (const place of wifiMatches) {
    const basis = place.coordinateSystem === "amap" ? (geocode?.amapObservation || observation) : observation;
    const meters = distanceMeters(basis, place);
    if (!nearestWifiMatch || meters < nearestWifiMatch.rawDistanceMeters) {
      nearestWifiMatch = {
        tag: place.tag,
        label: place.label,
        distanceMeters: Math.round(meters),
        matchedBy: "wifi",
        rawDistanceMeters: meters,
      };
    }
  }
  if (nearestWifiMatch) {
    const { rawDistanceMeters, ...match } = nearestWifiMatch;
    return match;
  }
  let nearestLocationMatch = null;
  for (const place of places) {
    const basis = place.coordinateSystem === "amap" ? geocode?.amapObservation : observation;
    if (!basis) continue;
    const meters = distanceMeters(basis, place);
    if (meters <= place.radiusMeters) {
      const match = {
        tag: place.tag,
        label: place.label,
        distanceMeters: Math.round(meters),
        matchedBy: "location",
      };
      if (!nearestLocationMatch || meters < nearestLocationMatch.rawDistanceMeters) {
        nearestLocationMatch = { ...match, rawDistanceMeters: meters };
      }
    }
  }
  if (nearestLocationMatch) {
    const { rawDistanceMeters, ...match } = nearestLocationMatch;
    return match;
  }
  return { tag: "unknown", label: "未知位置", distanceMeters: null };
}

function arrayFirst(value) {
  if (Array.isArray(value)) return value[0] || "";
  return value || "";
}

function splitAmapLocation(value) {
  const [lon, lat] = String(value || "").split(",").map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { latitude: lat, longitude: lon };
}

function normalizeAmapList(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function cityFromAmapComponent(component = {}) {
  const normalize = (value) => String(value || "").trim().replace(/市$/, "");
  const city = normalize(arrayFirst(component.city));
  if (city) return city;
  const province = String(arrayFirst(component.province)).trim();
  return province.endsWith("市") ? normalize(province) : "";
}

function fallbackAreaName(component = {}) {
  const parts = [
    arrayFirst(component.district),
    arrayFirst(component.township),
    component.streetNumber?.street,
    component.streetNumber?.number,
  ].map((part) => String(part || "").trim()).filter(Boolean);
  return parts.join("");
}

function buildReverseGeocodeSummary(regeo, amapLocation) {
  const regeocode = regeo?.regeocode || {};
  const component = regeocode.addressComponent || {};
  const aois = normalizeAmapList(regeocode.aois);
  const pois = normalizeAmapList(regeocode.pois);
  const aoiName = String(aois[0]?.name || "").trim();
  const poiName = String(pois[0]?.name || "").trim();
  const city = cityFromAmapComponent(component);
  return {
    amapLocation,
    amapObservation: splitAmapLocation(amapLocation),
    city,
    adcode: String(arrayFirst(component.adcode)).trim(),
    citycode: String(arrayFirst(component.citycode)).trim(),
    province: String(arrayFirst(component.province)).trim(),
    district: String(arrayFirst(component.district)).trim(),
    township: String(arrayFirst(component.township)).trim(),
    aoiName,
    poiName,
    areaName: aoiName || poiName || fallbackAreaName(component) || String(regeocode.formatted_address || "").trim(),
    formattedAddress: String(regeocode.formatted_address || "").trim(),
  };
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

async function readAmapKey(config = {}) {
  const direct = String(config.amapKey || "").trim();
  if (direct) return direct;
  const keyPath = String(config.amapKeyPath || "").trim();
  if (!keyPath) return "";
  return (await readFile(keyPath, "utf8")).trim();
}

async function amapJson(pathname, params, { proxyUrl = "", fetchFn = fetch } = {}) {
  const url = new URL(pathname, AMAP_BASE_URL);
  for (const [key, value] of Object.entries(params)) {
    if (value != null && value !== "") url.searchParams.set(key, String(value));
  }
  if (proxyUrl && fetchFn === fetch) {
    const curlArgs = ["-sL", "--max-time", "20", "--proxy", proxyUrl, url.toString()];
    try {
      const raw = (await execFileText("curl.exe", curlArgs, { timeoutMs: 22_000 })).trim();
      if (raw) {
        const data = JSON.parse(raw);
        if (String(data.status) !== "1") throw new Error(`amap api failed: ${data.info || data.infocode || "unknown"}`);
        return data;
      }
    } catch {}
  }
  const response = await fetchFn(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`amap request failed: ${response.status}`);
  const data = await response.json();
  if (String(data.status) !== "1") throw new Error(`amap api failed: ${data.info || data.infocode || "unknown"}`);
  return data;
}

async function reverseGeocodeObservation(observation, {
  config = {},
  fetchFn = fetch,
} = {}) {
  const key = await readAmapKey(config);
  if (!key) return null;
  const proxyUrl = config.proxyUrl || "";
  const converted = await amapJson("/v3/assistant/coordinate/convert", {
    key,
    locations: `${observation.longitude},${observation.latitude}`,
    coordsys: "gps",
    output: "json",
  }, { proxyUrl, fetchFn });
  const amapLocation = String(converted.locations || "").trim();
  if (!amapLocation) return null;
  const regeo = await amapJson("/v3/geocode/regeo", {
    key,
    location: amapLocation,
    extensions: "all",
    radius: config.amapRegeoRadiusMeters || 300,
    roadlevel: 0,
    homeorcorp: 2,
    output: "json",
  }, { proxyUrl, fetchFn });
  return buildReverseGeocodeSummary(regeo, amapLocation);
}

function updateStay({ previousStay, observation, place, stayRadiusMeters }) {
  if (!previousStay) {
    return {
      startedAt: observation.at,
      lastSeenAt: observation.at,
      latitude: observation.latitude,
      longitude: observation.longitude,
      count: 1,
      placeTag: place.tag,
      placeLabel: place.label,
    };
  }
  const movedMeters = distanceMeters(previousStay, observation);
  const samePlace = previousStay.placeTag !== "unknown" && previousStay.placeTag === place.tag;
  if ((previousStay.placeTag === "home" || previousStay.placeTag === "work") && place.tag === "unknown") {
    return {
      startedAt: observation.at,
      lastSeenAt: observation.at,
      latitude: observation.latitude,
      longitude: observation.longitude,
      count: 1,
      placeTag: place.tag,
      placeLabel: place.label,
    };
  }
  if (samePlace || movedMeters <= stayRadiusMeters) {
    const count = Number(previousStay.count || 1) + 1;
    return {
      ...previousStay,
      lastSeenAt: observation.at,
      latitude: ((previousStay.latitude * (count - 1)) + observation.latitude) / count,
      longitude: ((previousStay.longitude * (count - 1)) + observation.longitude) / count,
      count,
      placeTag: place.tag !== "unknown" ? place.tag : previousStay.placeTag,
      placeLabel: place.tag !== "unknown" ? place.label : previousStay.placeLabel,
    };
  }
  return {
    startedAt: observation.at,
    lastSeenAt: observation.at,
    latitude: observation.latitude,
    longitude: observation.longitude,
    count: 1,
    placeTag: place.tag,
    placeLabel: place.label,
  };
}

function buildSnapshot({ observation, stay, place, geocode = null, config = {} }) {
  const fallbackCity = resolveCity(observation, config);
  const cityName = geocode?.city || fallbackCity.city;
  const citySource = geocode?.city ? "amap-regeo" : fallbackCity.source;
  const stayStartedMs = Date.parse(stay.startedAt);
  const seenMs = Date.parse(observation.at);
  const stayDurationMinutes = Number.isFinite(stayStartedMs) && Number.isFinite(seenMs)
    ? Math.max(0, Math.round((seenMs - stayStartedMs) / 60000))
    : 0;
  const placeTag = place.tag !== "unknown" ? place.tag : stay.placeTag;
  const placeLabel = place.tag !== "unknown" ? place.label : null;
  const areaName = geocode?.areaName || "";
  const locationText = placeLabel || (cityName === "北京" ? areaName : [cityName, areaName].filter(Boolean).join("，")) || stay.placeLabel || "未知位置";
  return {
    lastSeenAt: observation.at,
    city: cityName,
    citySource,
    isInBeijing: cityName === "北京",
    placeTag,
    placeText: locationText,
    state: "staying",
    stayStartedAt: stay.startedAt,
    stayDurationMinutes,
    accuracy: observation.accuracy,
    source: observation.source,
    wifiSsid: observation.wifiSsid || "",
    placeMatchedBy: place.matchedBy || null,
    geocode: geocode ? {
      provider: "amap",
      amapLocation: geocode.amapLocation,
      amapObservation: geocode.amapObservation,
      adcode: geocode.adcode,
      citycode: geocode.citycode,
      province: geocode.province,
      district: geocode.district,
      township: geocode.township,
      aoiName: geocode.aoiName,
      poiName: geocode.poiName,
      areaName: geocode.areaName,
      formattedAddress: geocode.formattedAddress,
    } : null,
  };
}

function placeChangeText(previousTag, currentTag) {
  if (previousTag === currentTag) return null;
  if (currentTag === "work") return "刚到公司";
  if (currentTag === "home") return "刚到家";
  if (previousTag === "work") return "刚离开公司";
  if (previousTag === "home") return "刚离开家";
  return null;
}

function attachPlaceChange(snapshot, previousSnapshot) {
  if (!previousSnapshot) return snapshot;
  const previousTag = previousSnapshot?.placeTag || "unknown";
  const currentTag = snapshot?.placeTag || "unknown";
  const text = placeChangeText(previousTag, currentTag);
  return text ? { ...snapshot, placeChange: { text, from: previousTag, to: currentTag } } : snapshot;
}

export function locationTriggerFromSnapshot(snapshot) {
  const change = snapshot?.placeChange || null;
  if (!change) return "";
  if (change.to === "home") return "enter:home";
  if (change.from === "home") return "leave:home";
  if (change.to === "work") return "enter:work";
  if (change.from === "work") return "leave:work";
  return "";
}

export async function readWhereaboutsState({ statePath = paths.whereaboutsState } = {}) {
  return await readJsonIfExists(statePath, DEFAULT_STATE);
}

function snapshotAgeMs(snapshot, now = new Date()) {
  const seenMs = Date.parse(snapshot?.lastSeenAt || "");
  if (!Number.isFinite(seenMs)) return null;
  return Math.max(0, now.getTime() - seenMs);
}

function minuteText(value) {
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes < 0) return "未知";
  if (minutes < 60) return `${Math.round(minutes)}分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  return rest ? `${hours}小时${rest}分钟` : `${hours}小时`;
}

export async function readCurrentWhereabouts({
  config = {},
  statePath = config.statePath || paths.whereaboutsState,
  maxAgeMs = config.contextMaxAgeMs || DEFAULT_CONTEXT_MAX_AGE_MS,
  now = new Date(),
} = {}) {
  if (config.enabled === false) return { snapshot: null, isFresh: false, ageMinutes: null };
  const state = await readWhereaboutsState({ statePath });
  const snapshot = state?.snapshot || null;
  const ageMs = snapshotAgeMs(snapshot, now);
  const isFresh = snapshot && ageMs != null && ageMs <= maxAgeMs;
  return {
    snapshot,
    isFresh,
    ageMinutes: ageMs == null ? null : Math.round(ageMs / 60000),
  };
}

export async function readLastWhereaboutsCity({
  config = {},
  statePath = config.statePath || paths.whereaboutsState,
} = {}) {
  if (config.enabled === false) return null;
  const state = await readWhereaboutsState({ statePath });
  const city = String(state?.snapshot?.city || "").trim();
  return city && city !== "未知" ? city : null;
}

export async function readLastWhereaboutsWeatherLocation({
  config = {},
  statePath = config.statePath || paths.whereaboutsState,
} = {}) {
  if (config.enabled === false) return null;
  const state = await readWhereaboutsState({ statePath });
  const snapshot = state?.snapshot || null;
  const city = String(snapshot?.city || "").trim();
  if (!city || city === "未知") return null;
  const latitude = numberOrNull(snapshot?.geocode?.amapObservation?.latitude ?? state?.currentStay?.latitude);
  const longitude = numberOrNull(snapshot?.geocode?.amapObservation?.longitude ?? state?.currentStay?.longitude);
  return {
    city,
    latitude,
    longitude,
    placeTag: snapshot.placeTag || null,
    placeText: snapshot.placeText || "",
    geocode: snapshot.geocode || null,
  };
}

export function renderWhereaboutsContext(current) {
  const snapshot = current?.snapshot;
  if (!snapshot || !current?.isFresh) return "无";
  const lines = [
    "当前用户所在位置，用于辅助判断用户当前状态。",
    `当前用户准确所在位置：${snapshot.placeText || "未知位置"}`,
  ];
  if (snapshot.placeChange?.text) {
    lines.push(`变化：${snapshot.placeChange.text}`);
  } else if (snapshot.state === "staying") {
    lines.push(`停留：约${minuteText(snapshot.stayDurationMinutes)}`);
  }
  return lines.join("\n");
}

export async function ingestWhereabouts(payload, {
  config = {},
  statePath = config.statePath || paths.whereaboutsState,
  now = new Date(),
  fetchFn = fetch,
} = {}) {
  const effectiveConfig = await withRuntimeKnownPlaces(config);
  const observation = sanitizeObservation(payload, now);
  const state = await readWhereaboutsState({ statePath });
  const maxObservations = Math.max(1, Number(effectiveConfig.maxObservations || 1000));
  const stayRadiusMeters = Math.max(1, Number(effectiveConfig.stayRadiusMeters || 200));
  let geocode = null;
  try {
    geocode = await reverseGeocodeObservation(observation, { config: effectiveConfig, fetchFn });
  } catch {
    geocode = null;
  }
  const place = resolvePlace(observation, effectiveConfig, geocode);
  const currentStay = updateStay({
    previousStay: state.currentStay,
    observation,
    place,
    stayRadiusMeters,
  });
  const snapshot = attachPlaceChange(
    buildSnapshot({ observation, stay: currentStay, place, geocode, config: effectiveConfig }),
    state.snapshot,
  );
  const nextState = {
    version: 1,
    observations: [...(Array.isArray(state.observations) ? state.observations : []), observation].slice(-maxObservations),
    currentStay,
    snapshot,
    lastUpdatedAt: observation.at,
  };
  await writeJsonFile(statePath, nextState);
  const locationTrigger = locationTriggerFromSnapshot(snapshot);
  return {
    ok: true,
    accepted: true,
    snapshot,
    locationEvent: locationTrigger ? {
      trigger: locationTrigger,
      placeChange: snapshot.placeChange,
    } : null,
  };
}
