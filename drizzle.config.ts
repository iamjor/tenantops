import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "./src/server/db/schema.ts",
  out: "./migrations",
  dialect: "postgresql",
  strict: true,
  dbCredentials: { url: process.env.MIGRATION_DATABASE_URL ?? "postgres://unused@localhost/unused" },
});
