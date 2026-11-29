import { z } from "zod";
import { eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import { DomainError } from "../errors";
import type { Actor } from "../rbac/access";
import { requireWorkspaceCap } from "../rbac/access";
import type { Capability } from "../rbac/capabilities";
import { listFindings } from "../findings/service";
import { createTask, listTasks, updateTask } from "../tasks/service";
import { listInventory, freshness, currentItems } from "../inventory/store";
import { createPreview } from "../operations/previews";
import { getJobDetail, enqueueJob } from "../jobs/queue";
import {
  refreshableSources,
  refreshMaxAttempts,
  withoutUnconfiguredOptional,
  type Module,
} from "../microsoft/catalog";
import { capabilityMatrix } from "../microsoft/capabilities";
import { Pseudonymizer } from "./sanitize";

/**
 * Fixed, typed tool registry used by both the in-app assistant and the MCP server.
 * Tools delegate to the same domain services (and therefore the same authorization) as the UI.
 * There is deliberately no approval, execution, shell, HTTP, SQL or script tool.
 */

export type ToolContext = { actor: Actor; workspaceId: string; pseudo: Pseudonymizer };

export type ToolDef<I extends z.ZodType = z.ZodType> = {
  name: string;
  title: string;
  description: string;
  input: I;
  capability: Capability;
  mutating: boolean;
  run(ctx: ToolContext, args: z.infer<I>): Promise<unknown>;
};

const MODULES = [
  "overview",
  "licensing",
  "sharepoint",
  "intune",
  "entra",
  "groups",
  "exchange",
  "apps",
  "defender",
] as const;

function define<I extends z.ZodType>(t: ToolDef<I>): ToolDef<I> {
  return t;
}

async function connectionId(workspaceId: string): Promise<string> {
  const [c] = await db()
    .select({ id: schema.tenantConnections.id })
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, workspaceId))
    .limit(1);
  if (!c) throw new DomainError("not_found");
  return c.id;
}

/** Resolves a site reference given by a model: a pseudonym ("Site-1a2b3c") or a URL in inventory. */
async function resolveSite(ctx: ToolContext, ref: string): Promise<string> {
  const conn = await connectionId(ctx.workspaceId);
  // Graph site list first (read app); admin storage records only when that provider collected them.
  const sites = [
    ...(await currentItems(conn, "sharepoint.sites", 20_000)),
    ...(await currentItems(conn, "sharepoint.storage", 20_000)),
  ];
  for (const s of sites) {
    const url = String(s.data.webUrl ?? s.data.url ?? s.externalId);
    if (url === ref || ctx.pseudo.name("Site", url) === ref) return url;
  }
  throw new DomainError("validation_failed", "unknown_site", { field: "site" });
}

