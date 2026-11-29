import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import type { PowerShellRunner, ScriptName, ScriptOutcome } from "../powershell/runner";
import { DEMO_GROUP_POLICY, DEMO_SITES, DEMO_SP_HOST } from "./dataset";

/**
 * Simulated PowerShell back end for demo workspaces. It mirrors the result shapes of the real
 * scripts in scripts/powershell, including slow native jobs (status advances on each poll) and
 * permanent deletion. Labelled "demo" everywhere it surfaces; never used by live workspaces.
 */

type RecycleItem = {
  id: string;
  title: string;
  leafName: string;
  dirName: string;
  itemType: string;
  itemState: string;
  size: number;
  deletedUtc: string;
  deletedByName: string;
  fromPreservationHold: boolean;
};
type TrimJob = {
  requestTimeUtc: string;
  polls: number;
  mode: string;
  policy?: Record<string, unknown>;
  workItemId?: string;
  versionsToDelete: number;
  bytesToDelete: number;
  stopped?: boolean;
};
type DemoSpState = {
  recycle: Record<string, { first: RecycleItem[]; second: RecycleItem[] }>;
  reports: Record<string, { polls: number; siteUrl: string }>;
  trims: Record<string, TrimJob>;
  usedMB: Record<string, number>;
};

const DAY = 86_400_000;

function seed(now = Date.now()): DemoSpState {
  const recycle: DemoSpState["recycle"] = {};
  DEMO_SITES.forEach((s, si) => {
    const url = `https://${DEMO_SP_HOST}${s.path}`;
    const mk = (n: number, stage: "First" | "Second"): RecycleItem => ({
      id: `${(si + 1).toString(16).padStart(8, "0")}-0000-4000-8000-${(n + (stage === "Second" ? 500 : 0)).toString(16).padStart(12, "0")}`,
      title: `Quarterly report ${2019 + (n % 5)} v${n}.xlsx`,
      leafName: `Quarterly report ${2019 + (n % 5)} v${n}.xlsx`,
      dirName:
        n % 9 === 8
          ? `${s.path.slice(1) || "sites/root"}/PreservationHoldLibrary`
          : `${s.path.slice(1) || "sites/root"}/Shared Documents`,
      itemType: "File",
      itemState: `${stage}StageRecycleBin`,
      size: 250_000 + n * 91_337,
      deletedUtc: new Date(now - (n * 3 + 1) * DAY).toISOString(),
      deletedByName: "Synthetic User",
      fromPreservationHold: n % 9 === 8,
    });
    recycle[url] = {
      first: Array.from({ length: 6 + si }, (_, n) => mk(n, "First")),
      second: Array.from({ length: 4 + si * 2 }, (_, n) => mk(n, "Second")),
    };
  });
  return {
    recycle,
    reports: {},
    trims: {},
    usedMB: Object.fromEntries(DEMO_SITES.map((s) => [`https://${DEMO_SP_HOST}${s.path}`, s.usedMB])),
  };
}

const ok = (data: Record<string, unknown>, outcome: ScriptOutcome["outcome"] = "ok"): ScriptOutcome => ({
  exitCode: outcome === "ok" ? 0 : outcome === "partial" ? 10 : 20,
  outcome,
  result: { type: "result", outcome, data },
  progress: [],
  stderr: "",
});
const invalid = (reason: string): ScriptOutcome => ({
  exitCode: 20,
  outcome: "validation",
  result: { type: "result", outcome: "validation", data: { error: { class: "validation", reason } } },
  progress: [],
  stderr: "",
});

export class DemoPowerShellRunner implements PowerShellRunner {
  readonly kind = "demo" as const;
  constructor(private readonly key: string) {}

  private async load(): Promise<DemoSpState> {
    const [row] = await db()
      .select()
      .from(schema.appSettings)
      .where(eq(schema.appSettings.key, this.key))
      .limit(1);
    return (row?.value as DemoSpState | undefined) ?? seed();
  }

