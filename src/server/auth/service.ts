import { and, count, eq, gt, isNull, ne, sql } from "drizzle-orm";
import { config } from "../config";
import { db, schema, type DbOrTx } from "../db/client";
import { DomainError, forbidden, notFound } from "../errors";
import { audit } from "../audit/audit";
import { assertNotLocked, enforce, hit } from "../ratelimit";
import { sanitizeCapabilities } from "../rbac/capabilities";
import { normalizeEmail, randomToken, sha256 } from "./crypto-utils";
import { burnPasswordCheck, hashPassword, needsRehash, passwordProblem, verifyPassword } from "./password";
import { generateRecoveryCodes, hashRecoveryCodes, matchRecoveryCode } from "./recovery-codes";
import {
  createSession,
  hasRecentStrongReauth,
  markStrongReauth,
  revokeUserSessions,
  rotateSession,
  type SessionRow,
  type UserRow,
} from "./sessions";
import { decryptTotp, encryptTotp, newTotpSecret, otpauthUri, qrSvg, verifyTotp } from "./totp";
import { emailDeliveryAvailable, sendMail } from "../mail/mailer";

export type RequestMeta = { ip: string | null; userAgent: string | null };

const RESET_TTL_MS = 30 * 60_000;
const INVITE_TTL_MS = 7 * 24 * 3_600_000;

function invalidCredentials(): DomainError {
  return new DomainError("unauthenticated", "invalid_credentials", { reason: "invalid_credentials" });
}

/** Admins always need MFA; standard users when an admin required it for the account. */
export function mfaRequiredFor(user: Pick<UserRow, "role" | "mfaRequired" | "kind">): boolean {
  return user.kind === "local" && (user.role === "admin" || user.mfaRequired);
}

function initialState(user: UserRow): SessionRow["state"] {
  if (user.mfaEnabledAt) return "pending_mfa";
  if (mfaRequiredFor(user)) return "mfa_enrollment";
  return "active";
}

// ------------------------------------------------------------------------------------------
// Login and MFA
// ------------------------------------------------------------------------------------------

export async function loginWithPassword(emailInput: string, password: string, meta: RequestMeta) {
  const email = normalizeEmail(emailInput);
  // Account-dimension limit stops credential stuffing against one account; the IP dimension is
  // high enough that a shared tunnel or NAT address does not lock out every user.
  const acctKey = `login:acct:${sha256(email)}`;
  await assertNotLocked(acctKey, 10, 15 * 60);
  if (meta.ip) await enforce(`login:ip:${meta.ip}`, 200, 15 * 60);

  const [user] = await db()
    .select()
    .from(schema.users)
    .where(and(eq(schema.users.email, email), eq(schema.users.kind, "local")))
    .limit(1);
  if (!user || !user.passwordHash) {
    await burnPasswordCheck(password);
    await hit(acctKey, 15 * 60);
    throw invalidCredentials();
  }
  const ok = await verifyPassword(user.passwordHash, password);
  if (!ok || user.status !== "active") {
    await hit(acctKey, 15 * 60);
    await audit({
      actorType: "user",
      actorUserId: user.id,
      action: "auth.login",
      result: "denied",
      detail: { reason: ok ? "disabled" : "bad_password" },
    });
    throw invalidCredentials();
  }
  if (needsRehash(user.passwordHash)) {
    await db()
      .update(schema.users)
      .set({ passwordHash: await hashPassword(password) })
      .where(eq(schema.users.id, user.id));
  }
  const state = initialState(user);
  const { token, session } = await createSession({
    userId: user.id,
    state,
    authMethod: "password",
    userAgent: meta.userAgent,
    // Password-only login counts as strong only when the account has no second factor at all
    // and is not required to have one; such accounts can never perform privileged actions anyway.
    strongReauth: false,
  });
  if (state === "active")
    await db().update(schema.users).set({ lastLoginAt: new Date() }).where(eq(schema.users.id, user.id));
  await audit({
    actorType: "user",
    actorUserId: user.id,
    action: "auth.login",
    result: "success",
    detail: { state },
  });
  return { token, session, user };
}

