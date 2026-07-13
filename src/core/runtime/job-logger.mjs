import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

function localDayKey(date = new Date(), timeZone = "Asia/Shanghai") {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

export class JobLogger {
  constructor({ logsDir, jobId }) {
    this.logsDir = logsDir;
    this.jobId = jobId;
  }

  async event(type, details = {}) {
    const now = new Date();
    const entry = {
      ts: now.toISOString(),
      jobId: this.jobId,
      type,
      ...details,
    };
    await mkdir(this.logsDir, { recursive: true });
    const filePath = path.join(this.logsDir, `${localDayKey(now)}.jsonl`);
    await appendFile(filePath, `${JSON.stringify(entry)}\n`, "utf8");
    return entry;
  }
}
