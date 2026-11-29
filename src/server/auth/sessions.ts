import { and, asc, eq, gt, ne, sql } from "drizzle-orm";
import { config } from "../config";
import { db, schema, type DbOrTx } from "../db/client";
import { randomToken, sha256 } from "./crypto-utils";

export type SessionRow = typeof schema.sessions.$inferSelect;
export type UserRow = typeof schema.users.$inferSelect;
export type SessionState = SessionRow["state"];

/** Maximum concurrent sessions per account; the oldest are revoked when exceeded. */
export const MAX_SESSIONS_PER_USER = 10;
const TOUCH_INTERVAL_MS = 60_000;

export function sessionCookieName(secure = config().secureCookies): string {
  // __Host- prefix requires Secure, Path=/ and no Domain: binds the cookie to this exact origin.
  return secure ? "__Host-tenantops_session" : "tenantops_session";
}

export async function createSession(
  input: {
    userId: string;
    state: SessionState;
    authMethod: string;
    userAgent?: string | null;
    strongReauth?: boolean;
    absoluteExpiresAt?: Date;
  },
  tx: DbOrTx = db(),
): Promise<{ token: string; session: SessionRow }> {
  const c = config();
  const token = randomToken();
  const now = new Date();
  const [session] = await tx
    .insert(schema.sessions)
    .values({
      id: sha256(token),
      userId: input.userId,
      state: input.state,
      authMethod: input.authMethod,
      idleExpiresAt: new Date(now.getTime() + c.SESSION_IDLE_MINUTES * 60_000),
      absoluteExpiresAt:
        input.absoluteExpiresAt ?? new Date(now.getTime() + c.SESSION_ABSOLUTE_HOURS * 3_600_000),
      strongReauthAt: input.strongReauth ? now : null,
      userAgent: input.userAgent ? input.userAgent.slice(0, 200) : null,
    })
    .returning();
  // Enforce the concurrent-session cap.
  const existing = await tx
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, input.userId))
    .orderBy(asc(schema.sessions.createdAt));
  const excess = existing.length - MAX_SESSIONS_PER_USER;
  for (let i = 0; i < excess; i++) {
    if (existing[i]!.id !== session!.id)
      await tx.delete(schema.sessions).where(eq(schema.sessions.id, existing[i]!.id));
  }
  return { token, session: session! };
}

/**
 * Resolves a session token. Returns null for unknown, expired, or disabled-account sessions.
 * Sliding idle expiry is extended at most once per minute to limit write load.
 */
export async function loadSession(
  token: string | undefined | null,
): Promise<{ session: SessionRow; user: UserRow } | null> {
  if (!token || token.length > 128) return null;
  const id = sha256(token);
  const now = new Date();
  const rows = await db()
    .select({ session: schema.sessions, user: schema.users })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .where(
      and(
        eq(schema.sessions.id, id),
        gt(schema.sessions.idleExpiresAt, now),
        gt(schema.sessions.absoluteExpiresAt, now),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  if (row.user.status !== "active") {
    await revokeUserSessions(row.user.id);
    return null;
  }
  if (now.getTime() - row.session.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
    const idle = new Date(now.getTime() + config().SESSION_IDLE_MINUTES * 60_000);
    await db()
      .update(schema.sessions)
      .set({
        lastSeenAt: now,
        idleExpiresAt: idle < row.session.absoluteExpiresAt ? idle : row.session.absoluteExpiresAt,
      })
      .where(eq(schema.sessions.id, id));
  }
  return row;
}

/** Replaces a session with a fresh token (used after MFA completion and password change). */
export async function rotateSession(
  old: SessionRow,
  patch: { state?: SessionState; strongReauth?: boolean; authMethod?: string },
  tx: DbOrTx = db(),
): Promise<{ token: string; session: SessionRow }> {
  await tx.delete(schema.sessions).where(eq(schema.sessions.id, old.id));
  const created = await createSession(
    {
      userId: old.userId,
      state: patch.state ?? old.state,
      authMethod: patch.authMethod ?? old.authMethod,
      userAgent: old.userAgent,
      strongReauth: patch.strongReauth,
      absoluteExpiresAt: old.absoluteExpiresAt,
    },
    tx,
  );
  if (old.activeWorkspaceId) {
    await tx
      .update(schema.sessions)
      .set({ activeWorkspaceId: old.activeWorkspaceId })
      .where(eq(schema.sessions.id, created.session.id));
  }
  return created;
}

export async function markStrongReauth(sessionId: string, tx: DbOrTx = db()): Promise<void> {
  await tx
    .update(schema.sessions)
    .set({ strongReauthAt: new Date() })
    .where(eq(schema.sessions.id, sessionId));
}

export async function revokeSession(sessionId: string, tx: DbOrTx = db()): Promise<void> {
  await tx.delete(schema.sessions).where(eq(schema.sessions.id, sessionId));
}

export async function revokeUserSessions(
  userId: string,
  opts: { exceptSessionId?: string } = {},
  tx: DbOrTx = db(),
): Promise<number> {
  const where = opts.exceptSessionId
    ? and(eq(schema.sessions.userId, userId), ne(schema.sessions.id, opts.exceptSessionId))
    : eq(schema.sessions.userId, userId);
  const rows = await tx.delete(schema.sessions).where(where).returning({ id: schema.sessions.id });
  return rows.length;
}

export function hasRecentStrongReauth(
  session: Pick<SessionRow, "strongReauthAt">,
  now = Date.now(),
): boolean {
  if (!session.strongReauthAt) return false;
  return now - session.strongReauthAt.getTime() <= config().REAUTH_WINDOW_MINUTES * 60_000;
}

export async function pruneExpiredSessions(): Promise<number> {
  const rows = await db()
    .delete(schema.sessions)
    .where(sql`${schema.sessions.absoluteExpiresAt} < now() OR ${schema.sessions.idleExpiresAt} < now()`)
    .returning({ id: schema.sessions.id });
  return rows.length;
}
