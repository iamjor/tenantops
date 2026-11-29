import { sql } from "drizzle-orm";
import { db } from "./db/client";
import { DomainError } from "./errors";

/**
 * Fixed-window rate limiter backed by PostgreSQL so limits hold across web replicas and restarts.
 * Storage is bounded: rows expire and are removed by the worker maintenance task.
 * Returns the count in the current window.
 */
export async function hit(key: string, windowSeconds: number): Promise<number> {
  const rows = await db().execute<{ count: number }>(sql`
    INSERT INTO rate_limit_buckets (key, window_start, count, expires_at)
    VALUES (${key}, now(), 1, now() + make_interval(secs => ${windowSeconds}))
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN rate_limit_buckets.expires_at <= now() THEN 1 ELSE rate_limit_buckets.count + 1 END,
      window_start = CASE WHEN rate_limit_buckets.expires_at <= now() THEN now() ELSE rate_limit_buckets.window_start END,
      expires_at = CASE WHEN rate_limit_buckets.expires_at <= now()
        THEN now() + make_interval(secs => ${windowSeconds}) ELSE rate_limit_buckets.expires_at END
    RETURNING count`);
  return Number(rows[0]?.count ?? 0);
}

export async function enforce(key: string, limit: number, windowSeconds: number): Promise<void> {
  const count = await hit(key, windowSeconds);
  if (count > limit)
    throw new DomainError("rate_limited", "Too many requests", { retryAfterSeconds: windowSeconds });
}

export async function clearKey(key: string): Promise<void> {
  await db().execute(sql`DELETE FROM rate_limit_buckets WHERE key = ${key}`);
}

export async function pruneExpired(): Promise<number> {
  const rows = await db().execute(
    sql`DELETE FROM rate_limit_buckets WHERE expires_at < now() - interval '1 hour' RETURNING key`,
  );
  return rows.length;
}

/** Current count for a key without incrementing (0 when the window expired). */
export async function peek(key: string): Promise<number> {
  const rows = await db().execute<{ count: number }>(
    sql`SELECT count FROM rate_limit_buckets WHERE key = ${key} AND expires_at > now()`,
  );
  return Number(rows[0]?.count ?? 0);
}

/** Failure-based limiting: blocks once `limit` failures occurred in the window; successes do not count. */
export async function assertNotLocked(key: string, limit: number, windowSeconds: number): Promise<void> {
  if ((await peek(key)) >= limit)
    throw new DomainError("rate_limited", "Too many attempts", { retryAfterSeconds: windowSeconds });
}
