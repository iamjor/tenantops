import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import { createSession, loadSession } from "../../src/server/auth/sessions";
import {
  acceptLocalInvitation,
  createLocalInvitation,
  setAccountStatus,
} from "../../src/server/auth/service";
import { makeUser } from "../helpers/fixtures";

// Session expiry, account status at use time and single-use, expiring invitations.
const meta = { ip: null, userAgent: "auth-boundaries" };
const PASSWORD = "a long synthetic passphrase for tests";
const tokenOf = (link: string) => new URL(link).searchParams.get("token")!;

describe("session lifetime", () => {
  it("ends at the absolute expiry even while the session is in active use", async () => {
    const u = await makeUser();
    const { token, session } = await createSession({
      userId: u.user.id,
      state: "active",
      authMethod: "password",
      absoluteExpiresAt: new Date(Date.now() + 60_000),
    });
    expect((await loadSession(token))?.session.id).toBe(session.id);
    // Activity may extend the idle expiry, but never beyond the absolute one.
    await db()
      .update(schema.sessions)
      .set({ lastSeenAt: new Date(Date.now() - 3_600_000) })
      .where(eq(schema.sessions.id, session.id));
    await loadSession(token);
    const [touched] = await db().select().from(schema.sessions).where(eq(schema.sessions.id, session.id));
    expect(touched!.idleExpiresAt.getTime()).toBeLessThanOrEqual(touched!.absoluteExpiresAt.getTime());
    await db()
      .update(schema.sessions)
      .set({
        absoluteExpiresAt: new Date(Date.now() - 1000),
        idleExpiresAt: new Date(Date.now() + 3_600_000),
      })
      .where(eq(schema.sessions.id, session.id));
    expect(await loadSession(token)).toBeNull();
  });

  it("ends at the idle expiry and for a disabled account at its next use", async () => {
    const admin = await makeUser({ role: "admin" });
    const u = await makeUser();
    expect(await loadSession(u.token)).not.toBeNull();
    await db()
      .update(schema.sessions)
      .set({ idleExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.sessions.id, u.session.id));
    expect(await loadSession(u.token)).toBeNull();

    const v = await makeUser();
    expect(await loadSession(v.token)).not.toBeNull();
    await setAccountStatus(admin.user, v.user.id, "disabled");
    expect(await loadSession(v.token)).toBeNull();
    const left = await db().select().from(schema.sessions).where(eq(schema.sessions.userId, v.user.id));
    expect(left).toHaveLength(0);
  });
});

describe("local invitations", () => {
  it("are single use", async () => {
    const admin = await makeUser({ role: "admin" });
    const { link } = await createLocalInvitation(admin.user, {
      email: `invitee-${Date.now()}@example.com`,
      displayName: "Synthetic Invitee",
    });
    await acceptLocalInvitation(tokenOf(link), PASSWORD, meta);
    await expect(acceptLocalInvitation(tokenOf(link), PASSWORD, meta)).rejects.toThrow("invalid_token");
  });

  it("expire and can be revoked, and an invitation never creates an administrator", async () => {
    const admin = await makeUser({ role: "admin" });
    const expired = await createLocalInvitation(admin.user, {
      email: `expired-${Date.now()}@example.com`,
      displayName: "Synthetic Expired",
    });
    await db()
      .update(schema.invitations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.invitations.id, expired.invitationId));
    await expect(acceptLocalInvitation(tokenOf(expired.link), PASSWORD, meta)).rejects.toThrow(
      "invalid_token",
    );

    const revoked = await createLocalInvitation(admin.user, {
      email: `revoked-${Date.now()}@example.com`,
      displayName: "Synthetic Revoked",
    });
    await db()
      .update(schema.invitations)
      .set({ revokedAt: new Date() })
      .where(eq(schema.invitations.id, revoked.invitationId));
    await expect(acceptLocalInvitation(tokenOf(revoked.link), PASSWORD, meta)).rejects.toThrow(
      "invalid_token",
    );

    const ok = await createLocalInvitation(admin.user, {
      email: `standard-${Date.now()}@example.com`,
      displayName: "Synthetic Standard",
    });
    await acceptLocalInvitation(tokenOf(ok.link), PASSWORD, meta);
    const [user] = await db()
      .select()
      .from(schema.users)
      .where(eq(schema.users.displayName, "Synthetic Standard"));
    expect(user!.role).toBe("standard");
  });
});
