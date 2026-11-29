// Environment construction for the end-to-end harness (test only).
//
// Child processes (next build, migrate, seed, web server, worker, Playwright) never inherit the
// caller's environment wholesale. They get a small allowlist of system/runtime variables plus
// explicit synthetic TenantOps settings. Integration, provider, proxy, database, secret-file
// (*_FILE) and Node option variables from the parent are dropped before any configuration code
// can read or dereference them. Values are never printed.

/** System and runtime variables a child may inherit (names only; values are not inspected). */
export const SYSTEM_ALLOW = Object.freeze([
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  "TERM",
  "LD_LIBRARY_PATH",
  "FONTCONFIG_FILE",
  "PLAYWRIGHT_BROWSERS_PATH",
  "CI",
  "NO_COLOR",
  "FORCE_COLOR",
]);

/** Synthetic TenantOps settings the harness itself may set. Anything else is rejected. */
export const HARNESS_KEYS = Object.freeze([
  "NODE_ENV",
  "NEXT_TELEMETRY_DISABLED",
  "APP_BASE_URL",
  "DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "TENANTOPS_ROOT_KEY_FILE",
  "TENANTOPS_SECRET_DIR",
  "TENANTOPS_ENABLE_TEST_PROVIDER",
  "TENANTOPS_DOCS_DIR",
  "TENANTOPS_MIGRATIONS_DIR",
  "TENANTOPS_PROCESS",
  "BRAND_ORG_NAME",
  "BRAND_FOOTER_LABEL",
  "WORKER_POLL_MS",
  "WORKER_HEARTBEAT_FILE",
  "E2E_STATE",
  "E2E_APP_DIR",
  "E2E_PORT",
  "LOG_LEVEL",
  "PORT",
  "HOSTNAME",
  // Only for the second web server that renders the configured-SSO sign-in page. Values are the
  // fixed synthetic constants below; assertSynthetic rejects anything else.
  "ENTRA_SSO_TENANT_ID",
  "ENTRA_SSO_CLIENT_ID",
  "ENTRA_SSO_CLIENT_SECRET",
  "ENTRA_SSO_AUTHORITY",
  // Loopback origin of the synthetic n8n stand-in (scripts/e2e-mock-n8n.mjs).
  "AUTOMATION_PRIVATE_ORIGINS",
]);

/**
 * Synthetic Entra settings for the SSO-UI web server. The authority is plain HTTP on loopback,
 * which openid-client refuses outside the test runtime, so starting sign-in fails closed without
 * any network request and never reaches Microsoft.
 */
export const SYNTHETIC_SSO = Object.freeze({
  ENTRA_SSO_TENANT_ID: "00000000-0000-4000-8000-0000000000e2",
  ENTRA_SSO_CLIENT_ID: "00000000-0000-4000-8000-0000000000e3",
  ENTRA_SSO_CLIENT_SECRET: "e2e-synthetic-not-a-secret",
});

export function ssoVariantEnv(base, { ssoPort, closedPort }) {
  return minimalEnv(base, {
    ...Object.fromEntries(Object.entries(base).filter(([k]) => HARNESS_KEYS.includes(k))),
    ...SYNTHETIC_SSO,
    ENTRA_SSO_AUTHORITY: `http://127.0.0.1:${closedPort}`,
    APP_BASE_URL: `http://127.0.0.1:${ssoPort}`,
    PORT: String(ssoPort),
  });
}

/** Builds a child environment from the allowlist plus explicit harness settings. */
export function minimalEnv(parent, extra = {}) {
  const env = {};
  for (const k of SYSTEM_ALLOW) if (typeof parent[k] === "string") env[k] = parent[k];
  for (const [k, v] of Object.entries(extra)) {
    if (!HARNESS_KEYS.includes(k)) throw new Error(`e2e-env: ${k} is not a harness setting`);
    if (v !== undefined) env[k] = String(v);
  }
  assertHarnessEnv(env);
  return env;
}

/** Throws when an environment contains anything outside the two allowlists. */
export function assertHarnessEnv(env) {
  const foreign = Object.keys(env).filter((k) => !SYSTEM_ALLOW.includes(k) && !HARNESS_KEYS.includes(k));
  if (foreign.length) throw new Error(`e2e-env: unexpected variables: ${foreign.sort().join(", ")}`);
  const files = Object.keys(env).filter(
    (k) =>
      k.endsWith("_FILE") &&
      k !== "TENANTOPS_ROOT_KEY_FILE" &&
      k !== "FONTCONFIG_FILE" &&
      k !== "WORKER_HEARTBEAT_FILE",
  );
  if (files.length) throw new Error(`e2e-env: secret-file variables are not allowed: ${files.join(", ")}`);
}

/**
 * Validates that harness settings point only at this run's disposable resources: loopback
 * database on the run's port, loopback app URL, key file and secret directory inside the run dir.
 */
export function assertSynthetic(env, { runDir, pgPort, appPort }) {
  const inRun = (p) => typeof p === "string" && (p === runDir || p.startsWith(`${runDir}/`));
  for (const k of ["DATABASE_URL", "MIGRATION_DATABASE_URL"]) {
    const u = new URL(env[k]);
    if (u.hostname !== "127.0.0.1" || Number(u.port) !== pgPort)
      throw new Error(`e2e-env: ${k} must target the disposable database on 127.0.0.1:${pgPort}`);
  }
  const app = new URL(env.APP_BASE_URL);
  if (app.hostname !== "127.0.0.1" || Number(app.port) !== appPort)
    throw new Error("e2e-env: APP_BASE_URL must be loopback");
  if (!inRun(env.TENANTOPS_ROOT_KEY_FILE) || !inRun(env.TENANTOPS_SECRET_DIR))
    throw new Error("e2e-env: key file and secret directory must be inside the run directory");
  if (env.AUTOMATION_PRIVATE_ORIGINS !== undefined) {
    const list = String(env.AUTOMATION_PRIVATE_ORIGINS).split(",");
    if (list.some((o) => !/^http:\/\/127\.0\.0\.1:\d+$/.test(o.trim())))
      throw new Error("e2e-env: AUTOMATION_PRIVATE_ORIGINS must list only the loopback mock n8n");
  }
  const sso = Object.keys(env).filter((k) => k.startsWith("ENTRA_SSO_"));
  if (sso.length) {
    for (const [k, v] of Object.entries(SYNTHETIC_SSO))
      if (env[k] !== v) throw new Error(`e2e-env: ${k} must be the synthetic value`);
    const a = new URL(env.ENTRA_SSO_AUTHORITY ?? "https://invalid.example");
    if (a.protocol !== "http:" || a.hostname !== "127.0.0.1")
      throw new Error("e2e-env: ENTRA_SSO_AUTHORITY must be a loopback HTTP address");
  }
}