  private async save(s: DemoSpState) {
    await db()
      .insert(schema.appSettings)
      .values({ key: this.key, value: s })
      .onConflictDoUpdate({ target: schema.appSettings.key, set: { value: s, updatedAt: new Date() } });
  }

  async run(script: ScriptName, input: Record<string, unknown>): Promise<ScriptOutcome> {
    const st = await this.load();
    const sites = (input.siteUrls as string[] | undefined) ?? [];
    const valid = (u: unknown) =>
      typeof u === "string" &&
      u.startsWith(`https://${DEMO_SP_HOST}`) &&
      !u.includes("*") &&
      !u.includes("..");
    if (sites.some((u) => !valid(u))) return invalid("invalid_site_url");
    switch (script) {
      case "test-connection":
        return ok({ service: input.service, reachable: true, demo: true });
      case "sp-site-inventory":
        return ok({
          sites: DEMO_SITES.map((s) => {
            const url = `https://${DEMO_SP_HOST}${s.path}`;
            return {
              url,
              title: s.title,
              template: s.template,
              storageUsedMB: st.usedMB[url] ?? s.usedMB,
              storageQuotaMB: s.quotaMB,
              storageWarningMB: Math.round(s.quotaMB * 0.9),
              lockState: "Unlock",
              groupId: "groupId" in s ? s.groupId : "",
              lastContentModifiedUtc: new Date().toISOString(),
              isTeamsConnected: s.template === "GROUP#0",
              isTeamsChannelConnected: s.template.startsWith("TEAMCHANNEL"),
              teamsChannelType: s.template.startsWith("TEAMCHANNEL") ? "PrivateChannel" : "",
            };
          }),
          truncated: false,
          demo: true,
        });
      case "sp-library-inventory":
        return ok({
          sites: sites.map((url, i) => ({
            siteUrl: url,
            status: "ok",
            versionPolicy: {
              raw: JSON.stringify({
                DefaultTrimMode: "NoExpiration",
                DefaultExpireAfterDays: 0,
                MajorVersionLimit: 500,
              }),
            },
            libraries: [
              {
                id: `0000000${i}-1111-4111-8111-000000000001`,
                title: "Documents",
                serverRelativeUrl: `${new URL(url).pathname}/Shared Documents`,
                itemCount: 1200 + i * 300,
                hidden: false,
                versioningEnabled: true,
                minorVersionsEnabled: false,
                majorVersionLimit: 500,
                majorWithMinorVersionsLimit: 0,
                isPreservationHoldLibrary: false,
              },
              {
                id: `0000000${i}-1111-4111-8111-000000000002`,
                title: "Preservation Hold Library",
                serverRelativeUrl: `${new URL(url).pathname}/PreservationHoldLibrary`,
                itemCount: 40,
                hidden: true,
                versioningEnabled: true,
                minorVersionsEnabled: false,
                majorVersionLimit: 500,
                majorWithMinorVersionsLimit: 0,
                isPreservationHoldLibrary: true,
              },
            ],
          })),
          demo: true,
        });
      case "sp-recycle-inventory":
        return ok({
          sites: sites.map((url) => ({
            siteUrl: url,
            status: "ok",
            first: { items: st.recycle[url]?.first ?? [], truncated: false },
            second: { items: st.recycle[url]?.second ?? [], truncated: false },
          })),
          demo: true,
        });
      case "sp-retention-evidence":
        // Mirrors the conservative evaluation in TenantOps.Exchange.psm1 for a synthetic policy set:
        // Legal is under an eDiscovery hold, Archive2019 is unknown (adaptive scope), the Project
        // Atlas group site is covered through its Microsoft 365 Group location, and group-connected
        // sites with an unknown or incomplete group identity are unknown.
        return ok({
          sites: sites.map((url) => ({ siteUrl: url, evaluation: demoRetention(url, input.siteGroups) })),
          demo: true,
        });
      case "sp-recycle-purge": {
        if (input.execute !== true) return invalid("execute_flag_required");
        const url = String(input.siteUrl);
        const bin = st.recycle[url];
        const results = ((input.items as { id: string; stage: string }[]) ?? []).map((it) => {
          const inFirst = bin?.first.find((x) => x.id === it.id);
          const inSecond = bin?.second.find((x) => x.id === it.id);
          const found = inFirst ?? inSecond;
          if (!found || !bin) return { id: it.id, state: "not_found" };
          const stage = inSecond ? "second" : "first";
          if (stage !== it.stage) return { id: it.id, state: "skipped_stage_changed", actualStage: stage };
          if (found.fromPreservationHold) return { id: it.id, state: "skipped_preservation_hold" };
          // Clear-PnPRecycleBinItem -Identity deletes permanently from either stage.
          if (stage === "first") bin.first = bin.first.filter((x) => x.id !== it.id);
          else bin.second = bin.second.filter((x) => x.id !== it.id);
          return { id: it.id, state: "deleted" };
        });
        await this.save(st);
        return ok({ siteUrl: url, items: results, demo: true });
      }
      case "sp-version-report-submit": {
        const key = String(input.reportUrl);
        if (st.reports[key]) return ok({ reconciled: true, status: { status: "in_progress" } });
        st.reports[key] = { polls: 0, siteUrl: String(input.siteUrl) };
        await this.save(st);
        return ok({ reconciled: false, submitted: true, demo: true });
      }
      case "sp-version-report-status": {
        const r = st.reports[String(input.reportUrl)];
        if (!r) return ok({ status: { status: "no_report_found" } });
        r.polls++;
        await this.save(st);
        return ok({ status: { status: r.polls >= 2 ? "completed" : "in_progress" }, demo: true });
      }
      case "sp-version-report-analyze": {
        const used = st.usedMB[String(input.siteUrl)] ?? 10_000;
        const totalBytes = Math.round(used * 1048576 * 0.45);
        const policy = input.policy as
          { mode?: string; days?: number; majorVersionLimit?: number } | undefined;
        const share =
          policy?.mode === "automatic"
            ? 0.35
            : policy?.mode === "count_limit"
              ? Math.max(0.05, 0.6 - (policy.majorVersionLimit ?? 100) / 500)
              : Math.min(0.8, 0.2 + (365 / Math.max(policy?.days ?? 365, 30)) * 0.25);
        return ok({
          siteUrl: input.siteUrl,
          analysis: {
            rows: 48_210,
            totalVersions: 48_210,
            totalBytes,
            preservationHoldVersions: 812,
            preservationHoldBytes: Math.round(totalBytes * 0.02),
            alreadyExpiredVersions: 0,
            alreadyExpiredBytes: 0,
            estimatedTrimVersions: Math.round(48_210 * share),
            estimatedTrimBytes: Math.round(totalBytes * share),
            policy,
            libraries: [
              {
                library: "Shared Documents",
                versions: 47_398,
                bytes: Math.round(totalBytes * 0.98),
                estimatedTrimVersions: Math.round(47_398 * share),
                estimatedTrimBytes: Math.round(totalBytes * 0.98 * share),
              },
            ],
            isEstimate: true,
          },
          analyzedAt: new Date().toISOString(),
          demo: true,
        });
      }
      case "sp-version-trim-submit": {
        if (input.execute !== true) return invalid("execute_flag_required");
        const key = `${input.siteUrl}|${input.libraryId ?? ""}`;
        const existing = st.trims[key];
        // Mirrors the production script: never adopt; refuse while a job runs or the status is
        // not recognized.
        const preSubmit = (reason: string): ScriptOutcome => ({
          ...invalid(reason),
          result: {
            type: "result",
            outcome: "validation",
            data: { phase: "pre_submit", error: { class: "validation", reason } },
          },
        });
        if (existing) {
          const s = this.trimStatus(existing).status;
          if (s === "in_progress") return preSubmit("other_trim_job_in_progress");
          if (!["none", "completed", "failed"].includes(s)) return preSubmit("trim_status_unrecognized");
        }
        const used = st.usedMB[String(input.siteUrl)] ?? 10_000;
        const requestTimeUtc = new Date().toISOString();
        st.trims[key] = {
          requestTimeUtc,
          polls: 0,
          mode: String((input.policy as { mode?: string })?.mode),
          policy: (input.policy as Record<string, unknown>) ?? {},
          workItemId: `demo-${randomUUID()}`,
          versionsToDelete: 9_400,
          bytesToDelete: Math.round(used * 1048576 * 0.12),
        };
        await this.save(st);
        return ok({
          phase: "accepted",
          reconciled: false,
          submitted: true,
          workItemId: st.trims[key]!.workItemId,
          status: this.trimStatus(st.trims[key]!),
          demo: true,
        });
      }
      case "sp-version-trim-status": {
        const key = `${input.siteUrl}|${input.libraryId ?? ""}`;
        const j = st.trims[key];
        if (!j) return ok({ status: { status: "none" } });
        if (!j.stopped) j.polls++;
        if (j.polls === 3 && !j.stopped) {
          // Storage metrics catch up later than the job; reduce on the following poll.
          st.usedMB[String(input.siteUrl)] = Math.max(
            0,
            (st.usedMB[String(input.siteUrl)] ?? 0) - j.bytesToDelete / 1048576,
          );
        }
        await this.save(st);
        return ok({ siteUrl: input.siteUrl, status: this.trimStatus(j), demo: true });
      }
      case "sp-version-trim-stop": {
        const key = `${input.siteUrl}|${input.libraryId ?? ""}`;
        const j = st.trims[key];
        if (j) j.stopped = true;
        await this.save(st);
        return ok({ stopped: true, status: j ? this.trimStatus(j) : { status: "none" }, demo: true });
      }
      case "exo-shared-mailboxes":
        return ok({
          mailboxes: [
            {
              exchangeGuid: "e0000000-0000-4000-8000-000000000001",
              displayName: "Support",
              primarySmtpAddress: "support@contoso.example",
              warningQuota: { bytes: 47_244_640_256, unlimited: false },
              sendQuota: { bytes: 53_150_220_288, unlimited: false },
              sendReceiveQuota: { bytes: 53_687_091_200, unlimited: false },
              totalItemSize: { bytes: 49_392_123_904, unlimited: false },
              itemCount: 412_000,
              archiveStatus: "Active",
              archiveSize: { bytes: 12_884_901_888, unlimited: false },
              delegates: [{ user: "helpdesk@contoso.example", rights: ["FullAccess"] }],
              statsStatus: "ok",
            },
            {
              exchangeGuid: "e0000000-0000-4000-8000-000000000002",
              displayName: "Invoices",
              primarySmtpAddress: "invoices@contoso.example",
              warningQuota: { bytes: 47_244_640_256, unlimited: false },
              sendQuota: { bytes: 53_150_220_288, unlimited: false },
              sendReceiveQuota: { bytes: 53_687_091_200, unlimited: false },
              totalItemSize: { bytes: 8_589_934_592, unlimited: false },
              itemCount: 51_000,
              archiveStatus: "None",
              delegates: [{ user: "finance@contoso.example", rights: ["FullAccess", "SendAs"] }],
              statsStatus: "ok",
            },
            {
              exchangeGuid: "e0000000-0000-4000-8000-000000000003",
              displayName: "Room Booking",
              primarySmtpAddress: "rooms@contoso.example",
              warningQuota: { bytes: null, unlimited: true },
              sendQuota: { bytes: null, unlimited: true },
              sendReceiveQuota: { bytes: null, unlimited: true },
              totalItemSize: { bytes: 104_857_600, unlimited: false },
              itemCount: 900,
              archiveStatus: "None",
              delegates: [],
              statsStatus: "ok",
            },
            {
              exchangeGuid: "e0000000-0000-4000-8000-000000000004",
              displayName: "Old Project Inbox",
              primarySmtpAddress: "oldproject@contoso.example",
              warningQuota: { bytes: 9_663_676_416, unlimited: false },
              sendQuota: { bytes: 10_200_547_328, unlimited: false },
              sendReceiveQuota: { bytes: 10_737_418_240, unlimited: false },
              totalItemSize: { bytes: 9_880_000_000, unlimited: false },
              itemCount: 88_000,
              archiveStatus: "None",
              delegates: [],
              statsStatus: "ok",
            },
          ],
          truncated: false,
          demo: true,
        });
      default:
        return invalid("unsupported_demo_script");
    }
  }

