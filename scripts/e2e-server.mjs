// End-to-end harness (test only): disposable embedded PostgreSQL, migrations, synthetic seed,
// the production standalone server and the worker. Never points at real data.
//
// Environment: children get scripts/e2e-env.mjs minimalEnv() only, never the caller's full
// environment, so inherited integration, provider, proxy, database or *_FILE variables cannot
// reach configuration code. Settings are validated against this run's resources before any
// process connects.
//
// Cleanup: this process owns exactly one run directory, one database and its two children. They
// are stopped and removed on normal exit, SIGTERM, SIGINT, an unexpected child exit and uncaught
// errors. SIGKILL of this process cannot be handled and leaves the run directory behind.
import EmbeddedPostgres from "embedded-postgres";
import { spawn, execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { cpSync, mkdtempSync, writeFileSync, rmSync, existsSync, readdirSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { assertSynthetic, minimalEnv, ssoVariantEnv } from "./e2e-env.mjs";
import { startMockN8n } from "./e2e-mock-n8n.mjs";

const root = resolve(".");
// Build to serve: the isolated synthetic copy (scripts/e2e-isolated.mjs) or the repository build.
const appDir = process.env.E2E_APP_DIR ? resolve(process.env.E2E_APP_DIR) : root;
if (appDir === root && readdirSync(root).some((f) => f.startsWith(".env") && f !== ".env.example")) {
  console.error(
    "e2e-server: a local .env file exists, so a repository build may contain its values. Run `npm run test:e2e:isolated` instead.",
  );
  process.exit(1);
}
const port = Number(process.env.E2E_PORT ?? 3998);
const statePath = process.env.E2E_STATE ?? join(root, "test-results", "e2e-state.json");

const dir = mkdtempSync(join(tmpdir(), "tenantops-e2e-"));
const owned = { dir, pg: null, children: new Set(), stopping: false };

const removeRunDir = () => rmSync(owned.dir, { recursive: true, force: true });
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);

// Every step is bounded so the whole shutdown finishes well inside Playwright's grace period
// (playwright.config.ts gracefulShutdown). Secret material is removed first.
async function cleanup(code) {
  if (owned.stopping) return;
  owned.stopping = true;
  rmSync(join(owned.dir, "keyring.json"), { force: true });
  rmSync(join(owned.dir, "secrets"), { recursive: true, force: true });
  for (const c of owned.children) if (c.exitCode === null) c.kill("SIGTERM");
  await within(
    Promise.all(
      [...owned.children].map((c) =>
        c.exitCode !== null ? Promise.resolve() : new Promise((r) => c.once("exit", r)),
      ),
    ),
    5_000,
  );
  for (const c of owned.children) if (c.exitCode === null) c.kill("SIGKILL");
  // The database process may already have received the group signal; never wait unbounded.
  if (owned.pg)
    await within(
      owned.pg.stop().catch(() => {}),
      5_000,
    );
  removeRunDir();
  process.exit(code);
}
// Backstop for exit paths that skip cleanup(). Synchronous, so it also runs inside process.exit.
process.on("exit", () => {
  try {
    removeRunDir();
  } catch {
    /* best effort */
  }
});
process.on("SIGTERM", () => void cleanup(0));
process.on("SIGINT", () => void cleanup(130));
process.on("uncaughtException", (e) => {
  console.error("e2e-server: uncaught error", e instanceof Error ? e.message : e);
  void cleanup(1);
});
process.on("unhandledRejection", (e) => {
  console.error("e2e-server: unhandled rejection", e instanceof Error ? e.message : e);
  void cleanup(1);
});

const pgPort = 57000 + Math.floor(Math.random() * 1500);
const pg = new EmbeddedPostgres({
  databaseDir: join(dir, "pg"),
  user: "postgres",
  password: "e2e-only",
  port: pgPort,
  persistent: false,
  onLog: () => {},
});
owned.pg = pg;
await pg.initialise();
await pg.start();
await pg.createDatabase("tenantops_e2e");
const c = pg.getPgClient("tenantops_e2e");
await c.connect();
await c.query("CREATE ROLE tenantops_app LOGIN PASSWORD 'e2e-app'");
await c.end();
const keyFile = join(dir, "keyring.json");
writeFileSync(keyFile, JSON.stringify({ active: "1", keys: { 1: randomBytes(32).toString("base64") } }), {
  mode: 0o600,
});
mkdirSync(join(dir, "secrets"), { recursive: true });
const env = minimalEnv(process.env, {
  NODE_ENV: "production",
  NEXT_TELEMETRY_DISABLED: "1",
  APP_BASE_URL: `http://127.0.0.1:${port}`,
  DATABASE_URL: `postgres://tenantops_app:e2e-app@127.0.0.1:${pgPort}/tenantops_e2e`,
  MIGRATION_DATABASE_URL: `postgres://postgres:e2e-only@127.0.0.1:${pgPort}/tenantops_e2e`,
  TENANTOPS_ROOT_KEY_FILE: keyFile,
  TENANTOPS_SECRET_DIR: join(dir, "secrets"),
  TENANTOPS_ENABLE_TEST_PROVIDER: "true",
  TENANTOPS_DOCS_DIR: join(root, "docs"),
  TENANTOPS_MIGRATIONS_DIR: join(root, "migrations"),
  BRAND_ORG_NAME: "Example Org",
  AUTOMATION_PRIVATE_ORIGINS: `http://127.0.0.1:${port + 5}`,
  BRAND_FOOTER_LABEL: "Internal Application",
  WORKER_POLL_MS: "500",
  WORKER_HEARTBEAT_FILE: join(dir, "hb"),
  E2E_STATE: statePath,
  LOG_LEVEL: "warn",
  PORT: String(port),
  HOSTNAME: "127.0.0.1",
});
assertSynthetic(env, { runDir: dir, pgPort, appPort: port });
execFileSync(process.execPath, [join(root, "dist/cli.mjs"), "migrate"], { env, stdio: "inherit" });
execFileSync(
  process.execPath,
  [join(root, "node_modules/tsx/dist/cli.mjs"), join(root, "tests/e2e/seed.ts")],
  {
    env,
    stdio: "inherit",
  },
);

// The standalone server sits at the build's path relative to the tracing root.
function findServer(d, depth = 0) {
  if (existsSync(join(d, "server.js")) && existsSync(join(d, ".next"))) return join(d, "server.js");
  if (depth > 4) return null;
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === "node_modules" || e.name === ".next") continue;
    const found = findServer(join(d, e.name), depth + 1);
    if (found) return found;
  }
  return null;
}
const server = findServer(join(appDir, ".next/standalone"));
if (!server) {
  console.error("e2e-server: no standalone build found");
  await cleanup(1);
}
const serverDir = dirname(server);
if (!existsSync(join(serverDir, ".next/static")))
  cpSync(join(appDir, ".next/static"), join(serverDir, ".next/static"), { recursive: true });
