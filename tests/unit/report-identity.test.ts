import { describe, expect, it } from "vitest";
import { parseCsv, GraphError } from "../../src/server/microsoft/graph";
import { reportGuid, reportRecords, reportUrl } from "../../src/server/microsoft/collectors/report-identity";
import { adminDetail, reportDetail } from "../../src/server/inventory/sites";
import { classifyGraphError, classifyScriptProbe } from "../../src/server/microsoft/capabilities";
import { scriptFailureDetail, type ScriptOutcome } from "../../src/server/powershell/runner";
import { stepDiagnostics } from "../../src/server/jobs/step-details";

/** Synthetic site usage report rows (reserved example data only). */
const HEADER =
  "Report Refresh Date,Site Id,Site URL,Owner Display Name,Is Deleted,Last Activity Date,File Count,Active File Count,Storage Used (Byte),Storage Allocated (Byte),Root Web Template,Owner Principal Name,Report Period";
const G1 = "5e000000-0000-4000-8000-000000000001";
const G2 = "5e000000-0000-4000-8000-000000000002";
const G3 = "5e000000-0000-4000-8000-000000000003";
const row = (id: string, url: string, used = 100, extra = "Owner") =>
  `2026-11-20,${id},${url},${extra},False,2026-11-19,10,2,${used},1000,STS#3,owner@contoso.example,7`;

const usage = (rows: Record<string, string>[]) =>
  reportRecords(
    rows,
    (r) => reportGuid(r["Site Id"]),
    (r) => ({
      siteId: reportGuid(r["Site Id"]),
      siteUrl: reportUrl(r["Site URL"]),
      used: r["Storage Used (Byte)"],
    }),
  );

describe("concealed report identity", () => {
  it("keeps distinct site ids with blank URLs as distinct records", () => {
    const r = usage(parseCsv([HEADER, row(G1, ""), row(G2, ""), row(G3, "")].join("\n")));
    expect(r.records.map((x) => x.externalId)).toEqual([G1, G2, G3]);
    expect(r.records.every((x) => x.data.siteUrl === null)).toBe(true);
    expect(r.complete).toBe(true);
    expect(r.counts).toMatchObject({ rowsRead: 3, recordsEmitted: 3, unidentifiedRows: 0 });
  });

  it("never keys by a reused URL placeholder (the old collision)", () => {
    // The old collector keyed by "Site URL" first: one placeholder collapsed every row into one.
    const placeholder = "8F3C2A1B0D9E8F7A6B5C4D3E2F1A0B9C";
    const r = usage(parseCsv([HEADER, row(G1, placeholder, 1), row(G2, placeholder, 2)].join("\n")));
    expect(r.records).toHaveLength(2);
    expect(r.records.every((x) => x.data.siteUrl === null)).toBe(true);
  });

  it("does not persist rows without a usable id and reports them", () => {
    const r = usage(
      parseCsv(
        [
          HEADER,
          row("", ""),
          row("00000000-0000-0000-0000-000000000000", ""),
          row("not-a-guid", ""),
          row(G1, ""),
        ].join("\n"),
      ),
    );
    expect(r.records.map((x) => x.externalId)).toEqual([G1]);
    expect(r.counts.unidentifiedRows).toBe(3);
    expect(r.complete).toBe(false);
  });

  it("keeps one copy of identical rows but excludes conflicting rows for one id", () => {
    const r = usage(parseCsv([HEADER, row(G1, ""), row(G1, ""), row(G2, "", 5), row(G2, "", 6)].join("\n")));
    expect(r.records.map((x) => x.externalId)).toEqual([G1]);
    expect(r.counts).toMatchObject({ duplicateRows: 1, ambiguousRows: 2, recordsEmitted: 1 });
    expect(r.complete).toBe(false);
  });

  it("never merges identical rows of different sites (no content-hash identity)", () => {
    const r = usage(parseCsv([HEADER, row(G1, ""), row(G2, "")].join("\n")));
    expect(r.records).toHaveLength(2);
    expect(r.counts.duplicateRows).toBe(0);
  });

  it("parses BOM, quoted commas, escaped quotes and CRLF, and canonicalizes ids", () => {
    const csv = `\uFEFF${HEADER}\r\n${row(G1.toUpperCase(), "https://contoso.sharepoint.com/sites/A", 7, '"Owner, ""Quoted"""')}\r\n`;
    const rows = parseCsv(csv);
    expect(rows[0]!["Owner Display Name"]).toBe('Owner, "Quoted"');
    const r = usage(rows);
    expect(r.records[0]!.externalId).toBe(G1);
    expect(r.records[0]!.data.siteUrl).toBe("https://contoso.sharepoint.com/sites/A");
  });

  it("accepts only real https URLs as visible URLs", () => {
    for (const v of [
      "",
      " ",
      "8F3C2A1B0D9E8F7A6B5C4D3E2F1A0B9C",
      "http://contoso.sharepoint.com/sites/x",
      "https://x",
      "javascript:alert(1)",
    ])
      expect(reportUrl(v)).toBeNull();
    expect(reportUrl("https://contoso.sharepoint.com/sites/x")).toBe(
      "https://contoso.sharepoint.com/sites/x",
    );
    expect(reportUrl(`https://contoso.sharepoint.com/sites/${"a".repeat(400)}`)).toBeNull();
  });
});