  private trimStatus(j: TrimJob) {
    const done = j.polls >= 3;
    const frac = Math.min(1, j.polls / 3);
    return {
      status: j.stopped ? (done ? "completed" : "unknown") : done ? "completed" : "in_progress",
      requestTimeUtc: j.requestTimeUtc,
      workItemId: j.workItemId ?? "",
      batchDeleteMode: j.mode,
      // Synthetic only: the fixture states the policy of the job. The production status parser
      // never fills this (PnP does not document the status properties), so live reconciliation
      // after a lost response cannot match on policy and stays unknown.
      policyEvidence: j.policy ? { ...j.policy } : null,
      filesProcessed: Math.round(3_000 * frac),
      versionsProcessed: Math.round(j.versionsToDelete * 1.6 * frac),
      versionsDeleted: Math.round(j.versionsToDelete * frac),
      versionsFailed: 0,
      storageReleasedInBytes: Math.round(j.bytesToDelete * frac),
      hasError: false,
    };
  }
}

/**
 * Synthetic retention evaluation for demo workspaces. It follows the rules of
 * Resolve-TenantOpsRetentionForSite for one synthetic policy set and declares its coverage as
 * "verified_synthetic": the fixture states that it lists every hold and that no item carries an
 * applied label. The gate accepts this only in demo workspaces; it is not evidence about a tenant.
 */
