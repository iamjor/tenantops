import { createHash } from "node:crypto";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import { db } from "../db/client";
import { config } from "../config";
import { loadKeyRing } from "../crypto/keyring";
import { ENVELOPE_COLUMNS, envelopeRows, scanEnvelopes, type EnvelopeStats } from "../crypto/envelopes";

/**
 * Restore verification. A manifest records what a recovery point must contain without any secret
 * or row content: per-table row counts, a schema fingerprint, job and reservation states, SHA-256
 * of organization images, and per-column envelope counts with how many open with the key ring.
 * Create one with the backup (`recovery-manifest`), then compare the restored copy against it and
 * probe the runtime role's privileges (`verify-restore`). Everything runs as the runtime role.
 */
export type RecoveryManifest = {
  format: 1;
  createdAt: string;
  schemaFingerprint: string;
  tables: Record<string, number>;
  jobsByState: Record<string, number>;
  reservationsByState: Record<string, number>;
  branding: Record<string, string>;
  envelopes: Record<string, EnvelopeStats>;
  /** SHA-256 over every stored ciphertext with its row id, per column: detects any change. */
  envelopeDigests: Record<string, string>;
};

/** Tables that change while an installation is idle (sign-in state, rate limits); counted, not compared. */
export const VOLATILE_TABLES = ["sessions", "rate_limit_buckets", "oidc_transactions"] as const;

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

/** Digest of the stored ciphertexts per encrypted column; needs no key ring. */
export async function envelopeDigests(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const c of ENVELOPE_COLUMNS) {
    const h = createHash("sha256");
    for (const r of await envelopeRows(c)) h.update(`${r.id}:${r.value}\n`);
    out[c.name] = h.digest("hex");
  }
  return out;
}

export async function recoveryManifest(): Promise<RecoveryManifest> {
  const tables = await db().execute<{ table_name: string }>(
    sql`SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
  );
  const counts: Record<string, number> = {};
  for (const { table_name } of tables) {
    if (!IDENT.test(table_name)) continue;
    const [r] = await db().execute<{ n: string }>(sql.raw(`SELECT count(*)::text AS n FROM ${table_name}`));
    counts[table_name] = Number(r!.n);
  }
  const columns = await db().execute<{ t: string; c: string; ty: string; nul: string }>(
    sql`SELECT table_name AS t, column_name AS c, data_type AS ty, is_nullable AS nul
        FROM information_schema.columns WHERE table_schema = 'public'
        ORDER BY table_name, column_name`,
  );
  const fingerprint = createHash("sha256")
    .update(columns.map((r) => `${r.t}.${r.c}:${r.ty}:${r.nul}`).join("\n"))
    .digest("hex");
  const group = async (q: ReturnType<typeof sql>) => {
    const rows = await db().execute<{ k: string; n: string }>(q);
    return Object.fromEntries(rows.map((r) => [r.k, Number(r.n)]));
  };
  const branding = await db().execute<{ kind: string; sha: string }>(
    sql`SELECT kind, encode(sha256(data), 'hex') AS sha FROM branding_assets ORDER BY kind`,
  );
  return {
    format: 1,
    createdAt: new Date().toISOString(),
    schemaFingerprint: fingerprint,
    tables: counts,
    jobsByState: await group(sql`SELECT state::text AS k, count(*)::text AS n FROM jobs GROUP BY state`),
    reservationsByState: await group(
      sql`SELECT state AS k, count(*)::text AS n FROM scope_reservations GROUP BY state`,
    ),
    branding: Object.fromEntries(branding.map((b) => [b.kind, b.sha])),
    envelopes: await scanEnvelopes(loadKeyRing()),
    envelopeDigests: await envelopeDigests(),
  };
}

/** Differences between the expected (backup-time) and actual (restored) manifest. */
export function compareManifests(expected: RecoveryManifest, actual: RecoveryManifest): string[] {
  const out: string[] = [];
  if (expected.format !== 1) out.push("unsupported manifest format");
  if (expected.schemaFingerprint !== actual.schemaFingerprint) out.push("schema differs from the backup");
  const tables = new Set([...Object.keys(expected.tables), ...Object.keys(actual.tables)]);
  for (const t of [...tables].sort()) {
    if ((VOLATILE_TABLES as readonly string[]).includes(t)) continue;
    if (expected.tables[t] !== actual.tables[t])
      out.push(
        `table ${t}: expected ${expected.tables[t] ?? "missing"} rows, found ${actual.tables[t] ?? "missing"}`,
      );
  }
  const same = (label: string, a: Record<string, unknown>, b: Record<string, unknown>) => {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
      if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push(`${label} ${k} differs`);
  };
  same("jobs in state", expected.jobsByState, actual.jobsByState);
  same("reservations in state", expected.reservationsByState, actual.reservationsByState);
  same("organization image", expected.branding, actual.branding);
  for (const [name, d] of Object.entries(expected.envelopeDigests ?? {}))
    if (actual.envelopeDigests?.[name] !== d)
      out.push(`encrypted ${name}: stored ciphertext differs from the backup`);
  for (const [name, e] of Object.entries(expected.envelopes)) {
    const a = actual.envelopes[name];
    if (!a || a.total !== e.total)
      out.push(`encrypted ${name}: expected ${e.total} values, found ${a?.total ?? 0}`);
    else if (a.readable !== a.total)
      out.push(
        `encrypted ${name}: ${a.total - a.readable} of ${a.total} values do not open with this key ring`,
      );
  }
  return out;
}

export type PrivilegeProbe = { probe: string; expected: "denied" | "allowed"; outcome: string; ok: boolean };

/**
 * Checks the runtime role (DATABASE_URL) against the production grant model. Every statement runs
 * in a transaction that is rolled back; WHERE false keeps permitted statements from touching rows.
 */
export async function probeRuntimePrivileges(): Promise<PrivilegeProbe[]> {
  const client = postgres(config().databaseUrl, { max: 1, onnotice: () => {} });
  const probes: Array<Omit<PrivilegeProbe, "outcome" | "ok">> = [
    { probe: "create a table", expected: "denied" },
    { probe: "alter an application table", expected: "denied" },
    { probe: "write migration metadata", expected: "denied" },
    { probe: "update audit events", expected: "denied" },
    { probe: "delete audit events", expected: "denied" },
    { probe: "read and change application rows", expected: "allowed" },
    { probe: "append audit events", expected: "allowed" },
  ];
  const statements: Record<string, string[]> = {
    "create a table": ["CREATE TABLE tenantops_restore_probe (x int)"],
    "alter an application table": ["ALTER TABLE tasks ADD COLUMN tenantops_restore_probe int"],
    "write migration metadata": ["DELETE FROM drizzle.__drizzle_migrations WHERE false"],
    "update audit events": ["UPDATE audit_events SET action = action WHERE false"],
    "delete audit events": ["DELETE FROM audit_events WHERE false"],
    "read and change application rows": [
      "SELECT 1 FROM users LIMIT 1",
      "UPDATE tasks SET title = title WHERE false",
      "DELETE FROM sessions WHERE false",
    ],
    "append audit events": [
      "INSERT INTO audit_events (actor_type, action, result) SELECT 'cli', 'restore.probe', 'success' WHERE false",
    ],
  };
  const out: PrivilegeProbe[] = [];
  try {
    const [role] = await client<
      { rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean; rolbypassrls: boolean }[]
    >`
      SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
    const elevated = !role || role.rolsuper || role.rolcreaterole || role.rolcreatedb || role.rolbypassrls;
    out.push({
      probe: "runtime role has no superuser, role, database or RLS-bypass attributes",
      expected: "denied",
      outcome: elevated ? "elevated" : "denied",
      ok: !elevated,
    });
    for (const p of probes) {
      let outcome = "allowed";
      try {
        await client.begin(async (tx) => {
          for (const s of statements[p.probe]!) await tx.unsafe(s);
          throw Object.assign(new Error("rollback"), { code: "ROLLBACK_PROBE" });
        });
      } catch (e) {
        const code = (e as { code?: string }).code;
        outcome =
          code === "ROLLBACK_PROBE" ? "allowed" : code === "42501" ? "denied" : `error ${code ?? "unknown"}`;
      }
      out.push({ ...p, outcome, ok: outcome === p.expected });
    }
  } finally {
    await client.end({ timeout: 5 });
  }
  return out;
}

