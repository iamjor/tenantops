import { describe, expect, it } from "vitest";
import { assertReadUrl, readUrl } from "../../src/server/microsoft/collectors/read-paths";
import { recycleSiteState, versionFigures } from "../../src/server/microsoft/collectors/deep-scan";
import { stepDiagnostics } from "../../src/server/jobs/step-details";

const SITE =
  "contoso.sharepoint.com,5e000000-0000-4000-8000-000000000002,5e000000-0000-4000-8000-000000000051";
const G = "https://graph.microsoft.com";

describe("deep scan read-path allowlist", () => {
  it("builds only the documented reads", () => {
    expect(readUrl({ kind: "drives", siteId: SITE }, "$select=id")).toBe(
      `${G}/v1.0/sites/${SITE}/drives?$select=id`,
    );
    expect(readUrl({ kind: "delta", driveId: "b!abc-1" }, "")).toBe(`${G}/v1.0/drives/b!abc-1/root/delta`);
    expect(readUrl({ kind: "versions", driveId: "b!abc", itemId: "01ABC" }, "")).toBe(
      `${G}/v1.0/drives/b!abc/items/01ABC/versions`,
    );
    expect(readUrl({ kind: "recycle", siteId: SITE }, "")).toBe(`${G}/beta/sites/${SITE}/recycleBin/items`);
  });

  it("rejects identifiers that could change the path", () => {
    for (const driveId of ["", "a/b", "a?b", "..", "a b", "b!x/items/1/content"])
      expect(() => readUrl({ kind: "delta", driveId }, "")).toThrow();
    expect(() => readUrl({ kind: "drives", siteId: "root" }, "")).toThrow();
    expect(() => readUrl({ kind: "recycle", siteId: `${SITE}/../x` }, "")).toThrow();
  });

  it("rejects content, restore, delete, other hosts, versions and mismatched next links", () => {
    const bad = [
      `${G}/v1.0/drives/b!abc/items/01ABC/content`,
      `${G}/v1.0/drives/b!abc/items/01ABC/versions/1.0/content`,
      `${G}/v1.0/drives/b!abc/items/01ABC/versions/1.0/restoreVersion`,
      `${G}/beta/sites/${SITE}/recycleBin/items/restore`,
      `${G}/beta/sites/${SITE}/recycleBin/items/rb-1`,
      `${G}/v1.0/storage/fileStorage/containers/c1/recycleBin/items`,
      `${G}/v1.0/sites/${SITE}/recycleBin/items`,
      `${G}/beta/drives/b!abc/root/delta`,
      `https://evil.example/v1.0/drives/b!abc/root/delta`,
      `https://user:pw@graph.microsoft.com/v1.0/drives/b!abc/root/delta`,
      `${G}/v1.0/drives/b!abc/root/delta#x`,
    ];
    for (const u of bad) expect(() => assertReadUrl(u), u).toThrow();
    const expected = { kind: "versions", driveId: "b!abc", itemId: "01ABC" } as const;
    expect(() =>
      assertReadUrl(`${G}/v1.0/drives/b!abc/items/01ABC/versions?$skiptoken=2`, expected),
    ).not.toThrow();
    expect(() =>
      assertReadUrl(`${G}/v1.0/drives/b!abc/items/01OTHER/versions?$skiptoken=2`, expected),
    ).toThrow();
    expect(() =>
      assertReadUrl(`${G}/v1.0/drives/b!abc/root/delta?token=x`, { kind: "delta", driveId: "b!zzz" }),
    ).toThrow();
  });
});

describe("version figures", () => {
  const v = (id: string | null, size: number | null) => ({ id, lastModifiedDateTime: null, size });

  it("excludes only the identified current version from historical bytes", () => {
    expect(versionFigures([v("3.0", 30), v("2.0", 20), v("1.0", 10)], "3.0", false)).toEqual({
      versionCount: 3,
      versionBytesReturned: 60,
      versionSizesComplete: true,
      currentInList: true,
      historicalBytes: 30,
    });
  });

  it("does not use order or labels when the current version is unknown", () => {
    const f = versionFigures([v("3.0", 30), v("2.0", 20)], null, false);
    expect(f.historicalBytes).toBeNull();
    expect(f.currentInList).toBeNull();
  });

  it("current version not listed: every listed version is historical", () => {
    expect(versionFigures([v("2.0", 20), v("1.0", 10)], "3.0", false)).toMatchObject({
      currentInList: false,
      historicalBytes: 30,
    });
  });

  it("truncated lists and missing sizes give no historical total", () => {
    expect(versionFigures([v("3.0", 30), v("2.0", 20)], "3.0", true).historicalBytes).toBeNull();
    const f = versionFigures([v("3.0", 30), v("2.0", null)], "3.0", false);
    expect(f.historicalBytes).toBeNull();
    expect(f.versionSizesComplete).toBe(false);
    expect(versionFigures([], "1.0", false)).toMatchObject({
      versionCount: 0,
      versionBytesReturned: 0,
      historicalBytes: 0,
    });
  });
});

describe("recycle and scan presentation", () => {
  it("maps failures to states distinct from zero items", () => {
    expect(recycleSiteState("forbidden")).toBe("inaccessible");
    expect(recycleSiteState("unauthorized")).toBe("inaccessible");
    expect(recycleSiteState("not_found")).toBe("unsupported");
    expect(recycleSiteState("request_invalid")).toBe("unsupported");
    expect(recycleSiteState("service_error")).toBe("failed");
  });

  it("projects bounded scan coverage and drops lists and unknown values", () => {
    const d = stepDiagnostics({
      status: "partial",
      items: 4,
      reason: "experimental_not_enabled",
      coverage: {
        scope: "selected_sites",
        sites: 2,
        filesDiscovered: 4,
        filesCapped: true,
        stageCoverage: "not_reported",
        files: ["b!abc|01SECRET"],
        siteNames: ["Synthetic Private Site"],
        downloadUrl: "https://contoso.example/download?tempauth=SYNTHETIC",
      },
    });
    expect(d?.coverage).toEqual({
      scope: "selected_sites",
      sites: 2,
      filesDiscovered: 4,
      filesCapped: true,
      stageCoverage: "not_reported",
    });
    expect(d?.reason).toBe("experimental_not_enabled");
    expect(JSON.stringify(d)).not.toMatch(/SECRET|Private|tempauth/);
    expect(
      stepDiagnostics({ status: "partial", coverage: { stageCoverage: "both_empty" } })?.coverage,
    ).toBeUndefined();
  });
});
