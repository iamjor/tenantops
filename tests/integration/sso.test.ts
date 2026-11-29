/**
 * Entra SSO tests against a local fake OpenID provider (fixtures only; real Entra SSO stays
 * pending until configured and tested against the actual tenant).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { eq } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import { resetConfigForTests } from "../../src/server/config";
import { completeEntra, resetOidcForTests, startEntra } from "../../src/server/auth/oidc";
import { createEntraInvitation } from "../../src/server/auth/service";
import { DomainError } from "../../src/server/errors";
import { makeUser, makeWorkspace } from "../helpers/fixtures";

const TENANT = randomUUID();
const CLIENT = randomUUID();
let server: Server;
let issuerBase = "";
let jwk: JWK;
let privateKey: CryptoKey;
let pending: { challenge?: string; nonce?: string } = {};
let claimOverrides: Record<string, unknown> = {};
let tokenIssuer: string | null = null;

const meta = { ip: null, userAgent: "vitest" };
const reason = (e: unknown) => (e instanceof DomainError ? String(e.details?.reason ?? e.code) : String(e));

beforeAll(async () => {
  const kp = await generateKeyPair("RS256");
  privateKey = kp.privateKey as CryptoKey;
  jwk = { ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  server = createServer(async (req, res) => {
    const url = new URL(req.url!, issuerBase);
    const iss = `${issuerBase}/${TENANT}/v2.0`;
    if (url.pathname === `/${TENANT}/v2.0/.well-known/openid-configuration`) {
      res.setHeader("content-type", "application/json");
      return res.end(
        JSON.stringify({
          issuer: iss,
          authorization_endpoint: `${issuerBase}/${TENANT}/oauth2/v2.0/authorize`,
          token_endpoint: `${issuerBase}/${TENANT}/oauth2/v2.0/token`,
          jwks_uri: `${issuerBase}/${TENANT}/discovery/v2.0/keys`,
          response_types_supported: ["code"],
          subject_types_supported: ["pairwise"],
          id_token_signing_alg_values_supported: ["RS256"],
          code_challenge_methods_supported: ["S256"],
        }),
      );
    }
    if (url.pathname === `/${TENANT}/discovery/v2.0/keys`) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ keys: [jwk] }));
    }
    if (url.pathname === `/${TENANT}/oauth2/v2.0/token`) {
      let body = "";
      for await (const c of req) body += c;
      const p = new URLSearchParams(body);
      const verifier = p.get("code_verifier") ?? "";
      const ok = createHash("sha256").update(verifier).digest("base64url") === pending.challenge;
      if (!ok) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: "invalid_grant" }));
      }
      const now = Math.floor(Date.now() / 1000);
      const oid0 = randomUUID();
      const claims = {
        tid: TENANT,
        oid: oid0,
        sub: (claimOverrides.oid as string) ?? oid0,
        name: "SSO User",
        preferred_username: "sso.user@contoso.example",
        nonce: pending.nonce,
        auth_time: now,
        ...claimOverrides,
      };
      const idToken = await new SignJWT(claims as Record<string, unknown>)
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(tokenIssuer ?? iss)
        .setAudience((claimOverrides.aud as string) ?? CLIENT)
        .setIssuedAt(now)
        .setExpirationTime((claimOverrides.exp as number) ?? now + 600)
        .sign(privateKey);
      res.setHeader("content-type", "application/json");
      return res.end(
        JSON.stringify({ access_token: "x", token_type: "Bearer", expires_in: 600, id_token: idToken }),
      );
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address() as { port: number };
  issuerBase = `http://127.0.0.1:${addr.port}`;
  Object.assign(process.env, {
    ENTRA_SSO_AUTHORITY: issuerBase,
    ENTRA_SSO_TENANT_ID: TENANT,
    ENTRA_SSO_CLIENT_ID: CLIENT,
    ENTRA_SSO_CLIENT_SECRET: "test-secret-value",
  });
  resetConfigForTests();
  resetOidcForTests();
});

afterAll(async () => {
  for (const k of [
    "ENTRA_SSO_AUTHORITY",
    "ENTRA_SSO_TENANT_ID",
    "ENTRA_SSO_CLIENT_ID",
    "ENTRA_SSO_CLIENT_SECRET",
    "ENTRA_SSO_REQUIRED_ACRS",
  ])
    delete process.env[k];
  resetConfigForTests();
  resetOidcForTests();
  server.close();
});

beforeEach(() => {
  claimOverrides = {};
  tokenIssuer = null;
});

/** Simulates the browser round trip: start, "authorize" at the fake IdP, return to the callback. */
async function signIn(
  purpose: "login" | "reauth" = "login",
  session?: NonNullable<Parameters<typeof startEntra>[1]>["session"],
) {
  const { url, cookie } = await startEntra(purpose, { session, returnTo: "/" });
  const u = new URL(url);
  pending = { challenge: u.searchParams.get("code_challenge")!, nonce: u.searchParams.get("nonce")! };
  const callback = new URL(
    `http://127.0.0.1:3999/api/auth/entra/callback?code=abc&state=${u.searchParams.get("state")}`,
  );
  return { cookie, callback, authorizeUrl: u };
}

