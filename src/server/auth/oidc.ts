import * as client from "openid-client";
import { and, eq, gt, isNull, like } from "drizzle-orm";
import { config, ssoConfigured } from "../config";
import { db, schema } from "../db/client";
import { DomainError } from "../errors";
import { audit } from "../audit/audit";
import { decrypt, encrypt } from "../crypto/keyring";
import { sanitizeCapabilities } from "../rbac/capabilities";
import { randomToken, sha256 } from "./crypto-utils";
import { createSession, markStrongReauth, type SessionRow, type UserRow } from "./sessions";
import type { RequestMeta } from "./service";

/**
 * Microsoft Entra ID sign-in using the authorization code flow with PKCE, state and nonce
 * (openid-client, an OpenID Certified relying party library). The library validates the ID token
 * signature against the tenant JWKS, issuer, audience, expiry and nonce. On top of that we require:
 *   - the configured tenant (tid) only; no multi-tenant or email-domain matching
 *   - identity binding by immutable (tid, oid), never by email
 *   - a pre-provisioned invitation or an explicit app-role mapping; never automatic admin
 * This sign-in grants no Microsoft Graph authority. Tenant collection uses separate app credentials.
 */

export const OIDC_COOKIE = "tenantops_oidc";
const TX_TTL_MS = 10 * 60_000;
const REAUTH_MAX_AGE_SECONDS = 300;

let cachedConfig: Promise<client.Configuration> | undefined;

export function resetOidcForTests(): void {
  cachedConfig = undefined;
}

export function oidcIssuerUrl(): string {
  const c = config();
  return `${c.ENTRA_SSO_AUTHORITY.replace(/\/$/, "")}/${c.ENTRA_SSO_TENANT_ID}/v2.0`;
}

async function oidcConfig(): Promise<client.Configuration> {
  if (!ssoConfigured())
    throw new DomainError("capability_unavailable", "sso_not_configured", { reason: "sso_not_configured" });
  const c = config();
  cachedConfig ??= client
    .discovery(
      new URL(oidcIssuerUrl()),
      c.ENTRA_SSO_CLIENT_ID!,
      { id_token_signed_response_alg: "RS256" },
      client.ClientSecretPost(c.ssoClientSecret!),
      // Plain HTTP issuers are only accepted by the test suite's local fixture provider.
      c.NODE_ENV === "test" && oidcIssuerUrl().startsWith("http://127.0.0.1")
        ? { execute: [client.allowInsecureRequests], timeout: 10 }
        : { timeout: 10 },
    )
    .catch((e) => {
      cachedConfig = undefined;
      throw e;
    });
  return cachedConfig;
}

export function redirectUri(): string {
  return `${config().baseOrigin}/api/auth/entra/callback`;
}

export function safeReturnTo(v: string | null | undefined): string {
  if (!v || !v.startsWith("/") || v.startsWith("//") || v.includes("\\") || v.length > 300) return "/";
  return v;
}

/** Starts sign-in or step-up. Returns the authorization URL and the opaque cookie value. */
export async function startEntra(
  purpose: "login" | "reauth",
  opts: { session?: SessionRow; returnTo?: string | null } = {},
) {
  const cfg = await oidcConfig();
  const c = config();
  const cookie = randomToken();
  const state = client.randomState();
  const nonce = client.randomNonce();
  const verifier = client.randomPKCECodeVerifier();
  const txId = sha256(cookie);
  await db()
    .insert(schema.oidcTransactions)
    .values({
      id: txId,
      purpose,
      state,
      nonce,
      codeVerifierEnc: encrypt(verifier, `oidc:${txId}`),
      sessionId: purpose === "reauth" ? (opts.session?.id ?? null) : null,
      returnTo: safeReturnTo(opts.returnTo),
      expiresAt: new Date(Date.now() + TX_TTL_MS),
    });
  const params: Record<string, string> = {
    redirect_uri: redirectUri(),
    scope: "openid profile email",
    response_type: "code",
    response_mode: "query",
    state,
    nonce,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
  };
  if (purpose === "reauth") {
    params.prompt = "login";
    params.max_age = "0";
    if (c.ENTRA_SSO_REQUIRED_ACRS) {
      // Requests a Conditional Access authentication context. Entra enforces the policy bound to it;
      // we only trust the step-up when the returned token carries the same value in `acrs`.
      params.claims = JSON.stringify({
        id_token: { acrs: { essential: true, value: c.ENTRA_SSO_REQUIRED_ACRS } },
      });
    }
  }
  return { url: client.buildAuthorizationUrl(cfg, params).href, cookie };
}

