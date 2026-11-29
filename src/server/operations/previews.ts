import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/client";
import { DomainError, notFound } from "../errors";
import { audit } from "../audit/audit";
import {
  actorAuditType,
  actorUserId,
  requirePrivileged,
  requireWorkspaceCap,
  revalidateUserAuthority,
  type Actor,
} from "../rbac/access";
import type { Capability } from "../rbac/capabilities";
import { effectiveSettings } from "../workspace/service";
import { currentItems, freshness, itemsByIds } from "../inventory/store";
import { activeScopeHold, addEvent, enqueueJob } from "../jobs/queue";
import { capabilityState } from "../microsoft/capabilities";
import { canonical } from "./canonical";
import { recheckRetention, retentionGate } from "./retention-gate";
import { liveUnavailableReason } from "./availability";
import { conflictError, conflictingReservations, heldKeysOf, reserve, resourceKeys } from "./reservations";

export { canonical };

export type PreviewRow = typeof schema.previews.$inferSelect;

/** Preview kinds, their approval capability and job type. */
export const OPERATION_KINDS = {
  "sp.recycle_purge": {
    capability: "cleanup.approve",
    job: "sp.recycle_purge",
    capabilityKey: "write:sharepoint.recycle_purge",
  },
  "sp.version_trim": {
    capability: "cleanup.approve",
    job: "sp.version_trim",
    capabilityKey: "write:sharepoint.version_trim",
  },
  "license.change": {
    capability: "licenses.change",
    job: "graph.action",
    capabilityKey: "write:license.change",
  },
  "identity.block": {
    capability: "identity.act",
    job: "graph.action",
    capabilityKey: "write:identity.block",
  },
  "identity.unblock": {
    capability: "identity.act",
    job: "graph.action",
    capabilityKey: "write:identity.unblock",
  },
  "identity.revoke_sessions": {
    capability: "identity.act",
    job: "graph.action",
    capabilityKey: "write:identity.revoke_sessions",
  },
  "group.member_add": {
    capability: "groups.manage",
    job: "graph.action",
    capabilityKey: "write:group.member_add",
  },
  "group.member_remove": {
    capability: "groups.manage",
    job: "graph.action",
    capabilityKey: "write:group.member_remove",
  },
  "group.owner_add": {
    capability: "groups.manage",
    job: "graph.action",
    capabilityKey: "write:group.owner_add",
  },
  "group.owner_remove": {
    capability: "groups.manage",
    job: "graph.action",
    capabilityKey: "write:group.owner_remove",
  },
  "intune.sync": { capability: "devices.sync", job: "graph.action", capabilityKey: "write:intune.sync" },
} as const satisfies Record<string, { capability: Capability; job: string; capabilityKey: string }>;

export type OperationKind = keyof typeof OPERATION_KINDS;

export function previewHash(
  p: Pick<
    PreviewRow,
    "kind" | "connectionId" | "scope" | "policy" | "candidates" | "exclusions" | "dataAsOf"
  >,
): string {
  return createHash("sha256")
    .update(
      canonical({
        kind: p.kind,
        connectionId: p.connectionId,
        scope: p.scope,
        policy: p.policy,
        candidates: p.candidates,
        exclusions: p.exclusions,
        dataAsOf: new Date(p.dataAsOf).toISOString(),
      }),
    )
    .digest("hex");
}

const uuid = z.uuid();
const siteUrlSchema = z.string().url().max(400);

const previewInput = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("sp.recycle_purge"),
      siteUrl: siteUrlSchema,
      itemIds: z.array(uuid).min(1).max(500),
    })
    .strict(),
  z
    .object({
      kind: z.literal("sp.version_trim"),
      siteUrl: siteUrlSchema,
      libraryId: uuid.nullish(),
      policy: z.discriminatedUnion("mode", [
        z.object({ mode: z.literal("automatic") }).strict(),
        z
          .object({ mode: z.literal("delete_before_days"), days: z.number().int().min(30).max(36500) })
          .strict(),
        z
          .object({
            mode: z.literal("count_limit"),
            majorVersionLimit: z.number().int().min(1).max(50000),
            majorWithMinorVersionsLimit: z.number().int().min(0).max(50000),
          })
          .strict(),
      ]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("license.change"),
      changes: z
        .array(
          z
            .object({
              userId: uuid,
              removeSkuIds: z.array(uuid).max(10).default([]),
              addSkuIds: z.array(uuid).max(10).default([]),
            })
            .strict(),
        )
        .min(1)
        .max(50),
    })
    .strict(),
  z
    .object({
      kind: z.enum(["identity.block", "identity.unblock", "identity.revoke_sessions"]),
      userIds: z.array(uuid).min(1).max(20),
    })
    .strict(),
  z
    .object({
      kind: z.enum(["group.member_add", "group.member_remove", "group.owner_add", "group.owner_remove"]),
      groupId: uuid,
      userIds: z.array(uuid).min(1).max(50),
    })
    .strict(),
  z.object({ kind: z.literal("intune.sync"), deviceIds: z.array(uuid).min(1).max(50) }).strict(),
]);

export type PreviewInput = z.infer<typeof previewInput>;

type Draft = {
  scope: Record<string, unknown>;
  policy: Record<string, unknown>;
  candidates: Record<string, unknown>[];
  exclusions: Record<string, unknown>[];
  summary: Record<string, unknown>;
  exact: boolean;
  permanent: boolean;
  dataAsOf: Date;
  scopeKey: string;
};