export const TOOLS = [
  define({
    name: "list_health_summary",
    title: "Health summary",
    description: "Microsoft 365 service health, data freshness and coverage gaps for the current workspace.",
    input: z.object({}).strict(),
    capability: "tenant.read",
    mutating: false,
    async run(ctx) {
      await requireWorkspaceCap(ctx.actor, ctx.workspaceId, "tenant.read");
      const conn = await connectionId(ctx.workspaceId);
      const services = await listInventory(ctx.actor, ctx.workspaceId, "m365.service_health", {
        pageSize: 50,
      });
      const issues = await listInventory(ctx.actor, ctx.workspaceId, "m365.service_issues", { pageSize: 50 });
      const fresh = await freshness(conn);
      const caps = await capabilityMatrix(ctx.actor, ctx.workspaceId);
      return {
        services: services.items.map((s) => ({ service: s.data.service, status: s.data.status })),
        activeIssues: issues.items.map((i) => ({
          service: i.data.service,
          classification: i.data.classification,
          status: i.data.status,
          title: ctx.pseudo.text(i.data.title, 160),
        })),
        sources: [...fresh.values()].map((f) => ({
          source: f.source,
          lastSuccessAt: f.lastSuccessAt?.toISOString() ?? null,
          lastStatus: f.lastStatus,
        })),
        unavailableCapabilities: caps
          .filter((c) => c.state !== "available" && !c.capability.startsWith("write:"))
          .map((c) => ({ capability: c.capability, state: c.state })),
      };
    },
  }),
  define({
    name: "list_findings",
    title: "List findings",
    description: "Open and acknowledged findings, most severe first. Subjects are pseudonymized.",
    input: z
      .object({
        module: z.enum(MODULES).optional(),
        severity: z.enum(["info", "low", "medium", "high", "critical"]).optional(),
        limit: z.number().int().min(1).max(50).default(20),
      })
      .strict(),
    capability: "tenant.read",
    mutating: false,
    async run(ctx, a) {
      const r = await listFindings(ctx.actor, ctx.workspaceId, {
        module: a.module,
        severity: a.severity,
        pageSize: a.limit,
      });
      return r.items.map((f) => ({
        id: f.id,
        kind: f.kind,
        module: f.module,
        severity: f.severity,
        status: f.status,
        subject: subjectToken(ctx.pseudo, f.subjectSource, f.subjectLabel),
        firstSeenAt: f.firstSeenAt.toISOString(),
        details: safeParams(ctx.pseudo, f.params),
      }));
    },
  }),
  define({
    name: "explain_finding",
    title: "Finding detail",
    description: "Details of one finding for explanation and remediation suggestions.",
    input: z.object({ findingId: z.uuid() }).strict(),
    capability: "tenant.read",
    mutating: false,
    async run(ctx, a) {
      const r = await listFindings(ctx.actor, ctx.workspaceId, { pageSize: 200, status: "active" });
      const f = r.items.find((x) => x.id === a.findingId);
      if (!f) throw new DomainError("not_found");
      return {
        id: f.id,
        kind: f.kind,
        module: f.module,
        severity: f.severity,
        subject: subjectToken(ctx.pseudo, f.subjectSource, f.subjectLabel),
        details: safeParams(ctx.pseudo, f.params),
        firstSeenAt: f.firstSeenAt.toISOString(),
        lastSeenAt: f.lastSeenAt.toISOString(),
      };
    },
  }),
  define({
    name: "list_license_summary",
    title: "License summary",
    description: "Purchased, consumed and available seats per subscription, plus inactivity review counts.",
    input: z.object({}).strict(),
    capability: "tenant.read",
    mutating: false,
    async run(ctx) {
      const skus = await listInventory(ctx.actor, ctx.workspaceId, "m365.subscribed_skus", { pageSize: 100 });
      const users = await listInventory(ctx.actor, ctx.workspaceId, "m365.users", { pageSize: 1 });
      const conn = await connectionId(ctx.workspaceId);
      const all = await currentItems(conn, "m365.users");
      const byState: Record<string, number> = {};
      for (const u of all)
        if (Number(u.data.licenseCount ?? 0) > 0)
          byState[String(u.data.inactivityState)] = (byState[String(u.data.inactivityState)] ?? 0) + 1;
      return {
        subscriptions: skus.items.map((s) => ({
          sku: s.data.skuPartNumber,
          status: s.data.capabilityStatus,
          enabled: s.data.enabled,
          consumed: s.data.consumedUnits,
          available: s.data.available,
          warning: s.data.warning,
          suspended: s.data.suspended,
        })),
        licensedUsersByActivity: byState,
        inactivityThresholdNote:
          "inactive = no successful sign-in within the configured threshold; unknown means sign-in data is unavailable",
        dataAsOf: users.freshness.lastSuccessAt?.toISOString() ?? null,
      };
    },
  }),
  define({
    name: "list_tasks",
    title: "List tasks",
    description: "Tasks visible to the current user (own private tasks and shared workspace tasks).",
    input: z
      .object({
        scope: z.enum(["mine", "team", "all"]).default("all"),
        status: z.enum(["todo", "in_progress", "blocked", "done", "open"]).optional(),
      })
      .strict(),
    capability: "tasks.manage",
    mutating: false,
    async run(ctx, a) {
      const r = await listTasks(ctx.actor, ctx.workspaceId, {
        scope: a.scope,
        status: a.status,
        pageSize: 50,
      });
      return r.items.map((t) => ({
        id: t.id,
        title: ctx.pseudo.text(t.title, 200),
        status: t.status,
        priority: t.priority,
        visibility: t.visibility,
        dueAt: t.dueAt?.toISOString() ?? null,
        dueDate: t.dueDate,
        version: t.version,
      }));
    },
  }),
  define({
    name: "create_task",
    title: "Create task",
    description: "Create a task. Only when the user explicitly asks for one.",
    input: z
      .object({
        title: z.string().min(1).max(200),
        notes: z.string().max(2000).optional(),
        priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
        visibility: z.enum(["private", "shared"]).default("private"),
        dueDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        sourceFindingId: z.uuid().optional(),
      })
      .strict(),
    capability: "tasks.manage",
    mutating: true,
    async run(ctx, a) {
      const r = await createTask(
        ctx.actor,
        ctx.workspaceId,
        {
          ...a,
          title: ctx.pseudo.rehydrate(a.title),
          notes: a.notes ? ctx.pseudo.rehydrate(a.notes) : undefined,
        },
        { dedupeFinding: Boolean(a.sourceFindingId) },
      );
      return { id: r.task.id, deduplicated: r.deduplicated, title: ctx.pseudo.text(r.task.title) };
    },
  }),
  define({
    name: "update_task",
    title: "Update task",
    description: "Update the status, priority or title of a task the user can access.",
    input: z
      .object({
        taskId: z.uuid(),
        version: z.number().int().positive(),
        status: z.enum(["todo", "in_progress", "blocked", "done"]).optional(),
        priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
        title: z.string().min(1).max(200).optional(),
      })
      .strict(),
    capability: "tasks.manage",
    mutating: true,
    async run(ctx, a) {
      const { taskId, ...patch } = a;
      const t = await updateTask(ctx.actor, ctx.workspaceId, taskId, {
        ...patch,
        title: patch.title ? ctx.pseudo.rehydrate(patch.title) : undefined,
      });
      return { id: t.id, status: t.status, version: t.version };
    },
  }),
  define({
    name: "start_scan",
    title: "Start read-only scan",
    description: "Queue a read-only inventory refresh for one module. Never changes tenant data.",
    input: z.object({ module: z.enum(MODULES) }).strict(),
    capability: "scans.run",
    mutating: true,
    async run(ctx, a) {
      await requireWorkspaceCap(ctx.actor, ctx.workspaceId, "scans.run");
      const conn = await connectionId(ctx.workspaceId);
      const [row] = await db()
        .select()
        .from(schema.tenantConnections)
        .where(eq(schema.tenantConnections.id, conn));
      const [wsRow] = await db()
        .select({ mode: schema.workspaces.mode })
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, ctx.workspaceId));
      const sources = withoutUnconfiguredOptional(
        refreshableSources(a.module as Module),
        row!,
        wsRow?.mode ?? "live",
      );
      if (!sources.length)
        throw new DomainError("validation_failed", "no_tenant_sources", { field: "module" });
      const job = await enqueueJob({
        workspaceId: ctx.workspaceId,
        connectionId: conn,
        type: "inventory.refresh",
        requestedBy: ctx.actor.kind === "system" ? null : ctx.actor.user.id,
        requestedVia: ctx.actor.kind === "mcp" ? "mcp" : "assistant",
        input: { sources },
        maxAttempts: refreshMaxAttempts(sources),
      });
      return { jobId: job.id, sources: sources.length, state: job.state };
    },
  }),
  define({
    name: "prepare_cleanup_preview",
    title: "Prepare SharePoint cleanup preview",
    description:
      "Prepare (not approve or execute) a SharePoint recycle-bin purge or version-trim preview for one site. A human administrator must review and approve it in TenantOps.",
    input: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("sp.recycle_purge"),
          site: z.string().min(3).max(400),
          stage: z.enum(["first", "second"]),
          olderThanDays: z.number().int().min(0).max(3650).default(30),
          maxItems: z.number().int().min(1).max(200).default(50),
        })
        .strict(),
      z
        .object({
          kind: z.literal("sp.version_trim"),
          site: z.string().min(3).max(400),
          policy: z.discriminatedUnion("mode", [
            z.object({ mode: z.literal("automatic") }),
            z.object({ mode: z.literal("delete_before_days"), days: z.number().int().min(30).max(36500) }),
            z.object({
              mode: z.literal("count_limit"),
              majorVersionLimit: z.number().int().min(1).max(50000),
              majorWithMinorVersionsLimit: z.number().int().min(0).max(50000),
            }),
          ]),
        })
        .strict(),
    ]),
    capability: "previews.create",
    mutating: true,
    async run(ctx, a) {
      const siteUrl = await resolveSite(ctx, a.site);
      let input: Record<string, unknown>;
      if (a.kind === "sp.recycle_purge") {
        const conn = await connectionId(ctx.workspaceId);
        const cutoff = Date.now() - a.olderThanDays * 86_400_000;
        const items = (await currentItems(conn, "sharepoint.recycle_bin"))
          .filter(
            (i) =>
              i.data.siteUrl === siteUrl &&
              i.data.stage === a.stage &&
              !i.data.fromPreservationHold &&
              Date.parse(String(i.data.deletedUtc)) < cutoff,
          )
          .sort((x, y) => Date.parse(String(x.data.deletedUtc)) - Date.parse(String(y.data.deletedUtc)))
          .slice(0, a.maxItems);
        if (!items.length)
          throw new DomainError("conflict", "no_matching_items", { reason: "no_matching_items" });
        input = { kind: a.kind, siteUrl, itemIds: items.map((i) => String(i.data.id)) };
      } else input = { kind: a.kind, siteUrl, policy: a.policy };
      const { preview } = await createPreview(ctx.actor, ctx.workspaceId, input);
      return {
        previewId: preview.id,
        status: "awaiting_human_approval",
        candidates: preview.candidates.length,
        exclusions: preview.exclusions.length,
        permanent: preview.permanent,
        exactManifest: preview.exactManifest,
        approvalUrl: `/w/${ctx.workspaceId}/operations/${preview.id}`,
      };
    },
  }),
  define({
    name: "get_job_status",
    title: "Job status",
    description: "State, steps and recent events of a job in the current workspace.",
    input: z.object({ jobId: z.uuid() }).strict(),
    capability: "tenant.read",
    mutating: false,
    async run(ctx, a) {
      const d = await getJobDetail(ctx.actor, ctx.workspaceId, a.jobId);
      return {
        id: d.job.id,
        type: d.job.type,
        state: d.job.state,
        createdAt: d.job.createdAt.toISOString(),
        finishedAt: d.job.finishedAt?.toISOString() ?? null,
        steps: d.steps.slice(0, 30).map((s) => ({ label: ctx.pseudo.text(s.label, 120), state: s.state })),
        recentEvents: d.events
          .slice(-10)
          .map((e) => ({ level: e.level, message: ctx.pseudo.text(e.message, 200) })),
      };
    },
  }),
] as const;