async function consumeTotpStep(userId: string, step: number, tx: DbOrTx = db()): Promise<boolean> {
  const rows = await tx
    .update(schema.users)
    .set({ totpLastStep: step })
    .where(
      and(
        eq(schema.users.id, userId),
        sql`(${schema.users.totpLastStep} IS NULL OR ${schema.users.totpLastStep} < ${step})`,
      ),
    )
    .returning({ id: schema.users.id });
  return rows.length === 1;
}

/** Verifies a TOTP or recovery code for the user. Rate limited per account. */
export async function verifySecondFactor(
  user: UserRow,
  input: { code?: string; recoveryCode?: string },
): Promise<"totp" | "recovery"> {
  const mfaKey = `mfa:${user.id}`;
  await assertNotLocked(mfaKey, 6, 5 * 60);
  if (!user.totpSecretEnc) throw new DomainError("mfa_required", "mfa_not_enrolled");
  if (input.code) {
    const secret = decryptTotp(user.id, user.totpSecretEnc);
    const step = verifyTotp(secret, input.code, user.totpLastStep ?? null);
    if (step !== null && (await consumeTotpStep(user.id, step))) return "totp";
  } else if (input.recoveryCode) {
    const codes = await db()
      .select()
      .from(schema.recoveryCodes)
      .where(and(eq(schema.recoveryCodes.userId, user.id), isNull(schema.recoveryCodes.usedAt)));
    const idx = await matchRecoveryCode(
      input.recoveryCode,
      codes.map((c) => c.codeHash),
    );
    if (idx >= 0) {
      const used = await db()
        .update(schema.recoveryCodes)
        .set({ usedAt: new Date() })
        .where(and(eq(schema.recoveryCodes.id, codes[idx]!.id), isNull(schema.recoveryCodes.usedAt)))
        .returning({ id: schema.recoveryCodes.id });
      if (used.length === 1) {
        await audit({
          actorType: "user",
          actorUserId: user.id,
          action: "auth.recovery_code_used",
          result: "success",
        });
        return "recovery";
      }
    }
  }
  await hit(mfaKey, 5 * 60);
  await audit({ actorType: "user", actorUserId: user.id, action: "auth.mfa_verify", result: "denied" });
  throw new DomainError("unauthenticated", "invalid_code", { reason: "invalid_code" });
}

export async function completeMfaLogin(
  session: SessionRow,
  user: UserRow,
  input: { code?: string; recoveryCode?: string },
) {
  if (session.state !== "pending_mfa") throw new DomainError("bad_request", "no_pending_mfa");
  const method = await verifySecondFactor(user, input);
  const rotated = await rotateSession(session, {
    state: "active",
    strongReauth: true,
    authMethod: `password+${method}`,
  });
  await db().update(schema.users).set({ lastLoginAt: new Date() }).where(eq(schema.users.id, user.id));
  await audit({
    actorType: "user",
    actorUserId: user.id,
    action: "auth.mfa_login",
    result: "success",
    detail: { method },
  });
  return rotated;
}

/** Strong reauthentication for a local account: current password plus second factor when enrolled. */
export async function reauthenticateLocal(
  session: SessionRow,
  user: UserRow,
  input: { password: string; code?: string; recoveryCode?: string },
) {
  if (user.kind !== "local" || !user.passwordHash) throw forbidden("local_account_required");
  await enforce(`reauth:${user.id}`, 8, 10 * 60);
  if (!(await verifyPassword(user.passwordHash, input.password))) {
    await audit({ actorType: "user", actorUserId: user.id, action: "auth.reauth", result: "denied" });
    throw invalidCredentials();
  }
  if (!user.mfaEnabledAt) {
    // Without a second factor the account cannot reach strong reauthentication.
    throw new DomainError("mfa_enrollment_required");
  }
  await verifySecondFactor(user, input);
  await markStrongReauth(session.id);
  await audit({ actorType: "user", actorUserId: user.id, action: "auth.reauth", result: "success" });
}