async function protectedSet(connectionId: string, type: "user" | "group"): Promise<Set<string>> {
  const rows = await db()
    .select({ id: schema.protectedTargets.externalId })
    .from(schema.protectedTargets)
    .where(
      and(
        eq(schema.protectedTargets.connectionId, connectionId),
        eq(schema.protectedTargets.targetType, type),
      ),
    );
  return new Set(rows.map((r) => r.id));
}

async function privilegedPrincipals(connectionId: string): Promise<Set<string> | null> {
  const fresh = (await freshness(connectionId, ["entra.privileged_roles"])).get("entra.privileged_roles");
  if (!fresh?.lastSuccessAt) return null; // cannot assess -> callers must block
  const rows = await currentItems(connectionId, "entra.privileged_roles");
  return new Set(rows.map((r) => String(r.data.principalId)));
}

function hashTargets(ids: string[]): string {
  return createHash("sha256")
    .update([...ids].sort().join(","))
    .digest("hex")
    .slice(0, 16);
}

async function lastSuccess(connectionId: string, source: string): Promise<Date> {
  const f = (await freshness(connectionId, [source])).get(source);
  if (!f?.lastSuccessAt)
    throw new DomainError("conflict", "inventory_not_collected", {
      reason: "inventory_not_collected",
      source,
    });
  return f.lastSuccessAt;
}

export const SHAREPOINT_KINDS: ReadonlySet<string> = new Set(["sp.recycle_purge", "sp.version_trim"]);

