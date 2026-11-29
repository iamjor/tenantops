// Development and test only: starts a disposable embedded PostgreSQL in .data/dev-pg.
// Production uses the postgres service in compose.yaml.
import EmbeddedPostgres from "embedded-postgres";
import { existsSync } from "node:fs";

const dir = process.env.DEV_PG_DIR ?? ".data/dev-pg";
const port = Number(process.env.DEV_PG_PORT ?? 55433);
const pg = new EmbeddedPostgres({
  databaseDir: dir,
  user: "postgres",
  password: "devonly",
  port,
  persistent: true,
});
if (!existsSync(`${dir}/PG_VERSION`)) await pg.initialise();
await pg.start();
try {
  await pg.createDatabase("tenantops");
} catch {
  /* exists */
}
const c = pg.getPgClient("tenantops");
await c.connect();
await c.query(
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='tenantops_app') THEN CREATE ROLE tenantops_app LOGIN PASSWORD 'devonly-app'; END IF; END $$`,
);
await c.end();
console.log(`dev postgres on 127.0.0.1:${port} (data in ${dir}). Ctrl+C to stop.`);
const stop = async () => {
  await pg.stop();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
setInterval(() => {}, 1 << 30);
