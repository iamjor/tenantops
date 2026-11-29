import postgres from "postgres";
import { randomBytes } from "node:crypto";
import { closeDb } from "../../src/server/db/client";
import { resetConfigForTests } from "../../src/server/config";
import { runMigrations } from "../../src/cli/migrate";

/**
 * Separate databases in the embedded test cluster for tests that must not touch the shared test
 * database (key rotation, restore copies, upgrades). The runtime role is cluster-wide, so every
 * database gets the same production grants from runMigrations.
 */
const baseAdminUrl = () => process.env.MIGRATION_DATABASE_URL!;
const baseAppUrl = () => process.env.DATABASE_URL!;
const withDb = (url: string, name: string) => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};

export function uniqueDbName(prefix: string): string {
  return `${prefix}_${randomBytes(4).toString("hex")}`;
}

export async function adminQuery<T = unknown>(q: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(baseAdminUrl(), { max: 1, onnotice: () => {} });
  try {
    return await q(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Creates an empty database (optionally as a copy of another, which must have no sessions). */
export async function createDatabase(name: string, template?: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name) || (template && !/^[a-z_][a-z0-9_]{0,62}$/.test(template)))
    throw new Error("invalid database name");
  await adminQuery((sql) => sql.unsafe(`CREATE DATABASE ${name}${template ? ` TEMPLATE ${template}` : ""}`));
}

export async function dropDatabase(name: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error("invalid database name");
  await adminQuery((sql) => sql.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
}

export const urlsFor = (name: string) => ({
  migration: withDb(baseAdminUrl(), name),
  app: withDb(baseAppUrl(), name),
});

/** Points the application's pool (runtime role) and migrations at another database. */
export async function switchDatabase(name: string): Promise<void> {
  await closeDb();
  const u = urlsFor(name);
  process.env.DATABASE_URL = u.app;
  process.env.MIGRATION_DATABASE_URL = u.migration;
  resetConfigForTests();
}

export async function migrateDatabase(name: string, migrationsFolder = "migrations"): Promise<void> {
  const saved = process.env.MIGRATION_DATABASE_URL;
  process.env.MIGRATION_DATABASE_URL = urlsFor(name).migration;
  try {
    await runMigrations({ migrationsFolder });
  } finally {
    process.env.MIGRATION_DATABASE_URL = saved;
  }
}

/** Runs fn against a fresh, fully migrated database, then restores the shared test database. */
export async function withIsolatedDatabase<T>(prefix: string, fn: (name: string) => Promise<T>): Promise<T> {
  const saved = { app: process.env.DATABASE_URL, migration: process.env.MIGRATION_DATABASE_URL };
  const name = uniqueDbName(prefix);
  await createDatabase(name);
  try {
    await migrateDatabase(name);
    await switchDatabase(name);
    return await fn(name);
  } finally {
    await closeDb();
    process.env.DATABASE_URL = saved.app;
    process.env.MIGRATION_DATABASE_URL = saved.migration;
    resetConfigForTests();
    await dropDatabase(name);
  }
}
