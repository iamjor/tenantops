import { sql } from "drizzle-orm";
import { db } from "../db/client";
import { audit } from "../audit/audit";
import { decryptWith, encryptWith, keyIdOf, loadKeyRing } from "./keyring";
import { ENVELOPE_COLUMNS, envelopeRows, scanEnvelopes, type EnvelopeStats } from "./envelopes";

export type RekeyResult = {
  /** Values re-encrypted with the active key by this run. */
  reencrypted: number;
  /** Values still under another key after the run (0 means an old key is no longer used). */
  remaining: number;
  /** Values the key ring cannot open; they were left unchanged. */
  unreadable: number;
  columns: Record<string, EnvelopeStats & { reencrypted: number }>;
};

/**
 * Re-encrypts every envelope in every registered column that is not under the active key. Safe to
 * run repeatedly. A value that does not decrypt is left unchanged and counted. An old key may be
 * removed from the key ring only after a run reports remaining 0 and unreadable 0.
 */
export async function rekeyAll(): Promise<RekeyResult> {
  const kr = loadKeyRing();
  const reencrypted: Record<string, number> = {};
  for (const c of ENVELOPE_COLUMNS) {
    reencrypted[c.name] = 0;
    for (const r of await envelopeRows(c)) {
      if (keyIdOf(r.value) === kr.active) continue;
      let plain: string;
      try {
        plain = decryptWith(kr, r.value, c.aad(r.id));
      } catch {
        continue;
      }
      // Compare-and-set on the old envelope so a concurrent writer is never overwritten.
      const updated = await db().execute(
        sql`UPDATE ${sql.raw(c.table)} SET ${sql.raw(c.column)} = ${encryptWith(kr, plain, c.aad(r.id))}
            WHERE id::text = ${r.id} AND ${sql.raw(c.column)} = ${r.value}`,
      );
      if (updated.count > 0) reencrypted[c.name]!++;
    }
  }
  const after = await scanEnvelopes(kr);
  const result: RekeyResult = { reencrypted: 0, remaining: 0, unreadable: 0, columns: {} };
  for (const [name, s] of Object.entries(after)) {
    result.columns[name] = { ...s, reencrypted: reencrypted[name] ?? 0 };
    result.reencrypted += reencrypted[name] ?? 0;
    result.remaining += s.total - s.active;
    result.unreadable += s.total - s.readable;
  }
  await audit({
    actorType: "cli",
    action: "crypto.rekey",
    result: result.unreadable === 0 ? "success" : "failure",
    detail: {
      reencrypted: result.reencrypted,
      remaining: result.remaining,
      unreadable: result.unreadable,
      activeKey: kr.active,
    },
  });
  return result;
}

/** Read-only rotation check: counts per column, nothing is changed. */
export async function rekeyCheck() {
  const kr = loadKeyRing();
  return { activeKey: kr.active, columns: await scanEnvelopes(kr) };
}