describe("Entra SSO (fixture provider)", () => {
  it("uses PKCE S256, state, nonce and the configured tenant", async () => {
    const { authorizeUrl } = await signIn();
    expect(authorizeUrl.pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
    expect(authorizeUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizeUrl.searchParams.get("state")).toBeTruthy();
    expect(authorizeUrl.searchParams.get("nonce")).toBeTruthy();
  });

  it("denies an unassigned identity (no invitation, no role mapping)", async () => {
    const { cookie, callback } = await signIn();
    expect(await completeEntra(cookie, callback, meta).catch(reason)).toBe("not_provisioned");
  });

  it("signs in a pre-provisioned identity bound by tenant and object ID, as a standard user", async () => {
    const admin = await makeUser({ role: "admin" });
    const { ws } = await makeWorkspace("demo");
    const oid = randomUUID();
    await createEntraInvitation(admin.user, {
      tenantId: TENANT,
      objectId: oid,
      email: "invited@contoso.example",
      displayName: "Invited",
      workspaceId: ws.id,
      capabilities: ["tenant.read"],
    });
    claimOverrides = { oid };
    const { cookie, callback } = await signIn();
    const r = await completeEntra(cookie, callback, meta);
    expect(r.kind).toBe("login");
    const [u] = await db().select().from(schema.users).where(eq(schema.users.entraObjectId, oid));
    expect(u!.role).toBe("standard");
    expect(u!.passwordHash).toBeNull();
  });

  it("rejects a replayed callback (single-use transaction) and an unknown state cookie", async () => {
    const { cookie, callback } = await signIn();
    await completeEntra(cookie, callback, meta).catch(() => null);
    expect(await completeEntra(cookie, callback, meta).catch(reason)).toBe("sso_state_invalid");
    expect(await completeEntra("not-a-real-cookie-value-123456", callback, meta).catch(reason)).toBe(
      "sso_state_invalid",
    );
  });

  it("rejects an expired transaction", async () => {
    const { cookie, callback } = await signIn();
    await db()
      .update(schema.oidcTransactions)
      .set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await completeEntra(cookie, callback, meta).catch(reason)).toBe("sso_state_invalid");
  });

  it.each([
    ["wrong issuer", () => (tokenIssuer = `${issuerBase}/${randomUUID()}/v2.0`)],
    ["wrong audience", () => (claimOverrides = { aud: randomUUID() })],
    ["expired token", () => (claimOverrides = { exp: Math.floor(Date.now() / 1000) - 3600 })],
    ["wrong nonce", () => (claimOverrides = { nonce: "attacker" })],
  ])("rejects %s", async (_label, mutate) => {
    mutate();
    const { cookie, callback } = await signIn();
    expect(await completeEntra(cookie, callback, meta).catch(reason)).toBe("sso_failed");
  });

  it("rejects a token for another tenant even if the issuer path matches", async () => {
    claimOverrides = { tid: randomUUID() };
    const { cookie, callback } = await signIn();
    expect(await completeEntra(cookie, callback, meta).catch(reason)).toBe("sso_failed");
  });

  it("does not link to a local account by matching email and does not honour unmapped roles", async () => {
    const local = await makeUser({ email: `match-${Date.now()}@contoso.example` });
    claimOverrides = {
      preferred_username: local.user.email,
      email: local.user.email,
      roles: ["TenantOps.Admin"],
    };
    const { cookie, callback } = await signIn();
    expect(await completeEntra(cookie, callback, meta).catch(reason)).toBe("not_provisioned");
    const [still] = await db().select().from(schema.users).where(eq(schema.users.id, local.user.id));
    expect(still!.entraObjectId).toBeNull();
  });

  it("maps an explicitly configured app role to capabilities, never to admin; guests are denied", async () => {
    const admin = await makeUser({ role: "admin" });
    const { ws } = await makeWorkspace("demo");
    await db()
      .insert(schema.entraRoleMappings)
      .values({
        workspaceId: ws.id,
        appRoleValue: "TenantOps.Reader",
        capabilities: ["tenant.read"],
        createdBy: admin.user.id,
      });
    const oid = randomUUID();
    claimOverrides = { oid, roles: ["TenantOps.Reader"] };
    let s = await signIn();
    expect((await completeEntra(s.cookie, s.callback, meta)).kind).toBe("login");
    const [u] = await db().select().from(schema.users).where(eq(schema.users.entraObjectId, oid));
    expect(u!.role).toBe("standard");
    const [m] = await db().select().from(schema.memberships).where(eq(schema.memberships.userId, u!.id));
    expect(m!.capabilities).toEqual(["tenant.read"]);
    claimOverrides = {
      oid: randomUUID(),
      roles: ["TenantOps.Reader"],
      idp: "https://sts.windows.net/00000000-0000-4000-8000-0000000000ff/",
    };
    s = await signIn();
    expect(await completeEntra(s.cookie, s.callback, meta).catch(reason)).toBe("guest_not_invited");
  });

  it("step-up reauthentication is strong only with the configured authentication context", async () => {
    const admin = await makeUser({ role: "admin" });
    const oid = randomUUID();
    await createEntraInvitation(admin.user, {
      tenantId: TENANT,
      objectId: oid,
      email: "step@contoso.example",
      displayName: "Step",
    });
    claimOverrides = { oid };
    let s = await signIn();
    await completeEntra(s.cookie, s.callback, meta);
    const [u] = await db().select().from(schema.users).where(eq(schema.users.entraObjectId, oid));
    const [session] = await db().select().from(schema.sessions).where(eq(schema.sessions.userId, u!.id));
    // Without a configured context, a fresh SSO login is never treated as strong.
    s = await signIn("reauth", session);
    const weak = await completeEntra(s.cookie, s.callback, meta);
    expect(weak.kind === "reauth" && weak.strong).toBe(false);
    process.env.ENTRA_SSO_REQUIRED_ACRS = "c1";
    resetConfigForTests();
    claimOverrides = { oid, acrs: ["c1"] };
    s = await signIn("reauth", session);
    expect(s.authorizeUrl.searchParams.get("claims")).toContain("c1");
    const strong = await completeEntra(s.cookie, s.callback, meta);
    expect(strong.kind === "reauth" && strong.strong).toBe(true);
    delete process.env.ENTRA_SSO_REQUIRED_ACRS;
    resetConfigForTests();
  });
});
