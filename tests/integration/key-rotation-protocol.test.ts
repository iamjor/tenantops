import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import postgres from "postgres";
import { eq } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import { encryptWith, parseKeyRing, resetKeyRingForTests } from "../../src/server/crypto/keyring";
import { rekeyAll, WritersActiveError } from "../../src/server/crypto/rekey";
import { makeUser, makeWorkspace } from "../helpers/fixtures";
import { urlsFor, withIsolatedDatabase } from "../helpers/isolated-db";

/**
 * The rotation protocol with cached key rings: web and worker keep the ring they loaded at start.
 * Key changes therefore refuse while such a process is connected, and an old key can be retired
 * only after a quiet check proves nothing uses it. The CLI is exercised as a real child process.
 */
const root = resolve(__dirname, "../..");
const tsx = join(root, "node_modules/.bin/tsx");
const k1 = randomBytes(32).toString("base64");
const k2 = randomBytes(32).toString("base64");
const ringJson = (active: string, keys: Record<string, string>) => JSON.stringify({ active, keys });
const file = (name: string, text: string) => {
  const p = join(process.env.TENANTOPS_TEST_DIR!, `${name}-${randomBytes(3).toString("hex")}.json`);
  writeFileSync(p, text, { mode: 0o600 });
  return p;
};
const useRing = (path: string) => {
  process.env.TENANTOPS_ROOT_KEY_FILE = path;
  resetKeyRingForTests();
};

