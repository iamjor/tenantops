import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { db, schema } from "../db/client";
import { currentItems } from "../inventory/store";
import { effectiveSettings } from "../workspace/service";
import type { WorkspaceSettings } from "../db/schema";

type Sev = "info" | "low" | "medium" | "high" | "critical";
export type FindingDraft = {
  kind: string;
  module: string;
  severity: Sev;
  subjectSource: string;
  subjectExternalId: string;
  subjectLabel: string | null;
  params: Record<string, unknown>;
  securitySensitive?: boolean;
};

type Items = Map<string, Array<{ externalId: string; data: Record<string, unknown> }>>;
type Evaluator = {
  kinds: string[];
  sources: string[];
  run: (items: Items, s: ReturnType<typeof effectiveSettings>, now: Date) => FindingDraft[];
};

const DAY = 86_400_000;
const days = (iso: unknown, now: Date) =>
  typeof iso === "string" && iso ? (Date.parse(iso) - now.getTime()) / DAY : null;
const str = (v: unknown) => (typeof v === "string" ? v : null);

export const EVALUATORS: Evaluator[] = [
  {
    kinds: ["license_headroom_low", "license_consumption_anomaly", "license_units_warning"],
    sources: ["m365.subscribed_skus"],
    run: (items, s) =>
      (items.get("m365.subscribed_skus") ?? []).flatMap(({ externalId, data: d }) => {
        const out: FindingDraft[] = [];
        const label = str(d.skuPartNumber);
        const enabled = Number(d.enabled ?? 0);
        const available = Number(d.available ?? 0);
        if (d.anomaly)
          out.push({
            kind: "license_consumption_anomaly",
            module: "licensing",
            severity: "high",
            subjectSource: "m365.subscribed_skus",
            subjectExternalId: externalId,
            subjectLabel: label,
            params: { enabled, consumed: d.consumedUnits },
          });
        else if (d.capabilityStatus === "Enabled" && enabled > 0 && available <= s.licenseHeadroomWarn)
          out.push({
            kind: "license_headroom_low",
            module: "licensing",
            severity: available <= 0 ? "medium" : "low",
            subjectSource: "m365.subscribed_skus",
            subjectExternalId: externalId,
            subjectLabel: label,
            params: { enabled, available },
          });
        if (
          Number(d.warning ?? 0) > 0 ||
          Number(d.suspended ?? 0) > 0 ||
          d.capabilityStatus === "Warning" ||
          d.capabilityStatus === "Suspended"
        )
          out.push({
            kind: "license_units_warning",
            module: "licensing",
            severity: "medium",
            subjectSource: "m365.subscribed_skus",
            subjectExternalId: externalId,
            subjectLabel: label,
            params: { warning: d.warning, suspended: d.suspended, capabilityStatus: d.capabilityStatus },
          });
        return out;
      }),
  },
  {
    kinds: ["inactive_licensed_user", "license_assignment_error"],
    sources: ["m365.users"],
    run: (items) =>
      (items.get("m365.users") ?? []).flatMap(({ externalId, data: d }) => {
        const out: FindingDraft[] = [];
        if (d.inactivityState === "inactive" && Number(d.licenseCount ?? 0) > 0 && d.userType === "Member") {
          out.push({
            kind: "inactive_licensed_user",
            module: "licensing",
            severity: "low",
            subjectSource: "m365.users",
            subjectExternalId: externalId,
            subjectLabel: str(d.displayName),
            params: {
              lastSuccessfulSignIn:
                (d.signInActivity as Record<string, unknown> | null)?.lastSuccessfulSignInDateTime ?? null,
              licenseCount: d.licenseCount,
            },
          });
        }
        const errs = ((d.licenses as Array<{ error: string | null; skuId: string | null }>) ?? []).filter(
          (l) => l.error,
        );
        if (errs.length)
          out.push({
            kind: "license_assignment_error",
            module: "licensing",
            severity: "medium",
            subjectSource: "m365.users",
            subjectExternalId: externalId,
            subjectLabel: str(d.displayName),
            params: { errors: errs.map((e) => e.error), skuIds: errs.map((e) => e.skuId) },
          });
        return out;
      }),
  },
  {
    kinds: ["soft_deleted_user_recovery_window"],
    sources: ["m365.deleted_users"],
    run: (items, s, now) =>
      (items.get("m365.deleted_users") ?? []).flatMap(({ externalId, data: d }) => {
        const remaining = days(d.estimatedRecoveryEndsAt, now);
        if (remaining === null || remaining > s.deletedUserUrgentDays) return [];
        return [
          {
            kind: "soft_deleted_user_recovery_window",
            module: "overview",
            severity: remaining <= 3 ? "high" : "medium",
            subjectSource: "m365.deleted_users",
            subjectExternalId: externalId,
            subjectLabel: str(d.displayName),
            params: {
              estimatedRemainingDays: Math.max(0, Math.floor(remaining)),
              estimatedRecoveryEndsAt: d.estimatedRecoveryEndsAt,
              deletedDateTime: d.deletedDateTime,
            },
          } as FindingDraft,
        ];
      }),
  },
  {
    kinds: ["service_incident_active"],
    sources: ["m365.service_issues"],
    run: (items) =>
      (items.get("m365.service_issues") ?? []).map(({ externalId, data: d }) => ({
        kind: "service_incident_active",
        module: "overview",
        severity: d.classification === "incident" ? "medium" : "info",
        subjectSource: "m365.service_issues",
        subjectExternalId: externalId,
        subjectLabel: str(d.title),
        params: { service: d.service, status: d.status, classification: d.classification },
      })),
  },
  {
    kinds: ["sharepoint_storage_high"],
    sources: ["sharepoint.storage"],
    run: (items, s) =>
      (items.get("sharepoint.storage") ?? []).flatMap(({ externalId, data: d }) => {
        const pct = typeof d.usedPercent === "number" ? d.usedPercent : null;
        if (pct === null || pct < s.storageWarnPercent) return [];
        return [
          {
            kind: "sharepoint_storage_high",
            module: "sharepoint",
            severity: pct >= 98 ? "high" : "medium",
            subjectSource: "sharepoint.storage",
            subjectExternalId: externalId,
            subjectLabel: str(d.title),
            params: { usedPercent: pct, storageUsedMB: d.storageUsedMB, storageQuotaMB: d.storageQuotaMB },
          } as FindingDraft,
        ];
      }),
  },
  {
    kinds: ["intune_device_not_compliant"],
    sources: ["intune.managed_devices"],
    run: (items) =>
      (items.get("intune.managed_devices") ?? []).flatMap(({ externalId, data: d }) =>
        ["noncompliant", "error", "conflict"].includes(String(d.complianceState))
          ? [
              {
                kind: "intune_device_not_compliant",
                module: "intune",
                severity: "medium",
                subjectSource: "intune.managed_devices",
                subjectExternalId: externalId,
                subjectLabel: str(d.deviceName),
                params: {
                  complianceState: d.complianceState,
                  operatingSystem: d.operatingSystem,
                  lastSyncDateTime: d.lastSyncDateTime,
                },
              } as FindingDraft,
            ]
          : [],
      ),
  },
  {
    kinds: ["mfa_not_registered"],
    sources: ["entra.registration"],
    run: (items) =>
      (items.get("entra.registration") ?? []).flatMap(({ externalId, data: d }) =>
        d.isMfaRegistered === false && d.userType === "member"
          ? [
              {
                kind: "mfa_not_registered",
                module: "entra",
                severity: d.isAdmin ? "high" : "medium",
                subjectSource: "entra.registration",
                subjectExternalId: externalId,
                subjectLabel: str(d.userPrincipalName),
                params: { isAdmin: d.isAdmin, isMfaCapable: d.isMfaCapable },
                securitySensitive: true,
              } as FindingDraft,
            ]
          : [],
      ),
  },
  {
    kinds: ["no_mfa_enforcement_policy"],
    sources: ["entra.security_defaults", "entra.conditional_access"],
    run: (items) => {
      const sd = (items.get("entra.security_defaults") ?? [])[0]?.data;
      const ca = items.get("entra.conditional_access") ?? [];
      const enforcing = ca.some(
        ({ data: d }) =>
          d.state === "enabled" &&
          Array.isArray(d.builtInControls) &&
          (d.builtInControls as string[]).includes("mfa"),
      );
      if (sd?.isEnabled === true || enforcing) return [];
      return [
        {
          kind: "no_mfa_enforcement_policy",
          module: "entra",
          severity: "high",
          subjectSource: "entra.conditional_access",
          subjectExternalId: "tenant",
          subjectLabel: null,
          params: { securityDefaults: sd?.isEnabled ?? null, enabledMfaPolicies: 0 },
          securitySensitive: true,
        },
      ];
    },
  },
  {
    kinds: ["risky_user"],
    sources: ["entra.risky_users"],
    run: (items) =>
      (items.get("entra.risky_users") ?? []).flatMap(({ externalId, data: d }) =>
        d.riskLevel === "high" || d.riskLevel === "medium"
          ? [
              {
                kind: "risky_user",
                module: "entra",
                severity: d.riskLevel === "high" ? "high" : "medium",
                subjectSource: "entra.risky_users",
                subjectExternalId: externalId,
                subjectLabel: str(d.userPrincipalName),
                params: { riskLevel: d.riskLevel, riskDetail: d.riskDetail },
                securitySensitive: true,
              } as FindingDraft,
            ]
          : [],
      ),
  },
  {
    kinds: ["stale_guest"],
    sources: ["m365.users"],
    run: (items, s, now) =>
      (items.get("m365.users") ?? []).flatMap(({ externalId, data: d }) => {
        if (d.userType !== "Guest") return [];
        const pendingDays =
          d.externalUserState === "PendingAcceptance"
            ? -(days(d.externalUserStateChangeDateTime, now) ?? 0)
            : 0;
        if (d.inactivityState === "inactive" || pendingDays > 30)
          return [
            {
              kind: "stale_guest",
              module: "entra",
              severity: "low",
              subjectSource: "m365.users",
              subjectExternalId: externalId,
              subjectLabel: str(d.displayName),
              params: { inactivityState: d.inactivityState, externalUserState: d.externalUserState },
            } as FindingDraft,
          ];
        return [];
      }),
  },
  {
    kinds: ["group_without_owner"],
    sources: ["groups.groups"],
    run: (items) =>
      (items.get("groups.groups") ?? []).flatMap(({ externalId, data: d }) =>
        // Only a complete owner read proves "no owner" (records from older releases carry no status).
        d.ownerCount === 0 &&
        (d.ownerStatus === undefined || d.ownerStatus === "ok") &&
        (d.kind === "microsoft365" || d.kind === "security") &&
        !d.onPremisesSyncEnabled &&
        d.membershipType === "assigned"
          ? [
              {
                kind: "group_without_owner",
                module: "groups",
                severity: d.isTeam ? "medium" : "low",
                subjectSource: "groups.groups",
                subjectExternalId: externalId,
                subjectLabel: str(d.displayName),
                params: { kind: d.kind, isTeam: d.isTeam },
              } as FindingDraft,
            ]
          : [],
      ),
  },
  {
    kinds: ["team_inactive"],
    sources: ["groups.teams_activity"],
    run: (items, s, now) =>
      (items.get("groups.teams_activity") ?? []).flatMap(({ externalId, data: d }) => {
        const age = d.lastActivityDate ? -(days(`${d.lastActivityDate}T00:00:00Z`, now) ?? 0) : null;
        return age !== null && age > s.inactiveDays && !d.isDeleted
          ? [
              {
                kind: "team_inactive",
                module: "groups",
                severity: "info",
                subjectSource: "groups.teams_activity",
                subjectExternalId: externalId,
                subjectLabel: str(d.teamName),
                params: { lastActivityDate: d.lastActivityDate },
              } as FindingDraft,
            ]
          : [];
      }),
  },
  {
    kinds: ["mailbox_near_quota"],
    sources: ["exchange.shared_mailboxes"],
    run: (items, s) =>
      (items.get("exchange.shared_mailboxes") ?? []).flatMap(({ externalId, data: d }) => {
        const pct = typeof d.usedPercent === "number" ? d.usedPercent : null;
        if (pct === null || d.quotaUnlimited || pct < s.mailboxWarnPercent) return [];
        return [
          {
            kind: "mailbox_near_quota",
            module: "exchange",
            severity: pct >= 98 ? "high" : "medium",
            subjectSource: "exchange.shared_mailboxes",
            subjectExternalId: externalId,
            subjectLabel: str(d.displayName),
            params: { usedPercent: pct, usedBytes: d.usedBytes, quotaBytes: d.quotaBytes },
          } as FindingDraft,
        ];
      }),
  },
  {
    kinds: ["app_credential_expiring", "app_credential_expired", "saml_certificate_expiring"],
    sources: ["apps.applications", "apps.service_principals"],
    run: (items, s, now) => {
      const out: FindingDraft[] = [];
      for (const src of ["apps.applications", "apps.service_principals"]) {
        for (const { externalId, data: d } of items.get(src) ?? []) {
          const creds =
            (d.credentials as Array<{
              endDateTime: string | null;
              kind: string;
              displayName: string | null;
            }>) ?? [];
          const future = creds
            .map((c) => ({ c, left: days(c.endDateTime, now) }))
            .filter((x) => x.left !== null);
          const soon = future
            .filter((x) => x.left! >= 0 && x.left! <= s.credentialExpiryWarnDays)
            .sort((a, b) => a.left! - b.left!)[0];
          if (soon)
            out.push({
              kind: "app_credential_expiring",
              module: "apps",
              severity: soon.left! <= 7 ? "high" : "medium",
              subjectSource: src,
              subjectExternalId: externalId,
              subjectLabel: str(d.displayName),
              params: {
                daysLeft: Math.floor(soon.left!),
                credentialKind: soon.c.kind,
                endDateTime: soon.c.endDateTime,
              },
            });
          // Expired credentials are reported only when no valid credential of any kind remains.
          const anyValid = future.some((x) => x.left! >= 0);
          const expired = future.filter((x) => x.left! < 0);
          if (expired.length && !anyValid)
            out.push({
              kind: "app_credential_expired",
              module: "apps",
              severity: "medium",
              subjectSource: src,
              subjectExternalId: externalId,
              subjectLabel: str(d.displayName),
              params: { expiredCount: expired.length },
            });
          const saml = days(d.samlSigningCertificateEnd, now);
          if (saml !== null && saml <= s.credentialExpiryWarnDays)
            out.push({
              kind: "saml_certificate_expiring",
              module: "apps",
              severity: saml <= 7 ? "high" : "medium",
              subjectSource: src,
              subjectExternalId: externalId,
              subjectLabel: str(d.displayName),
              params: { daysLeft: Math.floor(saml), endDateTime: d.samlSigningCertificateEnd },
            });
        }
      }
      return out;
    },
  },
  {
    kinds: ["defender_alert"],
    sources: ["defender.alerts"],
    run: (items) =>
      (items.get("defender.alerts") ?? []).map(({ externalId, data: d }) => ({
        kind: "defender_alert",
        module: "defender",
        severity: d.severity === "high" ? "high" : "medium",
        subjectSource: "defender.alerts",
        subjectExternalId: externalId,
        subjectLabel: str(d.title),
        params: {
          serviceSource: d.serviceSource,
          category: d.category,
          status: d.status,
          alertWebUrl: d.alertWebUrl,
        },
        securitySensitive: true,
      })),
  },
];

