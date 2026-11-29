import { describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, like } from "drizzle-orm";
import sharp from "sharp";
import { Secret, TOTP } from "otpauth";
import { db, schema, closeDb } from "../../src/server/db/client";
import { encrypt, resetKeyRingForTests } from "../../src/server/crypto/keyring";
import { encryptTotp, newTotpSecret } from "../../src/server/auth/totp";
import { completeMfaLogin, loginWithPassword } from "../../src/server/auth/service";
import { createTask } from "../../src/server/tasks/service";
import { loadDemoData, DEMO_SITE_URLS } from "../../src/server/demo/load";
import { approvePreview, createPreview } from "../../src/server/operations/previews";
import { claimSpecificJob } from "../../src/server/jobs/queue";
import { executeJob } from "../../src/server/jobs/framework";
import { runJobsInline } from "../../src/server/jobs/inline";
import { DomainError } from "../../src/server/errors";
import {
  checkRestoredMfa,
  checkWrongKey,
  compareManifests,
  probeRuntimePrivileges,
  recoveryManifest,
} from "../../src/server/ops/recovery";
import { makeUser, makeWorkspace } from "../helpers/fixtures";
import {
  createDatabase,
  dropDatabase,
  uniqueDbName,
  switchDatabase,
  withIsolatedDatabase,
} from "../helpers/isolated-db";

/**
 * Restore drill on synthetic data. The embedded PostgreSQL has no pg_dump or pg_restore, so the
 * populated source is copied into an independent destination database (CREATE DATABASE ...
 * TEMPLATE); dump and restore fidelity itself is covered only by the Docker drill
 * (docs/backup-restore.md). Everything after the copy runs against the destination with the
 * application's runtime role, the matching key ring and a wrong key ring. No provider is called.
 */
const PASSWORD = "correct horse battery staple";
const code = (secret: string, offsetSteps = 0) =>
  new TOTP({ secret: Secret.fromBase32(secret), algorithm: "SHA1", digits: 6, period: 30 }).generate({
    timestamp: Date.now() + offsetSteps * 30_000,
  });
const meta = { ip: null, userAgent: "restore-drill" };

async function trimRequestTime(): Promise<string | undefined> {
  const rows = await db().select().from(schema.appSettings).where(like(schema.appSettings.key, "demo%"));
  for (const r of rows) {
    const trims = (r.value as { trims?: Record<string, { requestTimeUtc: string }> }).trims ?? {};
    const first = Object.values(trims)[0];
    if (first) return first.requestTimeUtc;
  }
  return undefined;
}