function cli(dbName: string, ringPath: string, ...args: string[]) {
  const r = spawnSync(tsx, ["src/cli/main.ts", ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: "test",
      LOG_LEVEL: "error",
      APP_BASE_URL: "https://tenantops.example.com",
      DATABASE_URL: urlsFor(dbName).app,
      TENANTOPS_ROOT_KEY_FILE: ringPath,
    } as NodeJS.ProcessEnv,
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

async function addMemory(
  kr: ReturnType<typeof parseKeyRing>,
  workspaceId: string,
  ownerId: string,
  text: string,
) {
  const id = randomUUID();
  await db()
    .insert(schema.aiMemories)
    .values({
      id,
      workspaceId,
      ownerId,
      kind: "context",
      status: "accepted",
      contentEnc: encryptWith(kr, text, `memory:${id}`),
      charCount: text.length,
      source: "user",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
  return id;
}

describe("key rotation protocol", () => {
  const saved = { process: process.env.TENANTOPS_PROCESS, ring: process.env.TENANTOPS_ROOT_KEY_FILE };
  beforeAll(() => {
    process.env.TENANTOPS_PROCESS = "cli";
  });
  afterAll(() => {
    if (saved.process === undefined) delete process.env.TENANTOPS_PROCESS;
    else process.env.TENANTOPS_PROCESS = saved.process;
    process.env.TENANTOPS_ROOT_KEY_FILE = saved.ring;
    resetKeyRingForTests();
  });

  it("refuses key changes while a writer with a cached ring is connected and retires a key only when unused", async () => {
    await withIsolatedDatabase("rotation_protocol", async (name) => {
      const kr1 = parseKeyRing(ringJson("1", { "1": k1 }));
      useRing(file("ring1", ringJson("1", { "1": k1 })));
      const owner = await makeUser({ role: "admin" });
      const { ws } = await makeWorkspace("demo");
      await addMemory(kr1, ws.id, owner.user.id, "Written before rotation");

      // A running web process: connected as the runtime role, ring {1} cached at its start.
      const web = postgres(urlsFor(name).app, { max: 1, connection: { application_name: "web" } });
      await web`SELECT 1`;
      const ring12 = file("ring12", ringJson("2", { "1": k1, "2": k2 }));
      useRing(ring12);
      try {
        await expect(rekeyAll()).rejects.toBeInstanceOf(WritersActiveError);
        const refused = cli(name, ring12, "rekey");
        expect(refused.status).toBe(3);
        expect(refused.out).toContain("REFUSED");
        const busy = cli(name, ring12, "rekey", "--check", "--require-quiet");
        expect(busy.status).toBe(2); // key-1 values remain; data state reported first
        expect(busy.out).toMatch(/REKEY_CHECK remaining=1 unreadable=0 writers=1/);
        // The stale process keeps encrypting with its cached active key 1.
        await addMemory(kr1, ws.id, owner.user.id, "Written by a stale writer");
      } finally {
        await web.end({ timeout: 5 });
      }

      // Writers stopped. The key is still referenced, so it cannot be retired yet.
      const retireEarly = cli(name, ring12, "retire-key", "--file", ring12, "--id", "1");
      expect(retireEarly.status).toBe(2);
      expect(retireEarly.out).toContain("key 1 is still needed: 2 values use it");
      expect(parseKeyRing(readFileSync(ring12, "utf8")).keys.has("1")).toBe(true);

      // Fresh one-shot rekey at the quiet point, then a quiet check, then retirement.
      const rekey = cli(name, ring12, "rekey");
      expect(rekey.status).toBe(0);
      expect(rekey.out).toContain("REKEY remaining=0 unreadable=0 reencrypted=2");
      const quiet = cli(name, ring12, "rekey", "--check", "--require-quiet");
      expect(quiet.status).toBe(0);
      expect(quiet.out).toContain("REKEY_CHECK remaining=0 unreadable=0 writers=0");
      const retire = cli(name, ring12, "retire-key", "--file", ring12, "--id", "1");
      expect(retire.status).toBe(0);
      const after = parseKeyRing(readFileSync(ring12, "utf8"));
      expect([...after.keys.keys()]).toEqual(["2"]);
      expect(cli(name, ring12, "rekey", "--check").status).toBe(0);
      // The active key can never be retired.
      expect(cli(name, ring12, "retire-key", "--file", ring12, "--id", "2").status).not.toBe(0);
    });
  });

  it("recovers values under a key missing from the mounted ring by merging it from a backup, never overwriting newer keys", async () => {
    await withIsolatedDatabase("rotation_mixed", async (name) => {
      const kr1 = parseKeyRing(ringJson("1", { "1": k1 }));
      const kr2 = parseKeyRing(ringJson("2", { "1": k1, "2": k2 }));
      useRing(file("ring12", ringJson("2", { "1": k1, "2": k2 })));
      const owner = await makeUser({ role: "admin" });
      const { ws } = await makeWorkspace("demo");
      const oldId = await addMemory(kr1, ws.id, owner.user.id, "Older generation");
      await addMemory(kr2, ws.id, owner.user.id, "Newer generation");
      const before = (await db().select().from(schema.aiMemories).where(eq(schema.aiMemories.id, oldId)))[0]!
        .contentEnc;

      // The mounted ring lost key 1 (removed too early): unhealthy, reported with exit status 2.
      const mounted = file("mounted", ringJson("2", { "2": k2 }));
      const check = cli(name, mounted, "rekey", "--check");
      expect(check.status).toBe(2);
      expect(check.out).toContain("REKEY_CHECK remaining=1 unreadable=1 writers=0");

      // A backup whose key 2 differs is a conflict: nothing is written.
      const conflicting = file(
        "conflict",
        ringJson("1", { "1": k1, "2": randomBytes(32).toString("base64") }),
      );
      const mountedBefore = readFileSync(mounted, "utf8");
      const refused = cli(name, mounted, "merge-key", "--from", conflicting, "--into", mounted);
      expect(refused.status).toBe(2);
      expect(refused.out).toContain("REFUSED key id(s) 2 differ");
      expect(readFileSync(mounted, "utf8")).toBe(mountedBefore);

      // The older backup ring supplies key 1; key 2 stays and stays active.
      const backup = file("backup", ringJson("1", { "1": k1 }));
      const merged = cli(name, mounted, "merge-key", "--from", backup, "--into", mounted);
      expect(merged.status).toBe(0);
      expect(merged.out).toContain("Added key id(s) 1");
      const ring = parseKeyRing(readFileSync(mounted, "utf8"));
      expect(ring.active).toBe("2");
      expect([...ring.keys.keys()].sort()).toEqual(["1", "2"]);
      expect(cli(name, mounted, "rekey", "--check").out).toContain("REKEY_CHECK remaining=1 unreadable=0");
      // Nothing was changed in the database by checks or merges; output never contains key bytes.
      const now = (await db().select().from(schema.aiMemories).where(eq(schema.aiMemories.id, oldId)))[0]!
        .contentEnc;
      expect(now).toBe(before);
      for (const out of [check.out, refused.out, merged.out]) {
        expect(out).not.toContain(k1);
        expect(out).not.toContain(k2);
      }
      // Then the normal quiet rekey brings everything under the active key.
      expect(cli(name, mounted, "rekey").status).toBe(0);
      expect(cli(name, mounted, "rekey", "--check", "--require-quiet").status).toBe(0);
    });
  });
});
