import "server-only";
import { and, count, eq, inArray } from "drizzle-orm";
import { AppShell, type NavSection } from "@/components/shell/app-shell";
import { Footer } from "@/components/footer";
import { getPublishedBranding } from "../branding/assets";
import { getBranding } from "../branding/service";
import { db, schema } from "../db/client";
import type { Actor, WorkspaceAccess } from "../rbac/access";
import { viewerPrefs, viewerWorkspaces } from "./viewer";

/** Navigation filtered by the viewer's capabilities in the current workspace. */
export function buildNav(access: WorkspaceAccess | null, isAdmin: boolean): NavSection[] {
  const ws = access?.workspace.id;
  const has = (c: string) => Boolean(access?.capabilities.has(c as never));
  const sections: NavSection[] = [];
  if (ws && has("tenant.read")) {
    sections.push({
      label: "nav.monitor",
      items: [
        { href: `/w/${ws}`, label: "nav.dashboard", icon: "LayoutDashboard", exact: true },
        { href: `/w/${ws}/findings`, label: "nav.findings", icon: "ListChecks" },
        { href: `/w/${ws}/users`, label: "nav.users", icon: "Users" },
        { href: `/w/${ws}/licenses`, label: "nav.licenses", icon: "KeyRound" },
        { href: `/w/${ws}/sharepoint`, label: "nav.sharepoint", icon: "HardDrive" },
        { href: `/w/${ws}/devices`, label: "nav.devices", icon: "Monitor" },
        ...(has("tenant.security.read")
          ? [{ href: `/w/${ws}/identity`, label: "nav.identity" as const, icon: "Fingerprint" as const }]
          : []),
        { href: `/w/${ws}/groups`, label: "nav.groups", icon: "UsersRound" },
        { href: `/w/${ws}/mailboxes`, label: "nav.mailboxes", icon: "Mail" },
        { href: `/w/${ws}/apps`, label: "nav.apps", icon: "AppWindow" },
        ...(has("tenant.security.read")
          ? [{ href: `/w/${ws}/alerts`, label: "nav.alerts" as const, icon: "ShieldAlert" as const }]
          : []),
      ],
    });
  }
  if (ws) {
    sections.push({
      label: "nav.operate",
      items: [
        ...(has("tenant.read")
          ? [{ href: `/w/${ws}/jobs`, label: "nav.jobs" as const, icon: "Activity" as const }]
          : []),
        ...(has("tasks.manage")
          ? [{ href: `/w/${ws}/tasks`, label: "nav.tasks" as const, icon: "ClipboardList" as const }]
          : []),
        ...(has("ai.use")
          ? [{ href: `/w/${ws}/assistant`, label: "nav.assistant" as const, icon: "Bot" as const }]
          : []),
      ],
    });
    const wsItems = [
      ...(has("tenant.read")
        ? [{ href: `/w/${ws}/connection`, label: "nav.connection" as const, icon: "Plug" as const }]
        : []),
      ...(has("ai.settings") || has("mcp.admin")
        ? [{ href: `/w/${ws}/integrations`, label: "nav.integrations" as const, icon: "Wrench" as const }]
        : []),
      ...(has("automations.run") || isAdmin
        ? [{ href: `/w/${ws}/automations`, label: "nav.automations" as const, icon: "Workflow" as const }]
        : []),
      ...(has("audit.read")
        ? [{ href: `/w/${ws}/audit`, label: "nav.audit" as const, icon: "ScrollText" as const }]
        : []),
      ...(isAdmin
        ? [{ href: `/w/${ws}/settings`, label: "nav.settings" as const, icon: "Settings" as const }]
        : []),
    ];
    if (wsItems.length) sections.push({ label: "nav.workspace", items: wsItems });
  }
  sections.push({
    label: "nav.platform",
    items: [
      ...(isAdmin ? [{ href: "/admin", label: "nav.admin" as const, icon: "Shield" as const }] : []),
      { href: "/account", label: "nav.account", icon: "User" },
      { href: "/docs", label: "nav.docs", icon: "FileText" },
    ],
  });
  return sections.filter((s) => s.items.length);
}

export async function Shell({
  actor,
  access,
  children,
}: {
  actor: Extract<Actor, { kind: "user" }>;
  access: WorkspaceAccess | null;
  children: React.ReactNode;
}) {
  const prefs = await viewerPrefs();
  const workspaces = await viewerWorkspaces(actor);
  const [assets, branding] = await Promise.all([getPublishedBranding(), getBranding()]);
  let openFindings: number | null = null;
  if (access?.capabilities.has("tenant.read")) {
    const where = [
      eq(schema.findings.workspaceId, access.workspace.id),
      inArray(schema.findings.status, ["open"]),
    ];
    if (!access.capabilities.has("tenant.security.read"))
      where.push(eq(schema.findings.securitySensitive, false));
    const [r] = await db()
      .select({ n: count() })
      .from(schema.findings)
      .where(and(...where));
    openFindings = Number(r?.n ?? 0);
  }
  return (
    <AppShell
      sections={buildNav(access, actor.user.role === "admin")}
      workspaces={workspaces.map((w) => ({ id: w.id, name: w.name, mode: w.mode }))}
      current={
        access ? { id: access.workspace.id, name: access.workspace.name, mode: access.workspace.mode } : null
      }
      user={{
        displayName: actor.user.displayName,
        email: actor.user.email,
        role: actor.user.role,
        kind: actor.user.kind,
      }}
      openFindings={openFindings}
      theme={prefs.theme}
      collapsed={Boolean(actor.user.preferences?.sidebarCollapsed)}
      footer={<Footer locale={prefs.locale} />}
      orgBrand={{ assets, orgName: branding.orgName }}
    >
      {children}
    </AppShell>
  );
}