type EntraClaims = {
  tid?: string;
  oid?: string;
  iss?: string;
  idp?: string;
  name?: string;
  preferred_username?: string;
  email?: string;
  roles?: string[];
  acrs?: string[];
  amr?: string[];
  auth_time?: number;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** External identities (B2B guests) carry an `idp` claim naming their home identity provider. */
export function isExternalIdentity(claims: EntraClaims): boolean {
  if (!claims.idp) return false;
  return claims.idp !== claims.iss && claims.idp !== `https://sts.windows.net/${claims.tid}/`;
}

export type EntraResult =
  | { kind: "login"; token: string; user: UserRow; returnTo: string }
  | { kind: "reauth"; returnTo: string; strong: boolean };

/** Completes the callback. Each transaction is single-use; replay or expiry is rejected. */
export async function completeEntra(
  cookie: string | undefined,
  currentUrl: URL,
  meta: RequestMeta,
): Promise<EntraResult> {
  if (!cookie || cookie.length > 100)
    throw new DomainError("bad_request", "sso_state_invalid", { reason: "sso_state_invalid" });
  const txId = sha256(cookie);
  const [tx] = await db()
    .update(schema.oidcTransactions)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(schema.oidcTransactions.id, txId),
        isNull(schema.oidcTransactions.usedAt),
        gt(schema.oidcTransactions.expiresAt, new Date()),
      ),
    )
    .returning();
  if (!tx) throw new DomainError("bad_request", "sso_state_invalid", { reason: "sso_state_invalid" });

  const cfg = await oidcConfig();
  const c = config();
  let claims: EntraClaims;
  try {
    const tokens = await client.authorizationCodeGrant(cfg, currentUrl, {
      pkceCodeVerifier: decrypt(tx.codeVerifierEnc, `oidc:${txId}`),
      expectedState: tx.state,
      expectedNonce: tx.nonce,
      idTokenExpected: true,
      ...(tx.purpose === "reauth" ? { maxAge: REAUTH_MAX_AGE_SECONDS } : {}),
    });
    claims = (tokens.claims() ?? {}) as EntraClaims;
  } catch (e) {
    await audit({
      actorType: "user",
      action: "auth.sso_callback",
      result: "denied",
      detail: { reason: "token_validation_failed", error: e instanceof Error ? e.name : "unknown" },
    });
    throw new DomainError("unauthenticated", "sso_failed", { reason: "sso_failed" });
  }

  if (claims.tid !== c.ENTRA_SSO_TENANT_ID || !claims.oid || !UUID.test(claims.oid)) {
    await audit({
      actorType: "user",
      action: "auth.sso_callback",
      result: "denied",
      detail: { reason: "wrong_tenant_or_subject" },
    });
    throw new DomainError("unauthenticated", "sso_failed", { reason: "sso_failed" });
  }

  if (tx.purpose === "reauth") return completeReauth(tx, claims);
  return completeLogin(tx, claims, meta);
}

async function completeReauth(
  tx: typeof schema.oidcTransactions.$inferSelect,
  claims: EntraClaims,
): Promise<EntraResult> {
  const c = config();
  if (!tx.sessionId)
    throw new DomainError("bad_request", "sso_state_invalid", { reason: "sso_state_invalid" });
  const [row] = await db()
    .select({ s: schema.sessions, u: schema.users })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .where(eq(schema.sessions.id, tx.sessionId))
    .limit(1);
  if (
    !row ||
    row.u.kind !== "entra" ||
    row.u.entraObjectId !== claims.oid ||
    row.u.entraTenantId !== claims.tid
  ) {
    await audit({
      actorType: "user",
      actorUserId: row?.u.id,
      action: "auth.sso_reauth",
      result: "denied",
      detail: { reason: "subject_mismatch" },
    });
    throw new DomainError("forbidden", "sso_subject_mismatch", { reason: "sso_subject_mismatch" });
  }
  const fresh =
    typeof claims.auth_time === "number" && Date.now() / 1000 - claims.auth_time <= REAUTH_MAX_AGE_SECONDS;
  let strong = false;
  if (fresh && c.ENTRA_SSO_REQUIRED_ACRS)
    strong = Array.isArray(claims.acrs) && claims.acrs.includes(c.ENTRA_SSO_REQUIRED_ACRS);
  else if (fresh && c.ENTRA_SSO_TRUST_AMR_MFA)
    strong = Array.isArray(claims.amr) && claims.amr.includes("mfa");
  if (strong) await markStrongReauth(row.s.id);
  await audit({
    actorType: "user",
    actorUserId: row.u.id,
    action: "auth.sso_reauth",
    result: strong ? "success" : "denied",
    detail: { fresh, acrsConfigured: Boolean(c.ENTRA_SSO_REQUIRED_ACRS) },
  });
  return { kind: "reauth", strong, returnTo: tx.returnTo ?? "/" };
}

