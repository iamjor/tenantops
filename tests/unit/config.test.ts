import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadConfig, readSecret, ssoConfigured } from "../../src/server/config";

/** Parses KEY=value lines the way Compose env_file and Node --env-file treat them (quotes stripped). */
function envExample(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(".env.example", "utf8").split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m) out[m[1]!] = m[2]!.replace(/^"(.*)"$/, "$1");
  }
  return out;
}

// Synthetic required values only; nothing here is a real secret or host.
const REQUIRED = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://app:synthetic@db.example.invalid/tenantops",
  TENANTOPS_ROOT_KEY_FILE: "/run/secrets/synthetic-keyring.json",
};

const load = (env: Record<string, string | undefined>) => loadConfig(env as NodeJS.ProcessEnv);

describe("configuration", () => {
  it("accepts .env.example as documented once required values are supplied", () => {
    const c = load({ ...envExample(), ...REQUIRED });
    expect(c.ENTRA_SSO_TENANT_ID).toBeUndefined();
    expect(c.ENTRA_SSO_REQUIRED_ACRS).toBeUndefined();
    expect(ssoConfigured(c)).toBe(false);
    expect(c.smtpUrl).toBeUndefined();
    expect(c.baseOrigin).toBe("https://tenantops.example.com");
  });

  it("treats omitted, empty and whitespace-only optional values as absent", () => {
    for (const v of [undefined, "", "   ", "\t"]) {
      const c = load({
        ...REQUIRED,
        APP_BASE_URL: "https://tenantops.example.com",
        ENTRA_SSO_TENANT_ID: v,
        ENTRA_SSO_CLIENT_ID: v,
        ENTRA_SSO_REQUIRED_ACRS: v,
        SMTP_FROM: v,
        WORKER_CONCURRENCY: v,
      });
      expect(c.ENTRA_SSO_TENANT_ID).toBeUndefined();
      expect(c.WORKER_CONCURRENCY).toBe(2);
    }
  });

  it("rejects malformed non-empty values", () => {
    const base = { ...REQUIRED, APP_BASE_URL: "https://tenantops.example.com" };
    expect(() => load({ ...base, ENTRA_SSO_TENANT_ID: "not-a-uuid" })).toThrow(/ENTRA_SSO_TENANT_ID/);
    expect(() => load({ ...base, ENTRA_SSO_REQUIRED_ACRS: "c0" })).toThrow(/ENTRA_SSO_REQUIRED_ACRS/);
    expect(() => load({ ...base, APP_BASE_URL: "not a url" })).toThrow(/APP_BASE_URL/);
    expect(() => load({ ...base, WORKER_CONCURRENCY: "99" })).toThrow(/WORKER_CONCURRENCY/);
  });

  it("fails closed when an enabled integration is missing required values", () => {
    const base = { ...REQUIRED, APP_BASE_URL: "https://tenantops.example.com" };
    expect(() => load({ ...base, ENTRA_SSO_TENANT_ID: "11111111-1111-4111-8111-111111111111" })).toThrow(
      /must be set together|together/,
    );
    expect(() =>
      load({
        ...base,
        ENTRA_SSO_TENANT_ID: "11111111-1111-4111-8111-111111111111",
        ENTRA_SSO_CLIENT_ID: "22222222-2222-4222-8222-222222222222",
        ENTRA_SSO_CLIENT_SECRET: "   ",
      }),
    ).toThrow(/together/);
    expect(() => load({ ...base, SMTP_FROM: "tenantops@example.com" })).toThrow(/SMTP_URL/);
    const sso = load({
      ...base,
      ENTRA_SSO_TENANT_ID: "11111111-1111-4111-8111-111111111111",
      ENTRA_SSO_CLIENT_ID: "22222222-2222-4222-8222-222222222222",
      ENTRA_SSO_CLIENT_SECRET: "synthetic-client-secret",
    });
    expect(ssoConfigured(sso)).toBe(true);
  });

  it("rejects any MCP OAuth setting instead of silently enabling or ignoring it", () => {
    const base = { ...REQUIRED, APP_BASE_URL: "https://tenantops.example.com" };
    expect(() => load({ ...base, MCP_OAUTH_ISSUER: "https://login.example.com/x/v2.0" })).toThrow(
      /MCP OAuth mode is not available/,
    );
    expect(() => load({ ...base, MCP_OAUTH_REQUIRED_SCOPE: "TenantOps.MCP" })).toThrow(
      /MCP_OAUTH_REQUIRED_SCOPE/,
    );
    // Empty values (as in older .env files) are absent, not an attempt to enable OAuth.
    expect(() => load({ ...base, MCP_OAUTH_ISSUER: "", MCP_OAUTH_AUDIENCE: " " })).not.toThrow();
  });

  it("requires the security-critical values", () => {
    const base = { APP_BASE_URL: "https://tenantops.example.com", NODE_ENV: "production" };
    expect(() => load({ ...base, TENANTOPS_ROOT_KEY_FILE: REQUIRED.TENANTOPS_ROOT_KEY_FILE })).toThrow(
      /DATABASE_URL/,
    );
    expect(() => load({ ...base, DATABASE_URL: REQUIRED.DATABASE_URL })).toThrow(/TENANTOPS_ROOT_KEY_FILE/);
    expect(() => load({ ...base, DATABASE_URL: "  ", TENANTOPS_ROOT_KEY_FILE: "x" })).toThrow(/DATABASE_URL/);
    expect(() => load({ ...REQUIRED, APP_BASE_URL: "http://tenantops.example.com" })).toThrow(/https/);
  });

  it("never turns a whitespace-only secret into a credential", () => {
    expect(readSecret("X", { X: "   " } as unknown as NodeJS.ProcessEnv)).toBeUndefined();
    expect(readSecret("X", { X: "" } as unknown as NodeJS.ProcessEnv)).toBeUndefined();
    expect(readSecret("X", { X: "value" } as unknown as NodeJS.ProcessEnv)).toBe("value");
  });

  it("reports an unreadable secret file by setting name only and never echoes its path", () => {
    expect(() =>
      readSecret("ENTRA_SSO_CLIENT_SECRET", {
        ENTRA_SSO_CLIENT_SECRET_FILE: "/nonexistent/synthetic-sso-secret",
      } as unknown as NodeJS.ProcessEnv),
    ).toThrow(/^Invalid TenantOps configuration: ENTRA_SSO_CLIENT_SECRET_FILE is not readable \(ENOENT\)$/);
  });

  it("the worker's blanked SSO settings (compose.yaml) stay valid even when .env carries the IDs", () => {
    const fromEnvFile = {
      ...REQUIRED,
      APP_BASE_URL: "https://tenantops.example.com",
      ENTRA_SSO_TENANT_ID: "00000000-0000-4000-8000-000000000001",
      ENTRA_SSO_CLIENT_ID: "00000000-0000-4000-8000-000000000002",
    };
    // Web without compose.sso.yaml: partial SSO is a startup error, not a half-working button.
    expect(() => load(fromEnvFile)).toThrow(/Entra sign-in needs/);
    // Worker: compose.yaml environment overrides the env_file values with empty strings.
    const worker = load({
      ...fromEnvFile,
      ENTRA_SSO_TENANT_ID: "",
      ENTRA_SSO_CLIENT_ID: "",
      ENTRA_SSO_CLIENT_SECRET: "",
      ENTRA_SSO_CLIENT_SECRET_FILE: "",
    });
    expect(ssoConfigured(worker)).toBe(false);
  });
});
