"use client";
import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  Activity,
  PanelLeftClose,
  PanelLeftOpen,
  AppWindow,
  Bell,
  Bot,
  Briefcase,
  Building2,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  FileText,
  Fingerprint,
  HardDrive,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Mail,
  Menu as MenuIcon,
  Monitor,
  Plug,
  ScrollText,
  Search,
  Settings,
  Shield,
  ShieldAlert,
  User,
  Users,
  UsersRound,
  Workflow,
  Wrench,
} from "lucide-react";
import { BrandIdentity, OrgLogo } from "@/components/org-logo";
import type { PublishedBranding } from "@/lib/branding";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tooltip } from "@/components/ui/tooltip";
import { Drawer } from "@/components/ui/dialog";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { LanguageMenu, ThemeToggle } from "@/components/prefs-controls";
import { useI18n } from "@/components/providers";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import type { MessageKey } from "@/lib/i18n";

const ICONS = {
  LayoutDashboard,
  ListChecks,
  Users,
  KeyRound,
  HardDrive,
  Monitor,
  Fingerprint,
  UsersRound,
  Mail,
  AppWindow,
  ShieldAlert,
  Activity,
  ClipboardList,
  Bot,
  Plug,
  Wrench,
  ScrollText,
  Settings,
  Shield,
  User,
  FileText,
  Building2,
  Briefcase,
  Workflow,
};
export type IconName = keyof typeof ICONS;

export type NavItem = { href: string; label: MessageKey; icon: IconName; exact?: boolean };
export type NavSection = { label: MessageKey; items: NavItem[] };

export type ShellProps = {
  sections: NavSection[];
  workspaces: Array<{ id: string; name: string; mode: "demo" | "live" }>;
  current: { id: string; name: string; mode: "demo" | "live" } | null;
  user: { displayName: string; email: string; role: "admin" | "standard"; kind: "local" | "entra" };
  openFindings: number | null;
  theme: "light" | "dark";
  collapsed: boolean;
  footer: React.ReactNode;
  /** Installation branding: optional organization logo; TenantOps stays visible beside it. */
  orgBrand: { assets: PublishedBranding; orgName: string | null };
  children: React.ReactNode;
};

function isActive(pathname: string, item: NavItem) {
  return item.exact ? pathname === item.href : pathname === item.href || pathname.startsWith(item.href + "/");
}