// ------------------------------------------------------------------------------------------
// MFA enrollment
// ------------------------------------------------------------------------------------------

export async function beginTotpEnrollment(session: SessionRow, user: UserRow) {
  if (user.kind !== "local") throw forbidden("local_account_required");
  // Replacing an existing factor needs recent strong reauthentication.
  if (user.mfaEnabledAt && !hasRecentStrongReauth(session)) throw new DomainError("reauth_required");
  // Reuse an unconfirmed pending secret so repeated or concurrent requests show the same QR code.
  const [fresh] = await db()
    .select({ pending: schema.users.totpPendingEnc })
    .from(schema.users)
    .where(eq(schema.users.id, user.id))
    .limit(1);
  let secret: string;
  if (fresh?.pending) secret = decryptTotp(user.id, fresh.pending, true);
  else {
    secret = newTotpSecret();
    await db()
      .update(schema.users)
      .set({ totpPendingEnc: encryptTotp(user.id, secret, true) })
      .where(and(eq(schema.users.id, user.id), isNull(schema.users.totpPendingEnc)));
    const [again] = await db()
      .select({ pending: schema.users.totpPendingEnc })
      .from(schema.users)
      .where(eq(schema.users.id, user.id))
      .limit(1);
    if (again?.pending) secret = decryptTotp(user.id, again.pending, true);
  }
  const uri = otpauthUri(secret, user.email);
  return { secret, uri, qrSvg: await qrSvg(uri) };
}

export async function confirmTotpEnrollment(session: SessionRow, user: UserRow, code: string) {
  if (user.kind !== "local") throw forbidden("local_account_required");
  await enforce(`mfa-enroll:${user.id}`, 8, 10 * 60);
  const [fresh] = await db().select().from(schema.users).where(eq(schema.users.id, user.id)).limit(1);
  if (!fresh?.totpPendingEnc) throw new DomainError("bad_request", "no_pending_enrollment");
  if (fresh.mfaEnabledAt && !hasRecentStrongReauth(session)) throw new DomainError("reauth_required");
  const secret = decryptTotp(user.id, fresh.totpPendingEnc, true);
  const step = verifyTotp(secret, code, null);
  if (step === null) throw new DomainError("validation_failed", "invalid_code", { reason: "invalid_code" });
  const codes = generateRecoveryCodes();
  const hashes = await hashRecoveryCodes(codes);
  const result = await db().transaction(async (tx) => {
    await tx
      .update(schema.users)
      .set({
        totpSecretEnc: encryptTotp(user.id, secret),
        totpPendingEnc: null,
        totpLastStep: step,
        mfaEnabledAt: new Date(),
        updatedAt: new Date(),
        version: sql`${schema.users.version} + 1`,
      })
      .where(eq(schema.users.id, user.id));
    await tx.delete(schema.recoveryCodes).where(eq(schema.recoveryCodes.userId, user.id));
    await tx.insert(schema.recoveryCodes).values(hashes.map((h) => ({ userId: user.id, codeHash: h })));
    // Other sessions were established with the previous factor state; end them.
    await revokeUserSessions(user.id, { exceptSessionId: session.id }, tx);
    const rotated = await rotateSession(
      session,
      { state: "active", strongReauth: true, authMethod: "password+totp" },
      tx,
    );
    await audit(
      { actorType: "user", actorUserId: user.id, action: "auth.mfa_enrolled", result: "success" },
      tx,
    );
    return rotated;
  });
  return { ...result, recoveryCodes: codes };
}