async function draftFor(
  connection: typeof schema.tenantConnections.$inferSelect,
  input: PreviewInput,
  settings: { previewStaleHours: number; mode: "demo" | "live" },
): Promise<Draft> {
  const cid = connection.id;
  switch (input.kind) {
    case "sp.recycle_purge": {
      const site = new URL(input.siteUrl);
      if (site.hostname !== connection.sharepointHost)
        throw new DomainError("validation_failed", "site_host_mismatch", { field: "siteUrl" });
      const siteUrl = `https://${site.hostname}${site.pathname.replace(/\/$/, "")}`;
      const dataAsOf = await lastSuccess(cid, "sharepoint.recycle_bin");
      const rows = await itemsByIds(
        cid,
        "sharepoint.recycle_bin",
        input.itemIds.map((id) => `${siteUrl}|${id}`),
      );
      const found = new Map(rows.filter((r) => !r.missingSince).map((r) => [String(r.data.id), r.data]));
      const exclusions: Record<string, unknown>[] = [];
      const candidates: Record<string, unknown>[] = [];
      // Eligibility gate: fresh, complete evidence showing no retention policy or hold for the site.
      const gate = await retentionGate(cid, siteUrl, settings);
      for (const id of input.itemIds) {
        const it = found.get(id);
        if (!it) exclusions.push({ id, reason: "not_in_current_inventory" });
        else if (it.fromPreservationHold)
          exclusions.push({ id, reason: "preservation_hold_library", leafName: it.leafName });
        else if (!gate.eligible) exclusions.push({ id, reason: gate.reason, leafName: it.leafName });
        else
          candidates.push({
            id,
            stage: it.stage,
            leafName: it.leafName,
            dirName: it.dirName,
            size: it.size,
            deletedUtc: it.deletedUtc,
          });
      }
      const bytes = candidates.reduce((a, c) => a + Number(c.size ?? 0), 0);
      return {
        scope: {
          siteUrl,
          itemCount: input.itemIds.length,
          retentionEvidence: gate.eligible ? gate.binding : null,
        },
        policy: { selection: "explicit_items" },
        candidates,
        exclusions,
        summary: {
          candidateCount: candidates.length,
          excludedCount: exclusions.length,
          estimatedBytes: bytes,
          firstStage: candidates.filter((c) => c.stage === "first").length,
          secondStage: candidates.filter((c) => c.stage === "second").length,
          retentionEligibility: gate.eligible ? "none_found" : gate.reason,
          retentionCollectedAt: gate.eligible ? gate.binding.collectedAt : gate.collectedAt,
          retentionDetail: gate.eligible ? null : gate.detail,
        },
        exact: true,
        // Clear-PnPRecycleBinItem -Identity deletes permanently from the first or second stage
        // (PnP documentation). No purge is reversible, whatever the stage.
        permanent: true,
        dataAsOf,
        scopeKey: `sp:${cid}:${siteUrl}`,
      };
    }
    case "sp.version_trim": {
      const site = new URL(input.siteUrl);
      if (site.hostname !== connection.sharepointHost)
        throw new DomainError("validation_failed", "site_host_mismatch", { field: "siteUrl" });
      const siteUrl = `https://${site.hostname}${site.pathname.replace(/\/$/, "")}`;
      const libs = await currentItems(cid, "sharepoint.libraries");
      const siteLibs = libs.filter((l) => l.data.siteUrl === siteUrl);
      if (!siteLibs.length)
        throw new DomainError("conflict", "inventory_not_collected", {
          reason: "inventory_not_collected",
          source: "sharepoint.libraries",
        });
      // Same retention eligibility gate as purge. Microsoft also honors retention while a trim job
      // runs, but TenantOps does not submit destructive work for a scope it cannot clear.
      const gate = await retentionGate(cid, siteUrl, settings);
      if (!gate.eligible)
        throw new DomainError("conflict", gate.reason, {
          reason: gate.reason,
          state: gate.state,
          collectedAt: gate.collectedAt,
          ...gate.detail,
        });
      const exclusions: Record<string, unknown>[] = [];
      if (input.libraryId) {
        const lib = siteLibs.find((l) => l.data.id === input.libraryId);
        if (!lib) throw new DomainError("validation_failed", "library_not_found", { field: "libraryId" });
        if (lib.data.isPreservationHoldLibrary)
          throw new DomainError("validation_failed", "preservation_hold_library", {
            field: "libraryId",
            reason: "preservation_hold_library",
          });
      } else {
        for (const l of siteLibs.filter((x) => x.data.isPreservationHoldLibrary))
          exclusions.push({ libraryId: l.data.id, reason: "preservation_hold_library_retention_controlled" });
      }
      const analysis = (
        await itemsByIds(cid, "sharepoint.version_analysis", [`${siteUrl}|${input.libraryId ?? ""}`])
      )[0];
      const analyses = ((analysis?.data.analyses as Array<Record<string, unknown>>) ?? []).filter(
        (a) => canonical(a.policy) === canonical(input.policy),
      );
      const est = analyses[0] ?? null;
      const dataAsOf = analysis
        ? new Date(String(analysis.data.analyzedAt))
        : await lastSuccess(cid, "sharepoint.libraries");
      return {
        scope: {
          siteUrl,
          libraryId: input.libraryId ?? null,
          level: input.libraryId ? "library" : "site",
          retentionEvidence: gate.binding,
        },
        policy: input.policy,
        candidates: [
          {
            siteUrl,
            libraryId: input.libraryId ?? null,
            estimatedVersions: est?.estimatedTrimVersions ?? null,
            estimatedBytes: est?.estimatedTrimBytes ?? null,
            reportUrl: analysis?.data.reportUrl ?? null,
          },
        ],
        exclusions,
        summary: {
          estimateAvailable: Boolean(est),
          estimatedVersions: est?.estimatedTrimVersions ?? null,
          estimatedBytes: est?.estimatedTrimBytes ?? null,
          totalVersionBytes: est?.totalBytes ?? null,
          preservationHoldVersions: est?.preservationHoldVersions ?? null,
          // Microsoft evaluates versions again when the job runs; this is a point-in-time estimate.
          retentionEligibility: "none_found",
          retentionCollectedAt: gate.binding.collectedAt,
          // Microsoft re-evaluates retention when the job runs; versions under retention are kept.
          retentionHandling: "platform_gate_and_service_enforced",
          libraries: siteLibs.map((l) => ({
            id: l.data.id,
            title: l.data.title,
            versioningEnabled: l.data.versioningEnabled,
            majorVersionLimit: l.data.majorVersionLimit,
          })),
        },
        exact: false,
        permanent: true,
        dataAsOf,
        scopeKey: `sp:${cid}:${siteUrl}`,
      };
    }
    case "license.change": {
      const dataAsOf = await lastSuccess(cid, "m365.users");
      const users = new Map(
        (
          await itemsByIds(
            cid,
            "m365.users",
            input.changes.map((c) => c.userId),
          )
        ).map((u) => [u.externalId, u.data]),
      );
      const skus = new Map(
        (await currentItems(cid, "m365.subscribed_skus")).map((s) => [s.externalId, s.data]),
      );
      const prot = await protectedSet(cid, "user");
      const candidates: Record<string, unknown>[] = [];
      const exclusions: Record<string, unknown>[] = [];
      const addCounts = new Map<string, number>();
      for (const ch of input.changes) {
        const u = users.get(ch.userId);
        if (!u) {
          exclusions.push({ userId: ch.userId, reason: "not_in_current_inventory" });
          continue;
        }
        if (prot.has(ch.userId)) {
          exclusions.push({ userId: ch.userId, label: u.displayName, reason: "protected_target" });
          continue;
        }
        const lic =
          (u.licenses as Array<{
            skuId: string;
            source: string;
            groupId: string | null;
            disabledPlans: string[];
          }>) ?? [];
        const removable: string[] = [];
        for (const sku of ch.removeSkuIds) {
          const states = lic.filter((l) => l.skuId === sku);
          if (!states.length)
            exclusions.push({ userId: ch.userId, label: u.displayName, skuId: sku, reason: "not_assigned" });
          else if (!states.some((l) => l.source === "direct"))
            exclusions.push({
              userId: ch.userId,
              label: u.displayName,
              skuId: sku,
              reason: "group_inherited_only",
              groupIds: states.map((s) => s.groupId),
            });
          else removable.push(sku);
        }
        const addable: string[] = [];
        for (const sku of ch.addSkuIds) {
          const s = skus.get(sku);
          if (!s)
            exclusions.push({ userId: ch.userId, label: u.displayName, skuId: sku, reason: "unknown_sku" });
          else if (!u.usageLocation)
            exclusions.push({
              userId: ch.userId,
              label: u.displayName,
              skuId: sku,
              reason: "usage_location_missing",
            });
          else if (lic.some((l) => l.skuId === sku))
            exclusions.push({
              userId: ch.userId,
              label: u.displayName,
              skuId: sku,
              reason: "already_assigned",
            });
          else {
            addable.push(sku);
            addCounts.set(sku, (addCounts.get(sku) ?? 0) + 1);
          }
        }
        if (removable.length || addable.length) {
          candidates.push({
            userId: ch.userId,
            label: u.displayName,
            userPrincipalName: u.userPrincipalName,
            removeSkuIds: removable,
            addSkuIds: addable,
            inactivityState: u.inactivityState,
            groupInheritedRetained: lic
              .filter((l) => removable.includes(l.skuId) && l.source === "group")
              .map((l) => l.skuId),
            disabledPlans: lic
              .filter((l) => removable.includes(l.skuId))
              .flatMap((l) => l.disabledPlans ?? []),
          });
        }
      }
      const seatIssues = [...addCounts]
        .filter(([sku, n]) => Number(skus.get(sku)?.available ?? 0) < n)
        .map(([sku, n]) => ({ skuId: sku, requested: n, available: skus.get(sku)?.available ?? null }));
      if (seatIssues.length)
        throw new DomainError("conflict", "insufficient_seats", { reason: "insufficient_seats", seatIssues });
      return {
        scope: { userIds: input.changes.map((c) => c.userId).sort() },
        policy: { changes: input.changes },
        candidates,
        exclusions,
        summary: {
          users: candidates.length,
          removals: candidates.reduce((a, c) => a + (c.removeSkuIds as string[]).length, 0),
          additions: candidates.reduce((a, c) => a + (c.addSkuIds as string[]).length, 0),
          skus: [...new Set([...addCounts.keys(), ...input.changes.flatMap((c) => c.removeSkuIds)])].map(
            (id) => ({
              skuId: id,
              skuPartNumber: skus.get(id)?.skuPartNumber ?? null,
              available: skus.get(id)?.available ?? null,
            }),
          ),
        },
        exact: true,
        permanent: false,
        dataAsOf,
        scopeKey: `license:${cid}:${hashTargets(input.changes.map((c) => c.userId))}`,
      };
    }
    case "identity.block":
    case "identity.unblock":
    case "identity.revoke_sessions": {
      const dataAsOf = await lastSuccess(cid, "m365.users");
      const users = new Map(
        (await itemsByIds(cid, "m365.users", input.userIds)).map((u) => [u.externalId, u.data]),
      );
      const prot = await protectedSet(cid, "user");
      const priv = await privilegedPrincipals(cid);
      if (!prot.size)
        throw new DomainError("conflict", "protected_targets_required", {
          reason: "protected_targets_required",
        });
      const candidates: Record<string, unknown>[] = [];
      const exclusions: Record<string, unknown>[] = [];
      for (const id of input.userIds) {
        const u = users.get(id);
        if (!u) exclusions.push({ userId: id, reason: "not_in_current_inventory" });
        else if (prot.has(id))
          exclusions.push({ userId: id, label: u.displayName, reason: "protected_target" });
        else if (priv === null)
          exclusions.push({ userId: id, label: u.displayName, reason: "privilege_unassessable" });
        else if (priv.has(id))
          exclusions.push({ userId: id, label: u.displayName, reason: "privileged_role_holder" });
        else if (input.kind !== "identity.revoke_sessions" && u.onPremisesSyncEnabled)
          exclusions.push({ userId: id, label: u.displayName, reason: "synced_from_on_premises" });
        else if (input.kind === "identity.block" && u.accountEnabled === false)
          exclusions.push({ userId: id, label: u.displayName, reason: "already_blocked" });
        else if (input.kind === "identity.unblock" && u.accountEnabled === true)
          exclusions.push({ userId: id, label: u.displayName, reason: "already_enabled" });
        else
          candidates.push({
            userId: id,
            label: u.displayName,
            userPrincipalName: u.userPrincipalName,
            userType: u.userType,
            accountEnabled: u.accountEnabled,
          });
      }
      return {
        scope: { userIds: [...input.userIds].sort() },
        policy: { action: input.kind },
        candidates,
        exclusions,
        summary: {
          targets: candidates.length,
          guests: candidates.filter((c) => c.userType === "Guest").length,
          note: input.kind === "identity.revoke_sessions" ? "revocation_delay_and_external_users" : null,
        },
        exact: true,
        permanent: false,
        dataAsOf,
        scopeKey: `identity:${cid}:${hashTargets(input.userIds)}`,
      };
    }
    case "group.member_add":
    case "group.member_remove":
    case "group.owner_add":
    case "group.owner_remove": {
      const dataAsOf = await lastSuccess(cid, "groups.groups");
      const [g] = await itemsByIds(cid, "groups.groups", [input.groupId]);
      if (!g || g.missingSince)
        throw new DomainError("validation_failed", "group_not_found", { field: "groupId" });
      const d = g.data;
      const groupBlock = d.onPremisesSyncEnabled
        ? "synced_group"
        : d.isAssignableToRole
          ? "role_assignable_group"
          : d.membershipType === "dynamic"
            ? "dynamic_membership"
            : !["security", "microsoft365"].includes(String(d.kind))
              ? "unsupported_group_type"
              : d.ownerCount === null
                ? "dependencies_unassessable"
                : null;
      const prot = await protectedSet(cid, "group");
      if (prot.has(input.groupId))
        throw new DomainError("conflict", "protected_group", { reason: "protected_group" });
      if (groupBlock) throw new DomainError("conflict", groupBlock, { reason: groupBlock });
      const priv = await privilegedPrincipals(cid);
      if (priv === null)
        throw new DomainError("conflict", "privilege_unassessable", { reason: "privilege_unassessable" });
      const users = new Map(
        (await itemsByIds(cid, "m365.users", input.userIds)).map((u) => [u.externalId, u.data]),
      );
      const ownerIds = new Set(((d.owners as Array<{ id: string }>) ?? []).map((o) => o.id));
      const candidates: Record<string, unknown>[] = [];
      const exclusions: Record<string, unknown>[] = [];
      for (const id of input.userIds) {
        const u = users.get(id);
        if (!u) exclusions.push({ userId: id, reason: "not_in_current_inventory" });
        else if (priv.has(id))
          exclusions.push({ userId: id, label: u.displayName, reason: "privileged_role_holder" });
        else if (input.kind === "group.owner_add" && ownerIds.has(id))
          exclusions.push({ userId: id, label: u.displayName, reason: "already_owner" });
        else if (input.kind === "group.owner_remove" && !ownerIds.has(id))
          exclusions.push({ userId: id, label: u.displayName, reason: "not_owner" });
        else candidates.push({ userId: id, label: u.displayName, userPrincipalName: u.userPrincipalName });
      }
      if (input.kind === "group.owner_remove" && candidates.length >= ownerIds.size)
        throw new DomainError("conflict", "final_owner", { reason: "final_owner" });
      return {
        scope: { groupId: input.groupId, userIds: [...input.userIds].sort() },
        policy: { action: input.kind },
        candidates,
        exclusions,
        summary: {
          group: d.displayName,
          kind: d.kind,
          isTeam: d.isTeam,
          groupLicenseCount: d.licenseCount,
          licenseEffect: Number(d.licenseCount ?? 0) > 0 ? "group_based_licensing_changes_follow" : null,
          teamsOwnerSyncDelay: d.isTeam && input.kind.startsWith("group.owner") ? "up_to_two_hours" : null,
        },
        exact: true,
        permanent: false,
        dataAsOf,
        scopeKey: `group:${cid}:${input.groupId}`,
      };
    }
    case "intune.sync": {
      const dataAsOf = await lastSuccess(cid, "intune.managed_devices");
      const devices = new Map(
        (await itemsByIds(cid, "intune.managed_devices", input.deviceIds)).map((d) => [d.externalId, d.data]),
      );
      const candidates: Record<string, unknown>[] = [];
      const exclusions: Record<string, unknown>[] = [];
      for (const id of input.deviceIds) {
        const d = devices.get(id);
        if (!d) exclusions.push({ deviceId: id, reason: "not_in_current_inventory" });
        else
          candidates.push({
            deviceId: id,
            label: d.deviceName,
            lastSyncDateTime: d.lastSyncDateTime,
            complianceState: d.complianceState,
          });
      }
      return {
        scope: { deviceIds: [...input.deviceIds].sort() },
        policy: { action: "intune.sync" },
        candidates,
        exclusions,
        summary: { devices: candidates.length },
        exact: true,
        permanent: false,
        dataAsOf,
        scopeKey: `intune:${cid}:${hashTargets(input.deviceIds)}`,
      };
    }
  }
}

