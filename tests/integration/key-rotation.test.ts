import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import {
  decryptWith,
  encryptWith,
  parseKeyRing,
  resetKeyRingForTests,
} from "../../src/server/crypto/keyring";
import { ENVELOPE_COLUMNS, scanEnvelopes } from "../../src/server/crypto/envelopes";
import { rekeyAll } from "../../src/server/crypto/rekey";
import { makeUser, makeWorkspace } from "../helpers/fixtures";
import { withIsolatedDatabase } from "../helpers/isolated-db";

// Documented rotation: add a key, rekey, remove the old key once rekey reports nothing left.
// Every encrypted column must survive it. Before this test, assistant memories, automation
// secrets, pending TOTP seeds and OIDC verifiers stayed under the old key and became unreadable.
const k1 = randomBytes(32).toString("base64");
const k2 = randomBytes(32).toString("base64");
const ringFile = (name: string, json: object) => {
  const p = join(process.env.TENANTOPS_TEST_DIR!, `${name}-${randomBytes(3).toString("hex")}.json`);
  writeFileSync(p, JSON.stringify(json), { mode: 0o600 });
  return p;
};
const useRing = (path: string) => {
  process.env.TENANTOPS_ROOT_KEY_FILE = path;
  resetKeyRingForTests();
};

describe("key rotation covers every encrypted column", () => {
  // Rotation runs as a CLI process (no web or worker sessions); the test pool takes that name.
  const savedProcess = process.env.TENANTOPS_PROCESS;
  beforeAll(() => {
    process.env.TENANTOPS_PROCESS = "cli";
  });
  afterAll(() => {
    if (savedProcess === undefined) delete process.env.TENANTOPS_PROCESS;
    else process.env.TENANTOPS_PROCESS = savedProcess;
  });

  it("re-encrypts all registered envelopes so the old key can be removed without data loss", async () => {
    const savedRing = process.env.TENANTOPS_ROOT_KEY_FILE;
    try {
      await withIsolatedDatabase("rotation", async () => {
        const ring1 = { active: "1", keys: { "1": k1 } };
        const kr1 = parseKeyRing(JSON.stringify(ring1));
        useRing(ringFile("ring1", ring1));
        const user = await makeUser({ role: "admin" });
        const { ws } = await makeWorkspace("demo");
        const ids = {
          ai: randomUUID(),
          memory: randomUUID(),
          automation: randomUUID(),
          oidc: "synthetic-oidc-tx",
        };
        const plain: Record<string, string> = {
          totp_secret: "JBSWY3DPEHPK3PXPSYNTHETIC",
          totp_pending: "KRSXG5CTMVRXEZLUSYNTHETIC",
          ai_provider_key: "synthetic-provider-key-value",
          assistant_memory: "Synthetic remembered preference",
          automation_secret: "synthetic-webhook-secret",
          oidc_verifier: "synthetic-pkce-verifier",
        };
        await db()
          .update(schema.users)
          .set({
            totpSecretEnc: encryptWith(kr1, plain.totp_secret!, `totp:${user.user.id}`),
            totpPendingEnc: encryptWith(kr1, plain.totp_pending!, `totp:pending:${user.user.id}`),
          })
          .where(eq(schema.users.id, user.user.id));
        await db()
          .insert(schema.aiProviderSettings)
          .values({
            id: ids.ai,
            workspaceId: ws.id,
            provider: "openai",
            apiKeyEnc: encryptWith(kr1, plain.ai_provider_key!, `ai:${ids.ai}`),
          });
        await db()
          .insert(schema.aiMemories)
          .values({
            id: ids.memory,
            workspaceId: ws.id,
            ownerId: user.user.id,
            kind: "preference",
            status: "accepted",
            contentEnc: encryptWith(kr1, plain.assistant_memory!, `memory:${ids.memory}`),
            charCount: plain.assistant_memory!.length,
            source: "user",
            expiresAt: new Date(Date.now() + 86_400_000),
          });
        await db()
          .insert(schema.automationConnections)
          .values({
            id: ids.automation,
            workspaceId: ws.id,
            name: "Synthetic n8n",
            baseUrl: "https://n8n.example.com",
            authHeaderName: "X-Synthetic-Auth",
            authSecretEnc: encryptWith(
              kr1,
              plain.automation_secret!,
              `automation-connection:${ids.automation}`,
            ),
            createdBy: user.user.id,
          });
        await db()
          .insert(schema.oidcTransactions)
          .values({
            id: ids.oidc,
            purpose: "login",
            state: "synthetic-state",
            nonce: "synthetic-nonce",
            codeVerifierEnc: encryptWith(kr1, plain.oidc_verifier!, `oidc:${ids.oidc}`),
            expiresAt: new Date(Date.now() + 600_000),
          });

        // Rotate: key 2 becomes active, key 1 stays available for the rekey run.
        useRing(ringFile("ring12", { active: "2", keys: { "1": k1, "2": k2 } }));
        const first = await rekeyAll();
        expect(first.reencrypted).toBe(ENVELOPE_COLUMNS.length);
        expect(first.remaining).toBe(0);
        expect(first.unreadable).toBe(0);
        expect((await rekeyAll()).reencrypted).toBe(0);

        // Remove the old key: everything must still open, with the original plaintext.
        const ring2 = { active: "2", keys: { "2": k2 } };
        const kr2 = parseKeyRing(JSON.stringify(ring2));
        useRing(ringFile("ring2", ring2));
        const stats = await scanEnvelopes(kr2);
        for (const c of ENVELOPE_COLUMNS)
          expect(stats[c.name], c.name).toEqual({ total: 1, active: 1, readable: 1 });
        const [u] = await db().select().from(schema.users).where(eq(schema.users.id, user.user.id));
        expect(decryptWith(kr2, u!.totpSecretEnc!, `totp:${user.user.id}`)).toBe(plain.totp_secret);
        expect(decryptWith(kr2, u!.totpPendingEnc!, `totp:pending:${user.user.id}`)).toBe(plain.totp_pending);
        const [m] = await db().select().from(schema.aiMemories).where(eq(schema.aiMemories.id, ids.memory));
        expect(decryptWith(kr2, m!.contentEnc, `memory:${ids.memory}`)).toBe(plain.assistant_memory);
        const [a] = await db()
          .select()
          .from(schema.automationConnections)
          .where(eq(schema.automationConnections.id, ids.automation));
        expect(decryptWith(kr2, a!.authSecretEnc!, `automation-connection:${ids.automation}`)).toBe(
          plain.automation_secret,
        );

        // A value bound to another row cannot be opened: it is left unchanged and reported.
        const foreign = encryptWith(kr2, "synthetic", `memory:${randomUUID()}`);
        await db()
          .update(schema.aiMemories)
          .set({ contentEnc: foreign })
          .where(eq(schema.aiMemories.id, ids.memory));
        const third = await rekeyAll();
        expect(third.unreadable).toBe(1);
        const [m2] = await db().select().from(schema.aiMemories).where(eq(schema.aiMemories.id, ids.memory));
        expect(m2!.contentEnc).toBe(foreign);
      });
    } finally {
      process.env.TENANTOPS_ROOT_KEY_FILE = savedRing;
      resetKeyRingForTests();
    }
  });
});