/**
 * Non-mutating second-factor check for restore drills: opens the restored TOTP seed of a local
 * account with the current key ring and validates one code. No session is created and the replay
 * step is not advanced. A seed that does not open (wrong or missing key) is reported, never reset.
 */
export async function checkRestoredMfa(
  email: string,
  code: string,
): Promise<"accepted" | "rejected" | "unreadable" | "not_enrolled"> {
  const { normalizeEmail } = await import("../auth/crypto-utils");
  const { decryptTotp, verifyTotp } = await import("../auth/totp");
  const [user] = await db().execute<{
    id: string;
    totp_secret_enc: string | null;
    totp_last_step: number | null;
  }>(
    sql`SELECT id::text AS id, totp_secret_enc, totp_last_step FROM users
        WHERE email = ${normalizeEmail(email)} AND kind = 'local' LIMIT 1`,
  );
  if (!user?.totp_secret_enc) return "not_enrolled";
  let secret: string;
  try {
    secret = decryptTotp(user.id, user.totp_secret_enc);
  } catch {
    return "unreadable";
  }
  return verifyTotp(secret, code, user.totp_last_step ?? null) === null ? "rejected" : "accepted";
}

/**
 * Fail-closed check for restore drills, run with a deliberately wrong key ring. It passes only if
 * the database is reachable and holds the backed-up data (same row counts and ciphertext digests),
 * at least one encrypted value exists, and none of them opens. Any other outcome is inconclusive
 * or a failure; errors such as a missing key file throw before a result is produced.
 */
export async function checkWrongKey(
  expected: RecoveryManifest,
): Promise<{ result: "fail-closed" | "opened" | "inconclusive"; reason?: string }> {
  const actual = await recoveryManifest();
  const differences = compareManifests(expected, actual).filter(
    (d) => !d.includes("do not open with this key ring"),
  );
  if (differences.length > 0)
    return { result: "inconclusive", reason: "restored data differs from the backup" };
  const totals = Object.values(actual.envelopes).reduce(
    (a, e) => ({ total: a.total + e.total, readable: a.readable + e.readable }),
    { total: 0, readable: 0 },
  );
  if (totals.total === 0) return { result: "inconclusive", reason: "no encrypted values to check" };
  if (totals.readable > 0)
    return { result: "opened", reason: `${totals.readable} values opened with the wrong key ring` };
  return { result: "fail-closed" };
}
