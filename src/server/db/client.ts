import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { config } from "../config";
import * as schema from "./schema";

export type Db = PostgresJsDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | Tx;

type Holder = { sql: postgres.Sql; db: Db };
const globalKey = Symbol.for("tenantops.db");
const g = globalThis as unknown as Record<symbol, Holder | undefined>;

/**
 * Lazily created connection pool. The runtime role (DATABASE_URL) has DML privileges only;
 * migrations use MIGRATION_DATABASE_URL through the CLI.
 */
export function db(): Db {
  let h = g[globalKey];
  if (!h) {
    const sql = postgres(config().databaseUrl, {
      max: Number(process.env.DB_POOL_MAX ?? 10),
      idle_timeout: 30,
      connect_timeout: 10,
      prepare: true,
      onnotice: () => {},
      connection: { application_name: process.env.TENANTOPS_PROCESS ?? "tenantops-web" },
    });
    h = { sql, db: drizzle(sql, { schema }) };
    g[globalKey] = h;
  }
  return h.db;
}

export async function closeDb(): Promise<void> {
  const h = g[globalKey];
  if (h) {
    g[globalKey] = undefined;
    await h.sql.end({ timeout: 5 });
  }
}

export { schema };