/**
 * Re-evaluates findings for evaluators whose sources all completed. Returns counts.
 * Existing acknowledged findings stay acknowledged while the condition persists.
 */
export async function evaluateFindings(
  workspaceId: string,
  connectionId: string,
  settings: WorkspaceSettings,
  completedSources: Set<string>,
  now = new Date(),
) {
  const s = effectiveSettings(settings);
  let opened = 0;
  let resolved = 0;
  for (const ev of EVALUATORS) {
    if (!ev.sources.every((x) => completedSources.has(x))) continue;
    const items: Items = new Map();
    for (const src of ev.sources) items.set(src, await currentItems(connectionId, src));
    const drafts = ev.run(items, s, now);
    const keys: string[] = [];
    for (const d of drafts) {
      const dedupeKey = `${d.kind}:${d.subjectExternalId}`.slice(0, 400);
      keys.push(dedupeKey);
      const rows = await db()
        .insert(schema.findings)
        .values({
          workspaceId,
          connectionId,
          module: d.module,
          kind: d.kind,
          severity: d.severity,
          dedupeKey,
          subjectSource: d.subjectSource,
          subjectExternalId: d.subjectExternalId,
          subjectLabel: d.subjectLabel,
          securitySensitive: d.securitySensitive ?? false,
          params: d.params,
        })
        .onConflictDoUpdate({
          target: [schema.findings.connectionId, schema.findings.dedupeKey],
          set: {
            severity: d.severity,
            params: d.params,
            subjectLabel: d.subjectLabel,
            lastSeenAt: now,
            status: sql`CASE WHEN ${schema.findings.status} = 'resolved' THEN 'open'::finding_status ELSE ${schema.findings.status} END`,
            resolvedAt: null,
          },
        })
        .returning({ firstSeenAt: schema.findings.firstSeenAt });
      if (rows[0] && now.getTime() - rows[0].firstSeenAt.getTime() < 5_000) opened++;
    }
    const where = [
      eq(schema.findings.connectionId, connectionId),
      inArray(schema.findings.kind, ev.kinds),
      inArray(schema.findings.status, ["open", "acknowledged"]),
    ];
    if (keys.length) where.push(notInArray(schema.findings.dedupeKey, keys));
    const r = await db()
      .update(schema.findings)
      .set({ status: "resolved", resolvedAt: now })
      .where(and(...where))
      .returning({ id: schema.findings.id });
    resolved += r.length;
  }
  return { opened, resolved };
}
