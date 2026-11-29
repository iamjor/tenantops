import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { makeUser, makeWorkspace } from "../helpers/fixtures";
import { clearFaults } from "../helpers/faults";
import { loadDemoData, DEMO_SITE_URLS } from "../../src/server/demo/load";
import { approvePreview, createPreview } from "../../src/server/operations/previews";
import { listInventory } from "../../src/server/inventory/store";
import { runJobsInline } from "../../src/server/jobs/inline";
import { db, schema } from "../../src/server/db/client";
import { setClientDecoratorsForTests } from "../../src/server/microsoft/clients";
import { LivePowerShellRunner } from "../../src/server/powershell/runner";

/**
 * Handler -> LivePowerShellRunner -> production scripts and library modules -> stubbed PnP
 * cmdlets. Only the Microsoft cmdlets are replaced (tests/powershell-stubs); the JSON contract,
 * exit codes, phases and item results come from the real PowerShell code. Nothing contacts
 * Microsoft 365. The demo workspace only supplies synthetic inventory and retention evidence.
 */
const pwsh = (() => {
  try {
    execFileSync("pwsh", ["-NoLogo", "-NoProfile", "-Command", "exit 0"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const IT = DEMO_SITE_URLS.find((u) => u.endsWith("/sites/IT"))!;

describe.skipIf(!pwsh)("handler to real PowerShell module contract", () => {
  const savedModules = process.env.TENANTOPS_PS_MODULES;
  let stubRoot: string;
  let ws: string;
  let ws2: string;
  let admin: Awaited<ReturnType<typeof makeUser>>;

  const state = () => JSON.parse(readFileSync(join(stubRoot, "pnp-stub-state.json"), "utf8"));
  const setState = (s: unknown) => writeFileSync(join(stubRoot, "pnp-stub-state.json"), JSON.stringify(s));
  const calls = (cmdlet: string) =>
    existsSync(join(stubRoot, "pnp-stub-calls.jsonl"))
      ? readFileSync(join(stubRoot, "pnp-stub-calls.jsonl"), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((c) => c.cmdlet === cmdlet).length
      : 0;

  beforeAll(async () => {
    const secretDir = process.env.TENANTOPS_SECRET_DIR!;
    stubRoot = dirname(secretDir);
    mkdirSync(secretDir, { recursive: true });
    // Synthetic self-signed PFX for the certificate pre-check (generated per run, never registered).
    execFileSync(process.env.PWSH_PATH ?? "pwsh", [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-File",
      resolve("tests/powershell-stubs/New-TenantOpsSyntheticPfx.ps1"),
      "-Path",
      join(secretDir, "write.pfx"),
    ]);
    process.env.TENANTOPS_PS_MODULES = resolve("tests/powershell-stubs");
    const w = await makeWorkspace("demo");
    ws = w.ws.id;
    admin = await makeUser({ role: "admin" });
    await loadDemoData(ws, { inline: true });
    ws2 = (await makeWorkspace("demo")).ws.id;
    await loadDemoData(ws2, { inline: true });
    // Every PowerShell call goes to the real runner and scripts with a synthetic connection.
    setClientDecoratorsForTests({
      runner: () => {
        const live = new LivePowerShellRunner();
        return {
          kind: "live" as const,
          run: (script, input, opts) =>
            live.run(
              script,
              {
                ...input,
                connection: {
                  tenantId: "11111111-1111-4111-8111-111111111111",
                  clientId: "22222222-2222-4222-8222-222222222222",
                  certPath: join(secretDir, "write.pfx"),
                  sharepointHost: "contoso.sharepoint.com",
                },
              },
              { ...opts, timeoutMs: 60_000 },
            ),
        };
      },
    });
  });
  afterEach(() => {
    for (const f of ["pnp-stub-state.json", "pnp-stub-calls.jsonl"])
      rmSync(join(stubRoot, f), { force: true });
  });
  afterAll(() => {
    clearFaults();
    if (savedModules === undefined) delete process.env.TENANTOPS_PS_MODULES;
    else process.env.TENANTOPS_PS_MODULES = savedModules;
  });

  async function jobOf(id: string) {
    const [j] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, id));
    return j!;
  }

  it("trim: accepted submission without a returned job id is correlated by the accepted status and completes", async () => {
    setState({ trim: null, recycle: {}, flags: {} });
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "sp.version_trim",
      siteUrl: IT,
      policy: { mode: "delete_before_days", days: 365 },
    });
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    await runJobsInline([jobId], { maxRounds: 10 });
    const j = await jobOf(jobId);

    expect(calls("New-PnPSiteFileVersionBatchDeleteJob")).toBe(1);
    expect(j.state === "succeeded" || j.state === "verifying").toBe(true);
    expect((j.checkpoint as { acceptedRequestTime: string }).acceptedRequestTime).toBeTruthy();
  }, 120_000);

  it("trim: a timeout from the real submit call is uncertain; with undocumented status properties it ends held, never resubmitted", async () => {
    setState({ trim: null, recycle: {}, flags: { failAfterSubmit: true } });
    const { preview, jobId } = await createPreview(admin.actor, ws2, {
      kind: "sp.version_trim",
      siteUrl: IT,
      policy: { mode: "delete_before_days", days: 365 },
    });
    await approvePreview(admin.actor, ws2, preview.id, preview.hash);
    await runJobsInline([jobId], { maxRounds: 10 });
    const j = await jobOf(jobId);
    expect(calls("New-PnPSiteFileVersionBatchDeleteJob")).toBe(1);
    expect(j.state).toBe("unknown_external_outcome");
    expect(j.scopeHold).toBe(true);
    // The job also has reconcile and progress steps; row order is not defined, so select the
    // submit step by key (an unordered first row made this assertion order-dependent).
    const [step] = await db()
      .select()
      .from(schema.jobSteps)
      .where(and(eq(schema.jobSteps.jobId, jobId), eq(schema.jobSteps.key, "submit")));
    expect(step!.detail).toMatchObject({ outcome: "uncertain", phase: "submit_call" });
  }, 120_000);

  it("purge: per-item results and a failed clear flow through the real module into mutation records", async () => {
    const inv = await listInventory(admin.actor, ws, "sharepoint.recycle_bin", {
      pageSize: 200,
      scopePrefix: `${IT}|`,
    });
    const items = inv.items
      .filter((i) => !i.data.fromPreservationHold)
      .slice(0, 3)
      .map((i) => ({ id: String(i.data.id), stage: String(i.data.stage) }));
    const recycle: Record<string, unknown> = {};
    for (const it of items)
      recycle[it.id] = {
        itemState: it.stage === "second" ? "SecondStageRecycleBin" : "FirstStageRecycleBin",
        dirName: "sites/IT/Shared Documents",
        leafName: "synthetic.xlsx",
      };
    setState({ trim: null, recycle, flags: { clearFails: [items[1]!.id] } });
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: IT,
      itemIds: items.map((i) => i.id),
    });
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    await runJobsInline([jobId], { maxRounds: 6 });
    const recs = await db()
      .select()
      .from(schema.mutationRecords)
      .where(eq(schema.mutationRecords.jobId, jobId));
    const byId = Object.fromEntries(recs.map((r) => [r.itemKey, r.state]));
    expect(byId[items[0]!.id]).toBe("confirmed");
    // The failed clear was re-read by the real module: the item is still present, so it is "failed".
    expect(byId[items[1]!.id]).toBe("failed");
    expect(byId[items[2]!.id]).toBe("confirmed");
    expect(calls("Clear-PnPRecycleBinItem")).toBe(3);
    expect(Object.keys(state().recycle)).toEqual([items[1]!.id]);
  }, 120_000);
});
