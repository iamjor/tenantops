import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import { assertHarnessEnv, assertSynthetic, minimalEnv } from "../../scripts/e2e-env.mjs";
// @ts-expect-error plain ESM script without type declarations
import { ssoVariantEnv, SYNTHETIC_SSO } from "../../scripts/e2e-env.mjs";

/**
 * Poisoned-parent regression for the E2E harness environment. The parent carries synthetic
 * integration, provider, proxy, database and *_FILE variables that point at a local sentinel
 * listener and a sentinel file. The child environment must contain none of them, and the real
 * configuration loader in a child process must use only the harness settings.
 */
describe("E2E harness environment isolation", () => {
  let dir: string;
  let sentinel: Server;
  let sentinelPort = 0;
  let sentinelHits = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "tenantops-envtest-"));
    sentinel = createServer((s) => {
      sentinelHits++;
      s.destroy();
    });
    await new Promise<void>((r) => sentinel.listen(0, "127.0.0.1", () => r()));
    sentinelPort = (sentinel.address() as { port: number }).port;
  });
  afterAll(async () => {
    await new Promise<void>((r) => sentinel.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  const poisoned = () => {
    const sentinelFile = join(dir, "sentinel-database-url");
    writeFileSync(sentinelFile, `postgres://poison:poison@127.0.0.1:${sentinelPort}/poison`);
    return {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DATABASE_URL_FILE: sentinelFile,
      MIGRATION_DATABASE_URL_FILE: sentinelFile,
      TENANTOPS_ROOT_KEY_FILE_FILE: sentinelFile,
      ENTRA_SSO_TENANT_ID: "11111111-1111-4111-8111-111111111111",
      ENTRA_SSO_CLIENT_ID: "22222222-2222-4222-8222-222222222222",
      ENTRA_SSO_CLIENT_SECRET_FILE: sentinelFile,
      SMTP_URL: `smtp://127.0.0.1:${sentinelPort}`,
      SMTP_FROM: "poison@example.invalid",
      OPENAI_API_KEY: "synthetic-poison",
      ANTHROPIC_API_KEY: "synthetic-poison",
      HTTPS_PROXY: `http://127.0.0.1:${sentinelPort}`,
      HTTP_PROXY: `http://127.0.0.1:${sentinelPort}`,
      NODE_OPTIONS: `--require ${join(dir, "missing.js")}`,
      MCP_OAUTH_ISSUER: `http://127.0.0.1:${sentinelPort}`,
      TRUST_PROXY_IP_HEADER: "x-forwarded-for",
      AI_ALLOWED_PRIVATE_ENDPOINTS: `127.0.0.1:${sentinelPort}`,
    } as Record<string, string | undefined>;
  };

  const synthetic = () => ({
    NODE_ENV: "production",
    APP_BASE_URL: "http://127.0.0.1:3998",
    DATABASE_URL: "postgres://tenantops_app:e2e-app@127.0.0.1:57001/tenantops_e2e",
    MIGRATION_DATABASE_URL: "postgres://postgres:e2e-only@127.0.0.1:57001/tenantops_e2e",
    TENANTOPS_ROOT_KEY_FILE: join(dir, "keyring.json"),
    TENANTOPS_SECRET_DIR: join(dir, "secrets"),
  });

  it("drops every inherited integration, provider, proxy, database, Node option and *_FILE variable", () => {
    const env = minimalEnv(poisoned(), synthetic());
    for (const k of Object.keys(poisoned()).filter((k) => k !== "PATH" && k !== "HOME"))
      expect(env[k]).toBeUndefined();
    expect(env.DATABASE_URL).toContain("127.0.0.1:57001");
    expect(Object.keys(env).filter((k) => k.endsWith("_FILE"))).toEqual(["TENANTOPS_ROOT_KEY_FILE"]);
  });

  it("rejects unexpected harness settings and secret-file variables", () => {
    expect(() => minimalEnv({}, { OPENAI_API_KEY: "x" })).toThrow(/not a harness setting/);
    expect(() => assertHarnessEnv({ PATH: "/bin", DATABASE_URL_FILE: "/x" })).toThrow(/unexpected variables/);
  });

  it("rejects settings that do not point at this run's disposable resources", () => {
    const ok = { ...synthetic() };
    expect(() => assertSynthetic(ok, { runDir: dir, pgPort: 57001, appPort: 3998 })).not.toThrow();
    expect(() =>
      assertSynthetic(
        { ...ok, DATABASE_URL: "postgres://a:b@db.example.invalid:57001/x" },
        { runDir: dir, pgPort: 57001, appPort: 3998 },
      ),
    ).toThrow(/disposable database/);
    expect(() => assertSynthetic(ok, { runDir: dir, pgPort: 57002, appPort: 3998 })).toThrow(
      /disposable database/,
    );
    expect(() =>
      assertSynthetic(
        { ...ok, TENANTOPS_SECRET_DIR: "/run/secrets/tenantops" },
        { runDir: dir, pgPort: 57001, appPort: 3998 },
      ),
    ).toThrow(/inside the run directory/);
  });

  it("the SSO-UI server gets only fixed synthetic Entra values and a loopback HTTP authority", () => {
    const base = minimalEnv(poisoned(), synthetic());
    const env = ssoVariantEnv(base, { ssoPort: 3996, closedPort: 57002 });
    expect(env.ENTRA_SSO_TENANT_ID).toBe(SYNTHETIC_SSO.ENTRA_SSO_TENANT_ID);
    expect(env.ENTRA_SSO_AUTHORITY).toBe("http://127.0.0.1:57002");
    expect(env.APP_BASE_URL).toBe("http://127.0.0.1:3996");
    expect(() => assertSynthetic(env, { runDir: dir, pgPort: 57001, appPort: 3996 })).not.toThrow();
    expect(() =>
      assertSynthetic(
        { ...env, ENTRA_SSO_AUTHORITY: "https://login.microsoftonline.com" },
        { runDir: dir, pgPort: 57001, appPort: 3996 },
      ),
    ).toThrow(/loopback HTTP/);
    expect(() =>
      assertSynthetic(
        { ...env, ENTRA_SSO_CLIENT_SECRET: "real" },
        { runDir: dir, pgPort: 57001, appPort: 3996 },
      ),
    ).toThrow(/synthetic value/);
    // Parent Entra values are still never inherited.
    expect(
      minimalEnv({ ENTRA_SSO_CLIENT_SECRET: "x", PATH: "/bin" }).ENTRA_SSO_CLIENT_SECRET,
    ).toBeUndefined();
  });

  it("the real configuration loader in a child sees only harness settings; the sentinel is never contacted", () => {
    const env = minimalEnv(poisoned(), synthetic());
    const out = execFileSync(
      process.execPath,
      ["node_modules/tsx/dist/cli.mjs", "tests/helpers/config-probe.ts"],
      {
        env,
        encoding: "utf8",
      },
    );
    const r = JSON.parse(out.trim().split("\n").pop()!);
    expect(r).toMatchObject({ dbHost: "127.0.0.1", dbPort: "57001", sso: false, smtp: false });
    expect(
      (r.envKeys as string[]).filter((k) => /_FILE$|PROXY|API_KEY|ENTRA|SMTP|MCP_OAUTH|NODE_OPTIONS/.test(k)),
    ).toEqual(["TENANTOPS_ROOT_KEY_FILE"]);
    expect(sentinelHits).toBe(0);
  });
});
