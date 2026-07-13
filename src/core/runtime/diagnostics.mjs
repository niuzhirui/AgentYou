import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export function errorDiagnostics(error, { maxStackChars = 4000 } = {}) {
  return {
    name: error?.name || null,
    message: error?.message ? String(error.message) : String(error || ""),
    code: error?.code ?? null,
    status: error?.status ?? error?.statusCode ?? null,
    stack: error?.stack ? String(error.stack).slice(0, maxStackChars) : null,
    cause: error?.cause ? {
      name: error.cause?.name || null,
      message: error.cause?.message ? String(error.cause.message) : String(error.cause),
      code: error.cause?.code ?? null,
      status: error.cause?.status ?? error.cause?.statusCode ?? null,
    } : null,
    details: error?.details ?? null,
  };
}

export async function writeDiagnosticJson(filePath, payload) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(payload, null, 2), "utf8");
  return filePath;
}

export async function writeDiagnosticText(filePath, text) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, String(text || ""), "utf8");
  return filePath;
}
