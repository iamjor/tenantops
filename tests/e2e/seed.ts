/** Synthetic E2E seed. Identities use reserved example domains; secrets are test-only. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { db, schema, closeDb } from "../../src/server/db/client";
import { hashPassword } from "../../src/server/auth/password";
import { encryptTotp, newTotpSecret } from "../../src/server/auth/totp";
import { generateRecoveryCodes, hashRecoveryCodes } from "../../src/server/auth/recovery-codes";
import { createWorkspace } from "../../src/server/workspace/service";
import { loadDemoData } from "../../src/server/demo/load";
import {
  beginSnapshot,
  finishSnapshot,
  replaceReportRows,
  upsertItems,
} from "../../src/server/inventory/store";
import { and, eq } from "drizzle-orm";
import { runJobsInline } from "../../src/server/jobs/inline";
import { enqueueJob } from "../../src/server/jobs/queue";

const PASSWORD = "e2e synthetic passphrase";

async function user(email: string, name: string, role: "admin" | "standard") {
  const secret = newTotpSecret();
  const [u] = await db()
    .insert(schema.users)
    .values({
      email,
      displayName: name,
      kind: "local",
      role,
      status: "active",
      passwordHash: await hashPassword(PASSWORD),
      mfaEnabledAt: new Date(),
    })
    .returning();
  await db()
    .update(schema.users)
    .set({ totpSecretEnc: encryptTotp(u!.id, secret) })
    .where(eq(schema.users.id, u!.id));
  const codes = generateRecoveryCodes();
  await db()
    .insert(schema.recoveryCodes)
    .values((await hashRecoveryCodes(codes)).map((h) => ({ userId: u!.id, codeHash: h })));
  return { id: u!.id, email, secret, recoveryCodes: codes };
}

const admin = await user("admin@e2e.example", "E2E Admin", "admin");
const operator = await user("operator@e2e.example", "E2E Operator", "standard");
const outsider = await user("outsider@e2e.example", "E2E Outsider", "standard");
const ws = await createWorkspace({ kind: "system", label: "e2e" }, { name: "Demo Tenant", mode: "demo" });
const other = await createWorkspace({ kind: "system", label: "e2e" }, { name: "Other Tenant", mode: "demo" });
await db()
  .insert(schema.memberships)
  .values({
    workspaceId: ws.id,
    userId: operator.id,
    capabilities: [
      "tenant.read",
      "tasks.manage",
      "scans.run",
      "previews.create",
      "cleanup.approve",
      "ai.use",
      "exports.run",
    ],
    source: "admin",
  });
await loadDemoData(ws.id, { inline: true });
await db()
  .insert(schema.aiProviderSettings)
  .values({ workspaceId: ws.id, provider: "test", enabled: true, model: "tenantops-test-1" });
// A finished refresh with one partial and one failed step. The failed step's stored detail also
// carries secret-like fields that the job page must never render (safe projection).
const [partialJob] = await db()
  .insert(schema.jobs)
  .values({
    workspaceId: ws.id,
    type: "inventory.refresh",
    state: "partially_succeeded",
    requestedVia: "system",
    input: {
      sources: [
        "intune.managed_devices",
        "intune.device_policy_states",
        "entra.risky_users",
        "sharepoint.storage",
        "sharepoint.site_usage",
      ],
    },
    attempts: 2,
    result: { completed: ["intune.managed_devices"], partial: { "intune.device_policy_states": {} } },
    finishedAt: new Date(),
  })
  .returning();
await db()
  .insert(schema.jobSteps)
  .values([
    {
      jobId: partialJob!.id,
      seq: 1,
      key: "intune.managed_devices",
      label: "intune.managed_devices",
      state: "succeeded",
      attempts: 1,
      detail: { items: 12, status: "complete", coverage: { mode: "demo" } },
    },
    {
      jobId: partialJob!.id,
      seq: 2,
      key: "intune.device_policy_states",
      label: "intune.device_policy_states",
      state: "failed",
      attempts: 2,
      detail: {
        items: 3,
        status: "partial",
        reason: "unsuccessful_targets",
        coverage: {
          scope: "selected_devices",
          managedDevices: 12,
          eligible: 4,
          targets: 4,
          succeeded: 3,
          pending: 0,
          unsuccessful: 1,
          failureCategories: { forbidden: 1 },
        },
        retry: { throttled: 2, maxWaitSeconds: 3 },
      },
    },
    {
      jobId: partialJob!.id,
      seq: 3,
      key: "entra.risky_users",
      label: "entra.risky_users",
      state: "failed",
      attempts: 1,
      detail: {
        kind: "graph",
        status: "failed",
        items: 5,
        httpStatus: 403,
        code: "Authorization_RequestDenied",
        capabilityState: "missing_consent",
        message: "E2E-RAW-PROVIDER-MESSAGE",
        accessToken: "E2E-SYNTHETIC-TOKEN-VALUE",
        reportUrl: "https://contoso.sharepoint.com/report.csv?sig=E2E-SYNTHETIC-SIG",
      },
    },
    {
      // PowerShell failure written before the execution counter fix (attempts 0).
      jobId: partialJob!.id,
      seq: 4,
      key: "sharepoint.storage",
      label: "sharepoint.storage",
      state: "failed",
      attempts: 0,
      detail: {
        kind: "powershell",
        status: "failed",
        items: 0,
        outcome: "auth",
        exitCode: 30,
        category: "service_authorization",
        stage: "read",
        code: "service_authorization",
        httpStatus: 403,
        message: "E2E-RAW-PROVIDER-MESSAGE",
        certPath: "/run/secrets/E2E-SYNTHETIC-CERT.pfx",
      },
    },
    {
      // Usage report whose rows had no usable identifier: no inventory records, rows kept.
      jobId: partialJob!.id,
      seq: 5,
      key: "sharepoint.site_usage",
      label: "sharepoint.site_usage",
      state: "failed",
      attempts: 1,
      detail: {
        items: 0,
        status: "partial",
        reason: "report_identity_incomplete",
        coverage: {
          rowsRead: 3,
          recordsEmitted: 0,
          unidentifiedRows: 3,
          placeholderIdRows: 3,
          placeholderNilGuidRows: 3,
          reportRowsStored: 3,
        },
      },
    },
  ]);

// SharePoint: the admin storage source failed on its latest attempt (earlier data kept), and the
// usage report holds rows whose URL is concealed by report privacy (keyed by Site Id).
const [spConn] = await db()
  .select()
  .from(schema.tenantConnections)
  .where(eq(schema.tenantConnections.workspaceId, ws.id));
const failedStorage = await beginSnapshot(ws.id, spConn!.id, "sharepoint.storage", null);
await finishSnapshot(failedStorage, {
  status: "failed",
  itemCount: 0,
  error: {
    kind: "powershell",
    outcome: "auth",
    exitCode: 30,
    category: "service_authorization",
    stage: "read",
    message: "E2E-RAW-PROVIDER-MESSAGE",
  },
});
const concealed = await beginSnapshot(ws.id, spConn!.id, "sharepoint.site_usage", null);
await upsertItems(
  concealed,
  ws.id,
  spConn!.id,
  "sharepoint.site_usage",
  [1, 2].map((i) => ({
    externalId: `c0000000-0000-4000-8000-00000000000${i}`,
    data: {
      siteId: `c0000000-0000-4000-8000-00000000000${i}`,
      siteUrl: null,
      urlConcealed: true,
      isDeleted: false,
      lastActivityDate: "2026-11-19",
      fileCount: 10 * i,
      storageUsedBytes: 1048576 * i,
      storageAllocatedBytes: 1048576 * 100,
      rootWebTemplate: "STS#3",
      reportRefreshDate: "2026-11-20",
    },
  })),
);
await finishSnapshot(concealed, {
  status: "partial",
  itemCount: 2,
  coverage: { rowsRead: 3, recordsEmitted: 2, unidentifiedRows: 1, concealedUrlRows: 2 },
});
// Operator-selected deep scans of two synthetic sites (file versions, experimental recycle read).
const siteRows = await db()
  .select()
  .from(schema.inventoryItems)
  .where(
    and(
      eq(schema.inventoryItems.connectionId, spConn!.id),
      eq(schema.inventoryItems.source, "sharepoint.sites"),
    ),
  );
const siteId = (name: string) => String(siteRows.find((r) => r.data.displayName === name)!.data.id);
const deepSites = [siteId("Finance Team"), siteId("Archive 2019")];
const versionJob = await enqueueJob({
  workspaceId: ws.id,
  connectionId: spConn!.id,
  type: "inventory.refresh",
  requestedBy: admin.id,
  requestedVia: "system",
  input: { sources: ["sharepoint.file_versions"], siteIds: deepSites },
});
const recycleJob = await enqueueJob({
  workspaceId: ws.id,
  connectionId: spConn!.id,
  type: "inventory.refresh",
  requestedBy: admin.id,
  requestedVia: "system",
  input: { sources: ["sharepoint.recycle_bin_beta"], siteIds: deepSites, experimentalAck: true },
});
const librariesJob = await enqueueJob({
  workspaceId: ws.id,
  connectionId: spConn!.id,
  type: "inventory.refresh",
  requestedBy: admin.id,
  requestedVia: "system",
  input: { sources: ["sharepoint.libraries_graph"], siteIds: deepSites },
});
await runJobsInline([versionJob.id, recycleJob.id, librariesJob.id], { maxRounds: 10 });

// Report rows without a usable identifier (nil GUIDs) for the latest usage and Teams reports.
for (const source of ["sharepoint.site_usage", "groups.teams_activity"] as const) {
  const snap = await beginSnapshot(ws.id, spConn!.id, source, null);
  await replaceReportRows(
    snap,
    ws.id,
    spConn!.id,
    source,
    [1, 2, 3].map((i) =>
      source === "sharepoint.site_usage"
        ? {
            reason: "nil_guid",
            data: {
              siteUrl: null,
              urlConcealed: true,
              storageUsedBytes: 1048576 * i,
              storageAllocatedBytes: 1048576 * 100,
              fileCount: 10 * i,
              rootWebTemplate: "STS#3",
              lastActivityDate: "2026-11-23",
              reportRefreshDate: "2026-11-24",
            },
          }
        : {
            reason: "nil_guid",
            data: {
              teamName: `E2E anonymous team ${i}`,
              teamType: "Private",
              activeUsers: i,
              lastActivityDate: "2026-11-23",
              reportRefreshDate: "2026-11-24",
            },
          },
    ),
  );
  await finishSnapshot(snap, {
    status: "partial",
    itemCount: 0,
    coverage: {
      rowsRead: 3,
      recordsEmitted: 0,
      placeholderIdRows: 3,
      placeholderNilGuidRows: 3,
      reportRowsStored: 3,
    },
  });
}

const state = {
  password: PASSWORD,
  partialJobId: partialJob!.id,
  versionJobId: versionJob.id,
  admin,
  operator,
  outsider,
  workspaceId: ws.id,
  otherWorkspaceId: other.id,
};
const path = process.env.E2E_STATE!;
mkdirSync(dirname(path), { recursive: true });
writeFileSync(path, JSON.stringify(state, null, 2));
await closeDb();
console.log("e2e seed ready");
