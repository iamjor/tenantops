import { NextResponse, type NextRequest } from "next/server";
import { config } from "@/server/config";
import { completeEntra, OIDC_COOKIE } from "@/server/auth/oidc";
import { sessionCookieName } from "@/server/auth/sessions";
import { clientIpFrom } from "@/server/http/context";
import { DomainError } from "@/server/errors";

export async function GET(req: NextRequest) {
  const c = config();
  const cookie = req.cookies.get(OIDC_COOKIE)?.value;
  const current = new URL(req.nextUrl.pathname + req.nextUrl.search, c.baseOrigin);
  try {
    const r = await completeEntra(cookie, current, {
      ip: clientIpFrom(req.headers),
      userAgent: req.headers.get("user-agent"),
    });
    const target =
      r.kind === "login"
        ? r.returnTo
        : `${r.returnTo}${r.returnTo.includes("?") ? "&" : "?"}reauth=${r.strong ? "ok" : "weak"}`;
    const res = NextResponse.redirect(new URL(target, c.baseOrigin));
    res.cookies.delete({ name: OIDC_COOKIE, path: "/api/auth/entra" });
    if (r.kind === "login")
      res.cookies.set(sessionCookieName(), r.token, {
        httpOnly: true,
        secure: c.secureCookies,
        sameSite: "lax",
        path: "/",
        maxAge: c.SESSION_ABSOLUTE_HOURS * 3600,
      });
    return res;
  } catch (e) {
    const reason = e instanceof DomainError ? String(e.details?.reason ?? e.code) : "sso_failed";
    const res = NextResponse.redirect(new URL(`/login?sso=${encodeURIComponent(reason)}`, c.baseOrigin));
    res.cookies.delete({ name: OIDC_COOKIE, path: "/api/auth/entra" });
    return res;
  }
}
