import { describe, expect, it } from "vitest";
import {
  parseCsv,
  GraphClient,
  type GraphRequest,
  type GraphResponse,
} from "../../src/server/microsoft/graph";
import {
  normalizeReport,
  reportKey,
  reportRecords,
} from "../../src/server/microsoft/collectors/report-identity";
import { assessPrivilege } from "../../src/server/operations/privilege";

/**
 * Report identity v2 at a realistic synthetic scale (6,400 site usage rows and 531 Teams rows, all
 * rejected by the GUID-only policy). Synthetic values only; the live CSV was not available.
 */

const SITE_HEADER =
  "Report Refresh Date,Site Id,Site URL,Owner Display Name,Is Deleted,Last Activity Date,File Count,Active File Count,Page View Count,Visited Page Count,Storage Used (Byte),Storage Allocated (Byte),Root Web Template,Owner Principal Name,Report Period";
const hex = (i: number) => i.toString(16).padStart(32, "0").replace(/^0/, "a");

describe("report identifiers", () => {
  it("classifies GUIDs, opaque keys, blanks, placeholders and invalid values", () => {
    expect(reportKey("{5E000000-0000-4000-8000-000000000001}")).toEqual({
      key: "5e000000-0000-4000-8000-000000000001",
      format: "guid",
    });
    expect(reportKey("00000000-0000-0000-0000-000000000000")).toMatchObject({ reject: "placeholder" });
    for (const v of ["-", "N/A", "null", "None", "(none)", "0000"])
      expect(reportKey(v)).toMatchObject({ reject: "placeholder" });
    expect(reportKey("")).toMatchObject({ reject: "blank" });
    expect(reportKey("  ")).toMatchObject({ reject: "blank" });
    expect(reportKey(undefined)).toMatchObject({ reject: "missing_header" });
    expect(reportKey("has space")).toMatchObject({ reject: "invalid" });
    expect(reportKey("x".repeat(201))).toMatchObject({ reject: "invalid" });
    expect(reportKey("8F3C2A1B0D9E8F7A6B5C4D3E2F1A0B9C")).toEqual({
      key: "opaque:8F3C2A1B0D9E8F7A6B5C4D3E2F1A0B9C",
      format: "opaque",
    });
  });

  it("accepts 6,400 distinct opaque site ids that the GUID-only policy rejected", () => {
    const lines = [SITE_HEADER];
    for (let i = 0; i < 6400; i++)
      lines.push(
        `2026-11-20,${hex(i + 1)},,${hex(i + 9000)},False,2026-11-19,${i},1,0,0,${i * 10},1000000,STS#3,,7`,
      );
    const n = normalizeReport(parseCsv(`﻿${lines.join("\r\n")}`), "Site Id");
    expect(n.hasId).toBe(true);
    const r = reportRecords(
      n.rows,
      (row) => reportKey(n.col(row, "Site Id")),
      (row) => ({ used: n.col(row, "Storage Used (Byte)") }),
    );
    expect(r.counts).toMatchObject({
      rowsRead: 6400,
      recordsEmitted: 6400,
      opaqueIdRows: 6400,
      guidIdRows: 0,
      unidentifiedRows: 0,
    });
    expect(r.records.every((x) => x.externalId.startsWith("opaque:"))).toBe(true);
    expect(r.complete).toBe(true);
  });

  it("matches headers with a BOM, odd spacing and case, and reports a missing id column", () => {
    const csv = `﻿  report refresh date ,  SITE  ID ,Site URL\r\n2026-11-20,5e000000-0000-4000-8000-000000000001,\r\n`;
    const n = normalizeReport(parseCsv(csv), "Site Id");
    expect(n.hasId).toBe(true);
    expect(reportKey(n.col(n.rows[0]!, "Site Id"))).toMatchObject({ format: "guid" });
    const missing = normalizeReport(
      parseCsv("Report Refresh Date,Team Name\r\n2026-11-20,A\r\n2026-11-20,B\r\n"),
      "Team Id",
    );
    expect(missing.hasId).toBe(false);
    const r = reportRecords(
      missing.rows,
      (row) => reportKey(missing.col(row, "Team Id")),
      () => ({}),
    );
    expect(r.counts).toMatchObject({
      rowsRead: 2,
      missingHeaderRows: 2,
      unidentifiedRows: 2,
      recordsEmitted: 0,
    });
  });

  it("keeps 531 Teams rows with mixed identifiers explicit by reason", () => {
    const header =
      "Report Refresh Date,Team Name,Team Id,Team Type,Last Activity Date,Report Period,Active Users";
    const lines = [header];
    for (let i = 0; i < 531; i++) {
      const id =
        i < 402
          ? hex(i + 1)
          : i < 502
            ? `9a000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`
            : i < 512
              ? ""
              : i < 522
                ? "-"
                : hex(1);
      lines.push(`2026-11-20,${hex(i + 5000)},${id},Private,2026-11-19,30,${i}`);
    }
    const n = normalizeReport(parseCsv(lines.join("\n")), "Team Id");
    const r = reportRecords(
      n.rows,
      (row) => reportKey(n.col(row, "Team Id")),
      (row) => ({ users: n.col(row, "Active Users") }),
    );
    // 9 rows reuse the first opaque id with different values: that key becomes ambiguous (10 rows).
    expect(r.counts).toMatchObject({
      rowsRead: 531,
      blankIdRows: 10,
      placeholderIdRows: 10,
      guidIdRows: 100,
      opaqueIdRows: 411,
      ambiguousRows: 10,
    });
    expect(r.records).toHaveLength(100 + 401);
    expect(r.complete).toBe(false);
  });
});