export async function regenerateRecoveryCodes(session: SessionRow, user: UserRow): Promise<string[]> {
  if (!user.mfaEnabledAt) throw new DomainError("bad_request", "mfa_not_enrolled");
  if (!hasRecentStrongReauth(session)) throw new DomainError("reauth_required");
  const codes = generateRecoveryCodes();
  const hashes = await hashRecoveryCodes(codes);
  await db().transaction(async (tx) => {
    await tx.delete(schema.recoveryCodes).where(eq(schema.recoveryCodes.userId, user.id));
    await tx.insert(schema.recoveryCodes).values(hashes.map((h) => ({ userId: user.id, codeHash: h })));
    await audit(
      {
        actorType: "user",
        actorUserId: user.id,
        action: "auth.recovery_codes_regenerated",
        result: "success",
      },
      tx,
    );
  });
  return codes;
}

export async function disableTotp(session: SessionRow, user: UserRow) {
  if (!user.mfaEnabledAt) return;
  if (mfaRequiredFor(user)) throw forbidden("mfa_required_for_account");
  if (!hasRecentStrongReauth(session)) throw new DomainError("reauth_required");
  await db().transaction(async (tx) => {
    await tx
      .update(schema.users)
      .set({
        totpSecretEnc: null,
        totpPendingEnc: null,
        totpLastStep: null,
        mfaEnabledAt: null,
        updatedAt: new Date(),
      })
      .where(eq(schema.users.id, user.id));
    await tx.delete(schema.recoveryCodes).where(eq(schema.recoveryCodes.userId, user.id));
    await revokeUserSessions(user.id, { exceptSessionId: session.id }, tx);
    await audit(
      { actorType: "user", actorUserId: user.id, action: "auth.mfa_disabled", result: "success" },
      tx,
    );
  });
}

// ------------------------------------------------------------------------------------------
// Password change and recovery
// ------------------------------------------------------------------------------------------

export async function changePassword(
  session: SessionRow,
  user: UserRow,
  currentPassword: string,
  newPassword: string,
) {
  if (user.kind !== "local" || !user.passwordHash) throw forbidden("local_account_required");
  await enforce(`pwchange:${user.id}`, 6, 15 * 60);
  if (!(await verifyPassword(user.passwordHash, currentPassword))) {
    await audit({
      actorType: "user",
      actorUserId: user.id,
      action: "auth.password_change",
      result: "denied",
    });
    throw invalidCredentials();
  }
  const problem = passwordProblem(newPassword, user.email);
  if (problem) throw new DomainError("validation_failed", problem, { field: "newPassword", reason: problem });
  const hash = await hashPassword(newPassword);
  return db().transaction(async (tx) => {
    await tx
      .update(schema.users)
      .set({ passwordHash: hash, passwordChangedAt: new Date(), updatedAt: new Date() })
      .where(eq(schema.users.id, user.id));
    await revokeUserSessions(user.id, { exceptSessionId: session.id }, tx);
    // The current session continues under a new token; it keeps its MFA state but loses
    // any strong-reauth window so privileged actions require a fresh check.
    const rotated = await rotateSession(session, { strongReauth: false }, tx);
    await audit(
      { actorType: "user", actorUserId: user.id, action: "auth.password_change", result: "success" },
      tx,
    );
    return rotated;
  });
}

async function createResetToken(
  userId: string,
  channel: "email" | "cli",
  tx: DbOrTx = db(),
): Promise<string> {
  const token = randomToken();
  // A new token invalidates any outstanding ones.
  await tx
    .update(schema.passwordResetTokens)
    .set({ usedAt: new Date() })
    .where(and(eq(schema.passwordResetTokens.userId, userId), isNull(schema.passwordResetTokens.usedAt)));
  await tx
    .insert(schema.passwordResetTokens)
    .values({ userId, tokenHash: sha256(token), channel, expiresAt: new Date(Date.now() + RESET_TTL_MS) });
  return token;
}

/**
 * Always returns the same response shape regardless of account existence. When SMTP is not
 * configured the caller shows that email recovery is unavailable (a global fact, not per account).
 */
