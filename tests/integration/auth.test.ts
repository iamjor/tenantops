import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import { makeUser } from "../helpers/fixtures";
import {
  acceptLocalInvitation,
  beginTotpEnrollment,
  bootstrapAdmin,
  changePassword,
  completeMfaLogin,
  confirmTotpEnrollment,
  createCliResetLink,
  createLocalInvitation,
  loginWithPassword,
  resetPassword,
  setAccountRole,
  setAccountStatus,
  verifySecondFactor,
} from "../../src/server/auth/service";
import { loadSession } from "../../src/server/auth/sessions";
import { totpForTests } from "../../src/server/auth/totp";
import { DomainError } from "../../src/server/errors";

const meta = { ip: null, userAgent: "vitest" };
const reason = (e: unknown) => (e instanceof DomainError ? String(e.details?.reason ?? e.code) : String(e));

async function enrolledUser(role: "admin" | "standard" = "standard") {
  const u = await makeUser({ role, mfa: false });
  const { secret } = await beginTotpEnrollment(u.session, u.user);
  const first = await confirmTotpEnrollment(u.session, u.user, totpForTests(secret));
  const [fresh] = await db().select().from(schema.users).where(eq(schema.users.id, u.user.id));
  return { ...u, user: fresh!, secret, codes: first.recoveryCodes };
}

describe("local authentication", () => {
  it("returns the same generic error for unknown accounts and wrong passwords", async () => {
    const u = await makeUser();
    const a = await loginWithPassword("nobody@example.com", "whatever whatever", meta).catch(reason);
    const b = await loginWithPassword(u.user.email, "wrong password here", meta).catch(reason);
    expect(a).toBe("invalid_credentials");
    expect(b).toBe("invalid_credentials");
  });

  it("requires the second factor and rejects TOTP replay", async () => {
    const u = await enrolledUser();
    const r = await loginWithPassword(u.user.email, "correct horse battery staple", meta);
    expect(r.session.state).toBe("pending_mfa");
    expect((await loadSession(r.token))?.session.state).toBe("pending_mfa");
    // The enrollment already used the current step; the same code must not work again.
    const replay = await completeMfaLogin(r.session, r.user, { code: totpForTests(u.secret) }).catch(reason);
    expect(replay).toBe("invalid_code");
    const ok = await completeMfaLogin(r.session, r.user, { recoveryCode: u.codes[0] });
    expect(ok.session.state).toBe("active");
    expect(await loadSession(r.token)).toBeNull(); // session id rotated
    const again = await verifySecondFactor(r.user, { recoveryCode: u.codes[0] }).catch(reason);
    expect(again).toBe("invalid_code");
  });

  it("forces MFA enrollment for admins", async () => {
    const admin = await makeUser({ role: "admin", mfa: false });
    const r = await loginWithPassword(admin.user.email, "correct horse battery staple", meta);
    expect(r.session.state).toBe("mfa_enrollment");
  });

  it("password reset keeps MFA, ends all sessions and is single use", async () => {
    const u = await enrolledUser();
    const link = await createCliResetLink(u.user.email);
    const token = new URL(link).searchParams.get("token")!;
    await resetPassword(token, "a brand new passphrase", meta);
    expect(await loadSession(u.token)).toBeNull();
    const [after] = await db().select().from(schema.users).where(eq(schema.users.id, u.user.id));
    expect(after!.mfaEnabledAt).not.toBeNull();
    expect(await resetPassword(token, "another new passphrase", meta).catch(reason)).toBe("invalid_token");
    const login = await loginWithPassword(u.user.email, "a brand new passphrase", meta);
    expect(login.session.state).toBe("pending_mfa");
  });

  it("password change requires the current password and revokes other sessions", async () => {
    const u = await makeUser();
    const other = await loginWithPassword(u.user.email, "correct horse battery staple", meta);
    expect(await changePassword(u.session, u.user, "wrong", "new passphrase here").catch(reason)).toBe(
      "invalid_credentials",
    );
    await changePassword(u.session, u.user, "correct horse battery staple", "new passphrase here");
    expect(await loadSession(other.token)).toBeNull();
  });

  it("disabling an account invalidates its sessions; the final admin is protected", async () => {
    const admin = await makeUser({ role: "admin" });
    const target = await makeUser();
    await setAccountStatus(admin.user, target.user.id, "disabled");
    expect(await loadSession(target.token)).toBeNull();
    const admins = await db().select().from(schema.users).where(eq(schema.users.role, "admin"));
    for (const a of admins) if (a.id !== admin.user.id) await setAccountStatus(admin.user, a.id, "disabled");
    expect(await setAccountStatus(admin.user, admin.user.id, "disabled").catch(reason)).toBe("final_admin");
    expect(await setAccountRole(admin.user, admin.user.id, "standard").catch(reason)).toBe("final_admin");
  });

  it("bootstrap never replaces an existing admin", async () => {
    await makeUser({ role: "admin" });
    expect(await bootstrapAdmin("second@example.com", "Second").catch(reason)).toBe("admin_exists");
  });

  it("invitations create standard accounts only", async () => {
    const admin = await makeUser({ role: "admin" });
    const inv = await createLocalInvitation(admin.user, {
      email: `intern-${Date.now()}@example.com`,
      displayName: "Intern",
    });
    const token = new URL(inv.link).searchParams.get("token")!;
    const { userId } = await acceptLocalInvitation(token, "intern passphrase 2026", meta);
    const [u] = await db().select().from(schema.users).where(eq(schema.users.id, userId));
    expect(u!.role).toBe("standard");
    expect(u!.kind).toBe("local");
    expect(await acceptLocalInvitation(token, "intern passphrase 2026", meta).catch(reason)).toBe(
      "invalid_token",
    );
  });

  it("rate limits repeated login failures per account", async () => {
    const u = await makeUser();
    let last = "";
    for (let i = 0; i < 12; i++)
      last = await loginWithPassword(u.user.email, "bad password value", meta).then(
        () => "ok",
        (e) => (e instanceof DomainError ? e.code : "x"),
      );
    expect(last).toBe("rate_limited");
  });
});