/** Creates an immutable preview and a job in awaiting_approval. Allowed for users, the assistant and MCP. */
export async function createPreview(actor: Actor, workspaceId: string, raw: unknown) {
  const input = previewInput.parse(raw);
  const access = await requireWorkspaceCap(actor, workspaceId, "previews.create");
  const [connection] = await db()
    .select()
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, workspaceId))
    .limit(1);
  if (!connection) throw notFound();
  if (access.workspace.mode === "live" && !connection.writesEnabled)
    throw new DomainError("capability_unavailable", "writes_not_enabled", { reason: "writes_not_enabled" });
  const kind = OPERATION_KINDS[input.kind];
  const unavailable = liveUnavailableReason(input.kind, access.workspace.mode);
  if (unavailable)
    throw new DomainError("capability_unavailable", unavailable, { reason: unavailable, kind: input.kind });
  const capState =
    access.workspace.mode === "demo" ? "available" : await capabilityState(connection.id, kind.capabilityKey);
  if (capState !== "available")
    throw new DomainError("capability_unavailable", "write_capability_unavailable", {
      reason: "write_capability_unavailable",
      capability: kind.capabilityKey,
      state: capState,
    });
  const s = effectiveSettings(access.workspace.settings);
  const draft = await draftFor(connection, input, { ...s, mode: access.workspace.mode });
  if (draft.candidates.length === 0)
    throw new DomainError("conflict", "no_eligible_candidates", {
      reason: "no_eligible_candidates",
      exclusions: draft.exclusions.slice(0, 50),
    });
  const held = await activeScopeHold(draft.scopeKey);
  if (held)
    throw new DomainError("conflict", "scope_unresolved", { reason: "scope_unresolved", jobId: held });
  // Advisory check for a clear early message; the binding reservation happens atomically at approval.
  const conflicts = await conflictingReservations(
    resourceKeys({
      kind: input.kind,
      connectionId: connection.id,
      scope: draft.scope,
      candidates: draft.candidates,
    }),
  );
  if (conflicts.some((c) => c.state === "held")) throw conflictError(conflicts);
  const uid = actorUserId(actor)!;
  return db().transaction(async (tx) => {
    const base = {
      kind: input.kind,
      connectionId: connection.id,
      scope: draft.scope,
      policy: draft.policy,
      candidates: draft.candidates,
      exclusions: draft.exclusions,
      dataAsOf: draft.dataAsOf,
    };
    const hash = previewHash(base);
    const [p] = await tx
      .insert(schema.previews)
      .values({
        ...base,
        workspaceId,
        createdBy: uid,
        createdVia: actor.kind === "user" ? "user" : actor.kind === "mcp" ? "mcp" : "assistant",
        summary: draft.summary,
        exactManifest: draft.exact,
        permanent: draft.permanent,
        hash,
        scopeKey: draft.scopeKey,
        expiresAt: new Date(Date.now() + s.previewTtlHours * 3_600_000),
      })
      .returning();
    const job = await enqueueJob(
      {
        workspaceId,
        connectionId: connection.id,
        type: kind.job,
        requestedBy: uid,
        requestedVia: actor.kind === "user" ? "user" : actor.kind === "mcp" ? "mcp" : "assistant",
        input: { previewId: p!.id, kind: input.kind },
        state: "awaiting_approval",
        previewId: p!.id,
        maxAttempts: 5,
      },
      tx,
    );
    await audit(
      {
        actorType: actorAuditType(actor),
        actorUserId: uid,
        mcpClientId: actor.kind === "mcp" ? actor.clientId : null,
        workspaceId,
        action: "preview.create",
        targetType: "preview",
        targetId: p!.id,
        result: "success",
        detail: {
          kind: input.kind,
          candidates: draft.candidates.length,
          exclusions: draft.exclusions.length,
          permanent: draft.permanent,
        },
      },
      tx,
    );
    return { preview: p!, jobId: job.id };
  });
}