export async function requestPasswordReset(
  emailInput: string,
  meta: RequestMeta,
): Promise<{ emailAvailable: boolean }> {
  const email = normalizeEmail(emailInput);
  await enforce(`reset:acct:${sha256(email)}`, 3, 60 * 60);
  if (meta.ip) await enforce(`reset:ip:${meta.ip}`, 30, 60 * 60);
  if (!emailDeliveryAvailable()) return { emailAvailable: false };
  const [user] = await db()
    .select()
    .from(schema.users)
    .where(
      and(eq(schema.users.email, email), eq(schema.users.kind, "local"), eq(schema.users.status, "active")),
    )
    .limit(1);
  if (user) {
    const token = await createResetToken(user.id, "email");
    const link = `${config().baseOrigin}/reset-password?token=${encodeURIComponent(token)}`;
    await sendMail(
      user.email,
      "TenantOps password reset",
      `A password reset was requested for your TenantOps account.\n\nThis link is valid for 30 minutes and can be used once:\n${link}\n\nIf you did not request this, ignore this message.`,
    );
    await audit({
      actorType: "system",
      actorUserId: user.id,
      action: "auth.password_reset_requested",
      result: "success",
      detail: { channel: "email" },
    });
  }
  return { emailAvailable: true };
}

/** Operator recovery path (CLI). Returns a single-use URL to hand over out of band. */
export async function createCliResetLink(emailInput: string): Promise<string> {
  const email = normalizeEmail(emailInput);
  const [user] = await db()
    .select()
    .from(schema.users)
    .where(and(eq(schema.users.email, email), eq(schema.users.kind, "local")))
    .limit(1);
  if (!user) throw notFound();
  if (user.status !== "active") throw forbidden("account_disabled");
  const token = await createResetToken(user.id, "cli");
  await audit({
    actorType: "cli",
    actorUserId: user.id,
    action: "auth.password_reset_link_created",
    result: "success",
    detail: { channel: "cli" },
  });
  return `${config().baseOrigin}/reset-password?token=${encodeURIComponent(token)}`;
}

/**
 * Completes a reset. Does not touch MFA: the next login still requires the second factor.
 * Cannot convert an SSO identity, choose roles or workspaces. Ends every session.
 */