function NavList({
  sections,
  collapsed,
  onNavigate,
}: {
  sections: NavSection[];
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  const { t } = useI18n();
  const pathname = usePathname();
  return (
    <div className="flex flex-col gap-3">
      {sections.map((s) => (
        <div key={s.label}>
          <p
            className={cn(
              "px-3 pb-1 pt-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground",
              collapsed && "sr-only",
            )}
          >
            {t(s.label)}
          </p>
          <ul className="flex flex-col gap-px">
            {s.items.map((it) => {
              const Icon = ICONS[it.icon];
              const active = isActive(pathname, it);
              const link = (
                <Link
                  href={it.href}
                  onClick={onNavigate}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "relative flex h-9 items-center gap-3 rounded-md px-3 text-sm text-foreground no-underline hover:bg-surface-muted",
                    active &&
                      "bg-surface-muted font-semibold before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-full before:bg-primary",
                    collapsed && "justify-center px-2",
                  )}
                >
                  <Icon
                    className={cn("size-4 shrink-0", active ? "text-primary" : "text-muted-foreground")}
                    aria-hidden
                  />
                  <span className={cn("truncate", collapsed && "sr-only")}>{t(it.label)}</span>
                </Link>
              );
              return (
                <li key={it.href}>{collapsed ? <Tooltip label={t(it.label)}>{link}</Tooltip> : link}</li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** Breadcrumb above the page title: workspace (or platform area) and the current page. */
function Breadcrumbs({ sections, current }: { sections: NavSection[]; current: ShellProps["current"] }) {
  const { t } = useI18n();
  const pathname = usePathname();
  const all = sections.flatMap((s) => s.items);
  const match = [...all].sort((a, b) => b.href.length - a.href.length).find((i) => isActive(pathname, i));
  const section = match ? sections.find((s) => s.items.includes(match)) : undefined;
  const inWorkspace = Boolean(current && pathname.startsWith(`/w/${current.id}`));
  return (
    <nav aria-label={t("nav.breadcrumb")} className="mb-2 min-w-0">
      <ol className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground">
        {inWorkspace && current ? (
          <li className="flex min-w-0 items-center gap-1">
            <Link
              href={`/w/${current.id}`}
              className="truncate text-muted-foreground no-underline hover:text-foreground"
            >
              {current.name}
            </Link>
            <ChevronRight className="size-3 shrink-0" aria-hidden />
          </li>
        ) : null}
        {section ? (
          <li className="flex items-center gap-1">
            <span>{t(section.label)}</span>
            {match ? <ChevronRight className="size-3 shrink-0" aria-hidden /> : null}
          </li>
        ) : null}
        {match ? (
          <li className="truncate font-medium text-foreground" aria-current="page">
            {t(match.label)}
          </li>
        ) : null}
      </ol>
    </nav>
  );
}

function WorkspaceSwitcher({
  workspaces,
  current,
  compact,
}: {
  workspaces: ShellProps["workspaces"];
  current: ShellProps["current"];
  compact?: boolean;
}) {
  const { t } = useI18n();
  const router = useRouter();
  if (!current) return null;
  const label = t("nav.currentWorkspace", { name: current.name });
  const inner = (
    <>
      <Building2 className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className={cn("truncate font-medium", compact && "max-w-[12rem]")}>{current.name}</span>
      {current.mode === "demo" ? <Badge tone="demo">{t("misc.demo")}</Badge> : null}
    </>
  );
  if (workspaces.length <= 1) {
    return (
      <div className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm" title={label}>
        {inner}
      </div>
    );
  }
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          className={cn(
            "flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-surface-muted",
            !compact && "w-full border border-border",
          )}
          title={label}
        >
          {inner}
          {/* Visible text stays the start of the accessible name (WCAG 2.5.3 label in name). */}
          <span className="sr-only">, {t("nav.workspaceSwitcher")}</span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </button>
      </MenuTrigger>
      <MenuContent align="start" label={t("nav.workspaceSwitcher")}>
        <MenuLabel>{t("nav.workspaceSwitcher")}</MenuLabel>
        {workspaces.map((w) => (
          <MenuItem
            key={w.id}
            onSelect={() => router.push(`/w/${w.id}`)}
            aria-current={w.id === current.id ? "true" : undefined}
          >
            <span className="flex-1">{w.name}</span>
            {w.mode === "demo" ? <Badge tone="demo">{t("misc.demo")}</Badge> : null}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

/**
 * Product identity in the top bar: the organization logo replaces the T mark when one is saved;
 * the TenantOps name stays (visually hidden on phones, still announced).
 */
function TopBrand({ orgBrand, home }: { orgBrand: ShellProps["orgBrand"]; home: string }) {
  const { t } = useI18n();
  return (
    <Link
      href={home}
      className="flex min-w-0 items-center gap-2 rounded-md px-1 py-1 text-foreground no-underline"
    >
      <BrandIdentity
        branding={orgBrand.assets}
        alt={
          orgBrand.orgName ? t("brand.orgLogoAltNamed", { name: orgBrand.orgName }) : t("brand.orgLogoAlt")
        }
        markClassName="size-6"
        imgClassName="max-h-6 max-w-[7rem]"
        nameClassName="text-sm max-sm:sr-only"
      />
    </Link>
  );
}

export function AppShell(p: ShellProps) {
  const { t } = useI18n();
  const router = useRouter();
  const [collapsed, setCollapsed] = React.useState(p.collapsed);
  const [mobileOpen, setMobileOpen] = React.useState(false);
  const menuButton = React.useRef<HTMLButtonElement>(null);
  const [q, setQ] = React.useState("");
  const assistantHref = p.sections.flatMap((s) => s.items).find((i) => i.icon === "Bot")?.href ?? null;
  const home = p.current ? `/w/${p.current.id}` : "/";
  const toggleCollapsed = async () => {
    setCollapsed((c) => !c);
    await api("/api/account/preferences", { method: "POST", body: { sidebarCollapsed: !collapsed } });
  };
  const signOut = async () => {
    await api("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  };
  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:rounded focus:bg-surface focus:px-3 focus:py-2"
      >
        {t("app.skip")}
      </a>
      <header className="sticky top-0 z-40 flex h-12 items-center gap-1 border-b border-border bg-surface px-1.5 sm:gap-2 sm:px-3">
        <Button
          ref={menuButton}
          variant="ghost"
          size="icon"
          className="size-9 md:hidden"
          aria-label={t("nav.open")}
          aria-expanded={mobileOpen}
          onClick={() => setMobileOpen(true)}
        >
          <MenuIcon aria-hidden />
        </Button>
        <Tooltip label={collapsed ? t("nav.expand") : t("nav.collapse")}>
          <Button
            variant="ghost"
            size="icon"
            className="hidden size-9 md:inline-flex"
            onClick={toggleCollapsed}
            aria-label={collapsed ? t("nav.expand") : t("nav.collapse")}
            aria-expanded={!collapsed}
            aria-controls="app-sidebar"
          >
            {collapsed ? <PanelLeftOpen aria-hidden /> : <PanelLeftClose aria-hidden />}
          </Button>
        </Tooltip>
        <TopBrand orgBrand={p.orgBrand} home={home} />
        {p.current ? (
          <div className="hidden min-w-0 items-center gap-2 md:flex">
            <span aria-hidden className="h-5 w-px bg-border" />
            <WorkspaceSwitcher workspaces={p.workspaces} current={p.current} compact />
          </div>
        ) : null}
        <div className="flex-1" />
        {p.current ? (
          <form
            role="search"
            className="hidden lg:block"
            onSubmit={(e) => {
              e.preventDefault();
              if (q.trim()) router.push(`/w/${p.current!.id}/search?q=${encodeURIComponent(q.trim())}`);
            }}
          >
            <label htmlFor="global-search" className="sr-only">
              {t("nav.search")}
            </label>
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden
              />
              <input
                id="global-search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={t("nav.searchPlaceholder")}
                maxLength={100}
                className="h-8 w-72 rounded-md border border-border bg-surface-muted pl-8 pr-2 text-sm"
              />
            </div>
          </form>
        ) : null}
        {assistantHref ? (
          <Tooltip label={t("nav.assistant")}>
            <Button
              asChild
              variant="ghost"
              size="icon"
              className="hidden size-9 sm:inline-flex"
              aria-label={t("nav.assistant")}
            >
              <Link href={assistantHref}>
                <Bot aria-hidden />
              </Link>
            </Button>
          </Tooltip>
        ) : null}
        {p.current && p.openFindings !== null ? (
          <span className="relative inline-flex">
            <Tooltip label={t("nav.notifications", { count: p.openFindings })}>
              <Button
                asChild
                variant="ghost"
                size="icon"
                className="size-9"
                aria-label={t("nav.notifications", { count: p.openFindings })}
              >
                <Link href={`/w/${p.current.id}/findings`}>
                  <Bell aria-hidden />
                </Link>
              </Button>
            </Tooltip>
            {/* Kept outside the link: the link's accessible name already includes the count. */}
            {p.openFindings > 0 ? (
              <span
                aria-hidden
                className="pointer-events-none absolute right-0.5 top-0.5 min-w-4 rounded-full bg-danger px-1 text-[10px] font-semibold leading-4 text-white dark:text-[#1a0b0c]"
              >
                {p.openFindings > 99 ? "99+" : p.openFindings}
              </span>
            ) : null}
          </span>
        ) : null}
        <LanguageMenu />
        <ThemeToggle initial={p.theme} />
        <Menu>
          <MenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="size-9"
              aria-label={`${t("nav.userMenu")}: ${p.user.displayName}`}
            >
              <User aria-hidden />
            </Button>
          </MenuTrigger>
          <MenuContent label={t("nav.userMenu")}>
            <MenuLabel>
              <span className="block text-sm font-semibold text-foreground">{p.user.displayName}</span>
              <span className="block truncate font-normal">{p.user.email}</span>
            </MenuLabel>
            <MenuSeparator />
            <MenuItem onSelect={() => router.push("/account")}>
              <User aria-hidden /> {t("nav.account")}
            </MenuItem>
            <MenuItem onSelect={() => router.push("/docs")}>
              <FileText aria-hidden /> {t("nav.docs")}
            </MenuItem>
            <MenuItem onSelect={signOut}>
              <LogOut aria-hidden /> {t("auth.signOut")}
            </MenuItem>
          </MenuContent>
        </Menu>
      </header>
      {p.current?.mode === "demo" ? (
        <div
          className="border-b border-warning/30 bg-demo-bg px-4 py-1.5 text-center text-xs font-medium text-demo-fg"
          role="note"
        >
          {t("app.demoBanner")}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        <aside
          id="app-sidebar"
          className={cn(
            "sticky top-12 hidden h-[calc(100dvh-3rem)] shrink-0 flex-col border-r border-border bg-surface md:flex",
            collapsed ? "w-14" : "w-60",
          )}
          aria-label={t("nav.main")}
        >
          <nav className="flex-1 overflow-y-auto px-2 py-3" aria-label={t("nav.main")}>
            <NavList sections={p.sections} collapsed={collapsed} />
          </nav>
        </aside>
        <Drawer
          open={mobileOpen}
          onOpenChange={setMobileOpen}
          title={t("nav.main")}
          closeLabel={t("nav.close")}
          side="left"
          returnFocusTo={menuButton}
        >
          <div className="space-y-3">
            {p.orgBrand.assets.logo ? (
              <OrgLogo
                branding={p.orgBrand.assets}
                alt={
                  p.orgBrand.orgName
                    ? t("brand.orgLogoAltNamed", { name: p.orgBrand.orgName })
                    : t("brand.orgLogoAlt")
                }
              />
            ) : null}
            <WorkspaceSwitcher workspaces={p.workspaces} current={p.current} />
            <nav aria-label={t("nav.main")}>
              <NavList sections={p.sections} collapsed={false} onNavigate={() => setMobileOpen(false)} />
            </nav>
          </div>
        </Drawer>
        <div className="flex min-w-0 flex-1 flex-col">
          <main
            id="main"
            tabIndex={-1}
            className="mx-auto w-full max-w-[1440px] flex-1 px-3 py-4 outline-none sm:px-6 sm:py-5"
          >
            <Breadcrumbs sections={p.sections} current={p.current} />
            {p.children}
          </main>
          {p.footer}
        </div>
      </div>
    </div>
  );
}
