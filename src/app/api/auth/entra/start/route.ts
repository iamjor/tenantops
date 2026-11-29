import { NextResponse, type NextRequest } from "next/server";
import { config, ssoConfigured } from "@/server/config";
import { OIDC_COOKIE, startEntra } from "@/server/auth/oidc";
import { loadSession, sessionCookieName } from "@/server/auth/sessions";
import { enforce } from "@/server/ratelimit";
import { clientIpFrom } from "@/server/http/context";
import { DomainError } from "@/server/errors";

/** Starts Entra sign-in (purpose=login) or step-up reauthentication (purpose=reauth). */
export async function GET(req: NextRequest) {
  const base = config().baseOrigin;
  if (!ssoConfigured()) return NextResponse.redirect(`${base}/login?sso=unavailable`);
  const purpose = req.nextUrl.searchParams.get("purpose") === "reauth" ? "reauth" : "login";
  const returnTo = req.nextUrl.searchParams.get("returnTo");
  try {
    const ip = clientIpFrom(req.headers);
    if (ip) await enforce(`sso-start:${ip}`, 60, 600);
    let session;
    if (purpose === "reauth") {
      const s = await loadSession(req.cookies.get(sessionCookieName())?.value);
      if (!s || s.user.kind !== "entra" || s.session.state !== "active")
        return NextResponse.redirect(`${base}/login`);
      session = s.session;
    }
    const { url, cookie } = await startEntra(purpose, { session, returnTo });
    const res = NextResponse.redirect(url);
    res.cookies.set(OIDC_COOKIE, cookie, {
      httpOnly: true,
      secure: config().secureCookies,
      sameSite: "lax",
      path: "/api/auth/entra",
      maxAge: 600,
    });
    return res;
  } catch (e) {
    const reason = e instanceof DomainError ? String(e.details?.reason ?? e.code) : "sso_failed";
    return NextResponse.redirect(`${base}/login?sso=${encodeURIComponent(reason)}`);
  }
}