export async function getPreview(actor: Actor, workspaceId: string, previewId: string) {
  await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  const [p] = await db()
    .select()
    .from(schema.previews)
    .where(and(eq(schema.previews.id, previewId), eq(schema.previews.workspaceId, workspaceId)))
    .limit(1);
  if (!p) throw notFound();
  const [job] = await db()
    .select({ id: schema.jobs.id, state: schema.jobs.state })
    .from(schema.jobs)
    .where(eq(schema.jobs.previewId, p.id))
    .limit(1);
  const [approval] = await db()
    .select()
    .from(schema.approvals)
    .where(eq(schema.approvals.previewId, p.id))
    .limit(1);
  return { preview: p, job: job ?? null, approval: approval ?? null };
}

/**
 * Human approval. Requires the action capability, MFA, and recent strong reauthentication on an
 * interactive session (assistant and MCP principals are rejected by requirePrivileged). The client
 * must echo the preview hash it reviewed; any change to scope/policy/candidates fails the match.
 */
export async function approvePreview(
  actor: Actor,
  workspaceId: string,
  previewId: string,
  reviewedHash: string,
) {
  const [p0] = await db()
    .select()
    .from(schema.previews)
    .where(and(eq(schema.previews.id, previewId), eq(schema.previews.workspaceId, workspaceId)))
    .limit(1);
  if (!p0) throw notFound();
  const kind = OPERATION_KINDS[p0.kind as OperationKind];
  if (!kind) throw new DomainError("bad_request", "unknown_operation");
  const access = await requirePrivileged(actor, workspaceId, kind.capability);
  if (actor.kind !== "user") throw new DomainError("forbidden", "human_session_required");
  const unavailable = liveUnavailableReason(p0.kind, access.workspace.mode);
  if (unavailable)
    throw new DomainError("capability_unavailable", unavailable, { reason: unavailable, kind: p0.kind });
  const s = effectiveSettings(access.workspace.settings);
  return db().transaction(async (tx) => {
    const [p] = await tx
      .select()
      .from(schema.previews)
      .where(eq(schema.previews.id, previewId))
      .for("update")
      .limit(1);
    if (!p) throw notFound();
    if (p.status !== "ready")
      throw new DomainError("conflict", "preview_not_ready", {
        reason: "preview_not_ready",
        status: p.status,
      });
    if (p.expiresAt.getTime() <= Date.now())
      throw new DomainError("conflict", "preview_expired", { reason: "preview_expired" });
    if (Date.now() - p.dataAsOf.getTime() > s.previewStaleHours * 3_600_000)
      throw new DomainError("conflict", "preview_stale", { reason: "preview_stale" });
    const recomputed = previewHash(p);
    if (recomputed !== p.hash || reviewedHash !== p.hash)
      throw new DomainError("conflict", "preview_hash_mismatch", { reason: "preview_hash_mismatch" });
    const held = await activeScopeHold(p.scopeKey, tx);
    if (held)
      throw new DomainError("conflict", "scope_unresolved", { reason: "scope_unresolved", jobId: held });
    if (SHAREPOINT_KINDS.has(p.kind)) {
      // Evidence must still be fresh, complete and unchanged since the preview was created.
      const blocked = await recheckRetention(
        p.connectionId,
        String(p.scope.siteUrl),
        p.scope.retentionEvidence,
        { ...s, mode: access.workspace.mode },
      );
      if (blocked)
        throw new DomainError("conflict", blocked.reason, { reason: blocked.reason, ...blocked.detail });
    }
    const [approval] = await tx
      .insert(schema.approvals)
      .values({
        workspaceId,
        connectionId: p.connectionId,
        previewId: p.id,
        previewHash: p.hash,
        approverId: actor.user.id,
        reauthAt: actor.session.strongReauthAt!,
        expiresAt: new Date(Date.now() + s.approvalTtlMinutes * 60_000),
      })
      .returning();
    await tx.update(schema.previews).set({ status: "approved" }).where(eq(schema.previews.id, p.id));
    try {
      const rows = await tx
        .update(schema.jobs)
        .set({
          state: "queued",
          approvalId: approval!.id,
          scopeKey: p.scopeKey,
          idempotencyKey: `preview:${p.id}`,
          runAfter: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(schema.jobs.previewId, p.id), eq(schema.jobs.state, "awaiting_approval")))
        .returning({ id: schema.jobs.id });
      if (rows.length !== 1)
        throw new DomainError("conflict", "job_not_awaiting_approval", {
          reason: "job_not_awaiting_approval",
        });
      // Atomic per-resource reservation: an intersecting reservation of another job (active or
      // held) fails this transaction, so the approval and the job state change roll back.
      await reserve(tx, { id: rows[0]!.id, workspaceId, connectionId: p.connectionId }, resourceKeys(p));
      await audit(
        {
          actorType: "user",
          actorUserId: actor.user.id,
          workspaceId,
          action: "preview.approve",
          targetType: "preview",
          targetId: p.id,
          result: "success",
          detail: { kind: p.kind, hash: p.hash, approvalId: approval!.id, jobId: rows[0]!.id },
        },
        tx,
      );
      return { approvalId: approval!.id, jobId: rows[0]!.id };
    } catch (e) {
      const msg = e instanceof Error ? `${e.message} ${String((e as { cause?: unknown }).cause ?? "")}` : "";
      if (msg.includes("jobs_active_scope_uq"))
        throw new DomainError("conflict", "scope_busy", { reason: "scope_busy" });
      throw e;
    }
  });
}