export async function resetPassword(token: string, newPassword: string, meta: RequestMeta) {
  if (meta.ip) await enforce(`reset-complete:ip:${meta.ip}`, 20, 15 * 60);
  if (typeof token !== "string" || token.length < 20 || token.length > 100)
    throw new DomainError("bad_request", "invalid_token", { reason: "invalid_token" });
  const hash = sha256(token);
  return db().transaction(async (tx) => {
    const [row] = await tx
      .select({ t: schema.passwordResetTokens, u: schema.users })
      .from(schema.passwordResetTokens)
      .innerJoin(schema.users, eq(schema.users.id, schema.passwordResetTokens.userId))
      .where(
        and(
          eq(schema.passwordResetTokens.tokenHash, hash),
          isNull(schema.passwordResetTokens.usedAt),
          gt(schema.passwordResetTokens.expiresAt, new Date()),
        ),
      )
      .for("update")
      .limit(1);
    if (!row || row.u.kind !== "local" || row.u.status !== "active")
      throw new DomainError("bad_request", "invalid_token", { reason: "invalid_token" });
    const problem = passwordProblem(newPassword, row.u.email);
    if (problem) throw new DomainError("validation_failed", problem, { field: "password", reason: problem });
    await tx
      .update(schema.passwordResetTokens)
      .set({ usedAt: new Date() })
      .where(eq(schema.passwordResetTokens.id, row.t.id));
    await tx
      .update(schema.users)
      .set({
        passwordHash: await hashPassword(newPassword),
        passwordChangedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(schema.users.id, row.u.id));
    await revokeUserSessions(row.u.id, {}, tx);
    await audit(
      {
        actorType: "user",
        actorUserId: row.u.id,
        action: "auth.password_reset_completed",
        result: "success",
        detail: { channel: row.t.channel },
      },
      tx,
    );
    return { userId: row.u.id };
  });
}

// ------------------------------------------------------------------------------------------
// Bootstrap, invitations, account administration
// ------------------------------------------------------------------------------------------

export async function adminCount(tx: DbOrTx = db()): Promise<number> {
  const [r] = await tx
    .select({ n: count() })
    .from(schema.users)
    .where(and(eq(schema.users.role, "admin"), eq(schema.users.status, "active")));
  return Number(r?.n ?? 0);
}

/**
 * Creates the first administrator from the CLI. Refuses when any admin exists, so it can never
 * reset or replace an existing admin. Returns a single-use setup link; no password is passed on
 * the command line or seeded.
 */
export async function bootstrapAdmin(emailInput: string, displayName: string): Promise<string> {
  const email = normalizeEmail(emailInput);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new DomainError("validation_failed", "invalid_email");
  return db().transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(7342001)`);
    const [anyAdmin] = await tx
      .select({ n: count() })
      .from(schema.users)
      .where(eq(schema.users.role, "admin"));
    if (Number(anyAdmin?.n ?? 0) > 0)
      throw new DomainError("conflict", "admin_exists", { reason: "admin_exists" });
    const [user] = await tx
      .insert(schema.users)
      .values({
        email,
        displayName: displayName.slice(0, 120),
        kind: "local",
        role: "admin",
        status: "active",
      })
      .returning();
    const token = await createResetToken(user!.id, "cli", tx);
    await audit(
      { actorType: "cli", actorUserId: user!.id, action: "auth.admin_bootstrapped", result: "success" },
      tx,
    );
    return `${config().baseOrigin}/reset-password?token=${encodeURIComponent(token)}&setup=1`;
  });
}

export async function createLocalInvitation(
  admin: UserRow,
  input: { email: string; displayName: string; workspaceId?: string | null; capabilities?: string[] },
): Promise<{ invitationId: string; link: string; emailed: boolean }> {
  const email = normalizeEmail(input.email);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254)
    throw new DomainError("validation_failed", "invalid_email", { field: "email" });
  const [existing] = await db()
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(and(eq(schema.users.email, email), eq(schema.users.kind, "local")))
    .limit(1);
  if (existing) throw new DomainError("conflict", "account_exists", { reason: "account_exists" });
  const token = randomToken();
  const [inv] = await db()
    .insert(schema.invitations)
    .values({
      kind: "local",
      email,
      displayName: input.displayName.trim().slice(0, 120),
      tokenHash: sha256(token),
      workspaceId: input.workspaceId ?? null,
      capabilities: sanitizeCapabilities(input.capabilities ?? []),
      invitedBy: admin.id,
      expiresAt: new Date(Date.now() + INVITE_TTL_MS),
    })
    .returning();
  const link = `${config().baseOrigin}/accept-invite?token=${encodeURIComponent(token)}`;
  const emailed = await sendMail(
    email,
    "TenantOps invitation",
    `You have been invited to TenantOps.\n\nSet your password within 7 days using this single-use link:\n${link}`,
  );
  await audit({
    actorType: "user",
    actorUserId: admin.id,
    workspaceId: input.workspaceId ?? null,
    action: "account.invite_local",
    targetType: "invitation",
    targetId: inv!.id,
    result: "success",
    detail: { emailed },
  });
  return { invitationId: inv!.id, link, emailed };
}

export async function createEntraInvitation(
  admin: UserRow,
  input: {
    tenantId: string;
    objectId: string;
    email: string;
    displayName: string;
    workspaceId?: string | null;
    capabilities?: string[];
  },
) {
  const [inv] = await db()
    .insert(schema.invitations)
    .values({
      kind: "entra",
      email: normalizeEmail(input.email),
      displayName: input.displayName.trim().slice(0, 120),
      entraTenantId: input.tenantId,
      entraObjectId: input.objectId,
      workspaceId: input.workspaceId ?? null,
      capabilities: sanitizeCapabilities(input.capabilities ?? []),
      invitedBy: admin.id,
      expiresAt: new Date(Date.now() + 30 * 24 * 3_600_000),
    })
    .returning();
  await audit({
    actorType: "user",
    actorUserId: admin.id,
    workspaceId: input.workspaceId ?? null,
    action: "account.invite_entra",
    targetType: "invitation",
    targetId: inv!.id,
    result: "success",
  });
  return inv!;
}

export async function acceptLocalInvitation(token: string, password: string, meta: RequestMeta) {
  if (meta.ip) await enforce(`invite:ip:${meta.ip}`, 20, 15 * 60);
  if (typeof token !== "string" || token.length < 20 || token.length > 100)
    throw new DomainError("bad_request", "invalid_token", { reason: "invalid_token" });
  return db().transaction(async (tx) => {
    const [inv] = await tx
      .select()
      .from(schema.invitations)
      .where(
        and(
          eq(schema.invitations.tokenHash, sha256(token)),
          eq(schema.invitations.kind, "local"),
          isNull(schema.invitations.acceptedAt),
          isNull(schema.invitations.revokedAt),
          gt(schema.invitations.expiresAt, new Date()),
        ),
      )
      .for("update")
      .limit(1);
    if (!inv) throw new DomainError("bad_request", "invalid_token", { reason: "invalid_token" });
    const problem = passwordProblem(password, inv.email);
    if (problem) throw new DomainError("validation_failed", problem, { field: "password", reason: problem });
    // Invitations always create standard accounts; the role is never taken from the request.
    const [user] = await tx
      .insert(schema.users)
      .values({
        email: inv.email,
        displayName: inv.displayName,
        kind: "local",
        role: "standard",
        status: "active",
        passwordHash: await hashPassword(password),
        passwordChangedAt: new Date(),
      })
      .onConflictDoNothing()
      .returning();
    if (!user) throw new DomainError("conflict", "account_exists", { reason: "account_exists" });
    if (inv.workspaceId) {
      await tx.insert(schema.memberships).values({
        workspaceId: inv.workspaceId,
        userId: user.id,
        capabilities: inv.capabilities,
        source: "invitation",
      });
    }
    await tx
      .update(schema.invitations)
      .set({ acceptedAt: new Date() })
      .where(eq(schema.invitations.id, inv.id));
    await audit(
      {
        actorType: "user",
        actorUserId: user.id,
        workspaceId: inv.workspaceId,
        action: "account.invite_accepted",
        targetType: "invitation",
        targetId: inv.id,
        result: "success",
      },
      tx,
    );
    return { userId: user.id };
  });
}

/**
 * Account status/role changes. Protects the final active admin, invalidates sessions on disable
 * or demotion, and requires privileged admin context (checked by the caller).
 */
export async function setAccountStatus(admin: UserRow, userId: string, status: "active" | "disabled") {
  return db().transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(7342002)`);
    const [target] = await tx
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for("update")
      .limit(1);
    if (!target) throw notFound();
    if (
      status === "disabled" &&
      target.role === "admin" &&
      target.status === "active" &&
      (await adminCount(tx)) <= 1
    ) {
      throw new DomainError("conflict", "final_admin", { reason: "final_admin" });
    }
    await tx
      .update(schema.users)
      .set({ status, updatedAt: new Date(), version: sql`${schema.users.version} + 1` })
      .where(eq(schema.users.id, userId));
    if (status === "disabled") {
      await revokeUserSessions(userId, {}, tx);
      await revokePendingAuthority(userId, "actor_disabled", tx);
    }
    await audit(
      {
        actorType: "user",
        actorUserId: admin.id,
        action: "account.status",
        targetType: "user",
        targetId: userId,
        result: "success",
        detail: { status },
      },
      tx,
    );
  });
}

