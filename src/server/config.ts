import { readFileSync } from "node:fs";
import { z } from "zod";

/**
 * Reads a secret from `<NAME>_FILE` (preferred, for Docker/Compose secrets) or `<NAME>`.
 * File contents are trimmed. Returns undefined when neither is set.
 */
export function readSecret(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = env[`${name}_FILE`];
  if (file) {
    let value: string;
    try {
      value = readFileSync(file, "utf8").trim();
    } catch (e) {
      // Name the setting and the error class only; never the path contents.
      const code = (e as NodeJS.ErrnoException).code ?? "read_failed";
      throw new Error(`Invalid TenantOps configuration: ${name}_FILE is not readable (${code})`);
    }
    return value.length > 0 ? value : undefined;
  }
  const direct = env[name];
  // Whitespace-only values are treated as absent so they can never become credentials.
  return direct && direct.trim().length > 0 ? direct : undefined;
}

/**
 * Optional settings may be present but empty (for example `KEY=` copied from .env.example or a
 * Compose env_file). Empty and whitespace-only values are treated as not set, so optional
 * integrations stay disabled and required settings still fail validation.
 */
export function normalizeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {} as NodeJS.ProcessEnv;
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string" && v.trim().length > 0) out[k] = v;
  }
  return out;
}

const boolish = z
  .enum(["true", "false", "1", "0", "yes", "no"])
  .optional()
  .transform((v) => v === "true" || v === "1" || v === "yes");

const intWithDefault = (def: number, min: number, max: number) =>
  z.coerce
    .number()
    .int()
    .min(min)
    .max(max)
    .optional()
    .transform((v) => v ?? def);

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_BASE_URL: z.url(),
  TENANTOPS_ROOT_KEY_FILE: z.string().min(1),
  SESSION_IDLE_MINUTES: intWithDefault(60, 5, 24 * 60),
  SESSION_ABSOLUTE_HOURS: intWithDefault(12, 1, 24 * 14),
  REAUTH_WINDOW_MINUTES: intWithDefault(10, 1, 60),
  // Header carrying the client IP set by a trusted reverse proxy. Only honoured when
  // the web container is reachable exclusively through that proxy. "none" disables it.
  TRUST_PROXY_IP_HEADER: z.enum(["none", "cf-connecting-ip", "x-real-ip", "x-forwarded-for"]).default("none"),
  SMTP_FROM: z.string().optional(),
  ENTRA_SSO_TENANT_ID: z.uuid().optional(),
  ENTRA_SSO_CLIENT_ID: z.uuid().optional(),
  ENTRA_SSO_AUTHORITY: z.url().default("https://login.microsoftonline.com"),
  ENTRA_SSO_REQUIRED_ACRS: z
    .string()
    .regex(/^c([1-9]|[1-9][0-9])$/)
    .optional(),
  ENTRA_SSO_TRUST_AMR_MFA: boolish,
  ENTRA_SSO_ALLOW_GUESTS_BY_ROLE: boolish,
  WORKER_CONCURRENCY: intWithDefault(2, 1, 8),
  WORKER_POLL_MS: intWithDefault(2000, 250, 60000),
  WORKER_LEASE_SECONDS: intWithDefault(120, 30, 3600),
  PWSH_PATH: z.string().default("pwsh"),
  PS_SCRIPT_ROOT: z.string().default("scripts/powershell"),
  PS_TIMEOUT_SECONDS: intWithDefault(900, 30, 7200),
  PS_MAX_OUTPUT_BYTES: intWithDefault(8 * 1024 * 1024, 64 * 1024, 64 * 1024 * 1024),
  // Directory under which certificate/secret file references for tenant connections must live.
  TENANTOPS_SECRET_DIR: z.string().default("/run/secrets/tenantops"),
  // Comma-separated host:port entries an admin may use for Ollama or internal gateways.
  AI_ALLOWED_PRIVATE_ENDPOINTS: z.string().default(""),
  // Outbound automation (n8n webhooks). Public origins must be https and resolve to public
  // addresses; private origins may resolve to private addresses (and use http on a trusted network).
  AUTOMATION_ALLOWED_ORIGINS: z.string().default(""),
  AUTOMATION_PRIVATE_ORIGINS: z.string().default(""),
  TENANTOPS_ENABLE_TEST_PROVIDER: boolish,
  BRAND_ORG_NAME: z.string().max(120).optional(),
  BRAND_FOOTER_LABEL: z.string().max(120).optional(),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export type AppConfig = z.infer<typeof envSchema> & {
  databaseUrl: string;
  smtpUrl?: string;
  ssoClientSecret?: string;
  baseOrigin: string;
  secureCookies: boolean;
  aiAllowedPrivateEndpoints: string[];
  automationAllowedOrigins: string[];
  automationPrivateOrigins: string[];
};

