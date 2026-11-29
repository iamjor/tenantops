/**
 * Integration tests run against a disposable embedded PostgreSQL 18 (dev dependency) with the
 * real migrations and a separate runtime role, matching production privileges.
 */
import EmbeddedPostgres from "embedded-postgres";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { TestProject } from "vitest/node";

let pg: EmbeddedPostgres | undefined;
let dir: string | undefined;

export default async function setup(project: TestProject) {
  dir = mkdtempSync(join(tmpdir(), "tenantops-it-"));
  const port = 56000 + Math.floor(Math.random() * 2000);
  pg = new EmbeddedPostgres({
    databaseDir: join(dir, "pg"),
    user: "postgres",
    password: "test-only",
    port,
    persistent: false,
    onLog: () => {},
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase("tenantops_test");
  const c = pg.getPgClient("tenantops_test");
  await c.connect();
  await c.query("CREATE ROLE tenantops_app LOGIN PASSWORD 'test-app'");
  await c.end();
  const keyFile = join(dir, "keyring.json");
  writeFileSync(keyFile, JSON.stringify({ active: "1", keys: { "1": randomBytes(32).toString("base64") } }), {
    mode: 0o600,
  });
  const env = {
    MIGRATION_DATABASE_URL: `postgres://postgres:test-only@127.0.0.1:${port}/tenantops_test`,
    DATABASE_URL: `postgres://tenantops_app:test-app@127.0.0.1:${port}/tenantops_test`,
    TENANTOPS_ROOT_KEY_FILE: keyFile,
    TENANTOPS_TEST_DIR: dir,
  };
  Object.assign(process.env, env);
  const { runMigrations } = await import("../../src/cli/migrate");
  await runMigrations({ migrationsFolder: "migrations" });
  for (const [k, v] of Object.entries(env)) project.provide(k as never, v as never);
  return async () => {
    await pg?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  };
}
