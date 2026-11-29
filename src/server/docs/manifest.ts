/**
 * Knowledge center manifest. Repository Markdown under docs/ is the source of truth; this list
 * decides what the in-app Documentation section shows, in which order, and to whom.
 *
 * Only files named here can be read (no directory listing, no path input from the request).
 * "admin" pages cover installation, recovery and security internals and are shown to platform
 * administrators; every authenticated user, including accounts without a workspace, sees "all".
 */
export type DocAudience = "all" | "admin";
export type DocPage = { slug: string; file: string; title: string; summary: string; audience: DocAudience };
export type DocSection = { id: string; title: string; pages: DocPage[] };

const p = (
  slug: string,
  title: string,
  summary: string,
  audience: DocAudience = "all",
  file?: string,
): DocPage => ({
  slug,
  file: file ?? `${slug}.md`,
  title,
  summary,
  audience,
});

export const DOC_SECTIONS: DocSection[] = [
  {
    id: "start",
    title: "Start here",
    pages: [
      p(
        "index",
        "Overview",
        "What TenantOps is, how the documentation is organized and the current release status.",
      ),
      p(
        "guides/coverage",
        "Module coverage index",
        "Every shipped module and setting with its operator guide.",
      ),
      p(
        "guides/getting-started",
        "First installation and setup",
        "Bootstrap, first sign-in, MFA, first workspace and demo data.",
        "admin",
      ),
      p(
        "guides/account-and-sessions",
        "Your account and sessions",
        "Sign-in, recovery, password, two-step verification and sessions.",
      ),
    ],
  },
  {
    id: "administration",
    title: "Administration",
    pages: [
      p(
        "guides/workspaces-and-access",
        "Workspaces, members and invitations",
        "Demo and live workspaces, capabilities, invitations and app-role mappings.",
        "admin",
      ),
      p(
        "guides/workspace-settings",
        "Workspace settings, protected targets and exceptions",
        "Thresholds, schedules, retention, members, protected targets and review exceptions.",
      ),
      p(
        "guides/microsoft-connection",
        "Microsoft connection and capability discovery",
        "Read and write app registrations, certificates, discovery and stale or failed collection.",
      ),
      p(
        "feature-support",
        "Feature support",
        "Product support, configuration and evidence per feature, including gated changes.",
        "admin",
      ),
      p(
        "connector-setup",
        "Microsoft app registration setup",
        "Step-by-step app registrations, permissions and the Entra SSO checklist.",
        "admin",
      ),
      p(
        "guides/branding-and-appearance",
        "Branding, themes and languages",
        "Organization logo upload and reset, footer text, theme and language.",
      ),
    ],
  },
  {
    id: "modules",
    title: "Tenant modules",
    pages: [
      p(
        "guides/dashboard-and-findings",
        "Dashboard and findings",
        "Tenant overview, coverage, findings triage and tasks from findings.",
      ),
      p(
        "guides/users-and-guests",
        "Users and guests",
        "Users, guests, deleted users, inactivity and identity actions.",
      ),
      p(
        "guides/licenses-and-entitlements",
        "Licenses and entitlements",
        "Subscriptions, reclamation review, activations and the entitlement register.",
      ),
      p(
        "guides/sharepoint",
        "SharePoint",
        "Site storage, libraries, recycle bins, version reports, retention evidence and cleanup.",
      ),
      p("guides/devices", "Devices", "Intune managed devices, compliance and sync requests."),
      p(
        "guides/identity-security",
        "Identity security",
        "MFA registration, Conditional Access, sign-in failures, risk and privileged roles.",
      ),
      p("guides/groups-and-teams", "Groups and Teams", "Group inventory, ownership and membership changes."),
      p("guides/shared-mailboxes", "Shared mailboxes", "Mailbox size against quota, archive and delegates."),
      p(
        "guides/apps-and-credentials",
        "Apps and credentials",
        "App registrations, enterprise apps and credential expiry.",
      ),
      p("guides/defender-alerts", "Defender alerts", "High and medium alerts and active incidents."),
    ],
  },
  {
    id: "operations",
    title: "Operations and evidence",
    pages: [
      p(
        "guides/operations-and-approvals",
        "Previews, approvals, jobs and holds",
        "How changes are previewed, approved, executed, verified, cancelled and reconciled.",
      ),
      p("guides/tasks", "Tasks", "List, board and calendar, visibility, due dates and tasks from findings."),
      p(
        "guides/audit-and-exports",
        "Audit log and CSV exports",
        "What is recorded, how to read it and how exports work.",
      ),
      p(
        "guides/assistant",
        "Assistant",
        "Providers, data policy, conversations, tools, cost estimates and limits.",
      ),
      p("guides/mcp", "MCP clients", "Scoped tokens, the endpoint and the supported tools."),
      p(
        "guides/automations",
        "Automations (n8n)",
        "Allowlisted n8n workflows: connections, bindings, runs, schedules and uncertainty.",
      ),
      p(
        "examples/n8n/README",
        "n8n example workflow and contract",
        "The TenantOps automation contract with an importable synthetic workflow.",
      ),
      p(
        "ai",
        "AI providers and data policy (reference)",
        "Provider adapters, authentication support and data minimization.",
      ),
      p("api-mcp", "HTTP API and MCP endpoint (reference)", "API conventions and the MCP endpoint contract."),
    ],
  },
  {
    id: "platform",
    title: "Install, run and recover",
    pages: [
      p(
        "deployment",
        "Deployment and updates",
        "Docker Compose, Cloudflare Tunnel topologies, updates and rollback.",
        "admin",
      ),
      p(
        "installation",
        "First installation",
        "Single-host installation with Docker Compose: build, secrets, migrations, first administrator.",
        "admin",
      ),
      p(
        "backup-restore",
        "Backup, key ring and restore",
        "Database dumps, key ring custody and the restore drill.",
        "admin",
      ),
      p(
        "operations",
        "Operations runbook",
        "CLI, routine tasks, monitoring, logs, incidents and credential rotation.",
        "admin",
      ),
      p("troubleshooting", "Troubleshooting", "Symptoms, causes and fixes."),
      p(
        "known-limitations",
        "Known limitations",
        "What is not verified and what is intentionally unavailable.",
      ),
    ],
  },
  {
    id: "architecture",
    title: "Architecture and reference",
    pages: [
      p(
        "architecture",
        "Architecture",
        "Context, containers, authentication, jobs, approvals, AI/MCP and deployment views.",
      ),
      p("security-model", "Security model", "Identity, sessions, RBAC, secrets and threats."),
      p("data-model", "Data model", "Tables, lifecycle and schema links.", "admin"),
      p(
        "permission-matrix",
        "Permission matrix",
        "Every endpoint and cmdlet with its permission (generated).",
      ),
      p(
        "script-contracts",
        "PowerShell script contracts",
        "Script catalog and input/output contract.",
        "admin",
      ),
      p("branding", "Branding (technical reference)", "Product mark provenance, palette and upload rules."),
      p("IMPLEMENTATION_STATUS", "Implementation status", "Module matrix and evidence."),
      p("testing", "Testing evidence", "Test strategy and recorded results.", "admin"),
      p(
        "publication-readiness",
        "Publication readiness",
        "Evidence matrix and source publication gates.",
        "admin",
      ),
      p(
        "release-candidate",
        "Release candidate",
        "Clean-history export from a committed tree, candidate-only adaptations and release gates.",
        "admin",
      ),
      p(
        "release-workflow",
        "Release workflow",
        "Porting reviewed changes to this repository, scans and releases.",
        "admin",
      ),
    ],
  },
  {
    id: "decisions",
    title: "Decision records",
    pages: [
      p("adr/0001-queue-and-worker", "ADR 0001: Queue and worker", "PostgreSQL job queue and worker."),
      p(
        "adr/0002-local-and-entra-identity",
        "ADR 0002: Local and Entra identity",
        "Local accounts and Entra sign-in.",
      ),
      p("adr/0003-capability-discovery", "ADR 0003: Capability discovery", "Explicit capability states."),
      p("adr/0004-ai-data-minimization", "ADR 0004: AI data minimization", "Sanitized context by default."),
      p("adr/0005-organization-branding", "ADR 0005: Organization branding", "Installation-level branding."),
      p("adr/0006-cleanup-safeguards", "ADR 0006: Cleanup safeguards", "Retention gate and permanent purge."),
      p(
        "adr/0007-demo-and-live-separation",
        "ADR 0007: Demo and live separation",
        "Demo workspaces never contact a tenant.",
      ),
      p(
        "adr/0008-conflict-reservations",
        "ADR 0008: Conflict reservations",
        "Per-resource reservations and holds.",
      ),
    ],
  },
];

