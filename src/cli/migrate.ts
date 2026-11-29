import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { readSecret } from "../server/config";

/**
 * Applies migrations with the migration role, then grants the runtime role DML-only privileges.
 * The runtime role cannot alter schema, and cannot UPDATE or DELETE audit events.
 */
export async function runMigrations(opts: { migrationsFolder?: string } = {}): Promise<void> {
  const url = readSecret("MIGRATION_DATABASE_URL") ?? readSecret("DATABASE_URL");
  if (!url) throw new Error("MIGRATION_DATABASE_URL (or _FILE) is required");
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await migrate(drizzle(sql), {
      migrationsFolder: opts.migrationsFolder ?? process.env.TENANTOPS_MIGRATIONS_DIR ?? "migrations",
    });
    const role = process.env.TENANTOPS_DB_APP_ROLE ?? "tenantops_app";
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error("Invalid TENANTOPS_DB_APP_ROLE");
    const exists = await sql`SELECT 1 FROM pg_roles WHERE rolname = ${role}`;
    if (exists.length > 0) {
      await sql.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await sql.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
      await sql.unsafe(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
      await sql.unsafe(`REVOKE UPDATE, DELETE, TRUNCATE ON audit_events FROM ${role}`);
      await sql.unsafe(`REVOKE ALL ON SCHEMA drizzle FROM ${role}`).catch(() => {});
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}