export async function rejectPreview(actor: Actor, workspaceId: string, previewId: string) {
  await requireWorkspaceCap(actor, workspaceId, "previews.create");
  const uid = actorUserId(actor);
  await db().transaction(async (tx) => {
    const [p] = await tx
      .select()
      .from(schema.previews)
      .where(and(eq(schema.previews.id, previewId), eq(schema.previews.workspaceId, workspaceId)))
      .for("update")
      .limit(1);
    if (!p) throw notFound();
    if (p.status !== "ready")
      throw new DomainError("conflict", "preview_not_ready", { reason: "preview_not_ready" });
    await tx.update(schema.previews).set({ status: "superseded" }).where(eq(schema.previews.id, p.id));
    await tx
      .update(schema.jobs)
      .set({ state: "cancelled", finishedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(schema.jobs.previewId, p.id), eq(schema.jobs.state, "awaiting_approval")));
    await audit(
      {
        actorType: actorAuditType(actor),
        actorUserId: uid,
        workspaceId,
        action: "preview.reject",
        targetType: "preview",
        targetId: p.id,
        result: "success",
      },
      tx,
    );
  });
}

export type ApprovalCheck =
  | { ok: true; preview: PreviewRow; approverId: string; resumed: boolean }
  | {
      ok: false;
      reason: string;
      /** "authority": approver or approval lost authority. "binding": approval does not bind. */
      category: "authority" | "binding";
      /** True when this job already consumed the approval (execution may have begun). */
      resumed: boolean;
      preview: PreviewRow | null;
    };