async function completeLogin(
  tx: typeof schema.oidcTransactions.$inferSelect,
  claims: EntraClaims,
  meta: RequestMeta,
): Promise<EntraResult> {
  const c = config();
  const tid = claims.tid!;
  const oid = claims.oid!;
  const external = isExternalIdentity(claims);
  const label =
    (claims.preferred_username ?? claims.email ?? "").toLowerCase().slice(0, 254) || `${oid}@entra.invalid`;
  const name = (claims.name ?? label).slice(0, 120);
  const roles = Array.isArray(claims.roles)
    ? claims.roles.filter((r) => typeof r === "string").slice(0, 50)
    : [];

  const user = await db().transaction(async (t) => {
    let [u] = await t
      .select()
      .from(schema.users)
      .where(and(eq(schema.users.entraTenantId, tid), eq(schema.users.entraObjectId, oid)))
      .limit(1);
    if (u && u.status !== "active") return { denied: "disabled" as const };

    const [invite] = u
      ? [undefined]
      : await t
          .select()
          .from(schema.invitations)
          .where(
            and(
              eq(schema.invitations.kind, "entra"),
              eq(schema.invitations.entraTenantId, tid),
              eq(schema.invitations.entraObjectId, oid),
              isNull(schema.invitations.acceptedAt),
              isNull(schema.invitations.revokedAt),
              gt(schema.invitations.expiresAt, new Date()),
            ),
          )
          .limit(1);

    const mappings = roles.length
      ? (await t.select().from(schema.entraRoleMappings)).filter((m) => roles.includes(m.appRoleValue))
      : [];
    const mappingAllowed = mappings.length > 0 && (!external || c.ENTRA_SSO_ALLOW_GUESTS_BY_ROLE);

    if (!u && !invite && !mappingAllowed)
      return { denied: external ? ("guest_not_invited" as const) : ("not_provisioned" as const) };

    if (!u) {
      // Accounts created by SSO are always standard users.
      [u] = await t
        .insert(schema.users)
        .values({
          email: label,
          displayName: name,
          kind: "entra",
          role: "standard",
          status: "active",
          entraTenantId: tid,
          entraObjectId: oid,
        })
        .returning();
      if (invite) {
        if (invite.workspaceId) {
          await t
            .insert(schema.memberships)
            .values({
              workspaceId: invite.workspaceId,
              userId: u!.id,
              capabilities: invite.capabilities,
              source: "invitation",
            })
            .onConflictDoNothing();
        }
        await t
          .update(schema.invitations)
          .set({ acceptedAt: new Date() })
          .where(eq(schema.invitations.id, invite.id));
      }
    } else {
      await t
        .update(schema.users)
        .set({ displayName: name, email: label, lastLoginAt: new Date() })
        .where(eq(schema.users.id, u.id));
    }

    // Reconcile app-role-derived memberships; invitation or admin memberships are never touched.
    if (!external || c.ENTRA_SSO_ALLOW_GUESTS_BY_ROLE) await syncRoleMemberships(t, u!.id, mappings);
    return { user: u! };
  });

  if ("denied" in user) {
    await audit({
      actorType: "user",
      action: "auth.sso_login",
      result: "denied",
      detail: { reason: user.denied, external },
    });
    throw new DomainError("forbidden", "sso_not_authorized", { reason: user.denied });
  }
  const { token } = await createSession({
    userId: user.user.id,
    state: "active",
    authMethod: "entra",
    userAgent: meta.userAgent,
  });
  await audit({ actorType: "user", actorUserId: user.user.id, action: "auth.sso_login", result: "success" });
  return { kind: "login", token, user: user.user, returnTo: tx.returnTo ?? "/" };
}

type MappingRow = typeof schema.entraRoleMappings.$inferSelect;

async function syncRoleMemberships(
  t: Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0],
  userId: string,
  mappings: MappingRow[],
) {
  const byWorkspace = new Map<string, { caps: Set<string>; sources: string[] }>();
  for (const m of mappings) {
    const e = byWorkspace.get(m.workspaceId) ?? { caps: new Set<string>(), sources: [] };
    m.capabilities.forEach((c) => e.caps.add(c));
    e.sources.push(m.appRoleValue);
    byWorkspace.set(m.workspaceId, e);
  }
  const existing = await t
    .select()
    .from(schema.memberships)
    .where(and(eq(schema.memberships.userId, userId), like(schema.memberships.source, "entra_app_role:%")));
  for (const m of existing) {
    if (!byWorkspace.has(m.workspaceId))
      await t.delete(schema.memberships).where(eq(schema.memberships.id, m.id));
  }
  for (const [workspaceId, e] of byWorkspace) {
    const caps = sanitizeCapabilities([...e.caps]);
    const source = `entra_app_role:${e.sources.sort().join(",")}`.slice(0, 200);
    const [current] = await t
      .select()
      .from(schema.memberships)
      .where(and(eq(schema.memberships.userId, userId), eq(schema.memberships.workspaceId, workspaceId)))
      .limit(1);
    if (!current)
      await t.insert(schema.memberships).values({ workspaceId, userId, capabilities: caps, source });
    else if (current.source.startsWith("entra_app_role:"))
      await t
        .update(schema.memberships)
        .set({ capabilities: caps, source, updatedAt: new Date() })
        .where(eq(schema.memberships.id, current.id));
  }
}
