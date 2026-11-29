import "server-only";
import { cookies } from "next/headers";
import { redirect, notFound } from "next/navigation";
import { currentSession } from "../http/context";
import { isLocale, type Locale } from "@/lib/i18n";
import { PREF_COOKIES } from "@/lib/utils";
import { DomainError } from "../errors";
import { workspaceAccess, listAccessibleWorkspaces, type Actor, type WorkspaceAccess } from "../rbac/access";
import { isValidTimeZone } from "@/lib/time";

export type ViewerPrefs = { locale: Locale; theme: "light" | "dark"; timezone: string };

/**
 * Preferences for rendering. Authenticated pages use the account's stored preferences only, so a
 * previous visitor's anonymous cookie never leaks into another account. Light theme by default.
 */
export async function viewerPrefs(): Promise<ViewerPrefs & { authenticated: boolean }> {
  const s = await currentSession().catch(() => null);
  if (s && s.session.state === "active") {
    const p = s.user.preferences ?? {};
    return {
      locale: isLocale(p.locale) ? p.locale : "en",
      theme: p.theme === "dark" ? "dark" : "light",
      timezone: p.timezone && isValidTimeZone(p.timezone) ? p.timezone : "Europe/Berlin",
      authenticated: true,
    };
  }
  const jar = await cookies();
  const l = jar.get(PREF_COOKIES.locale)?.value;
  const th = jar.get(PREF_COOKIES.theme)?.value;
  return {
    locale: isLocale(l) ? l : "en",
    theme: th === "dark" ? "dark" : "light",
    timezone: "Europe/Berlin",
    authenticated: false,
  };
}

/** Requires a fully authenticated session for app pages; routes pending MFA states correctly. */
export async function requireViewer(next?: string): Promise<Extract<Actor, { kind: "user" }>> {
  const s = await currentSession();
  if (!s) redirect(`/login${next ? `?next=${encodeURIComponent(next)}` : ""}`);
  if (s.session.state === "pending_mfa") redirect("/login/mfa");
  if (s.session.state === "mfa_enrollment") redirect("/login/mfa-setup");
  return { kind: "user", user: s.user, session: s.session };
}

export type PageAccess = WorkspaceAccess | { forbidden: true; reason: string };

/** Workspace access for a page: unknown/foreign workspaces 404; MFA requirement shows forbidden. */
export async function pageWorkspace(actor: Actor, workspaceId: string): Promise<WorkspaceAccess> {
  try {
    return await workspaceAccess(actor, workspaceId);
  } catch (e) {
    if (e instanceof DomainError && e.code === "mfa_enrollment_required") redirect("/account?mfa=required");
    notFound();
  }
}

export async function viewerWorkspaces(actor: Actor) {
  return listAccessibleWorkspaces(actor);
}
