import { config } from "../config";
import { DomainError } from "../errors";

/**
 * Outbound endpoint policy for AI providers (SSRF and credential-exfiltration defence).
 * Public providers: HTTPS to the vendor host only. Ollama/internal gateways: only host:port
 * pairs an operator listed in AI_ALLOWED_PRIVATE_ENDPOINTS. Redirects are never followed.
 */
export const PUBLIC_HOSTS: Record<string, { default: string; hosts: string[] }> = {
  anthropic: { default: "https://api.anthropic.com", hosts: ["api.anthropic.com"] },
  openai: { default: "https://api.openai.com/v1", hosts: ["api.openai.com"] },
  openrouter: { default: "https://openrouter.ai/api/v1", hosts: ["openrouter.ai"] },
  gemini: {
    default: "https://generativelanguage.googleapis.com",
    hosts: ["generativelanguage.googleapis.com"],
  },
};

export function resolveEndpoint(provider: string, baseUrl: string | null | undefined): string {
  if (provider === "test") return "test://local";
  if (provider === "ollama") {
    if (!baseUrl) throw new DomainError("validation_failed", "endpoint_required", { field: "baseUrl" });
    let u: URL;
    try {
      u = new URL(baseUrl);
    } catch {
      throw new DomainError("validation_failed", "invalid_endpoint", { field: "baseUrl" });
    }
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash)
      throw new DomainError("validation_failed", "invalid_endpoint", { field: "baseUrl" });
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    const hostPort = `${u.hostname.toLowerCase()}:${port}`;
    if (!config().aiAllowedPrivateEndpoints.includes(hostPort))
      throw new DomainError("validation_failed", "endpoint_not_allowed", {
        field: "baseUrl",
        reason: "endpoint_not_allowed",
      });
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/$/, "")}`;
  }
  const p = PUBLIC_HOSTS[provider];
  if (!p) throw new DomainError("validation_failed", "unknown_provider");
  if (!baseUrl) return p.default;
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new DomainError("validation_failed", "invalid_endpoint", { field: "baseUrl" });
  }
  if (
    u.protocol !== "https:" ||
    !p.hosts.includes(u.hostname.toLowerCase()) ||
    u.port ||
    u.username ||
    u.search
  )
    throw new DomainError("validation_failed", "endpoint_not_allowed", {
      field: "baseUrl",
      reason: "endpoint_not_allowed",
    });
  return `${u.origin}${u.pathname.replace(/\/$/, "")}`;
}

/** fetch wrapper that refuses redirects and enforces a timeout. */
export function guardedFetch(timeoutMs: number): typeof fetch {
  return (input, init) => {
    const signal = init?.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    return fetch(input, { ...init, redirect: "error", signal });
  };
}