export const ALL_DOCS: DocPage[] = DOC_SECTIONS.flatMap((s) => s.pages);

export function docBySlug(slug: string): DocPage | undefined {
  return ALL_DOCS.find((d) => d.slug === slug);
}

export function visibleSections(isAdmin: boolean): DocSection[] {
  return DOC_SECTIONS.map((s) => ({
    ...s,
    pages: s.pages.filter((d) => isAdmin || d.audience === "all"),
  })).filter((s) => s.pages.length);
}

export function canRead(doc: DocPage, isAdmin: boolean): boolean {
  return isAdmin || doc.audience === "all";
}

/**
 * Resolves a relative Markdown link from the page `fromSlug` to an in-app documentation URL.
 * Returns null for links that do not point to a page in the manifest.
 */
export function resolveDocLink(fromSlug: string, href: string): string | null {
  const m = /^([^#?]+\.md)(#[A-Za-z0-9_-]+)?$/.exec(href);
  if (!m) return null;
  const base = fromSlug.includes("/") ? fromSlug.slice(0, fromSlug.lastIndexOf("/") + 1) : "";
  const parts = `${base}${m[1]!.replace(/^\.\//, "")}`.split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "..") out.pop();
    else if (part !== ".") out.push(part);
  }
  const slug = out.join("/").replace(/\.md$/, "");
  return docBySlug(slug) ? `/docs/${slug}${m[2] ?? ""}` : null;
}
