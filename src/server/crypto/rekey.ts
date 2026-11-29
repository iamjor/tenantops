import { sql } from "drizzle-orm";
import { db } from "../db/client";
import { audit } from "../audit/audit";
import { decryptWith, encryptWith, keyIdOf, loadKeyRing, type KeyRing } from "./keyring";
import { ENVELOPE_COLUMNS, envelopeRows, scanEnvelopes, type EnvelopeStats } from "./envelopes";

/**
 * Key rotation. Web and worker load the key ring once per process and keep it: a running process
 * does not see a key added after it started, and keeps encrypting with the key that was active at
 * its start. Rotation therefore runs only while no other application process is connected (all
 * writers stopped), in fresh one-shot processes, and services are restarted afterwards with the
 * intended key ring. See docs/backup-restore.md#key-rotation.
 */

export type RotationTotals = {
  /** Values under another key than the active one. */
  remaining: number;
  /** Values the key ring cannot open. */
  unreadable: number;
  /** Other application sessions (web, worker or any non-CLI process) on this database. */
  writers: number;
};

export type RekeyResult = RotationTotals & {
  /** Values re-encrypted with the active key by this run. */
  reencrypted: number;
  columns: Record<string, EnvelopeStats & { reencrypted: number }>;
};

export class WritersActiveError extends Error {
  constructor(readonly writers: number) {
    super(`${writers} other application session(s) are connected; stop web and worker before changing keys`);
  }
}

/**
 * Sessions of the runtime role on this database that do not belong to a CLI process. The CLI names
 * its connections "cli"; web and worker use their own names, so any other session may be a writer
 * holding a cached key ring.
 */
export async function otherApplicationSessions(): Promise<number> {
  const [r] = await db().execute<{ n: string }>(
    sql`SELECT count(*)::text AS n FROM pg_stat_activity
        WHERE datname = current_database() AND usename = current_user
          AND pid <> pg_backend_pid() AND coalesce(application_name, '') <> 'cli'`,
  );
  return Number(r!.n);
}

export async function rotationTotals(kr: KeyRing = loadKeyRing()) {
  const columns = await scanEnvelopes(kr);
  const totals: RotationTotals = { remaining: 0, unreadable: 0, writers: await otherApplicationSessions() };
  for (const s of Object.values(columns)) {
    totals.remaining += s.total - s.active;
    totals.unreadable += s.total - s.readable;
  }
  return { activeKey: kr.active, columns, ...totals };
}

/** Number of stored values that reference a key id (by envelope prefix, without decrypting). */
export async function referencesToKey(id: string): Promise<number> {
  let n = 0;
  for (const c of ENVELOPE_COLUMNS) for (const r of await envelopeRows(c)) if (keyIdOf(r.value) === id) n++;
  return n;
}

/**
 * Re-encrypts every envelope in every registered column that is not under the active key. Refuses
 * while other application sessions are connected. A value that does not decrypt is left unchanged
 * and counted. An old key may be retired only after a quiet check reports remaining 0 and
 * unreadable 0.
 */
export async function rekeyAll(): Promise<RekeyResult> {
  const writers = await otherApplicationSessions();
  if (writers > 0) throw new WritersActiveError(writers);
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
      // Compare-and-set on the old envelope so a concurrent change is never overwritten.
      const updated = await db().execute(
        sql`UPDATE ${sql.raw(c.table)} SET ${sql.raw(c.column)} = ${encryptWith(kr, plain, c.aad(r.id))}
            WHERE id::text = ${r.id} AND ${sql.raw(c.column)} = ${r.value}`,
      );
      if (updated.count > 0) reencrypted[c.name]!++;
    }
  }
  const after = await rotationTotals(kr);
  const result: RekeyResult = {
    reencrypted: 0,
    remaining: after.remaining,
    unreadable: after.unreadable,
    writers: after.writers,
    columns: {},
  };
  for (const [name, s] of Object.entries(after.columns)) {
    result.columns[name] = { ...s, reencrypted: reencrypted[name] ?? 0 };
    result.reencrypted += reencrypted[name] ?? 0;
  }
  await audit({
    actorType: "cli",
    action: "crypto.rekey",
    result: result.unreadable === 0 && result.remaining === 0 ? "success" : "failure",
    detail: {
      reencrypted: result.reencrypted,
      remaining: result.remaining,
      unreadable: result.unreadable,
      activeKey: kr.active,
    },
  });
  return result;
}

/** Read-only rotation check: totals per column, nothing is changed. */
export async function rekeyCheck() {
  return rotationTotals();
}
