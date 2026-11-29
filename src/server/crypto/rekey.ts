import { eq, isNotNull } from "drizzle-orm";
import { db, schema } from "../db/client";
import { audit } from "../audit/audit";
import { decrypt, encrypt, keyIdOf, loadKeyRing } from "./keyring";

/**
 * Re-encrypts every envelope that is not under the active key. Safe to run repeatedly.
 * After it reports zero remaining old-key values, the old key can be removed from the key ring.
 */
export async function rekeyAll(): Promise<number> {
  const active = loadKeyRing().active;
  let n = 0;
  const users = await db().select().from(schema.users).where(isNotNull(schema.users.totpSecretEnc));
  for (const u of users) {
    if (u.totpSecretEnc && keyIdOf(u.totpSecretEnc) !== active) {
      const aad = `totp:${u.id}`;
      await db()
        .update(schema.users)
        .set({ totpSecretEnc: encrypt(decrypt(u.totpSecretEnc, aad), aad) })
        .where(eq(schema.users.id, u.id));
      n++;
    }
  }
  const providers = await db()
    .select()
    .from(schema.aiProviderSettings)
    .where(isNotNull(schema.aiProviderSettings.apiKeyEnc));
  for (const p of providers) {
    if (p.apiKeyEnc && keyIdOf(p.apiKeyEnc) !== active) {
      const aad = `ai:${p.id}`;
      await db()
        .update(schema.aiProviderSettings)
        .set({ apiKeyEnc: encrypt(decrypt(p.apiKeyEnc, aad), aad) })
        .where(eq(schema.aiProviderSettings.id, p.id));
      n++;
    }
  }
  await audit({
    actorType: "cli",
    action: "crypto.rekey",
    result: "success",
    detail: { reencrypted: n, activeKey: active },
  });
  return n;
}
