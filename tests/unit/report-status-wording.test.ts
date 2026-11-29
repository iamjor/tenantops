import { describe, expect, it } from "vitest";
import { en } from "../../src/lib/i18n/en";
import { de } from "../../src/lib/i18n/de";

// Rows without a usable identifier are not inventory records, but they are retained as report
// rows. The status text must say both and must not claim the rows were dropped.
describe("report status wording", () => {
  it("separates 'not added to inventory' from 'kept as report rows' in English", () => {
    const reason = en["jobs.reason.report_identity_incomplete"];
    expect(reason).toContain("not added to inventory");
    expect(reason).toContain("rows without ID");
    expect(reason).not.toMatch(/not stored/i);
    expect(en["jobs.diag.reportRowsValue"]).toContain("{stored} added to inventory");
    expect(en["jobs.diag.reportRowsValue"]).not.toMatch(/\{stored\} stored/);
  });

  it("separates the two in German", () => {
    const reason = de["jobs.reason.report_identity_incomplete"];
    expect(reason).toContain("nicht ins Inventar übernommen");
    expect(reason).toContain("Berichtszeilen ohne ID");
    expect(reason).not.toMatch(/nicht gespeichert/i);
    expect(de["jobs.diag.reportRowsValue"]).toContain("{stored} ins Inventar übernommen");
  });
});
