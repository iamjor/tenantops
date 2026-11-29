const SENSITIVE_KEY =
  /(pass(word)?|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|credential|totp|seed|recovery|session)/i;
const BEARER = /Bearer\s+[A-Za-z0-9._~+/-]+=*/g;
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const KEY_LIKE =
  /\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|sk-ant-[A-Za-z0-9_-]{12,}|tok_mcp_[A-Za-z0-9_-]{12,})\b/g;

/** Removes secrets from strings destined for logs, audit details or job events. */
export function redactString(s: string, max = 2000): string {
  const out = s
    .replace(BEARER, "Bearer [redacted]")
    .replace(JWT, "[redacted-jwt]")
    .replace(KEY_LIKE, "[redacted-key]");
  return out.length > max ? `${out.slice(0, max)}...[truncated]` : out;
}

/** Deep-redacts an object: sensitive keys are replaced, strings are scrubbed, depth and size bounded. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth-limit]";
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => redact(v, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
      out[k] = SENSITIVE_KEY.test(k) ? "[redacted]" : redact(v, depth + 1);
    }
    return out;
  }
  return String(value);
}