describe("privilege sources", () => {
  type Route = (url: URL, req: GraphRequest) => GraphResponse | null;
  const json = (status: number, body: unknown): GraphResponse => ({
    status,
    headers: new Headers({ "content-type": "application/json" }),
    body,
    text: JSON.stringify(body),
  });
  const client = (route: Route) =>
    new GraphClient(
      {
        kind: "fixture",
        grantedRoles: async () => [],
        send: async (req) => {
          const u = new URL(req.url);
          return route(u, req) ?? json(200, { value: [] });
        },
      },
      { baseDelayMs: 1, maxDelayMs: 1, maxRetries: 0 },
    );
  const USER = "11111111-0000-4000-8000-000000000001";

  it("finds PIM for Groups eligibility to a role-assignable group", async () => {
    const r = await assessPrivilege(
      client((u) => {
        if (u.pathname.endsWith("/group/eligibilityScheduleInstances"))
          return u.searchParams.get("$filter")?.includes(USER)
            ? json(200, { value: [{ id: "e1", groupId: "g-role", accessId: "member" }] })
            : json(400, { error: { code: "BadRequest" } });
        if (u.pathname.endsWith("/groups/g-role"))
          return json(200, { id: "g-role", isAssignableToRole: true });
        return null;
      }),
      USER,
    );
    expect(r.sources.pimGroupEligible).toBe("privileged");
    expect(r.privileged).toBe(true);
    expect(r.notCovered).toEqual(["transitive_index_eventual_consistency"]);
  });

  it("finds an owner of a role-assignable group and treats refusals as unknown", async () => {
    const owner = await assessPrivilege(
      client((u, req) => {
        if (u.pathname === "/v1.0/groups" && u.searchParams.get("$filter") === "isAssignableToRole eq true")
          return req.headers?.ConsistencyLevel === "eventual"
            ? json(200, { value: [{ id: "g-role" }] })
            : json(400, {});
        if (u.pathname === "/v1.0/groups/g-role/owners") return json(200, { value: [{ id: USER }] });
        return null;
      }),
      USER,
    );
    expect(owner.sources.roleGroupOwner).toBe("privileged");
    const refused = await assessPrivilege(
      client((u) =>
        u.pathname.endsWith("/group/eligibilityScheduleInstances")
          ? json(403, { error: { code: "Forbidden", message: "license" } })
          : null,
      ),
      USER,
    );
    expect(refused.sources.pimGroupEligible).toBe("unreadable");
    expect(refused.unknown).toBe(true);
    expect(refused.privileged).toBe(false);
  });

  it("an eligible group whose type cannot be read is unknown, not unprivileged", async () => {
    const r = await assessPrivilege(
      client((u) => {
        if (u.pathname.endsWith("/group/eligibilityScheduleInstances"))
          return json(200, { value: [{ id: "e", groupId: "g-x", accessId: "owner" }] });
        if (u.pathname.endsWith("/groups/g-x")) return json(200, { id: "g-x" });
        return null;
      }),
      USER,
    );
    expect(r.sources.pimGroupEligible).toBe("unreadable");
    expect(r.unknown).toBe(true);
  });
});