function demoRetention(url: string, siteGroups: unknown): Record<string, unknown> {
  const grp = (
    (siteGroups ?? {}) as Record<
      string,
      { status?: string; groupId?: string; mail?: string | null; identityComplete?: boolean }
    >
  )[url];
  const status = grp?.status === "connected" || grp?.status === "not_connected" ? grp.status : "unknown";
  const coverage = (complete: boolean) => ({
    complete,
    retentionPolicies: 3,
    holdPolicies: 1,
    holdVisibility: "verified_synthetic",
    itemLabels: "verified_synthetic",
    groupConnection: status,
    groupIdentity: grp?.identityComplete ? "complete" : "incomplete",
    demo: true,
  });
  if (url.endsWith("/sites/Legal"))
    return {
      state: "retention_or_hold_present",
      policies: ["Case 2026-07 (synthetic)"],
      coverage: coverage(false),
    };
  if (url.endsWith("/sites/Archive2019"))
    return {
      state: "unknown",
      reason: "adaptive_scope",
      unknownReasons: ["adaptive_scope:Records adaptive (synthetic)"],
      coverage: coverage(false),
    };
  if (status === "unknown")
    return {
      state: "unknown",
      reason: "group_connection_unknown",
      unknownReasons: [`group_connection_unknown:${DEMO_GROUP_POLICY.name}`],
      coverage: coverage(false),
    };
  if (status === "connected" && !grp?.identityComplete)
    return {
      state: "unknown",
      reason: "group_identity_incomplete",
      unknownReasons: [`group_identity_incomplete:${DEMO_GROUP_POLICY.name}`],
      coverage: coverage(false),
    };
  if (status === "connected" && String(grp?.mail ?? "").toLowerCase() === DEMO_GROUP_POLICY.groupMail)
    return {
      state: "retention_or_hold_present",
      policies: [DEMO_GROUP_POLICY.name],
      coverage: coverage(false),
    };
  return { state: "none_found", policies: [], unknownReasons: [], coverage: coverage(true) };
}
