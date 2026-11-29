import { redact } from "./redact";

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Structured JSON logger to stdout. Every payload is redacted; never log request bodies or tokens. */
export function log(level: Level, msg: string, data?: Record<string, unknown>): void {
  const min = (process.env.LOG_LEVEL as Level) ?? "info";
  if (ORDER[level] < (ORDER[min] ?? 20)) return;
  const line = JSON.stringify({
    t: new Date().toISOString(),
    level,
    proc: process.env.TENANTOPS_PROCESS ?? "web",
    msg,
    ...(data ? (redact(data) as Record<string, unknown>) : {}),
  });
  if (level === "error" || level === "warn") process.stderr.write(line + "\n");
  else process.stdout.write(line + "\n");
}
