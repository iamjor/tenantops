import { and, eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import { DomainError, forbidden, notFound } from "../errors";
import { hasRecentStrongReauth, type SessionRow, type UserRow } from "../auth/sessions";
import { CAPABILITIES, PRIVILEGED, type Capability } from "./capabilities";

export type WorkspaceRow = typeof schema.workspaces.$inferSelect;

/**
 * The authenticated principal for a request. Every domain service takes an Actor and checks
 * access itself; route handlers, assistant tools and MCP tools all go through the same services.
 */
export type Actor =
  | { kind: "user"; user: UserRow; session: SessionRow }
  | { kind: "assistant"; user: UserRow; session: SessionRow; chatId: string }
  | { kind: "mcp"; user: UserRow; clientId: string; tools: string[] }
  | { kind: "system"; label: string };

export type WorkspaceAccess = {
  workspace: WorkspaceRow;
  capabilities: Set<Capability>;
  isAdmin: boolean;
  userId: string | null;
};

export function actorUserId(actor: Actor): string | null {
  return actor.kind === "system" ? null : actor.user.id;
}

export function actorAuditType(actor: Actor): "user" | "assistant" | "mcp" | "system" {
  return actor.kind;
}

/** Capabilities the MCP client can exercise for each tool (intersected with the human's grants). */
export const MCP_TOOL_CAPABILITIES: Record<string, Capability[]> = {
  list_health_summary: ["tenant.read"],
  list_findings: ["tenant.read"],
  list_license_summary: ["tenant.read"],
  list_tasks: ["tasks.manage"],
  create_task: ["tasks.manage"],
  update_task: ["tasks.manage"],
  start_scan: ["scans.run"],
  prepare_cleanup_preview: ["previews.create"],
  get_job_status: ["tenant.read"],
};

/** Capabilities the in-app assistant may exercise. Never includes approval or execution. */
export const ASSISTANT_CAPABILITIES: ReadonlySet<Capability> = new Set([
  "tenant.read",
  "tenant.security.read",
  "tasks.manage",
  "scans.run",
  "previews.create",
  "ai.use",
]);

/**
 * Resolves the actor's access to a workspace. Unknown workspaces and workspaces without membership
 * both raise not_found, so guessed identifiers reveal nothing.
 */
export async function workspaceAccess(actor: Actor, workspaceId: string): Promise<WorkspaceAccess> {
  if (!/^[0-9a-f-]{36}$/i.test(workspaceId)) throw notFound();
  const [workspace] = await db()
    .select()
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId))
    .limit(1);
  if (!workspace) throw notFound();
  if (actor.kind === "system") {
    return { workspace, capabilities: new Set(CAPABILITIES), isAdmin: false, userId: null };
  }
  const user = actor.user;
  if (user.status !== "active") throw new DomainError("unauthenticated");
  const isAdmin = user.role === "admin";
  let caps: Set<Capability>;
  if (isAdmin) {
    caps = new Set(CAPABILITIES);
  } else {
    const [m] = await db()
      .select()
      .from(schema.memberships)
      .where(and(eq(schema.memberships.workspaceId, workspaceId), eq(schema.memberships.userId, user.id)))
      .limit(1);
    if (!m) throw notFound();
    caps = new Set(
      m.capabilities.filter((c): c is Capability => (CAPABILITIES as readonly string[]).includes(c)),
    );
  }
  // Workspace-level MFA requirement applies to every member, including SSO users only where the
  // platform can verify it (local accounts). Admins always need MFA (enforced at login).
  if (workspace.settings.requireMfa && user.kind === "local" && !user.mfaEnabledAt) {
    throw new DomainError("mfa_enrollment_required");
  }
  if (actor.kind === "mcp") {
    const allowed = new Set<Capability>();
    for (const tool of actor.tools) for (const c of MCP_TOOL_CAPABILITIES[tool] ?? []) allowed.add(c);
    caps = new Set([...caps].filter((c) => allowed.has(c)));
  }
  if (actor.kind === "assistant") {
    caps = new Set([...caps].filter((c) => ASSISTANT_CAPABILITIES.has(c)));
  }
  return { workspace, capabilities: caps, isAdmin, userId: user.id };
}

export function requireCap(access: WorkspaceAccess, cap: Capability): void {
  if (!access.capabilities.has(cap)) throw forbidden(`missing_capability:${cap}`);
}

export async function requireWorkspaceCap(
  actor: Actor,
  workspaceId: string,
  cap: Capability,
): Promise<WorkspaceAccess> {
  const access = await workspaceAccess(actor, workspaceId);
  requireCap(access, cap);
  return access;
}

/**
 * Privileged actions: capability, MFA (local accounts), and a recent strong reauthentication on an
 * interactive human session. Assistant and MCP principals can never satisfy this.
 */
export async function requirePrivileged(
  actor: Actor,
  workspaceId: string,
  cap: Capability,
): Promise<WorkspaceAccess> {
  if (actor.kind !== "user") throw forbidden("human_session_required");
  const access = await requireWorkspaceCap(actor, workspaceId, cap);
  if (actor.user.kind === "local" && !actor.user.mfaEnabledAt)
    throw new DomainError("mfa_enrollment_required");
  if (!hasRecentStrongReauth(actor.session)) throw new DomainError("reauth_required");
  return access;
}

export function requireAdmin(actor: Actor): asserts actor is Extract<Actor, { kind: "user" }> {
  if (actor.kind !== "user" || actor.user.role !== "admin" || actor.user.status !== "active")
    throw forbidden("admin_required");
}

/** Admin actions on accounts and connections additionally require MFA and recent strong reauth. */
export function requirePrivilegedAdmin(actor: Actor): asserts actor is Extract<Actor, { kind: "user" }> {
  requireAdmin(actor);
  if (actor.user.kind === "local" && !actor.user.mfaEnabledAt)
    throw new DomainError("mfa_enrollment_required");
  if (!hasRecentStrongReauth(actor.session)) throw new DomainError("reauth_required");
}

/** Workspaces visible to the actor (admins see all; others only explicit memberships). */
export async function listAccessibleWorkspaces(actor: Actor): Promise<WorkspaceRow[]> {
  if (actor.kind === "system") return db().select().from(schema.workspaces);
  if (actor.user.role === "admin")
    return db().select().from(schema.workspaces).orderBy(schema.workspaces.name);
  const rows = await db()
    .select({ w: schema.workspaces })
    .from(schema.memberships)
    .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.memberships.workspaceId))
    .where(eq(schema.memberships.userId, actor.user.id))
    .orderBy(schema.workspaces.name);
  return rows.map((r) => r.w);
}

/**
 * Re-validates the authority of a stored user id at job execution time. Disabled, demoted or
 * removed users lose authority for queued work.
 */
export async function revalidateUserAuthority(
  userId: string,
  workspaceId: string,
  cap: Capability,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const [user] = await db().select().from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  if (!user) return { ok: false, reason: "actor_missing" };
  if (user.status !== "active") return { ok: false, reason: "actor_disabled" };
  if (user.kind === "local" && PRIVILEGED.has(cap) && !user.mfaEnabledAt)
    return { ok: false, reason: "actor_mfa_missing" };
  if (user.role === "admin") return { ok: true };
  const [m] = await db()
    .select()
    .from(schema.memberships)
    .where(and(eq(schema.memberships.workspaceId, workspaceId), eq(schema.memberships.userId, userId)))
    .limit(1);
  if (!m) return { ok: false, reason: "membership_removed" };
  if (!m.capabilities.includes(cap)) return { ok: false, reason: `capability_removed:${cap}` };
  return { ok: true };
}
