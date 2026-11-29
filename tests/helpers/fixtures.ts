import { db, schema } from "../../src/server/db/client";
import { createSession } from "../../src/server/auth/sessions";
import { hashPassword } from "../../src/server/auth/password";
import { createWorkspace } from "../../src/server/workspace/service";
import type { Actor } from "../../src/server/rbac/access";
import { eq } from "drizzle-orm";

let n = 0;

/** Creates a local user with a strong, recently reauthenticated active session. */
export async function makeUser(opts: { role?: "admin" | "standard"; mfa?: boolean; email?: string } = {}) {
  n++;
  const [user] = await db()
    .insert(schema.users)
    .values({
      email: opts.email ?? `user${n}-${Date.now()}@example.com`,
      displayName: `Test User ${n}`,
      kind: "local",
      role: opts.role ?? "standard",
      status: "active",
      passwordHash: await hashPassword("correct horse battery staple"),
      mfaEnabledAt: opts.mfa === false ? null : new Date(),
    })
    .returning();
  const { session, token } = await createSession({
    userId: user!.id,
    state: "active",
    authMethod: "password+totp",
    strongReauth: true,
  });
  const actor: Extract<Actor, { kind: "user" }> = { kind: "user", user: user!, session };
  return { user: user!, session, token, actor };
}

export async function makeWorkspace(mode: "demo" | "live" = "demo") {
  const ws = await createWorkspace(
    { kind: "system", label: "test" },
    { name: `WS ${Date.now()} ${Math.random().toString(36).slice(2, 6)}`, mode },
  );
  const [conn] = await db()
    .select()
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, ws.id));
  return { ws, conn: conn! };
}

export async function addMember(workspaceId: string, userId: string, capabilities: string[]) {
  await db()
    .insert(schema.memberships)
    .values({ workspaceId, userId, capabilities, source: "admin" })
    .onConflictDoUpdate({
      target: [schema.memberships.workspaceId, schema.memberships.userId],
      set: { capabilities },
    });
}

export async function refreshActor(a: Extract<Actor, { kind: "user" }>) {
  const [user] = await db().select().from(schema.users).where(eq(schema.users.id, a.user.id));
  const [session] = await db().select().from(schema.sessions).where(eq(schema.sessions.userId, a.user.id));
  return { ...a, user: user!, session: session ?? a.session };
}