/**
 * Worker-side gate before any mutation. Verifies the approval still binds to the unchanged preview,
 * the approver still holds authority, and consumes the approval exactly once for this job.
 * A resumed job (same job id) may continue under the approval it already consumed, but only while
 * the approver still holds authority; otherwise the handler must stop further changes.
 */
export async function consumeApprovalForJob(jobId: string): Promise<ApprovalCheck> {
  const [job] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, jobId)).limit(1);
  const none = { resumed: false, preview: null } as const;
  if (!job?.approvalId || !job.previewId)
    return { ok: false, reason: "approval_missing", category: "binding", ...none };
  const [approval] = await db()
    .select()
    .from(schema.approvals)
    .where(eq(schema.approvals.id, job.approvalId))
    .limit(1);
  const [preview] = await db()
    .select()
    .from(schema.previews)
    .where(eq(schema.previews.id, job.previewId))
    .limit(1);
  if (!approval || !preview) return { ok: false, reason: "approval_missing", category: "binding", ...none };
  const resumed = approval.consumedByJobId === jobId;
  if (approval.revokedAt)
    return {
      ok: false,
      reason: `approval_revoked:${approval.revokedReason ?? "unknown"}`,
      category: "authority",
      resumed,
      preview,
    };
  if (
    approval.previewId !== preview.id ||
    approval.previewHash !== preview.hash ||
    previewHash(preview) !== preview.hash
  )
    return { ok: false, reason: "preview_hash_mismatch", category: "binding", resumed, preview };
  if (
    approval.workspaceId !== job.workspaceId ||
    preview.workspaceId !== job.workspaceId ||
    preview.connectionId !== job.connectionId
  )
    return { ok: false, reason: "scope_mismatch", category: "binding", resumed, preview };
  const kind = OPERATION_KINDS[preview.kind as OperationKind];
  const auth = await revalidateUserAuthority(approval.approverId, job.workspaceId, kind.capability);
  if (!auth.ok)
    return { ok: false, reason: `approver_${auth.reason}`, category: "authority", resumed, preview };
  if (resumed) return { ok: true, preview, approverId: approval.approverId, resumed: true };
  const rows = await db()
    .update(schema.approvals)
    .set({ consumedAt: new Date(), consumedByJobId: jobId })
    .where(
      and(
        eq(schema.approvals.id, approval.id),
        isNull(schema.approvals.consumedAt),
        isNull(schema.approvals.revokedAt),
        sql`${schema.approvals.expiresAt} > now()`,
      ),
    )
    .returning({ id: schema.approvals.id });
  if (rows.length !== 1)
    return {
      ok: false,
      reason: approval.consumedAt ? "approval_already_used" : "approval_expired",
      category: "binding",
      resumed: false,
      preview,
    };
  await db().update(schema.previews).set({ status: "executed" }).where(eq(schema.previews.id, preview.id));
  return { ok: true, preview, approverId: approval.approverId, resumed: false };
}

