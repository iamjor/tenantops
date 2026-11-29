import { cookies, headers } from "next/headers";
import { config } from "../config";
import { loadSession, sessionCookieName, type SessionRow, type UserRow } from "../auth/sessions";
import type { Actor } from "../rbac/access";
import type { RequestMeta } from "../auth/service";

/** Client IP from the configured trusted proxy header only; otherwise null (never caller-supplied). */
export function clientIpFrom(h: Headers): string | null {
  const mode = config().TRUST_PROXY_IP_HEADER;
  if (mode === "none") return null;
  const raw = h.get(mode);
  if (!raw) return null;
  const first = mode === "x-forwarded-for" ? raw.split(",").pop()!.trim() : raw.trim();
  return /^[0-9a-fA-F:.]{2,45}$/.test(first) ? first : null;
}

export async function requestMeta(): Promise<RequestMeta> {
  const h = await headers();
  return { ip: clientIpFrom(h), userAgent: h.get("user-agent") };
}

export async function currentSession(): Promise<{ session: SessionRow; user: UserRow } | null> {
  const jar = await cookies();
  return loadSession(jar.get(sessionCookieName())?.value);
}

/** Returns an actor only for fully authenticated sessions (not pending MFA or enrollment). */
export async function currentActor(): Promise<Extract<Actor, { kind: "user" }> | null> {
  const s = await currentSession();
  if (!s || s.session.state !== "active") return null;
  return { kind: "user", user: s.user, session: s.session };
}

export async function setSessionCookie(token: string, absoluteExpiresAt: Date): Promise<void> {
  const jar = await cookies();
  jar.set(sessionCookieName(), token, {
    httpOnly: true,
    secure: config().secureCookies,
    sameSite: "lax",
    path: "/",
    expires: absoluteExpiresAt,
  });
}

export async function clearSessionCookie(): Promise<void> {
  const jar = await cookies();
  jar.delete({
    name: sessionCookieName(),
    path: "/",
    secure: config().secureCookies,
    httpOnly: true,
    sameSite: "lax",
  });
}
