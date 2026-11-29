import { inject } from "vitest";

// Values provided by global-setup (embedded PostgreSQL and a temporary key ring).
for (const k of ["MIGRATION_DATABASE_URL", "DATABASE_URL", "TENANTOPS_ROOT_KEY_FILE", "TENANTOPS_TEST_DIR"]) {
  process.env[k] = inject(k as never) as string;
}
(process.env as Record<string, string>).NODE_ENV = "test";
process.env.APP_BASE_URL ??= "http://127.0.0.1:3999";
process.env.LOG_LEVEL = "error";
process.env.TENANTOPS_SECRET_DIR = `${process.env.TENANTOPS_TEST_DIR}/secrets`;