let cached: AppConfig | undefined;

/** Validates and returns configuration. Throws a descriptive error on missing security-critical values. */
export function loadConfig(rawEnv: NodeJS.ProcessEnv = process.env): AppConfig {
  const env = normalizeEnv(rawEnv);
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid TenantOps configuration: ${issues}`);
  }
  // MCP OAuth resource-server mode is not available in this release (untested, no client
  // allowlist). Fail closed instead of silently ignoring or enabling it.
  const oauthKeys = Object.keys(env).filter((k) => k.startsWith("MCP_OAUTH_"));
  if (oauthKeys.length)
    throw new Error(
      `Invalid TenantOps configuration: MCP OAuth mode is not available in this release; remove ${oauthKeys.sort().join(", ")}`,
    );
  const databaseUrl = readSecret("DATABASE_URL", env);
  if (!databaseUrl)
    throw new Error("Invalid TenantOps configuration: DATABASE_URL or DATABASE_URL_FILE is required");
  const ssoClientSecret = readSecret("ENTRA_SSO_CLIENT_SECRET", env);
  const ssoParts = [parsed.data.ENTRA_SSO_TENANT_ID, parsed.data.ENTRA_SSO_CLIENT_ID, ssoClientSecret];
  if (ssoParts.some(Boolean) && !ssoParts.every(Boolean))
    throw new Error(
      "Invalid TenantOps configuration: Entra sign-in needs ENTRA_SSO_TENANT_ID, ENTRA_SSO_CLIENT_ID and ENTRA_SSO_CLIENT_SECRET (or _FILE) together",
    );
  const smtpUrl = readSecret("SMTP_URL", env);
  if (Boolean(smtpUrl) !== Boolean(parsed.data.SMTP_FROM))
    throw new Error(
      "Invalid TenantOps configuration: SMTP_URL (or _FILE) and SMTP_FROM must be set together",
    );
  const base = new URL(parsed.data.APP_BASE_URL);
  if (parsed.data.NODE_ENV === "production" && base.protocol !== "https:" && !isLoopback(base.hostname)) {
    throw new Error(
      "Invalid TenantOps configuration: APP_BASE_URL must use https outside loopback in production",
    );
  }
  return {
    ...parsed.data,
    databaseUrl,
    smtpUrl,
    ssoClientSecret,
    baseOrigin: base.origin,
    secureCookies: base.protocol === "https:",
    aiAllowedPrivateEndpoints: parsed.data.AI_ALLOWED_PRIVATE_ENDPOINTS.split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    automationAllowedOrigins: originList(
      parsed.data.AUTOMATION_ALLOWED_ORIGINS,
      "AUTOMATION_ALLOWED_ORIGINS",
      true,
    ),
    automationPrivateOrigins: originList(
      parsed.data.AUTOMATION_PRIVATE_ORIGINS,
      "AUTOMATION_PRIVATE_ORIGINS",
      false,
    ),
  };
}

/** Parses a comma-separated origin list; public origins must use https. */
function originList(raw: string, name: string, httpsOnly: boolean): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      let u: URL;
      try {
        u = new URL(s);
      } catch {
        throw new Error(`Invalid TenantOps configuration: ${name} contains an invalid origin`);
      }
      if (u.pathname !== "/" || u.search || u.hash || u.username || u.password)
        throw new Error(`Invalid TenantOps configuration: ${name} entries must be origins without a path`);
      if (httpsOnly ? u.protocol !== "https:" : !["https:", "http:"].includes(u.protocol))
        throw new Error(
          `Invalid TenantOps configuration: ${name} entries must use ${httpsOnly ? "https" : "http or https"}`,
        );
      return u.origin;
    });
}

export function config(): AppConfig {
  cached ??= loadConfig();
  return cached;
}

/** Test hook: reset the memoized config after changing process.env. */
export function resetConfigForTests(): void {
  cached = undefined;
}

export function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

export function ssoConfigured(c: AppConfig = config()): boolean {
  return Boolean(c.ENTRA_SSO_TENANT_ID && c.ENTRA_SSO_CLIENT_ID && c.ssoClientSecret);
}
