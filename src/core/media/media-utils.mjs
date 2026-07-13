import path from "node:path";

const EXTENSION_TO_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

export function getMimeFromFilename(filename) {
  return EXTENSION_TO_MIME[path.extname(String(filename || "")).toLowerCase()] || "application/octet-stream";
}

export function isImageMime(mimeType) {
  return String(mimeType || "").toLowerCase().startsWith("image/");
}
