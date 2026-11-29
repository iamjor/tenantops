import { describe, expect, it } from "vitest";
import { displayStepState, safeCoverage, stepCounters, stepDiagnostics } from "@/server/jobs/step-details";

describe("job step detail projection", () => {
  it("derives Partial only from stored evidence, never from an item count", () => {
    expect(displayStepState("failed", { status: "partial", items: 3 })).toBe("partial");
    // An ordinary failure that collected some items stays Failed.
    expect(displayStepState("failed", { kind: "graph", items: 5 })).toBe("failed");
    expect(displayStepState("failed", { kind: "graph", status: "failed", items: 5 })).toBe("failed");
    expect(displayStepState("pending", { status: "deferred" })).toBe("deferred");
    expect(displayStepState("succeeded", { status: "partial" })).toBe("succeeded");
  });

  it("keeps only allowlisted, typed fields and drops secrets, URLs and raw messages", () => {
    const raw = {
      status: "partial",
      items: 3,
      reason: "unsuccessful_targets",
      kind: "graph",
      httpStatus: 403,
      code: "Authorization_RequestDenied",
      capabilityState: "missing_consent",
      message: "raw provider message with tenant detail",
      accessToken: "eyJhbGciOiJSUzI1NiJ9.synthetic.token",
      refresh_token: "synthetic-refresh",
      clientSecret: "synthetic-secret",
      certPath: "/run/secrets/read.pfx",
      certPassword: "synthetic-pass",
      reportUrl: "https://contoso.sharepoint.com/r.csv?sig=synthetic",
      callback: "https://app.example/cb?code=synthetic",
      coverage: {
        scope: "selected_devices",
        targets: 4,
        succeeded: 3,
        failedSites: ["https://contoso.sharepoint.com/sites/Secret"],
        failureCategories: { forbidden: 1, "<script>": 2 },
        nested: { token: "x" },
      },
      retry: { throttled: 2, maxWaitSeconds: 3, raw: "x" },
      continuation: { reason: "retry_after", notBefore: "2026-11-22T10:00:00.000Z", url: "https://x" },
    };
    const d = stepDiagnostics(raw)!;
    const text = JSON.stringify(d);
    for (const leak of [
      "eyJ",
      "synthetic-refresh",
      "synthetic-secret",
      "pfx",
      "synthetic-pass",
      "sig=",
      "code=",
      "raw provider",
      "Secret",
      "<script>",
      "nested",
    ])
      expect(text).not.toContain(leak);
    expect(d).toEqual({
      outcome: "partial",
      items: 3,
      reason: "unsuccessful_targets",
      coverage: {
        scope: "selected_devices",
        targets: 4,
        succeeded: 3,
        failedSites: 1,
        failureCategories: { forbidden: 1, other: 2 },
      },
      failure: {
        kind: "graph",
        httpStatus: 403,
        code: "Authorization_RequestDenied",
        capabilityState: "missing_consent",
      },
      retry: { throttled: 2, maxWaitSeconds: 3 },
      continuation: { reason: "retry_after", notBefore: "2026-11-22T10:00:00.000Z" },
    });
  });

  it("rejects free text in code and reason fields and hides empty details", () => {
    const d = stepDiagnostics({ kind: "graph", code: "has spaces https://x", reason: "made up text" })!;
    expect(d.failure).toEqual({ kind: "graph" });
    expect(d.reason).toBe("incomplete");
    expect(stepDiagnostics({ phase: "accepted", reconciled: false })).toBeUndefined();
    expect(stepDiagnostics(null)).toBeUndefined();
    expect(safeCoverage({ mode: "demo" })).toBeUndefined();
  });

  it("passes only numeric counters through as step detail", () => {
    expect(stepCounters({ items: 4, polls: 2, reportUrl: "https://x", versionsDeleted: "9" })).toEqual({
      items: 4,
      polls: 2,
    });
  });
});