/**
 * Human acknowledgement of an unresolved outcome. Records who looked at it and when; it does not
 * release any reservation, retry, revert or verify anything. Requires the operation's approval
 * capability, MFA and recent strong reauthentication, and is audited.
 */
export async function acknowledgeScopeHold(actor: Actor, workspaceId: string, jobId: string) {
  const [job] = await db()
    .select()
    .from(schema.jobs)
    .where(and(eq(schema.jobs.id, jobId), eq(schema.jobs.workspaceId, workspaceId)))
    .limit(1);
  if (!job) throw notFound();
  const [preview] = job.previewId
    ? await db().select().from(schema.previews).where(eq(schema.previews.id, job.previewId)).limit(1)
    : [undefined];
  const kind = preview ? OPERATION_KINDS[preview.kind as OperationKind] : undefined;
  await requirePrivileged(actor, workspaceId, kind?.capability ?? "cleanup.approve");
  if (actor.kind !== "user") throw new DomainError("forbidden", "human_session_required");
  const rows = await db()
    .update(schema.jobs)
    .set({
      scopeHoldAcknowledgedAt: new Date(),
      scopeHoldAcknowledgedBy: actor.user.id,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.jobs.id, jobId),
        eq(schema.jobs.scopeHold, true),
        isNull(schema.jobs.scopeHoldResolvedAt),
        isNull(schema.jobs.scopeHoldAcknowledgedAt),
      ),
    )
    .returning({ id: schema.jobs.id });
  if (rows.length !== 1) throw new DomainError("conflict", "no_scope_hold", { reason: "no_scope_hold" });
  const held = await heldKeysOf(jobId);
  await addEvent(
    jobId,
    "warn",
    "Unresolved outcome acknowledged by an administrator. The scope stays protected until read-only reconciliation confirms the remote state.",
  );
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    workspaceId,
    action: "job.scope_hold_acknowledged",
    targetType: "job",
    targetId: jobId,
    result: "success",
    detail: { scopeKey: job.scopeKey, state: job.state, heldResources: held.length },
  });
  return { acknowledged: true, released: false, heldResources: held.length };
}

/**
 * Queues read-only reconciliation for a job with an unresolved outcome. The reconcile job never
 * sends a change; it releases held resources only on completion evidence (see hold-reconcile).
 */
export async function requestHoldReconcile(actor: Actor, workspaceId: string, jobId: string) {
  if (actor.kind !== "user") throw new DomainError("forbidden", "human_session_required");
  const [job] = await db()
    .select()
    .from(schema.jobs)
    .where(and(eq(schema.jobs.id, jobId), eq(schema.jobs.workspaceId, workspaceId)))
    .limit(1);
  if (!job || !job.previewId) throw notFound();
  const [preview] = await db()
    .select()
    .from(schema.previews)
    .where(eq(schema.previews.id, job.previewId))
    .limit(1);
  const kind = preview ? OPERATION_KINDS[preview.kind as OperationKind] : undefined;
  await requireWorkspaceCap(actor, workspaceId, kind?.capability ?? "cleanup.approve");
  if (!job.scopeHold || job.scopeHoldResolvedAt)
    throw new DomainError("conflict", "no_scope_hold", { reason: "no_scope_hold" });
  // At most one active reconcile per target (active-scope unique index); a repeat request while
  // one is queued or running returns that job.
  const scopeKey = `hold-reconcile:${jobId}`;
  let r: { id: string };
  try {
    r = await enqueueJob({
      workspaceId,
      connectionId: job.connectionId,
      type: "hold.reconcile",
      requestedBy: actor.user.id,
      input: { targetJobId: jobId },
      scopeKey,
    });
  } catch (e) {
    if (!(e instanceof DomainError) || e.details?.reason !== "scope_busy") throw e;
    const [active] = await db()
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(and(eq(schema.jobs.scopeKey, scopeKey), inArray(schema.jobs.state, ["queued", "running"])))
      .limit(1);
    if (!active) throw e;
    return { reconcileJobId: active.id, existing: true };
  }
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    workspaceId,
    action: "job.scope_hold_reconcile_requested",
    targetType: "job",
    targetId: jobId,
    result: "success",
    detail: { reconcileJobId: r.id },
  });
  return { reconcileJobId: r.id };
}

/** Maintenance: expire old previews and cancel their pending jobs. */
export async function expirePreviews(): Promise<number> {
  const rows = await db()
    .update(schema.previews)
    .set({ status: "expired" })
    .where(and(eq(schema.previews.status, "ready"), sql`${schema.previews.expiresAt} < now()`))
    .returning({ id: schema.previews.id });
  if (rows.length) {
    await db()
      .update(schema.jobs)
      .set({ state: "cancelled", finishedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          inArray(
            schema.jobs.previewId,
            rows.map((r) => r.id),
          ),
          eq(schema.jobs.state, "awaiting_approval"),
        ),
      );
  }
  return rows.length;
}