describe("site storage detail", () => {
  it("keeps missing values unknown and never mixes sources", () => {
    expect(adminDetail({}, null)).toBeNull();
    expect(adminDetail({ storageUsedMB: 0, storageQuotaMB: null }, null)).toMatchObject({
      source: "admin",
      usedBytes: 0,
      limitBytes: null,
      usedPercent: null,
    });
    expect(
      reportDetail({ storageUsedBytes: 50, storageAllocatedBytes: 200, reportRefreshDate: "2026-11-20" }),
    ).toEqual({
      source: "report",
      usedBytes: 50,
      limitBytes: 200,
      usedPercent: 25,
      template: null,
      asOf: "2026-11-20",
      fileCount: null,
    });
    expect(reportDetail({ storageUsedBytes: null, storageAllocatedBytes: null })).toBeNull();
  });
});

describe("authorization diagnostics", () => {
  const out = (outcome: ScriptOutcome["outcome"], error?: Record<string, unknown>): ScriptOutcome => ({
    exitCode: { ok: 0, validation: 20, auth: 30, remote: 50 }[outcome as string] ?? 1,
    outcome,
    result: error ? { type: "result", outcome, data: { error } } : null,
    progress: [],
    stderr: "",
  });

  it("maps probe categories without inferring a specific permission", () => {
    expect(
      classifyScriptProbe(
        "pnp",
        out("validation", { category: "certificate", stage: "certificate", reason: "certificate_expired" }),
      ).state,
    ).toBe("not_configured");
    expect(
      classifyScriptProbe(
        "exchange",
        out("auth", { category: "service_authorization", stage: "read", httpStatus: 403 }),
      ).state,
    ).toBe("insufficient_role_or_scope");
    expect(
      classifyScriptProbe("exchange", out("auth", { category: "cmdlet_unavailable", stage: "read" })).state,
    ).toBe("insufficient_role_or_scope");
    expect(
      classifyScriptProbe("pnp", out("auth", { category: "token_acquisition", aadsts: "700027" })).state,
    ).toBe("unknown");
    // A generic exit 30 without a category stays unknown.
    expect(classifyScriptProbe("pnp", { ...out("auth"), exitCode: 30 }).state).toBe("unknown");
    expect(
      classifyScriptProbe("pnp", out("unexpected", { category: "module_unavailable", stage: "connect" }))
        .state,
    ).toBe("unsupported");
  });

  it("keeps only bounded fields from script errors", () => {
    const d = scriptFailureDetail(
      out("auth", {
        category: "token_acquisition",
        stage: "connect",
        reason: "token_acquisition",
        aadsts: "700027",
        httpStatus: 401,
        message: "AADSTS700027 Trace ID secret=abc https://login.example/x?code=1",
        certPath: "/run/secrets/read.pfx",
        errorType: "MsalServiceException",
      }),
    );
    expect(d).toEqual({
      exitCode: 30,
      category: "token_acquisition",
      stage: "connect",
      code: "token_acquisition",
      aadsts: "700027",
      httpStatus: 401,
    });
    expect(scriptFailureDetail({ ...out("timeout"), exitCode: -1 })).toEqual({
      exitCode: -1,
      category: "timeout",
    });
    expect(scriptFailureDetail(out("unexpected"))).toEqual({ exitCode: 1, category: "no_result" });
  });

  it("projects PowerShell failure fields and drops injected secret-like values", () => {
    const diag = stepDiagnostics({
      kind: "powershell",
      outcome: "auth",
      status: "failed",
      category: "<script>alert(1)</script>",
      stage: "token=abc",
      aadsts: "700027; DROP",
      code: "certificate_unreadable",
      exitCode: 30,
      message: "Bearer eyJsynthetic",
      password: "synthetic-password",
    });
    expect(diag?.failure).toEqual({
      kind: "powershell",
      outcome: "auth",
      category: "unknown",
      code: "certificate_unreadable",
      exitCode: 30,
    });
    expect(JSON.stringify(diag)).not.toMatch(/eyJ|synthetic-password|script|token=|DROP/);
  });

  it("does not report missing consent when token roles could not be read", () => {
    const e = new GraphError(403, "Forbidden", "");
    expect(classifyGraphError(e, ["Sites.Read.All"], null).state).toBe("unknown");
    expect(classifyGraphError(e, ["Sites.Read.All"], []).state).toBe("missing_consent");
    expect(classifyGraphError(e, ["Sites.Read.All"], ["Sites.Read.All"]).state).toBe(
      "insufficient_role_or_scope",
    );
    const lic = new GraphError(403, "Forbidden", "Tenant is not licensed for Entra ID P2");
    expect(
      classifyGraphError(lic, ["IdentityRiskyUser.Read.All"], ["IdentityRiskyUser.Read.All"]).state,
    ).toBe("not_licensed");
    expect(classifyGraphError(lic, ["IdentityRiskyUser.Read.All"], null).state).toBe("not_licensed");
  });
});