export type ToolName = (typeof TOOLS)[number]["name"];

export function toolByName(name: string): ToolDef | undefined {
  return (TOOLS as readonly ToolDef[]).find((t) => t.name === name);
}

export function toolJsonSchema(t: ToolDef): Record<string, unknown> {
  const s = z.toJSONSchema(t.input, { target: "draft-2020-12" }) as Record<string, unknown>;
  delete s.$schema;
  return s;
}

function subjectToken(p: Pseudonymizer, source: string | null, label: string | null): string | null {
  if (!label) return null;
  const kind = source?.startsWith("intune")
    ? "Device"
    : source?.startsWith("groups")
      ? "Group"
      : source?.startsWith("apps")
        ? "App"
        : source?.startsWith("sharepoint")
          ? "Site"
          : source?.startsWith("exchange")
            ? "Mailbox"
            : source === "m365.subscribed_skus" || source === "m365.service_issues"
              ? null
              : "User";
  return kind ? p.name(kind, label) : p.text(label, 160);
}

function safeParams(p: Pseudonymizer, params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params).slice(0, 20)) {
    if (/url|webUrl|alertWebUrl/i.test(k)) continue; // no tenant links by default
    if (typeof v === "string") out[k] = p.text(v, 160);
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else if (Array.isArray(v))
      out[k] = v
        .slice(0, 10)
        .map((x) => (typeof x === "string" ? p.text(x, 80) : typeof x === "number" ? x : null));
  }
  return out;
}

/** Executes a tool call from a model with schema validation and authorization. */
export async function invokeTool(
  ctx: ToolContext,
  name: string,
  rawArgs: unknown,
  allowed?: Set<string>,
): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
  const t = toolByName(name);
  if (!t || (allowed && !allowed.has(name))) return { ok: false, error: "unknown_tool" };
  const parsed = t.input.safeParse(rawArgs ?? {});
  if (!parsed.success) return { ok: false, error: "invalid_arguments" };
  try {
    return { ok: true, result: await t.run(ctx, parsed.data) };
  } catch (e) {
    if (e instanceof DomainError)
      return { ok: false, error: e.code === "not_found" ? "not_found" : String(e.details?.reason ?? e.code) };
    return { ok: false, error: "tool_failed" };
  }
}