export async function setAccountRole(admin: UserRow, userId: string, role: "admin" | "standard") {
  return db().transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(7342002)`);
    const [target] = await tx
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for("update")
      .limit(1);
    if (!target) throw notFound();
    if (target.role === role) return;
    if (role === "standard" && target.status === "active" && (await adminCount(tx)) <= 1) {
      throw new DomainError("conflict", "final_admin", { reason: "final_admin" });
    }
    await tx
      .update(schema.users)
      .set({ role, updatedAt: new Date(), version: sql`${schema.users.version} + 1` })
      .where(eq(schema.users.id, userId));
    // A role change ends existing sessions so the new authority applies on next sign-in.
    await revokeUserSessions(userId, {}, tx);
    if (role === "standard") await revokePendingAuthority(userId, "actor_demoted", tx);
    await audit(
      {
        actorType: "user",
        actorUserId: admin.id,
        action: "account.role",
        targetType: "user",
        targetId: userId,
        result: "success",
        detail: { role },
      },
      tx,
    );
  });
}

/** Revokes unconsumed approvals issued by this user so queued work cannot run on stale authority. */
export async function revokePendingAuthority(userId: string, reason: string, tx: DbOrTx = db()) {
  await tx
    .update(schema.approvals)
    .set({ revokedAt: new Date(), revokedReason: reason })
    .where(
      and(
        eq(schema.approvals.approverId, userId),
        isNull(schema.approvals.consumedAt),
        isNull(schema.approvals.revokedAt),
      ),
    );
  await tx
    .update(schema.mcpClients)
    .set({ revokedAt: new Date() })
    .where(and(eq(schema.mcpClients.actingUserId, userId), isNull(schema.mcpClients.revokedAt)));
}

/** Operator recovery (CLI): clears a lost second factor. Audited; ends all sessions. */
export async function operatorResetMfa(emailInput: string) {
  const email = normalizeEmail(emailInput);
  const [user] = await db()
    .select()
    .from(schema.users)
    .where(and(eq(schema.users.email, email), eq(schema.users.kind, "local")))
    .limit(1);
  if (!user) throw notFound();
  await db().transaction(async (tx) => {
    await tx
      .update(schema.users)
      .set({ totpSecretEnc: null, totpPendingEnc: null, totpLastStep: null, mfaEnabledAt: null })
      .where(eq(schema.users.id, user.id));
    await tx.delete(schema.recoveryCodes).where(eq(schema.recoveryCodes.userId, user.id));
    await revokeUserSessions(user.id, {}, tx);
    await audit(
      { actorType: "cli", actorUserId: user.id, action: "auth.mfa_operator_reset", result: "success" },
      tx,
    );
  });
}

export async function updatePreferences(user: UserRow, prefs: Partial<UserRow["preferences"]>) {
  const merged = { ...user.preferences, ...prefs };
  await db()
    .update(schema.users)
    .set({ preferences: merged, updatedAt: new Date() })
    .where(eq(schema.users.id, user.id));
  return merged;
}

export async function updateDisplayName(user: UserRow, displayName: string) {
  const name = displayName.trim();
  if (name.length < 1 || name.length > 120)
    throw new DomainError("validation_failed", "invalid_name", { field: "displayName" });
  await db()
    .update(schema.users)
    .set({ displayName: name, updatedAt: new Date() })
    .where(eq(schema.users.id, user.id));
}

export async function otherActiveSessionCount(user: UserRow, sessionId: string): Promise<number> {
  const [r] = await db()
    .select({ n: count() })
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.userId, user.id),
        ne(schema.sessions.id, sessionId),
        gt(schema.sessions.absoluteExpiresAt, new Date()),
      ),
    );
  return Number(r?.n ?? 0);
}