cpSync(join(root, "public"), join(serverDir, "public"), { recursive: true });

// The web servers and the worker run behind the test-only, in-process egress guard (see its
// header for what it does not cover).
const egressGuard = pathToFileURL(join(root, "scripts/e2e-egress-guard.mjs")).href;
function start(args, childEnv) {
  const child = spawn(process.execPath, ["--import", egressGuard, ...args], {
    env: childEnv,
    stdio: "inherit",
  });
  owned.children.add(child);
  child.on("exit", (code, signal) => {
    if (!owned.stopping) {
      console.error(`e2e-server: child ${args[0]} exited unexpectedly (${code ?? signal})`);
      void cleanup(1);
    }
  });
  return child;
}
// Synthetic n8n stand-in for the automation journey (loopback only, no external contact).
const mockN8n = startMockN8n(port + 5);
process.on("exit", () => mockN8n.close());
start([server], env);
// Second web server on the same disposable database with synthetic Entra settings, so the
// configured-SSO sign-in page is exercised in the production build. See SYNTHETIC_SSO.
const ssoPort = Number(process.env.E2E_SSO_PORT ?? port - 2);
const ssoEnv = ssoVariantEnv(env, { ssoPort, closedPort: pgPort + 1 });
assertSynthetic(ssoEnv, { runDir: dir, pgPort, appPort: ssoPort });
start([server], ssoEnv);
start([join(root, "dist/worker.mjs")], { ...env, TENANTOPS_PROCESS: "worker" });
