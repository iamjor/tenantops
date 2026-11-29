import { describe, expect, it } from "vitest";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db, schema, closeDb } from "../../src/server/db/client";
import { encrypt } from "../../src/server/crypto/keyring";
import { createTask, getTask } from "../../src/server/tasks/service";
import { listInventory } from "../../src/server/inventory/store";
import { recoveryManifest } from "../../src/server/ops/recovery";
import { makeUser, makeWorkspace } from "../helpers/fixtures";
import {
  createDatabase,
  dropDatabase,
  migrateDatabase,
  uniqueDbName,
  switchDatabase,
} from "../helpers/isolated-db";

/**
 * Upgrade of a populated database from the previous release's schema. The previous schema is
 * derived from the migration history (journal entries up to the last migration before the newest
 * one), never hand-written. Workers are not running during the upgrade, as the runbook requires.
 */
function migrationsUpTo(lastIdx: number): string {
  const dir = mkdtempSync(join(tmpdir(), "tenantops-migrations-"));
  cpSync("migrations/meta", join(dir, "meta"), { recursive: true });
  const journal = JSON.parse(readFileSync("migrations/meta/_journal.json", "utf8")) as {
    entries: Array<{ idx: number; tag: string }>;
  };
  journal.entries = journal.entries.filter((e) => e.idx <= lastIdx);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal, null, 2));
  for (const e of journal.entries) cpSync(join("migrations", `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
  return dir;
}

describe("populated upgrade from the previous schema", () => {
  it("preserves existing data and keeps it usable after applying the newest migration", async () => {
    const journal = JSON.parse(readFileSync("migrations/meta/_journal.json", "utf8")) as {
      entries: { idx: number }[];
    };
    const newest = Math.max(...journal.entries.map((e) => e.idx));
    expect(readdirSync("migrations").filter((f) => f.endsWith(".sql"))).toHaveLength(journal.entries.length);
    const previous = migrationsUpTo(newest - 1);
    const name = uniqueDbName("upgrade");
    const saved = { app: process.env.DATABASE_URL, migration: process.env.MIGRATION_DATABASE_URL };
    await createDatabase(name);
    try {
      await migrateDatabase(name, previous);
      await switchDatabase(name);

      // Populate with the previous schema. Tables the newest migration changes are written with
      // SQL, because the current ORM schema already lists the new columns.
      const admin = await makeUser({ role: "admin" });
      const wsId = randomUUID();
      const connId = randomUUID();
      const snapId = randomUUID();
      await db().execute(
        sql`INSERT INTO workspaces (id, name, slug, mode) VALUES (${wsId}, 'Upgrade drill', 'upgrade-drill', 'demo')`,
      );
      await db().execute(
        sql`INSERT INTO tenant_connections (id, workspace_id, display_name) VALUES (${connId}, ${wsId}, 'Synthetic demo tenant')`,
      );
      await db().execute(
        sql`INSERT INTO inventory_snapshots (id, workspace_id, connection_id, source, status, item_count)
            VALUES (${snapId}, ${wsId}, ${connId}, 'sharepoint.sites', 'complete', 1)`,
      );
      await db().execute(
        sql`INSERT INTO inventory_items (workspace_id, connection_id, source, external_id, data, last_snapshot_id)
            VALUES (${wsId}, ${connId}, 'sharepoint.sites', 'site-synthetic-1',
                    ${JSON.stringify({ id: "site-synthetic-1", displayName: "Synthetic site", webUrl: "https://contoso.sharepoint.com/sites/Upgrade" })}::jsonb,
                    ${snapId})`,
      );
      await createTask(admin.actor, wsId, { title: "Task before upgrade", visibility: "private" });
      const [task] = await db().select().from(schema.tasks).where(eq(schema.tasks.workspaceId, wsId));
      const memoryId = randomUUID();
      await db()
        .insert(schema.aiMemories)
        .values({
          id: memoryId,
          workspaceId: wsId,
          ownerId: admin.user.id,
          kind: "context",
          status: "accepted",
          contentEnc: encrypt("Memory before upgrade", `memory:${memoryId}`),
          charCount: 21,
          source: "user",
          expiresAt: new Date(Date.now() + 86_400_000),
        });
      const before = await recoveryManifest();

      // Upgrade with the real migration set; services restart afterwards (new pool).
      await closeDb();
      await migrateDatabase(name);
      await switchDatabase(name);
      const after = await recoveryManifest();

      expect(after.schemaFingerprint).not.toBe(before.schemaFingerprint);
      for (const [table, rows] of Object.entries(before.tables))
        expect(after.tables[table], table).toBe(rows);
      for (const [col, s] of Object.entries(before.envelopes))
        expect(after.envelopes[col], col).toEqual({ ...s, readable: s.total });
      const added = Object.keys(after.tables).filter((t) => !(t in before.tables));
      for (const t of added) expect(after.tables[t], t).toBe(0);

      // Existing data stays usable through the application; new columns start empty.
      const [conn] = await db()
        .select()
        .from(schema.tenantConnections)
        .where(eq(schema.tenantConnections.id, connId));
      expect(conn!.displayName).toBe("Synthetic demo tenant");
      const items = await listInventory(admin.actor, wsId, "sharepoint.sites", {});
      expect(JSON.stringify(items)).toContain("site-synthetic-1");
      expect((await getTask(admin.actor, wsId, task!.id)).title).toBe("Task before upgrade");
      // Writes that need the new schema work on the upgraded database.
      const fresh = await makeWorkspace("demo");
      expect(fresh.conn.id).toBeTruthy();
    } finally {
      await closeDb();
      process.env.DATABASE_URL = saved.app;
      process.env.MIGRATION_DATABASE_URL = saved.migration;
      const { resetConfigForTests } = await import("../../src/server/config");
      resetConfigForTests();
      await dropDatabase(name);
      rmSync(previous, { recursive: true, force: true });
    }
  });
});
