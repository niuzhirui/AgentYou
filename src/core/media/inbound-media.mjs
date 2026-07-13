import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const MAX_MEDIA_COUNT = 2;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_MEDIA_BYTES = 40 * 1024 * 1024;

const MIME_BY_EXTENSION = new Map([
  [".gif", "image/gif"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
]);

export class InboundMediaError extends Error {
  constructor(message, { statusCode = 400, code = "invalid_media" } = {}) {
    super(message);
    this.name = "InboundMediaError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

function pathInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function sniffImageMime(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer.length >= 6 && ["GIF87a", "GIF89a"].includes(buffer.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return "";
}

async function resolveAllowedRoots(roots) {
  const resolved = [];
  for (const root of Array.isArray(roots) ? roots : []) {
    const value = String(root || "").trim();
    if (!value) continue;
    const real = await fs.realpath(value).catch(() => null);
    if (real && !resolved.includes(real)) resolved.push(real);
  }
  return resolved;
}

async function importOneMedia(raw, { allowedRoots, destinationRoot }) {
  const suppliedPath = String(raw?.mediaPath || raw?.path || "").trim();
  if (!suppliedPath || !path.isAbsolute(suppliedPath)) {
    throw new InboundMediaError("mediaPath must be an absolute path inside an allowed inbound root.", { code: "invalid_media_path" });
  }
  const sourceStat = await fs.lstat(suppliedPath).catch(() => null);
  if (!sourceStat || !sourceStat.isFile()) {
    throw new InboundMediaError("mediaPath must reference an existing regular file.", { code: "invalid_media_file" });
  }
  if (sourceStat.isSymbolicLink()) {
    throw new InboundMediaError("symbolic-link media paths are not allowed.", { code: "media_symlink_rejected" });
  }
  const realPath = await fs.realpath(suppliedPath);
  if (!allowedRoots.some((root) => pathInside(root, realPath))) {
    throw new InboundMediaError("mediaPath is outside the allowed inbound roots.", { code: "media_path_outside_root" });
  }
  const stat = await fs.stat(realPath);
  if (!stat.isFile()) {
    throw new InboundMediaError("mediaPath must reference a regular file.", { code: "invalid_media_file" });
  }
  if (stat.size > MAX_MEDIA_BYTES) {
    throw new InboundMediaError("media file exceeds the 20MB limit.", { statusCode: 413, code: "media_too_large" });
  }
  const buffer = await fs.readFile(realPath);
  const detectedMime = sniffImageMime(buffer);
  const extension = path.extname(realPath).toLowerCase();
  const extensionMime = MIME_BY_EXTENSION.get(extension) || "";
  if (!detectedMime || !extensionMime || detectedMime !== extensionMime) {
    throw new InboundMediaError("media file extension and image content do not match.", { code: "unsupported_media_type" });
  }
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const destinationPath = path.join(destinationRoot, `${sha256}${extension === ".jpeg" ? ".jpg" : extension}`);
  await fs.mkdir(destinationRoot, { recursive: true });
  await fs.writeFile(destinationPath, buffer, { flag: "wx" }).catch((error) => {
    if (error?.code !== "EEXIST") throw error;
  });
  return {
    mediaId: `sha256:${sha256}`,
    sha256,
    bytes: buffer.length,
    mime: detectedMime,
    contentKind: "image",
    deliveryKind: String(raw?.deliveryKind || raw?.deliveryMediaKind || raw?.kind || "image").trim() || "image",
    kind: "image",
    mediaPath: destinationPath,
    source: "inbound-media",
  };
}

export async function importInboundMedia(mediaInputs, {
  allowedRoots = [],
  destinationRoot,
} = {}) {
  const inputs = Array.isArray(mediaInputs) ? mediaInputs : [];
  if (inputs.length > MAX_MEDIA_COUNT) {
    throw new InboundMediaError("at most two media inputs are allowed.", { statusCode: 413, code: "too_many_media_inputs" });
  }
  if (inputs.length === 0) return [];
  const effectiveDestinationRoot = String(destinationRoot || "").trim();
  if (!effectiveDestinationRoot) throw new InboundMediaError("inbound media destination is not configured.", { statusCode: 503, code: "media_destination_unconfigured" });
  const effectiveRoots = await resolveAllowedRoots(allowedRoots);
  if (effectiveRoots.length === 0) throw new InboundMediaError("no allowed inbound media root is available.", { statusCode: 503, code: "media_roots_unconfigured" });
  const imported = [];
  let totalBytes = 0;
  for (const input of inputs) {
    const media = await importOneMedia(input, {
      allowedRoots: effectiveRoots,
      destinationRoot: effectiveDestinationRoot,
    });
    totalBytes += media.bytes;
    if (totalBytes > MAX_TOTAL_MEDIA_BYTES) {
      throw new InboundMediaError("combined media exceeds the 40MB limit.", { statusCode: 413, code: "media_total_too_large" });
    }
    imported.push(media);
  }
  return imported;
}

export const inboundMediaLimits = Object.freeze({
  maxCount: MAX_MEDIA_COUNT,
  maxBytes: MAX_MEDIA_BYTES,
  maxTotalBytes: MAX_TOTAL_MEDIA_BYTES,
});
