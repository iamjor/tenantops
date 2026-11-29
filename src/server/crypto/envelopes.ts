import { sql } from "drizzle-orm";
import { db } from "../db/client";
import { decryptWith, keyIdOf, type KeyRing } from "./keyring";

/**
 * Every column that stores a key-ring envelope, with the associated data its writer binds to the
 * row. Key rotation, rotation checks and restore verification all walk this list, so a new
 * encrypted column must be added here (tests/unit/envelope-registry.test.ts enforces it).
 */
export const ENVELOPE_COLUMNS = [
  { name: "totp_secret", table: "users", column: "totp_secret_enc", aad: (id: string) => `totp:${id}` },
  {
    name: "totp_pending",
    table: "users",
    column: "totp_pending_enc",
    aad: (id: string) => `totp:pending:${id}`,
  },
  {
    name: "ai_provider_key",
    table: "ai_provider_settings",
    column: "api_key_enc",
    aad: (id: string) => `ai:${id}`,
  },
  {
    name: "assistant_memory",
    table: "ai_memories",
    column: "content_enc",
    aad: (id: string) => `memory:${id}`,
  },
  {
    name: "automation_secret",
    table: "automation_connections",
    column: "auth_secret_enc",
    aad: (id: string) => `automation-connection:${id}`,
  },
  {
    name: "oidc_verifier",
    table: "oidc_transactions",
    column: "code_verifier_enc",
    aad: (id: string) => `oidc:${id}`,
  },
] as const;

export type EnvelopeColumn = (typeof ENVELOPE_COLUMNS)[number];

export type EnvelopeStats = {
  /** Non-null envelopes in the column. */
  total: number;
  /** Envelopes encrypted with the key ring's active key. */
  active: number;
  /** Envelopes that decrypt with the supplied key ring (checked without returning plaintext). */
  readable: number;
};

/** Reads id and envelope of every non-null value. Identifiers are constants from the registry. */
export async function envelopeRows(c: EnvelopeColumn): Promise<Array<{ id: string; value: string }>> {
  const rows = await db().execute<{ id: string; value: string }>(
    sql.raw(
      `SELECT id::text AS id, ${c.column} AS value FROM ${c.table} WHERE ${c.column} IS NOT NULL ORDER BY id`,
    ),
  );
  return [...rows];
}

/** Counts envelopes per column and how many the key ring can open. Never returns plaintext. */
export async function scanEnvelopes(kr: KeyRing): Promise<Record<string, EnvelopeStats>> {
  const out: Record<string, EnvelopeStats> = {};
  for (const c of ENVELOPE_COLUMNS) {
    const s: EnvelopeStats = { total: 0, active: 0, readable: 0 };
    for (const r of await envelopeRows(c)) {
      s.total++;
      if (keyIdOf(r.value) === kr.active) s.active++;
      try {
        decryptWith(kr, r.value, c.aad(r.id));
        s.readable++;
      } catch {
        // Counted as unreadable: wrong or missing key, or a value bound to another row.
      }
    }
    out[c.name] = s;
  }
  return out;
}