describe("restore drill (synthetic, embedded PostgreSQL)", () => {
  it("restores data, encryption, MFA, holds and jobs into an independent database and fails closed on the wrong key ring", async () => {
    const destination = uniqueDbName("restored");
    const savedRing = process.env.TENANTOPS_ROOT_KEY_FILE;
    try {
      await withIsolatedDatabase("restore_src", async (source) => {
        // --- Populate the source with synthetic data in every area the drill must cover.
        const admin = await makeUser({ role: "admin" });
        const totpSecret = newTotpSecret();
        await db()
          .update(schema.users)
          .set({ totpSecretEnc: encryptTotp(admin.user.id, totpSecret) })
          .where(eq(schema.users.id, admin.user.id));
        const { ws } = await makeWorkspace("demo");
        await loadDemoData(ws.id, { inline: true });
        await createTask(admin.actor, ws.id, { title: "Synthetic restore task", visibility: "private" });
        const png = await sharp({
          create: { width: 64, height: 32, channels: 4, background: { r: 30, g: 90, b: 190, alpha: 1 } },
        })
          .png()
          .toBuffer();
        await db().insert(schema.brandingAssets).values({
          kind: "logo",
          contentType: "image/png",
          data: png,
          byteSize: png.length,
          width: 64,
          height: 32,
          sha256: "synthetic",
        });
        const providerId = randomUUID();
        await db()
          .insert(schema.aiProviderSettings)
          .values({
            id: providerId,
            workspaceId: ws.id,
            provider: "openai",
            enabled: false,
            apiKeyEnc: encrypt("synthetic-provider-key", `ai:${providerId}`),
          });
        const memoryId = randomUUID();
        await db()
          .insert(schema.aiMemories)
          .values({
            id: memoryId,
            workspaceId: ws.id,
            ownerId: admin.user.id,
            kind: "preference",
            status: "accepted",
            contentEnc: encrypt("Synthetic private memory", `memory:${memoryId}`),
            charCount: 24,
            source: "user",
            expiresAt: new Date(Date.now() + 86_400_000),
          });

        // A version trim submitted to the (demo) remote, then caught mid-run by the backup: the
        // job holds its site reservation and an unexpired lease of a worker that no longer exists.
        const site = DEMO_SITE_URLS.find((u) => u.endsWith("/sites/IT"))!;
        const { preview, jobId } = await createPreview(admin.actor, ws.id, {
          kind: "sp.version_trim",
          siteUrl: site,
          policy: { mode: "delete_before_days", days: 365 },
        });
        await approvePreview(admin.actor, ws.id, preview.id, preview.hash);
        const job = (await claimSpecificJob(jobId, "worker-before-backup", 60))!;
        await executeJob(job, "worker-before-backup", 60);
        const [submitted] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
        expect(submitted!.state).toBe("submitted_external");
        const submittedAt = await trimRequestTime();
        expect(submittedAt).toBeTruthy();
        await db()
          .update(schema.jobs)
          .set({ leaseOwner: "worker-before-backup", leaseExpiresAt: new Date(Date.now() + 3_600_000) })
          .where(eq(schema.jobs.id, jobId));

        const expected = await recoveryManifest();
        expect(expected.branding.logo).toMatch(/^[0-9a-f]{64}$/);
        for (const e of Object.values(expected.envelopes)) expect(e.readable).toBe(e.total);

        // --- Independent destination: a copy of the source; the source itself is never touched.
        await closeDb();
        await createDatabase(destination, source);
        await switchDatabase(destination);

        // Same contents, schema, encrypted values and images; runtime role keeps production grants.
        expect(compareManifests(expected, await recoveryManifest())).toEqual([]);
        const probes = await probeRuntimePrivileges();
        expect(probes.filter((p) => !p.ok)).toEqual([]);
        expect(probes.length).toBeGreaterThanOrEqual(8);

        // The wrong-key check must not pass when values open (here: the matching ring).
        expect((await checkWrongKey(expected)).result).toBe("opened");

        // Read-only drill check of the restored seed: no session, replay step unchanged.
        expect(await checkRestoredMfa(admin.user.email, code(totpSecret))).toBe("accepted");
        expect(await checkRestoredMfa(admin.user.email, code(totpSecret, 10))).toBe("rejected");
        const [unchanged] = await db().select().from(schema.users).where(eq(schema.users.id, admin.user.id));
        expect(unchanged!.totpLastStep).toBeNull();

        // Fresh sign-in with the restored password and TOTP seed (matching key ring).
        const login = await loginWithPassword(admin.user.email, PASSWORD, meta);
        expect(login.session.state).toBe("pending_mfa");
        const done = await completeMfaLogin(login.session, login.user, { code: code(totpSecret) });
        expect(done).toBeTruthy();

        // Restored holds still block an overlapping change on the same site.
        const second = await createPreview(admin.actor, ws.id, {
          kind: "sp.version_trim",
          siteUrl: site,
          policy: { mode: "delete_before_days", days: 365 },
        });
        await expect(
          approvePreview(admin.actor, ws.id, second.preview.id, second.preview.hash),
        ).rejects.toThrow("scope_busy");

        // The pre-backup lease is respected until it expires; then the job resumes from its
        // checkpoint by reading status. The remote trim request is never sent again.
        expect(await claimSpecificJob(jobId, "worker-after-restore", 60)).toBeFalsy();
        await db()
          .update(schema.jobs)
          .set({ leaseExpiresAt: new Date(Date.now() - 1000) })
          .where(eq(schema.jobs.id, jobId));
        await runJobsInline([jobId], { maxRounds: 10 });
        const [after] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
        expect(["succeeded", "verifying"]).toContain(after!.state);
        expect(await trimRequestTime()).toBe(submittedAt);

        // Wrong key ring: MFA fails with an error, nothing is reset or re-enrolled, ciphertext stays.
        const before = await db().select().from(schema.users).where(eq(schema.users.id, admin.user.id));
        const wrong = join(
          process.env.TENANTOPS_TEST_DIR!,
          `wrong-ring-${randomBytes(3).toString("hex")}.json`,
        );
        writeFileSync(
          wrong,
          JSON.stringify({ active: "1", keys: { "1": randomBytes(32).toString("base64") } }),
          {
            mode: 0o600,
          },
        );
        process.env.TENANTOPS_ROOT_KEY_FILE = wrong;
        resetKeyRingForTests();
        const retry = await loginWithPassword(admin.user.email, PASSWORD, meta);
        const failure = await completeMfaLogin(retry.session, retry.user, {
          code: code(totpSecret, 1),
        }).catch((e: unknown) => e);
        expect(failure).toBeInstanceOf(Error);
        expect(failure).not.toBeInstanceOf(DomainError);
        const [stillEnrolled] = await db()
          .select()
          .from(schema.users)
          .where(eq(schema.users.id, admin.user.id));
        expect(stillEnrolled!.totpSecretEnc).toBe(before[0]!.totpSecretEnc);
        expect(stillEnrolled!.mfaEnabledAt).toEqual(before[0]!.mfaEnabledAt);
        expect(await checkRestoredMfa(admin.user.email, code(totpSecret, 1))).toBe("unreadable");
        // Structured fail-closed result only with the expected data present and nothing opening.
        // The manifest describes the database as it is now: the test steps above wrote sessions,
        // jobs and audit rows, which the real drill's read-only checks never do.
        const current = await recoveryManifest();
        expect(await checkWrongKey(current)).toEqual({ result: "fail-closed" });
        // The manifest taken before those writes no longer describes the data: not a pass.
        expect((await checkWrongKey(expected)).result).toBe("inconclusive");
        const otherData = {
          ...current,
          tables: { ...current.tables, tasks: (current.tables.tasks ?? 0) + 1 },
        };
        expect((await checkWrongKey(otherData)).result).toBe("inconclusive");
        const otherCiphertext = {
          ...current,
          envelopeDigests: { ...current.envelopeDigests, assistant_memory: "0".repeat(64) },
        };
        expect((await checkWrongKey(otherCiphertext)).result).toBe("inconclusive");
        const wrongView = await recoveryManifest();
        for (const e of Object.values(wrongView.envelopes)) expect(e.readable).toBe(0);
        const diffs = compareManifests(expected, wrongView);
        expect(diffs.some((d) => d.includes("do not open with this key ring"))).toBe(true);
        const [memory] = await db()
          .select()
          .from(schema.aiMemories)
          .where(and(eq(schema.aiMemories.id, memoryId), eq(schema.aiMemories.ownerId, admin.user.id)));
        expect(memory!.contentEnc).toBeTruthy();
      });
    } finally {
      process.env.TENANTOPS_ROOT_KEY_FILE = savedRing;
      resetKeyRingForTests();
      await dropDatabase(destination);
    }
  });
});
